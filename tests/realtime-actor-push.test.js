import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  extractArchivistSection,
  mergeArchivistPlainSection,
  mergeArchivistSection,
  removeArchivistSection,
} from '../scripts/modules/projection/merge.js';
import {
  createActorBackstoryPusher,
  createEmptyDescriptionFiller,
  DEFAULT_ACTOR_PUSH_DEBOUNCE_MS,
  hasChangedPath,
  hasProjectionOpMarker,
} from '../scripts/modules/realtime-actor-push.js';
import { Utils } from '../scripts/modules/utils.js';
import { ArchivistApiService } from '../scripts/services/archivist-api.js';

globalThis.Hooks = { on() {} };
const { projectCharacter } = await import(
  '../scripts/modules/projection/slot-resolver.js'
);

const moduleId = 'archivist-sync';
const path = 'system.details.backstory';
const mergeBackstory = (current, html) =>
  mergeArchivistSection(current, html, 'backstory');

const sharedUtils = {
  markMarkdownPayload: Utils.markMarkdownPayload.bind(Utils),
  getActorBackstoryPath: () => path,
  pickFirstProperty: (doc) => doc.system.details.backstory,
  stripUnrevealedSecrets: Utils.stripUnrevealedSecrets.bind(Utils),
};

function actor(archivistId = 'character-1', backstory = '') {
  return {
    archivistId,
    name: 'Elowen',
    system: { details: { backstory } },
    getFlag(scope, key) {
      assert.equal(scope, moduleId);
      return key === 'archivistId' ? this.archivistId : undefined;
    },
    async update() {},
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function setup(t, overrides = {}) {
  const state = {
    enabled: true,
    suppressed: false,
    apiKey: 'key',
    activeWriter: true,
  };
  const timers = new Map();
  const updateCharacter = t.mock.fn(async () => ({ success: true }));
  const toMarkdownIfHtml = t.mock.fn((html) => html.replace(/<[^>]+>/g, ''));
  const notify = t.mock.fn();
  const pusher = createActorBackstoryPusher({
    settingsManager: {
      isRealtimeSyncEnabled: () => state.enabled,
      isRealtimeSyncSuppressed: () => state.suppressed,
      getApiKey: () => state.apiKey,
    },
    archivistApi: { updateCharacter },
    Utils: {
      ...sharedUtils,
      toMarkdownIfHtml,
      readActorBackstory: (doc) =>
        toMarkdownIfHtml(doc.system.details.backstory),
    },
    isActiveWriter: () => state.activeWriter,
    ui: { notifications: { error: notify } },
    setTimeout: (callback, delay) => {
      const timer = Symbol();
      timers.set(timer, { callback, delay });
      return timer;
    },
    clearTimeout: (timer) => timers.delete(timer),
    ...overrides,
  });

  return {
    ...pusher,
    state,
    timers,
    updateCharacter,
    toMarkdownIfHtml,
    notify,
    fireNext() {
      const [timer, { callback }] = timers.entries().next().value;
      timers.delete(timer);
      return callback();
    },
    async flush() {
      while (timers.size) await this.fireNext();
    },
  };
}

test('detects nested and flat field writes, including a cleared value', () => {
  assert.equal(
    hasChangedPath({ system: { details: { backstory: '' } } }, path),
    true
  );
  assert.equal(hasChangedPath({ [path]: '' }, path), true);
  assert.equal(
    hasChangedPath({ system: { 'details.backstory': '' } }, path),
    true
  );
  assert.equal(hasChangedPath({ system: { details: { hp: 0 } } }, path), false);
  assert.equal(
    hasChangedPath(Object.create({ [path]: 'inherited' }), path),
    false
  );
});

test('detects an own op marker in either shape, independently of its value', () => {
  assert.equal(
    hasProjectionOpMarker({ flags: { [moduleId]: { op: null } } }),
    true
  );
  assert.equal(hasProjectionOpMarker({ [`flags.${moduleId}.op`]: '' }), true);
  assert.equal(
    hasProjectionOpMarker({ flags: { [moduleId]: { lastProjectionAt: 1 } } }),
    false
  );
  assert.equal(
    hasProjectionOpMarker({
      flags: { [moduleId]: Object.create({ op: 'inherited' }) },
    }),
    false
  );
});

for (const { name, input, html, expected } of [
  {
    name: 'unwrapped HTML',
    input: '<p>New backstory</p>',
    html: '<p>New backstory</p>',
    expected: 'New backstory',
  },
  {
    name: 'wrapped HTML',
    input:
      '<p>Local notes</p><section class="projected" data-archivist="backstory"><p>Edited</p></section><p>More local notes</p>',
    html: '<p>Edited</p>',
    expected: 'Edited',
  },
  { name: 'a cleared backstory', input: '', html: '', expected: '' },
]) {
  test(`pushes ${name} in a backstory-only Markdown payload`, async (t) => {
    const sync = setup(t);
    const doc = actor('char/1', input);
    await sync.handleUpdate(doc, { [path]: input });
    assert.equal(sync.updateCharacter.mock.callCount(), 0);
    assert.equal(
      sync.timers.values().next().value.delay,
      DEFAULT_ACTOR_PUSH_DEBOUNCE_MS
    );

    await sync.flush();

    assert.deepEqual(sync.toMarkdownIfHtml.mock.calls.at(-1).arguments, [html]);
    assert.deepEqual(
      sync.updateCharacter.mock.calls.map(({ arguments: args }) =>
        args.slice(0, 3)
      ),
      [
        [
          'key',
          'char/1',
          { backstory: expected, [Utils.MARKDOWN_PAYLOAD]: true },
        ],
      ]
    );
  });
}

test('replaces the timer for the same character and keeps other characters pending', async (t) => {
  const sync = setup(t);
  const first = actor('first', 'original');
  const second = actor('second', 'other');
  await sync.handleUpdate(first, { [path]: 'original' });
  const firstTimer = sync.timers.keys().next().value;
  await sync.handleUpdate(second, { [path]: 'other' });
  first.system.details.backstory = 'second edit';
  await sync.handleUpdate(first, { [path]: 'second edit' });
  first.system.details.backstory = 'latest at send time';
  sync.state.apiKey = 'new key';

  assert.equal(sync.timers.size, 2);
  assert.equal(sync.timers.has(firstTimer), false);
  await sync.flush();

  assert.deepEqual(
    sync.updateCharacter.mock.calls.map(({ arguments: [key, id, payload] }) => [
      key,
      id,
      payload.backstory,
    ]),
    [
      ['new key', 'second', 'other'],
      ['new key', 'first', 'latest at send time'],
    ]
  );
});

test('waits for an in-flight PATCH before sending the latest edit', async (t) => {
  const firstPatch = deferred();
  const updateCharacter = t.mock.fn(() => firstPatch.promise);
  const sync = setup(t, { archivistApi: { updateCharacter } });
  const doc = actor('character-1', '<p>First edit</p>');
  await sync.handleUpdate(doc, { [path]: doc.system.details.backstory });
  const firstRun = sync.fireNext();
  await setImmediate();
  assert.equal(updateCharacter.mock.callCount(), 1);

  doc.system.details.backstory = '<p>Second edit</p>';
  await sync.handleUpdate(doc, { [path]: doc.system.details.backstory });
  const secondRun = sync.fireNext();
  await setImmediate();
  assert.equal(updateCharacter.mock.callCount(), 1);

  doc.system.details.backstory = '<p>Latest backstory</p>';
  sync.state.apiKey = 'new key';
  firstPatch.resolve({ success: true });
  await Promise.all([firstRun, secondRun]);
  assert.deepEqual(
    updateCharacter.mock.calls.map(({ arguments: [key, , payload] }) => [
      key,
      payload.backstory,
    ]),
    [
      ['key', 'First edit'],
      ['new key', 'Latest backstory'],
    ]
  );
});

test('a projection during an in-flight PATCH converges to the live projected text', async (t) => {
  const firstPatch = deferred();
  let remoteBackstory;
  const updateCharacter = t.mock.fn(async (_key, _id, { backstory }) => {
    await firstPatch.promise;
    remoteBackstory = backstory;
    return { success: true };
  });
  const doc = actor('character-1', '<p>Local edit</p>');
  let liveDoc = doc;
  const sync = setup(t, {
    archivistApi: { updateCharacter },
    resolveDoc: () => liveDoc,
  });
  await sync.handleUpdate(doc, { [path]: doc.system.details.backstory });
  const firstRun = sync.fireNext();
  await setImmediate();
  assert.equal(updateCharacter.mock.callCount(), 1);

  doc.system.details.backstory = '<p>Pending edit</p>';
  await sync.handleUpdate(doc, { [path]: doc.system.details.backstory });
  const queuedRun = sync.fireNext();
  liveDoc = actor(
    'character-1',
    mergeBackstory('<p>Local edit</p>', '<p>Projected backstory</p>')
  );
  await sync.handleUpdate(liveDoc, {
    [path]: liveDoc.system.details.backstory,
    [`flags.${moduleId}.op`]: 'projection',
  });
  remoteBackstory = 'Projected backstory';
  firstPatch.resolve();
  await Promise.all([firstRun, queuedRun]);

  assert.deepEqual(
    updateCharacter.mock.calls.map(({ arguments: args }) => args[2].backstory),
    ['Local edit', 'Projected backstory']
  );
  assert.equal(remoteBackstory, 'Projected backstory');
  assert.equal(sync.timers.size, 0);
});

test('a rejected PATCH does not send an older projection over newer Archivist text', async (t) => {
  const patch = deferred();
  const updateCharacter = t.mock.fn(() => patch.promise);
  const warn = t.mock.method(console, 'warn', () => {});
  const sync = setup(t, { archivistApi: { updateCharacter } });
  const doc = actor('character-1', 'Local edit');
  await sync.handleUpdate(doc, { [path]: 'Local edit' });
  const run = sync.fireNext();
  await setImmediate();

  await sync.handleUpdate(
    doc,
    { [`flags.${moduleId}.op`]: 'projection' },
    { [moduleId]: { projectedBackstory: 'Revision B' } }
  );
  // Revision C is saved in Archivist before the old PATCH is rejected.
  patch.resolve({ success: false, message: 'rejected' });
  await run;

  assert.deepEqual(
    updateCharacter.mock.calls.map(({ arguments: args }) => args[2].backstory),
    ['Local edit']
  );
  assert.equal(warn.mock.callCount(), 1);
});

/**
 * Connect the real API client to a fake Archivist that holds `Original`. It
 * answers each PATCH with the next status, or a promise of one, and stores the
 * backstory only when that status is 200.
 */
function fakeArchivist(t, statuses) {
  const remote = { backstory: 'Original', received: [] };
  t.mock.method(globalThis, 'fetch', async (_url, { method, body }) => {
    if (method === 'GET') return Response.json({ backstory: remote.backstory });
    const { backstory } = JSON.parse(body);
    remote.received.push(backstory);
    const status = await statuses.shift();
    if (status === 200) remote.backstory = backstory;
    return Response.json({}, { status });
  });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  return remote;
}

/** Edit an Actor that has the same backstory as `fakeArchivist`. */
async function editOriginal(sync, text) {
  const doc = actor('character-1', 'Original');
  sync.track(doc);
  doc.system.details.backstory = text;
  await sync.handleUpdate(doc, { [path]: text });
  return doc;
}

const project = (sync, doc, projectedBackstory) =>
  sync.handleUpdate(
    doc,
    { [`flags.${moduleId}.op`]: 'projection' },
    { [moduleId]: { projectedBackstory } }
  );

test('a rate-limited PATCH is retried while nothing supersedes it', async (t) => {
  const remote = fakeArchivist(t, [429, 200]);
  const sync = setup(t, { archivistApi: new ArchivistApiService() });
  await editOriginal(sync, 'Local edit');
  const run = sync.fireNext();
  await setImmediate();
  assert.deepEqual(remote.received, ['Local edit']);
  t.mock.timers.tick(60_000);
  await run;
  assert.deepEqual(remote.received, ['Local edit', 'Local edit']);
  assert.equal(remote.backstory, 'Local edit');
});

test('a rate-limited PATCH is not retried after another GM takes over', async (t) => {
  const remote = fakeArchivist(t, [429, 200]);
  const sync = setup(t, { archivistApi: new ArchivistApiService() });
  await editOriginal(sync, 'Stale edit');
  const run = sync.fireNext();
  await setImmediate();

  sync.state.activeWriter = false;
  remote.backstory = 'Newer lore';
  t.mock.timers.tick(60_000);
  await run;
  assert.deepEqual(remote.received, ['Stale edit']);
  assert.equal(remote.backstory, 'Newer lore');
});

for (const [name, supersede] of [
  [
    'another GM takes over and projects newer lore',
    async (sync, doc) => {
      sync.state.activeWriter = false;
      await project(sync, doc, 'Newer lore');
    },
  ],
  [
    'this GM projects newer lore',
    (sync, doc) => project(sync, doc, 'Newer lore'),
  ],
  [
    'another GM takes over and edits, even if this GM then becomes active again',
    async (sync, doc) => {
      sync.state.activeWriter = false;
      doc.system.details.backstory = 'Newer lore';
      await sync.handleUpdate(doc, { [path]: 'Newer lore' });
      sync.state.activeWriter = true;
    },
  ],
]) {
  test(`a rate-limited PATCH stops waiting and is not retried when ${name}`, async (t) => {
    const remote = fakeArchivist(t, [429, 200]);
    const sync = setup(t, { archivistApi: new ArchivistApiService() });
    const doc = await editOriginal(sync, 'Stale edit');
    let finished = false;
    sync.fireNext().then(() => {
      finished = true;
    });
    await setImmediate();
    assert.equal(finished, false);

    remote.backstory = 'Newer lore';
    await supersede(sync, doc);
    await setImmediate();
    // The mocked clock has not moved, so the backoff itself was cut short.
    assert.equal(finished, true);
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.deepEqual(remote.received, ['Stale edit']);
    assert.equal(remote.backstory, 'Newer lore');
  });
}

test('a projection that interrupts a rate-limited repair is restored instead', async (t) => {
  const firstStatus = deferred();
  const remote = fakeArchivist(t, [firstStatus.promise, 429, 200]);
  const sync = setup(t, { archivistApi: new ArchivistApiService() });
  const doc = await editOriginal(sync, 'Local edit');
  sync.fireNext();
  await setImmediate();
  await project(sync, doc, 'Revision B');
  firstStatus.resolve(200);
  await setImmediate();
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.deepEqual(remote.received, ['Local edit', 'Revision B']);

  await project(sync, doc, 'Revision C');
  await setImmediate();
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(remote.backstory, 'Revision C');
});

for (const [name, invalidate] of [
  [
    'realtime sync is disabled',
    (sync) => {
      sync.state.enabled = false;
    },
  ],
  [
    'realtime sync is suppressed',
    (sync) => {
      sync.state.suppressed = true;
    },
  ],
  [
    'the API key is cleared',
    (sync) => {
      sync.state.apiKey = '';
    },
  ],
  [
    'the actor is unlinked',
    (_sync, doc) => {
      doc.archivistId = null;
    },
  ],
  [
    'the actor is relinked',
    (_sync, doc) => {
      doc.archivistId = 'different';
    },
  ],
]) {
  test(`drops a queued push if ${name} before the timer fires`, async (t) => {
    const sync = setup(t);
    const doc = actor();
    await sync.handleUpdate(doc, { [path]: '' });
    assert.equal(sync.timers.size, 1);
    invalidate(sync, doc);
    await sync.flush();
    assert.equal(sync.updateCharacter.mock.callCount(), 0);
  });
}

for (const [name, marker] of [
  ['nested', { flags: { [moduleId]: { op: 'projection' } } }],
  ['flat', { [`flags.${moduleId}.op`]: 'projection' }],
]) {
  test(`a ${name} projection marker cancels the queued push for its character`, async (t) => {
    const sync = setup(t);
    const doc = actor();
    const other = actor('other', 'other edit');
    await sync.handleUpdate(doc, { [path]: 'local edit' });
    await sync.handleUpdate(other, { [path]: 'other edit' });
    assert.equal(sync.timers.size, 2);

    sync.state.suppressed = true;
    await sync.handleUpdate(doc, { [path]: 'projected', ...marker });
    sync.state.suppressed = false;
    await sync.flush();

    assert.deepEqual(
      sync.updateCharacter.mock.calls.map(({ arguments: args }) => args[1]),
      ['other']
    );
  });
}

test('ignores unrelated updates, unlinked and token-local Actors, and inactive realtime sync', async (t) => {
  const sync = setup(t);
  const doc = actor();
  await sync.handleUpdate(doc, { name: 'New name', 'system.details.hp': 7 });
  await sync.handleUpdate(actor(null), { [path]: '' });
  await sync.handleUpdate({ ...doc, isToken: true }, { [path]: '' });
  sync.state.enabled = false;
  await sync.handleUpdate(doc, { [path]: '' });
  sync.state.enabled = true;
  sync.state.suppressed = true;
  await sync.handleUpdate(doc, { [path]: '' });
  sync.state.suppressed = false;

  assert.equal(sync.timers.size, 0);
  await sync.flush();
  assert.equal(sync.updateCharacter.mock.callCount(), 0);
});

test('ignores compendium edits and projection markers for a pending world Actor', async (t) => {
  const sync = setup(t);
  const doc = actor('character-1', '<p>World edit</p>');
  const compendium = {
    ...actor('character-1', '<p>Compendium edit</p>'),
    pack: 'world.npcs',
  };
  await sync.handleUpdate(compendium, {
    [path]: compendium.system.details.backstory,
  });
  assert.equal(sync.timers.size, 0);

  await sync.handleUpdate(doc, { [path]: doc.system.details.backstory });
  const worldTimer = sync.timers.keys().next().value;
  await sync.handleUpdate(compendium, {
    [path]: compendium.system.details.backstory,
    [`flags.${moduleId}.op`]: 'projection',
  });
  assert.equal(sync.timers.has(worldTimer), true);
  await sync.flush();
  assert.deepEqual(
    sync.updateCharacter.mock.calls.map(
      ({ arguments: args }) => args[2].backstory
    ),
    ['World edit']
  );
});

test('schedules nothing without an API key but still cancels projections', async (t) => {
  const sync = setup(t);
  const doc = actor();
  await sync.handleUpdate(doc, { [path]: 'world edit' });
  assert.equal(sync.timers.size, 1);
  sync.state.apiKey = '';

  const timer = sync.timers.keys().next().value;
  doc.system.details.backstory = 'another edit';
  await sync.handleUpdate(doc, { [path]: 'another edit' });
  assert.deepEqual([...sync.timers.keys()], [timer]);
  await sync.handleUpdate(doc, { [`flags.${moduleId}.op`]: 'projection' });
  assert.equal(sync.timers.size, 0);
});

test('the default resolver reads the current world Actor and drops deleted Actors', async (t) => {
  const doc = {
    ...actor(),
    id: 'actor-1',
    documentName: 'Actor',
    type: 'character',
    system: { details: { biography: { backstory: 'Road guide' } } },
  };
  const actors = new Map([[doc.id, doc]]);
  const getProperty = (object, path) =>
    path.split('.').reduce((value, key) => value?.[key], object);
  Object.assign(globalThis, {
    game: { actors, system: { id: 'pf2e' } },
    foundry: {
      utils: {
        getProperty,
        hasProperty: (obj, path) => getProperty(obj, path) !== undefined,
      },
    },
  });
  t.after(() => {
    delete globalThis.game;
    delete globalThis.foundry;
  });
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});

  const sync = setup(t, { Utils });
  const changes = {
    system: { details: { biography: { backstory: 'Road guide' } } },
  };
  await sync.handleUpdate(doc, changes);
  await sync.flush();
  assert.equal(
    sync.updateCharacter.mock.calls[0].arguments[2].backstory,
    'Road guide'
  );
  await sync.handleUpdate({ ...doc, system: {} }, { 'system.hp': 5 });
  assert.equal(sync.timers.size, 0);
  assert.equal(log.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 0);

  doc.system.details.biography.backstory = 'Retired guide';
  await sync.handleUpdate(doc, changes);
  assert.equal(sync.timers.size, 1);
  actors.delete(doc.id);
  await sync.flush();
  assert.equal(sync.updateCharacter.mock.callCount(), 1);
});

