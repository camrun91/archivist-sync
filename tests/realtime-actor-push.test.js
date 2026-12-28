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
  createActorDescriptionPusher,
  DEFAULT_ACTOR_PUSH_DEBOUNCE_MS,
  hasChangedPath,
  hasProjectionOpMarker,
} from '../scripts/modules/realtime-actor-push.js';
import { Utils } from '../scripts/modules/utils.js';
import { ArchivistApiService } from '../scripts/services/archivist-api.js';

globalThis.Hooks = { on() {} };
const { migrateLegacyDescriptions, projectCharacter, projectDescription } =
  await import('../scripts/modules/projection/slot-resolver.js');

const moduleId = 'archivist-sync';
const path = 'system.details.description';
const field = { kind: 'field', path, html: true };

const sharedUtils = {
  markMarkdownPayload: Utils.markMarkdownPayload.bind(Utils),
  getComposedDescriptionPaths: () => null,
  getActorBackstoryPath: () => null,
  getLegacyDescriptionPath: () => null,
  isRestrictedDescriptionPath: Utils.isRestrictedDescriptionPath,
  stripUnrevealedSecrets: Utils.stripUnrevealedSecrets.bind(Utils),
};

function actor(archivistId = 'character-1', description = '') {
  return {
    archivistId,
    name: 'Elowen',
    system: { details: { description } },
    getFlag(scope, key) {
      assert.equal(scope, moduleId);
      assert.equal(key, 'archivistId');
      return this.archivistId;
    },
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
  const pusher = createActorDescriptionPusher({
    settingsManager: {
      isRealtimeSyncEnabled: () => state.enabled,
      isRealtimeSyncSuppressed: () => state.suppressed,
      getApiKey: () => state.apiKey,
    },
    archivistApi: { updateCharacter },
    Utils: { ...sharedUtils, toMarkdownIfHtml },
    isActiveWriter: () => state.activeWriter,
    ui: { notifications: { error: notify } },
    pickDescriptionSlot: async () => field,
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
    hasChangedPath({ system: { details: { description: '' } } }, path),
    true
  );
  assert.equal(hasChangedPath({ [path]: '' }, path), true);
  assert.equal(
    hasChangedPath({ system: { 'details.description': '' } }, path),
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
    input: '<p>New description</p>',
    html: '<p>New description</p>',
    expected: 'New description',
  },
  {
    name: 'wrapped HTML',
    input:
      '<p>Local notes</p><section class="projected" data-archivist="true"><p>Edited</p></section><p>More local notes</p>',
    html: '<p>Edited</p>',
    expected: 'Edited',
  },
  { name: 'a cleared HTML description', input: '', html: '', expected: '' },
]) {
  test(`pushes ${name} in a description-only Markdown payload`, async (t) => {
    const sync = setup(t);
    const doc = actor('char/1', input);
    await sync.handleUpdate(doc, { [path]: input });
    assert.equal(sync.updateCharacter.mock.callCount(), 0);
    assert.equal(
      sync.timers.values().next().value.delay,
      DEFAULT_ACTOR_PUSH_DEBOUNCE_MS
    );

    await sync.flush();

    assert.deepEqual(sync.toMarkdownIfHtml.mock.calls[0].arguments, [html]);
    assert.deepEqual(
      sync.updateCharacter.mock.calls.map(({ arguments: args }) =>
        args.slice(0, 3)
      ),
      [
        [
          'key',
          'char/1',
          { description: expected, [Utils.MARKDOWN_PAYLOAD]: true },
        ],
      ]
    );
  });
}

for (const { name, input, expected } of [
  {
    name: 'unwrapped plain text',
    input: '  New notes  ',
    expected: 'New notes',
  },
  {
    name: 'wrapped plain text',
    input:
      'Local notes\n[Archivist]\r\nEdited\r\n[/Archivist]\nMore local notes',
    expected: 'Edited',
  },
]) {
  test(`pushes ${name} as a character PATCH`, async (t) => {
    const api = new ArchivistApiService();
    const request = t.mock.method(api, '_request', async () => ({}));
    const sync = setup(t, {
      archivistApi: api,
      pickDescriptionSlot: async () => ({ ...field, html: false }),
    });
    const doc = actor('char/1', input);
    await sync.handleUpdate(doc, {
      system: { details: { description: input } },
    });
    await sync.flush();

    assert.equal(sync.toMarkdownIfHtml.mock.callCount(), 0);
    const [key, requestPath, { method, body }] =
      request.mock.calls[0].arguments;
    assert.deepEqual(
      [key, requestPath, method, JSON.parse(body)],
      ['key', '/characters/char%2F1', 'PATCH', { description: expected }]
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
  first.system.details.description = 'second edit';
  await sync.handleUpdate(first, { [path]: 'second edit' });
  first.system.details.description = 'latest at send time';
  sync.state.apiKey = 'new key';

  assert.equal(sync.timers.size, 2);
  assert.equal(sync.timers.has(firstTimer), false);
  await sync.flush();

  assert.deepEqual(
    sync.updateCharacter.mock.calls.map(({ arguments: [key, id, payload] }) => [
      key,
      id,
      payload.description,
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
  await sync.handleUpdate(doc, { [path]: doc.system.details.description });
  const firstRun = sync.fireNext();
  await setImmediate();
  assert.equal(updateCharacter.mock.callCount(), 1);

  doc.system.details.description = '<p>Second edit</p>';
  await sync.handleUpdate(doc, { [path]: doc.system.details.description });
  const secondRun = sync.fireNext();
  await setImmediate();
  assert.equal(updateCharacter.mock.callCount(), 1);

  doc.system.details.description = '<p>Latest description</p>';
  sync.state.apiKey = 'new key';
  firstPatch.resolve({ success: true });
  await Promise.all([firstRun, secondRun]);
  assert.deepEqual(
    updateCharacter.mock.calls.map(({ arguments: [key, , payload] }) => [
      key,
      payload.description,
    ]),
    [
      ['key', 'First edit'],
      ['new key', 'Latest description'],
    ]
  );
});

test('a projection during an in-flight PATCH converges to the live projected text', async (t) => {
  const firstPatch = deferred();
  let remoteDescription;
  const updateCharacter = t.mock.fn(async (_key, _id, { description }) => {
    await firstPatch.promise;
    remoteDescription = description;
    return { success: true };
  });
  const doc = actor('character-1', '<p>Local edit</p>');
  let liveDoc = doc;
  const sync = setup(t, {
    archivistApi: { updateCharacter },
    resolveDoc: () => liveDoc,
  });
  await sync.handleUpdate(doc, { [path]: doc.system.details.description });
  const firstRun = sync.fireNext();
  await setImmediate();
  assert.equal(updateCharacter.mock.callCount(), 1);

  doc.system.details.description = '<p>Pending edit</p>';
  await sync.handleUpdate(doc, { [path]: doc.system.details.description });
  const queuedRun = sync.fireNext();
  liveDoc = actor(
    'character-1',
    mergeArchivistSection('<p>Local edit</p>', '<p>Projected description</p>')
  );
  await sync.handleUpdate(liveDoc, {
    [path]: liveDoc.system.details.description,
    [`flags.${moduleId}.op`]: 'projection',
  });
  remoteDescription = 'Projected description';
  firstPatch.resolve();
  await Promise.all([firstRun, queuedRun]);

  assert.deepEqual(
    updateCharacter.mock.calls.map(
      ({ arguments: args }) => args[2].description
    ),
    ['Local edit', 'Projected description']
  );
  assert.equal(remoteDescription, 'Projected description');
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
    { [moduleId]: { projectedDescription: 'Revision B' } }
  );
  // Revision C is saved in Archivist before the old PATCH is rejected.
  patch.resolve({ success: false, message: 'rejected' });
  await run;

  assert.deepEqual(
    updateCharacter.mock.calls.map(
      ({ arguments: args }) => args[2].description
    ),
    ['Local edit']
  );
  assert.equal(warn.mock.callCount(), 1);
});

/**
 * Connect the real API client to a fake Archivist that answers each PATCH with
 * the next status, or a promise of one, and stores the description only when
 * that status is 200.
 */
function fakeArchivist(t, statuses) {
  const remote = { description: 'Original', received: [] };
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { description } = JSON.parse(body);
    remote.received.push(description);
    const status = await statuses.shift();
    if (status === 200) remote.description = description;
    return Response.json({}, { status });
  });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  return remote;
}

const project = (sync, doc, projectedDescription) =>
  sync.handleUpdate(
    doc,
    { [`flags.${moduleId}.op`]: 'projection' },
    { [moduleId]: { projectedDescription } }
  );

test('a rate-limited PATCH is retried while nothing supersedes it', async (t) => {
  const remote = fakeArchivist(t, [429, 200]);
  const sync = setup(t, { archivistApi: new ArchivistApiService() });
  const doc = actor('character-1', 'Local edit');
  await sync.handleUpdate(doc, { [path]: 'Local edit' });
  const run = sync.fireNext();
  await setImmediate();
  assert.deepEqual(remote.received, ['Local edit']);
  t.mock.timers.tick(60_000);
  await run;
  assert.deepEqual(remote.received, ['Local edit', 'Local edit']);
  assert.equal(remote.description, 'Local edit');
});

test('a rate-limited PATCH is not retried after another GM takes over', async (t) => {
  const remote = fakeArchivist(t, [429, 200]);
  const sync = setup(t, { archivistApi: new ArchivistApiService() });
  const doc = actor('character-1', 'Stale edit');
  await sync.handleUpdate(doc, { [path]: 'Stale edit' });
  const run = sync.fireNext();
  await setImmediate();

  sync.state.activeWriter = false;
  remote.description = 'Newer lore';
  t.mock.timers.tick(60_000);
  await run;
  assert.deepEqual(remote.received, ['Stale edit']);
  assert.equal(remote.description, 'Newer lore');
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
      doc.system.details.description = 'Newer lore';
      await sync.handleUpdate(doc, { [path]: 'Newer lore' });
      sync.state.activeWriter = true;
    },
  ],
]) {
  test(`a rate-limited PATCH stops waiting and is not retried when ${name}`, async (t) => {
    const remote = fakeArchivist(t, [429, 200]);
    const sync = setup(t, { archivistApi: new ArchivistApiService() });
    const doc = actor('character-1', 'Stale edit');
    await sync.handleUpdate(doc, { [path]: 'Stale edit' });
    let finished = false;
    sync.fireNext().then(() => {
      finished = true;
    });
    await setImmediate();
    assert.equal(finished, false);

    remote.description = 'Newer lore';
    await supersede(sync, doc);
    await setImmediate();
    // The mocked clock has not moved, so the backoff itself was cut short.
    assert.equal(finished, true);
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.deepEqual(remote.received, ['Stale edit']);
    assert.equal(remote.description, 'Newer lore');
  });
}

test('a projection that interrupts a rate-limited repair is restored instead', async (t) => {
  const firstStatus = deferred();
  const remote = fakeArchivist(t, [firstStatus.promise, 429, 200]);
  const sync = setup(t, { archivistApi: new ArchivistApiService() });
  const doc = actor('character-1', 'Local edit');
  await sync.handleUpdate(doc, { [path]: 'Local edit' });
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
  assert.equal(remote.description, 'Revision C');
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

test('discards an edit still resolving its slot when a projection arrives', async (t) => {
  const slot = deferred();
  const sync = setup(t, { pickDescriptionSlot: () => slot.promise });
  const doc = actor();

  const edit = sync.handleUpdate(doc, { [path]: 'local edit' });
  const projection = sync.handleUpdate(doc, {
    [`flags.${moduleId}.op`]: 'projection',
  });
  slot.resolve(field);
  await Promise.all([edit, projection]);

  assert.equal(sync.timers.size, 0);
  await sync.flush();
  assert.equal(sync.updateCharacter.mock.callCount(), 0);
});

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

test('an Actor without a projected field schedules no push', async (t) => {
  const sync = setup(t, {
    pickDescriptionSlot: async () => ({ kind: 'none' }),
  });
  await sync.handleUpdate(actor(), { [path]: '' });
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
    [path]: compendium.system.details.description,
  });
  assert.equal(sync.timers.size, 0);

  await sync.handleUpdate(doc, { [path]: doc.system.details.description });
  const worldTimer = sync.timers.keys().next().value;
  await sync.handleUpdate(compendium, {
    [path]: compendium.system.details.description,
    [`flags.${moduleId}.op`]: 'projection',
  });
  assert.equal(sync.timers.has(worldTimer), true);
  await sync.flush();
  assert.deepEqual(
    sync.updateCharacter.mock.calls.map(
      ({ arguments: args }) => args[2].description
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
  doc.system.details.description = 'another edit';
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
    type: 'npc',
    system: { details: { publicNotes: 'Road guide', privateNotes: '' } },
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

  const sync = setup(t, { pickDescriptionSlot: undefined, Utils });
  const changes = {
    system: { details: { publicNotes: 'Road guide' } },
  };
  await sync.handleUpdate(doc, changes);
  await sync.flush();
  assert.equal(
    sync.updateCharacter.mock.calls[0].arguments[2].description,
    'Road guide'
  );
  await sync.handleUpdate({ ...doc, system: {} }, { 'system.hp': 5 });
  assert.equal(sync.timers.size, 0);
  assert.equal(log.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 0);

  doc.system.details.publicNotes = 'Retired guide';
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
  const sync = setup(t, {
    pickDescriptionSlot: undefined,
    Utils,
    ...overrides,
  });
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
    /** Write fields under `system.details`, then return every sent description. */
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
      return sync.updateCharacter.mock.calls.map(
        ({ arguments: args }) => args[2].description
      );
    },
  };
}

for (const systemId of ['pf2e', 'sf2e']) {
  test(`${systemId}: NPC private notes never sync, with or without an Archivist block`, async (t) => {
    const { details, edit } = setupPf2e(t, systemId, 'npc', {
      blurb: 'Ferry captain',
      publicNotes: 'Runs the ferry.',
      privateNotes: 'Secretly a smuggler.',
    });
    assert.deepEqual(await edit({ privateNotes: 'Secretly a spy.' }), []);
    assert.deepEqual(await edit({ blurb: 'Retired captain' }), [
      'Retired captain\n\nRuns the ferry.',
    ]);

    // Archivist text lives in private notes: public edits must not replace it.
    const privateNotes = mergeArchivistSection('Secret', '<p>Lore</p>');
    assert.equal((await edit({ privateNotes })).length, 1);
    assert.equal((await edit({ publicNotes: 'Sold the ferry.' })).length, 1);
    assert.equal(details.publicNotes, 'Sold the ferry.');
  });

  test(`${systemId}: PC edits sync every visible biography field and no hidden one`, async (t) => {
    const biography = {
      appearance: 'Green cloak.',
      backstory: 'Raised in Otari.',
      beliefs: 'Be kind.',
      allies: 'A secret patron.',
      visibility: { campaign: false },
    };
    const { edit } = setupPf2e(t, systemId, 'character', { biography });
    const visible = '## Appearance\n\nRed cloak.\n\n## Beliefs\n\nBe kind.';
    assert.deepEqual(await edit({ 'biography.allies': 'A new patron.' }), []);
    assert.deepEqual(await edit({ 'biography.appearance': 'Red cloak.' }), [
      visible,
    ]);

    // Once projected, the block is the whole Archivist description.
    const appearance = mergeArchivistSection('Local', 'Archivist text');
    assert.deepEqual(await edit({ 'biography.appearance': appearance }), [
      visible,
      'Archivist text',
    ]);

    // Resending the block after an unrelated edit could replace newer text.
    assert.equal((await edit({ 'biography.beliefs': 'Be bold.' })).length, 2);

    biography.visibility.appearance = false;
    assert.equal((await edit({ 'biography.appearance': 'x' })).length, 2);
    biography.appearance = appearance;
    assert.equal((await edit({ 'biography.beliefs': 'Be wary.' })).length, 2);
  });

  test(`${systemId}: a visible PC backstory syncs to the Archivist backstory alone`, async (t) => {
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
    const block = mergeArchivistSection('Mine.', 'Lore', 'backstory');
    await edit({ 'biography.backstory': block });
    await edit({ 'biography.backstory': block.replace('Mine', 'Ours') });
    assert.deepEqual(sent().slice(1), [{ backstory: 'Lore' }]);

    await edit({ 'biography.backstory': '' });
    assert.deepEqual(sent().slice(2), [{ backstory: '' }]);
  });

  test(`${systemId}: one update to both fields sends each to its own Archivist field`, async (t) => {
    const { edit, sent } = setupPf2e(t, systemId, 'character', {
      biography: { appearance: '', backstory: '' },
    });
    await edit({
      'biography.appearance': 'Tall.',
      'biography.backstory': 'Old.',
    });
    assert.deepEqual(sent(), [
      { description: '## Appearance\n\nTall.' },
      { backstory: 'Old.' },
    ]);
  });

  test(`${systemId}: projecting one field keeps a pending edit to the other`, async (t) => {
    const { sent, sync } = setupPf2e(t, systemId, 'character', {
      biography: { appearance: 'Tall.', backstory: 'Old.' },
    });
    await sync.doc.update({ 'system.details.biography.backstory': 'New.' });
    await projectCharacter(sync.doc, { description: 'Archivist looks' });
    await sync.flush();
    assert.deepEqual(sent(), [{ backstory: 'New.' }]);

    await sync.doc.update({ 'system.details.biography.backstory': 'Newer.' });
    await projectCharacter(sync.doc, { backstory: 'Archivist lore' });
    await sync.flush();
    assert.equal(sent().length, 1);
  });

  test(`${systemId}: moving an old description out of the backstory sends nothing and unblocks both fields`, async (t) => {
    const biography = {
      appearance: 'Tall.',
      backstory: mergeArchivistSection('Raised in Otari.', 'Archivist looks'),
      beliefs: 'Be kind.',
    };
    const { edit, sent, sync } = setupPf2e(t, systemId, 'character', {
      biography,
    });
    await sync.track(sync.doc);
    // Until the move, neither field can say what belongs in Archivist.
    await edit({ 'biography.appearance': 'Short.' });
    await edit({ 'biography.backstory': `${biography.backstory}<p>More</p>` });
    assert.deepEqual(sent(), []);

    assert.deepEqual(await migrateLegacyDescriptions([sync.doc]), ['Elowen']);
    await sync.flush();
    assert.deepEqual(sent(), []);
    assert.equal(biography.backstory, 'Raised in Otari.<p>More</p>');
    assert.equal(
      biography.appearance,
      mergeArchivistSection('Short.', 'Archivist looks')
    );

    await edit({ 'biography.beliefs': 'Be bold.' });
    assert.deepEqual(sent(), []);
    await edit({ 'biography.backstory': 'Raised at sea.' });
    await edit({
      'biography.appearance': biography.appearance.replace('looks', 'sees'),
    });
    assert.deepEqual(sent(), [
      { backstory: 'Raised at sea.' },
      { description: 'Archivist sees' },
    ]);
  });

  test(`${systemId}: deleting an old description from the backstory cannot replace or clear Archivist text`, async (t) => {
    const { edit, sent, sync } = setupPf2e(t, systemId, 'character', {
      biography: {
        appearance: 'Tall.',
        backstory: mergeArchivistSection('', 'Archivist looks'),
      },
    });
    await sync.track(sync.doc);
    await edit({
      'biography.backstory': mergeArchivistSection('', 'Edited looks'),
    });
    await edit({ 'biography.backstory': '' });
    await edit({ 'biography.appearance': 'Short.' });
    assert.deepEqual(sent(), []);

    await edit({ 'biography.backstory': 'Raised in Otari.' });
    assert.deepEqual(sent(), [{ backstory: 'Raised in Otari.' }]);
  });

  test(`${systemId}: a projection during an in-flight NPC PATCH restores the newer Archivist text`, async (t) => {
    const patch = deferred();
    let remote;
    const updateCharacter = t.mock.fn(async (_key, _id, { description }) => {
      if (updateCharacter.mock.callCount() === 0) await patch.promise;
      remote = description;
      return { success: true };
    });
    const { sync } = setupPf2e(
      t,
      systemId,
      'npc',
      { publicNotes: '', privateNotes: 'Secretly a smuggler.' },
      { archivistApi: { updateCharacter } }
    );
    await sync.doc.update({ 'system.details.publicNotes': 'Older notes.' });
    const run = sync.fireNext();
    await setImmediate();
    assert.equal(updateCharacter.mock.callCount(), 1);

    remote = '**Newer** lore';
    // Bulk sync projects while realtime sync is suppressed.
    sync.state.suppressed = true;
    await projectDescription(
      sync.doc,
      '<p><strong>Newer</strong> lore</p>',
      remote
    );
    await sync.doc.update({
      'system.details.privateNotes':
        sync.doc.system.details.privateNotes.replace('lore', 'GM aside'),
    });
    patch.resolve();
    await run;

    assert.equal(remote, '**Newer** lore');
    assert.deepEqual(
      updateCharacter.mock.calls.map(
        ({ arguments: args }) => args[2].description
      ),
      ['Older notes.', '**Newer** lore']
    );
  });

  test(`${systemId}: public edits on an NPC projected by 2.2.1 cannot replace its Archivist text`, async (t) => {
    const legacy = mergeArchivistSection('Runs the ferry.', 'Archivist lore');
    const { edit, sync } = setupPf2e(t, systemId, 'npc', {
      blurb: '',
      publicNotes: legacy,
      privateNotes: '',
    });
    assert.deepEqual(await edit({ blurb: 'Ferry captain' }), []);
    assert.deepEqual(await edit({ publicNotes: `${legacy}<p>More</p>` }), []);

    await projectDescription(sync.doc, 'Archivist lore');
    assert.equal(
      sync.doc.system.details.publicNotes,
      'Runs the ferry.<p>More</p>'
    );
    assert.deepEqual(await edit({ blurb: 'Retired captain' }), []);
  });

  test(`${systemId}: deleting a 2.2.1 block from public notes cannot replace the Archivist text`, async (t) => {
    const block = mergeArchivistSection('', 'Archivist lore');
    for (const [blurb, publicNotes] of [
      ['', ''],
      ['Ferry captain', ''],
      ['', 'Runs the ferry.'],
    ]) {
      const { edit, sync } = setupPf2e(t, systemId, 'npc', {
        blurb,
        publicNotes: `Runs the ferry.${block}`,
        privateNotes: '',
      });
      // Tracked when the listeners install.
      await sync.track(sync.doc);
      assert.deepEqual(await edit({ publicNotes }), []);
      assert.deepEqual(await edit({ blurb: 'Retired captain' }), []);
    }

    // Without a 2.2.1 block, clearing public notes does clear Archivist.
    const { edit, sync } = setupPf2e(t, systemId, 'npc', {
      blurb: '',
      publicNotes: 'Runs the ferry.',
      privateNotes: '',
    });
    await sync.track(sync.doc);
    assert.deepEqual(await edit({ publicNotes: '' }), ['']);
  });

  test(`${systemId}: PC live sync leaves out unrevealed secrets`, async (t) => {
    const { edit } = setupPf2e(t, systemId, 'character', {
      biography: { appearance: '', backstory: '' },
    });
    const secret = '<section class="secret" id="s1"><p>A spy.</p></section>';
    assert.deepEqual(
      await edit({ 'biography.appearance': `Green cloak.${secret}` }),
      ['## Appearance\n\nGreen cloak.']
    );
    // Editing only the secret changes nothing that Archivist can see.
    assert.equal(
      (
        await edit({
          'biography.appearance': `Green cloak.${secret.replace('spy', 'thief')}`,
        })
      ).length,
      1
    );
  });
}

test('hiding the last visible PC section before a push does not clear Archivist', async (t) => {
  const biography = {
    appearance: '',
    backstory: '',
    visibility: {},
  };
  const { edit, sync } = setupPf2e(t, 'pf2e', 'character', { biography });
  await sync.doc.update({
    'system.details.biography.appearance': 'Green cloak.',
  });
  assert.equal(sync.timers.size, 1);
  Object.assign(biography.visibility, {
    appearance: false,
    backstory: false,
    personality: false,
    campaign: false,
  });
  await sync.flush();
  assert.equal(sync.updateCharacter.mock.callCount(), 0);

  // Clearing a field that is still visible does clear the description.
  biography.visibility.appearance = true;
  assert.deepEqual(await edit({ 'biography.appearance': '' }), ['']);
});

test('live sync leaves out unrevealed secrets and keeps public and revealed text', async (t) => {
  stubDocument(t);
  const sync = setup(t, {
    Utils: {
      ...sharedUtils,
      toMarkdownIfHtml: Utils.toMarkdownIfHtml.bind(Utils),
    },
  });
  const content =
    '<p>Public.</p><section class="secret">Hidden.</section><section class="secret gm\u00a0revealed">Also hidden.</section><section class="secret revealed">Revealed.</section>';
  const sent = [];
  for (const description of [
    content,
    mergeArchivistSection('<p>Local</p>', `${content}<p>Projected.</p>`),
    // The GM hid the Archivist block itself inside a secret.
    `<p>Local</p><section class="secret">${mergeArchivistSection('', 'Lore')}</section>`,
  ]) {
    const doc = actor('character-1', description);
    await sync.handleUpdate(doc, { [path]: description });
    await sync.flush();
    sent.push(
      sync.updateCharacter.mock.calls
        .slice(sent.length)
        .map(({ arguments: args }) =>
          args[2].description.replace(/\s+/g, ' ')
        )[0]
    );
  }
  assert.deepEqual(sent, [
    'Public. Revealed.',
    'Public. Revealed. Projected.',
    undefined,
  ]);
});

for (const { name, html, merge } of [
  { name: 'HTML', html: true, merge: mergeArchivistSection },
  { name: 'plain-text', html: false, merge: mergeArchivistPlainSection },
]) {
  test(`only edits inside the Archivist block of a ${name} field are pushed`, async (t) => {
    const sync = setup(t, {
      pickDescriptionSlot: async () => ({ ...field, html }),
    });
    const doc = actor('character-1', merge('Local notes', 'Lore'));
    const edit = async (from, to) => {
      const next = doc.system.details.description.replace(from, to);
      doc.system.details.description = next;
      await sync.handleUpdate(doc, { [path]: next });
      await sync.flush();
      return sync.updateCharacter.mock.calls.map(
        ({ arguments: args }) => args[2].description
      );
    };
    // Tracked when the listeners install; nothing was projected this session.
    await sync.track(doc);
    assert.deepEqual(await edit('Local notes', 'New local notes'), []);
    assert.deepEqual(await edit('Lore', 'Edited lore'), ['Edited lore']);
    assert.deepEqual(await edit('New local', 'Newer local'), ['Edited lore']);

    // A projection becomes the new baseline, even while sync is suppressed.
    sync.state.suppressed = true;
    doc.system.details.description = merge(
      doc.system.details.description,
      'Projected'
    );
    await sync.handleUpdate(doc, { [`flags.${moduleId}.op`]: 'projection' });
    sync.state.suppressed = false;
    assert.deepEqual(await edit('Newer local', 'Local'), ['Edited lore']);
  });
}

test('editing local notes keeps a pending block edit scheduled', async (t) => {
  const sync = setup(t);
  const doc = actor('character-1', mergeArchivistSection('Notes', 'Lore'));
  await sync.track(doc);
  for (const [from, to] of [
    ['Lore', 'Edited lore'],
    ['Notes', 'New notes'],
  ]) {
    doc.system.details.description = doc.system.details.description.replace(
      from,
      to
    );
    await sync.handleUpdate(doc, { [path]: doc.system.details.description });
  }
  await sync.flush();
  assert.deepEqual(
    sync.updateCharacter.mock.calls.map(
      ({ arguments: args }) => args[2].description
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
  doc.system.details.description = 'Third';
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
  const doc = actor('character-1', mergeArchivistSection('Notes', 'Lore'));
  await sync.handleUpdate(doc, { [path]: doc.system.details.description });
  sync.state.activeWriter = true;
  doc.system.details.description = mergeArchivistSection('Edited', 'Lore');
  await sync.handleUpdate(doc, { [path]: doc.system.details.description });
  assert.equal(sync.timers.size, 0);
});

test('shows a permanent notification when Archivist rejects a long description', async (t) => {
  const api = new ArchivistApiService();
  t.mock.method(api, '_request', () =>
    api._handleResponse(
      Response.json({ detail: 'Description is too long' }, { status: 422 })
    )
  );
  const updateCharacter = t.mock.method(api, 'updateCharacter');
  t.mock.method(console, 'error', () => {});
  const sync = setup(t, { archivistApi: api });
  const description = 'x'.repeat(10_001);
  await sync.handleUpdate(actor('character-1', description), {
    [path]: description,
  });
  await sync.flush();

  const result = await updateCharacter.mock.calls[0].result;
  assert.equal(result.entityName, 'Unknown Character');
  assert.equal(result.isDescriptionTooLong, true);
  assert.deepEqual(sync.notify.mock.calls[0].arguments, [
    'Failed to sync Elowen: Description exceeds the maximum length of 10,000 characters. Please shorten the description and try again.',
    { permanent: true },
  ]);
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
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ detail }, { status: 422 })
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