/** Turn HTML into text the way a browser would for the tags these tests use. */
function stubDocument(t) {
  globalThis.document = {
    createElement: () => ({
      querySelectorAll: () => [],
      set innerHTML(html) {
        this.textContent = html.replace(/<[^>]*>/g, '');
      },
    }),
  };
  t.after(() => delete globalThis.document);
}

function setValue(object, path, value) {
  const keys = path.split('.');
  const leaf = keys.pop();
  keys.reduce((node, key) => (node[key] ??= {}), object)[leaf] = value;
}

function setupPf2e(t, systemId, type, details, overrides = {}) {
  const doc = {
    ...actor(),
    id: 'actor-1',
    documentName: 'Actor',
    type,
    system: { details },
  };
  const getProperty = (object, path) =>
    path.split('.').reduce((value, key) => value?.[key], object);
  Object.assign(globalThis, {
    game: { actors: new Map([[doc.id, doc]]), system: { id: systemId } },
    foundry: {
      utils: {
        getProperty,
        hasProperty: (obj, path) => getProperty(obj, path) !== undefined,
      },
    },
  });
  t.after(() => {
    delete globalThis.game;
    delete globalThis.foundry;
  });
  stubDocument(t);
  t.mock.method(console, 'log', () => {});
  const sync = setup(t, { Utils, ...overrides });
  doc.update = async (update, options) => {
    for (const [path, value] of Object.entries(update))
      setValue(doc, path, value);
    await sync.handleUpdate(doc, update, options);
  };
  return {
    details,
    sync: { ...sync, doc },
    /** Every payload sent so far. */
    sent: () =>
      sync.updateCharacter.mock.calls.map(({ arguments: args }) => ({
        ...Object.fromEntries(Object.entries(args[2])),
      })),
    /** Write fields under `system.details`, then send what is pending. */
    async edit(changes) {
      await doc.update(
        Object.fromEntries(
          Object.entries(changes).map(([key, value]) => [
            `system.details.${key}`,
            value,
          ])
        )
      );
      await sync.flush();
    },
  };
}

for (const systemId of ['pf2e', 'sf2e']) {
  test(`${systemId}: no Actor edit ever sends a description`, async (t) => {
    const block = mergeArchivistSection('Notes', '<p>AI lore</p>');
    for (const [type, details, edits] of [
      [
        'character',
        { biography: { appearance: 'Tall.', backstory: 'Old.' } },
        [
          { 'biography.appearance': 'Short.' },
          { 'biography.appearance': '' },
          { 'biography.beliefs': 'Be kind.' },
          { 'biography.backstory': 'New.' },
        ],
      ],
      [
        'npc',
        { blurb: 'Captain', publicNotes: 'Ferry.', privateNotes: block },
        [
          { blurb: 'Retired captain' },
          { publicNotes: '' },
          { privateNotes: block.replace('AI lore', 'My lore') },
        ],
      ],
      ['party', { description: block }, [{ description: '' }]],
    ]) {
      const { edit, sent, sync } = setupPf2e(t, systemId, type, details);
      sync.track(sync.doc);
      for (const changes of edits) await edit(changes);
      assert.deepEqual(
        sent(),
        type === 'character' ? [{ backstory: 'New.' }] : [],
        type
      );
    }
  });

  test(`${systemId}: a visible PC backstory syncs to the Archivist backstory`, async (t) => {
    const biography = {
      appearance: 'Green cloak.',
      backstory: 'Raised in Otari.',
      visibility: { backstory: false },
    };
    const { edit, sent } = setupPf2e(t, systemId, 'character', { biography });
    await edit({ 'biography.backstory': 'Raised by wolves.' });
    // Showing it is not an edit.
    await edit({ 'biography.visibility.backstory': true });
    assert.deepEqual(sent(), []);

    await edit({ 'biography.backstory': 'Raised by bears.' });
    assert.deepEqual(sent(), [{ backstory: 'Raised by bears.' }]);

    // Once projected, only the block is the Archivist backstory.
    const block = mergeBackstory('Mine.', 'Lore');
    await edit({ 'biography.backstory': block });
    await edit({ 'biography.backstory': block.replace('Mine', 'Ours') });
    assert.deepEqual(sent().slice(1), [{ backstory: 'Lore' }]);

    await edit({ 'biography.backstory': '' });
    assert.deepEqual(sent().slice(2), [{ backstory: '' }]);
  });

  test(`${systemId}: a description that a beta put in the backstory is not sent as one`, async (t) => {
    const old = mergeArchivistSection('Mine.', 'AI lore');
    const { edit, sent, sync } = setupPf2e(t, systemId, 'character', {
      biography: { appearance: 'Tall.', backstory: old },
    });
    sync.track(sync.doc);
    await edit({ 'biography.backstory': old.replace('AI', 'My') });
    assert.deepEqual(sent(), []);
    await edit({ 'biography.backstory': old.replace('Mine', 'Ours') });
    assert.deepEqual(sent(), [{ backstory: 'Ours.' }]);
    // Deleting the old description leaves the same backstory.
    await edit({ 'biography.backstory': 'Ours.' });
    assert.equal(sent().length, 1);
  });

  test(`${systemId}: projecting a description keeps a pending backstory edit`, async (t) => {
    const { sent, sync } = setupPf2e(t, systemId, 'character', {
      biography: { appearance: 'Tall.', backstory: 'Old.' },
    });
    await sync.doc.update({ 'system.details.biography.backstory': 'New.' });
    await projectCharacter(sync.doc, { description: 'AI lore' });
    await sync.flush();
    assert.deepEqual(sent(), [{ backstory: 'New.' }]);

    await sync.doc.update({ 'system.details.biography.backstory': 'Newer.' });
    await projectCharacter(sync.doc, { backstory: 'Archivist lore' });
    await sync.flush();
    assert.equal(sent().length, 1);
  });

  test(`${systemId}: a projection during an in-flight PATCH restores the newer backstory`, async (t) => {
    const patch = deferred();
    let remote;
    const updateCharacter = t.mock.fn(async (_key, _id, { backstory }) => {
      if (updateCharacter.mock.callCount() === 0) await patch.promise;
      remote = backstory;
      return { success: true };
    });
    const { sync } = setupPf2e(
      t,
      systemId,
      'character',
      { biography: { appearance: '', backstory: '' } },
      { archivistApi: { updateCharacter } }
    );
    await sync.doc.update({ 'system.details.biography.backstory': 'Older.' });
    const run = sync.fireNext();
    await setImmediate();
    remote = '**Newer** lore';
    // Bulk sync projects while realtime sync is suppressed.
    sync.state.suppressed = true;
    await projectCharacter(sync.doc, { backstory: remote });
    patch.resolve();
    await run;
    assert.equal(remote, '**Newer** lore');
    assert.equal(updateCharacter.mock.callCount(), 2);
  });
}

test('hiding the backstory before a push sends nothing', async (t) => {
  const biography = { appearance: '', backstory: '', visibility: {} };
  const { edit, sent, sync } = setupPf2e(t, 'pf2e', 'character', {
    biography,
  });
  await sync.doc.update({ 'system.details.biography.backstory': 'Lore' });
  assert.equal(sync.timers.size, 1);
  biography.visibility.backstory = false;
  await sync.flush();
  // A block from Archivist is as hidden as the rest of the section.
  await edit({ 'biography.backstory': mergeBackstory('Mine.', 'Newer') });
  assert.deepEqual(sent(), []);
});

/** Edit an Actor while Archivist holds `remote`, and return what was sent. */
function setupFiller(t, systemId, type, details, remote) {
  const archivist = { description: remote };
  const { sync } = setupPf2e(t, systemId, type, details);
  const sent = [];
  const deps = {
    settingsManager: {
      isRealtimeSyncEnabled: () => sync.state.enabled,
      isRealtimeSyncSuppressed: () => sync.state.suppressed,
      getApiKey: () => sync.state.apiKey,
    },
    archivistApi: {
      getCharacter: t.mock.fn(async () => ({
        success: true,
        data: { ...archivist },
      })),
      updateCharacter: async (_key, _id, payload, { shouldSend }) => {
        if (!(await shouldSend())) return { success: false, cancelled: true };
        sent.push({ ...payload });
        archivist.description = payload.description;
        return { success: true };
      },
    },
    Utils,
    ui: { notifications: { warn: sync.notify, error: sync.notify } },
    isActiveWriter: () => sync.state.activeWriter,
    setTimeout: (callback) => {
      const timer = Symbol();
      sync.timers.set(timer, { callback });
      return timer;
    },
    clearTimeout: (timer) => sync.timers.delete(timer),
  };
  const filler = createEmptyDescriptionFiller(deps);
  const { doc } = sync;
  return {
    doc,
    sync,
    checks: () => deps.archivistApi.getCharacter.mock.callCount(),
    async edit(changes, { flush = true } = {}) {
      for (const [key, value] of Object.entries(changes))
        setValue(doc, key, value);
      filler.handleUpdate(doc, changes);
      if (flush) await sync.flush();
      return sent.map((payload) => Object.fromEntries(Object.entries(payload)));
    },
  };
}

for (const [systemId, type, details, path, expected] of [
  [
    'pf2e',
    'character',
    { biography: { appearance: '', backstory: 'Mine.' } },
    'system.details.biography.appearance',
    '## Appearance\n\nTall.',
  ],
  [
    'sf2e',
    'npc',
    { blurb: 'Captain.', publicNotes: '', privateNotes: 'Smuggler.' },
    'system.details.publicNotes',
    'Captain.\n\nTall.',
  ],
  [
    'dnd5e',
    'character',
    { biography: { value: '' } },
    'system.details.biography.value',
    'Tall.',
  ],
]) {
  test(`${systemId} ${type}: an edit fills an empty Archivist description`, async (t) => {
    const { edit, sync } = setupFiller(t, systemId, type, details, '');
    // Only description fields count.
    assert.deepEqual(await edit({ 'system.hp': 5 }), []);
    assert.equal(sync.timers.size, 0);
    assert.deepEqual(await edit({ [path]: 'Tall.' }), [
      { description: expected },
    ]);
    // Archivist has a description now, and its AI may be working on it.
    assert.equal((await edit({ [path]: 'Short.' })).length, 1);
    assert.equal(sync.notify.mock.callCount(), 0);
  });

  test(`${systemId} ${type}: an edit leaves an existing Archivist description alone`, async (t) => {
    const { edit, sync } = setupFiller(t, systemId, type, details, 'AI lore');
    assert.deepEqual(await edit({ [path]: 'Tall.' }), []);
    assert.equal(sync.notify.mock.callCount(), 0);
  });
}

test('an Actor edit does not check Archivist when it may not send', async (t) => {
  const path = 'system.details.biography.value';
  const details = { biography: { value: '' } };
  const filler = setupFiller(t, 'dnd5e', 'character', details, '');
  const { edit, doc, sync } = filler;
  await edit({ [path]: '' });
  await edit({ [path]: 'Projected', [`flags.${moduleId}.op`]: 'projection' });
  for (const [key, off] of [
    ['enabled', false],
    ['suppressed', true],
    ['apiKey', ''],
    ['activeWriter', false],
  ]) {
    const on = sync.state[key];
    sync.state[key] = off;
    await edit({ [path]: 'Tall.' });
    // The state can also change during the pause.
    sync.state[key] = on;
    await edit({ [path]: 'Tall.' }, { flush: false });
    assert.equal(sync.timers.size, 1);
    sync.state[key] = off;
    await sync.flush();
    sync.state[key] = on;
  }
  await edit({ [path]: 'Tall.' }, { flush: false });
  doc.archivistId = null;
  await sync.flush();
  doc.archivistId = 'character-1';
  doc.isToken = true;
  assert.deepEqual(await edit({ [path]: 'Tall.' }), []);
  assert.equal(filler.checks(), 0);
});

test('systems without a backstory field send no backstory for an Actor edit', async (t) => {
  const { edit, sent, sync } = setupPf2e(t, 'dnd5e', 'character', {
    biography: { value: 'Old bio.' },
  });
  sync.track(sync.doc);
  await edit({ 'biography.value': 'New bio.' });
  assert.deepEqual(sent(), []);
});

test('live sync leaves out unrevealed secrets and keeps public and revealed text', async (t) => {
  stubDocument(t);
  const sync = setup(t, {
    Utils: {
      ...sharedUtils,
      toMarkdownIfHtml: Utils.toMarkdownIfHtml.bind(Utils),
      readActorBackstory: (doc) =>
        Utils.toMarkdownIfHtml(
          Utils.stripUnrevealedSecrets(doc.system.details.backstory)
        ),
    },
  });
  const content =
    '<p>Public.</p><section class="secret">Hidden.</section><section class="secret gm\u00a0revealed">Also hidden.</section><section class="secret revealed">Revealed.</section>';
  const sent = [];
  for (const backstory of [
    content,
    mergeBackstory('<p>Local</p>', `${content}<p>Projected.</p>`),
    // The GM hid the Archivist block itself inside a secret.
    `<p>Local</p><section class="secret">${mergeBackstory('', 'Lore')}</section>`,
  ]) {
    const doc = actor('character-1', backstory);
    await sync.handleUpdate(doc, { [path]: backstory });
    await sync.flush();
    sent.push(
      sync.updateCharacter.mock.calls
        .slice(sent.length)
        .map(({ arguments: args }) => args[2].backstory.replace(/\s+/g, ' '))[0]
    );
  }
  assert.deepEqual(sent, [
    'Public. Revealed.',
    'Public. Revealed. Projected.',
    undefined,
  ]);
});

test('only edits inside the Archivist block of the backstory are pushed', async (t) => {
  const sync = setup(t);
  const doc = actor('character-1', mergeBackstory('Local notes', 'Lore'));
  const edit = async (from, to) => {
    const next = doc.system.details.backstory.replace(from, to);
    doc.system.details.backstory = next;
    await sync.handleUpdate(doc, { [path]: next });
    await sync.flush();
    return sync.updateCharacter.mock.calls.map(
      ({ arguments: args }) => args[2].backstory
    );
  };
  // Tracked when the listeners install; nothing was projected this session.
  await sync.track(doc);
  assert.deepEqual(await edit('Local notes', 'New local notes'), []);
  assert.deepEqual(await edit('Lore', 'Edited lore'), ['Edited lore']);
  assert.deepEqual(await edit('New local', 'Newer local'), ['Edited lore']);

  // A projection becomes the new baseline, even while sync is suppressed.
  sync.state.suppressed = true;
  doc.system.details.backstory = mergeBackstory(
    doc.system.details.backstory,
    'Projected'
  );
  await sync.handleUpdate(doc, { [`flags.${moduleId}.op`]: 'projection' });
  sync.state.suppressed = false;
  assert.deepEqual(await edit('Newer local', 'Local'), ['Edited lore']);
});

test('editing local notes keeps a pending block edit scheduled', async (t) => {
  const sync = setup(t);
  const doc = actor('character-1', mergeBackstory('Notes', 'Lore'));
  await sync.track(doc);
  for (const [from, to] of [
    ['Lore', 'Edited lore'],
    ['Notes', 'New notes'],
  ]) {
    doc.system.details.backstory = doc.system.details.backstory.replace(
      from,
      to
    );
    await sync.handleUpdate(doc, { [path]: doc.system.details.backstory });
  }
  await sync.flush();
  assert.deepEqual(
    sync.updateCharacter.mock.calls.map(
      ({ arguments: args }) => args[2].backstory
    ),
    ['Edited lore']
  );
});

test('of two connected GMs, only the active one sends an edit', async (t) => {
  const users = { activeGM: { id: 'gm-1' } };
  t.after(() => delete globalThis.game);
  const doc = actor('character-1', 'Edited');
  const sent = {};
  for (const [id, isGM, activeId] of [
    ['gm-1', true, 'gm-1'],
    ['gm-2', true, 'gm-1'],
    ['player', false, 'gm-1'],
    ['gm-3', true, undefined],
    [undefined, true, undefined],
  ]) {
    users.activeGM = activeId ? { id: activeId } : null;
    globalThis.game = { user: { id, isGM }, users };
    const sync = setup(t, { isActiveWriter: undefined });
    await sync.handleUpdate(doc, { [path]: 'Edited' });
    await sync.flush();
    sent[id] = sync.updateCharacter.mock.callCount();
  }
  assert.deepEqual(sent, {
    'gm-1': 1,
    'gm-2': 0,
    player: 0,
    'gm-3': 0,
    undefined: 0,
  });
});

test('a GM that stops being the active writer drops its pending edit', async (t) => {
  const sync = setup(t);
  await sync.handleUpdate(actor(), { [path]: '' });
  assert.equal(sync.timers.size, 1);
  sync.state.activeWriter = false;
  await sync.flush();
  assert.equal(sync.updateCharacter.mock.callCount(), 0);
});

test('a GM that stops being the active writer during a PATCH drops the queued edit', async (t) => {
  const patch = deferred();
  const updateCharacter = t.mock.fn(() => patch.promise);
  const sync = setup(t, { archivistApi: { updateCharacter } });
  const doc = actor('character-1', 'Second');
  await sync.handleUpdate(doc, { [path]: 'Second' });
  const first = sync.fireNext();
  await setImmediate();
  doc.system.details.backstory = 'Third';
  await sync.handleUpdate(doc, { [path]: 'Third' });
  const queued = sync.fireNext();
  sync.state.activeWriter = false;
  patch.resolve({ success: true });
  await Promise.all([first, queued]);
  assert.equal(updateCharacter.mock.callCount(), 1);
});

test('a GM that becomes the active writer does not resend what another GM handled', async (t) => {
  const sync = setup(t);
  sync.state.activeWriter = false;
  const doc = actor('character-1', mergeBackstory('Notes', 'Lore'));
  await sync.handleUpdate(doc, { [path]: doc.system.details.backstory });
  sync.state.activeWriter = true;
  doc.system.details.backstory = mergeBackstory('Edited', 'Lore');
  await sync.handleUpdate(doc, { [path]: doc.system.details.backstory });
  assert.equal(sync.timers.size, 0);
});

test('a backstory over the schema limit is reported as a backstory', async (t) => {
  t.mock.method(console, 'error', () => {});
  const detail = [
    {
      type: 'string_too_long',
      loc: ['body', 'backstory'],
      msg: 'String should have at most 20000 characters',
      input: 'A long description of the exceeds maximum kind',
    },
  ];
  t.mock.method(globalThis, 'fetch', async (_url, { method }) =>
    method === 'GET'
      ? Response.json({ backstory: '' })
      : Response.json({ detail }, { status: 422 })
  );
  const { sync } = setupPf2e(
    t,
    'pf2e',
    'character',
    { biography: { appearance: '', backstory: '' } },
    { archivistApi: new ArchivistApiService() }
  );
  await sync.doc.update({ 'system.details.biography.backstory': 'Long.' });
  await sync.flush();
  assert.equal(sync.notify.mock.callCount(), 1);
  assert.match(
    sync.notify.mock.calls[0].arguments[0],
    /Elowen: Backstory exceeds the maximum length of 20,000 characters/
  );
});

test('HTML extraction round-trips with merge and preserves surrounding notes', () => {
  const original = '<p>Local notes</p>';
  const after = '<p>More local notes</p>';
  const content =
    '<section class="secret">Secret text</section><p>After secret</p>';
  const edited = content.replace('Secret text', () => 'Edited $& secret');
  const projected = mergeArchivistSection(original, content) + after;
  const merged = mergeArchivistSection(projected, edited);

  assert.equal(extractArchivistSection(original), original);
  assert.equal(extractArchivistSection(projected), content);
  assert.equal(extractArchivistSection(merged), edited);
  assert.equal(merged, mergeArchivistSection(original, edited) + after);
});

test('plain-text extraction round-trips with merge and preserves surrounding notes', () => {
  const original = 'Local notes';
  const content = 'Archivist description';
  const edited = 'Edited $& description';
  const projected = mergeArchivistPlainSection(original, content);
  const merged = mergeArchivistPlainSection(projected, edited);

  assert.equal(extractArchivistSection(original, false), original);
  assert.equal(extractArchivistSection(projected, false), content);
  assert.equal(extractArchivistSection(merged, false), edited);
  assert.equal(merged, mergeArchivistPlainSection(original, edited));
});

for (const { name, html, merge } of [
  { name: 'HTML', html: true, merge: mergeArchivistSection },
  { name: 'plain-text', html: false, merge: mergeArchivistPlainSection },
]) {
  test(`${name} block removal undoes a merge and preserves surrounding notes`, () => {
    const notes = '  Local\nnotes ';
    assert.equal(removeArchivistSection(merge(notes, 'Lore'), html), notes);
    assert.equal(
      removeArchivistSection(`${merge(notes, 'Lore')} After`, html),
      `${notes} After`
    );
    assert.equal(
      removeArchivistSection(
        merge(notes, 'Lore').replaceAll('\n', '\r\n'),
        html
      ),
      notes.replaceAll('\n', '\r\n')
    );
    assert.equal(removeArchivistSection(merge('', 'Lore'), html), '');
    assert.equal(removeArchivistSection(notes, html), notes);
  });
}
