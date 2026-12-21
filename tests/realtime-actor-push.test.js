import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  extractArchivistSection,
  mergeArchivistPlainSection,
  mergeArchivistSection,
} from '../scripts/modules/projection/merge.js';
import {
  createActorDescriptionPusher,
  DEFAULT_ACTOR_PUSH_DEBOUNCE_MS,
  hasChangedPath,
  hasProjectionOpMarker,
} from '../scripts/modules/realtime-actor-push.js';
import { Utils } from '../scripts/modules/utils.js';
import { ArchivistApiService } from '../scripts/services/archivist-api.js';

const moduleId = 'archivist-sync';
const path = 'system.details.description';
const field = { kind: 'field', path, html: true };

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
  const state = { enabled: true, suppressed: false, apiKey: 'key' };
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
    Utils: {
      toMarkdownIfHtml,
      markMarkdownPayload: Utils.markMarkdownPayload.bind(Utils),
      getComposedDescriptionPaths: () => null,
      isRestrictedDescriptionPath: Utils.isRestrictedDescriptionPath,
    },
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
  {
    name: 'wrapped HTML containing a Foundry secret',
    input:
      '<p>Local notes</p><section data-archivist="true"><section class="secret">Secret text</section><p>After secret</p></section><p>More local notes</p>',
    html: '<section class="secret">Secret text</section><p>After secret</p>',
    expected: 'Secret textAfter secret',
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
      sync.updateCharacter.mock.calls.map(({ arguments: args }) => args),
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
    assert.deepEqual(request.mock.calls[0].arguments, [
      'key',
      '/characters/char%2F1',
      { method: 'PATCH', body: JSON.stringify({ description: expected }) },
    ]);
  });
}

test('replaces the timer for the same character and keeps other characters pending', async (t) => {
  const sync = setup(t);
  const first = actor('first', 'original');
  const second = actor('second', 'other');
  await sync.handleUpdate(first, { [path]: 'original' });
  const firstTimer = sync.timers.keys().next().value;
  await sync.handleUpdate(second, { [path]: 'other' });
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
  await sync.handleUpdate(doc, { [`flags.${moduleId}.op`]: 'projection' });
  slot.resolve(field);
  await edit;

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

test('skips slot resolution without an API key but still cancels projections', async (t) => {
  const pickDescriptionSlot = t.mock.fn(async () => field);
  const sync = setup(t, { pickDescriptionSlot });
  const doc = actor();
  await sync.handleUpdate(doc, { [path]: 'world edit' });
  assert.equal(sync.timers.size, 1);
  sync.state.apiKey = '';

  await sync.handleUpdate(doc, { [path]: 'another edit' });
  assert.equal(pickDescriptionSlot.mock.callCount(), 1);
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
    Hooks: { on() {} },
    foundry: {
      utils: {
        getProperty,
        hasProperty: (obj, path) => getProperty(obj, path) !== undefined,
      },
    },
  });
  t.after(() => {
    delete globalThis.game;
    delete globalThis.Hooks;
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

  await sync.handleUpdate(doc, changes);
  assert.equal(sync.timers.size, 1);
  actors.delete(doc.id);
  await sync.flush();
  assert.equal(sync.updateCharacter.mock.callCount(), 1);
});

function setupPf2e(t, systemId, type, details) {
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
    Hooks: { on() {} },
    foundry: {
      utils: {
        getProperty,
        hasProperty: (obj, path) => getProperty(obj, path) !== undefined,
      },
    },
  });
  t.after(() => {
    delete globalThis.game;
    delete globalThis.Hooks;
    delete globalThis.foundry;
  });
  t.mock.method(console, 'log', () => {});
  const sync = setup(t, { pickDescriptionSlot: undefined, Utils });
  return {
    details,
    sync: { ...sync, doc },
    async edit(changes) {
      await sync.handleUpdate(doc, { system: { details: changes } });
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
    assert.deepEqual(await edit({ privateNotes: 'Secretly a smuggler.' }), []);
    assert.deepEqual(await edit({ blurb: 'Ferry captain' }), [
      'Ferry captain\n\nRuns the ferry.',
    ]);

    // Archivist text lives in private notes: public edits must not replace it.
    details.privateNotes = mergeArchivistSection('Secret', '<p>Lore</p>');
    const { privateNotes } = details;
    assert.equal((await edit({ privateNotes })).length, 1);
    assert.equal((await edit({ publicNotes: 'Runs the ferry.' })).length, 1);
  });

  test(`${systemId}: PC edits sync every visible biography field and no hidden one`, async (t) => {
    const biography = {
      appearance: 'Green cloak.',
      backstory: 'Raised in Otari.',
      allies: 'A secret patron.',
      visibility: { campaign: false },
    };
    const { edit } = setupPf2e(t, systemId, 'character', { biography });
    const visible =
      '## Appearance\n\nGreen cloak.\n\n## Backstory\n\nRaised in Otari.';
    assert.deepEqual(await edit({ biography: { allies: 'x' } }), []);
    assert.deepEqual(await edit({ biography: { appearance: 'x' } }), [visible]);

    // Once projected, the block is the whole Archivist description.
    biography.backstory = mergeArchivistSection('Local', 'Archivist text');
    assert.deepEqual(await edit({ biography: { backstory: 'x' } }), [
      visible,
      'Archivist text',
    ]);

    // Resending the block after an unrelated edit could replace newer text.
    assert.equal((await edit({ biography: { appearance: 'x' } })).length, 2);

    biography.visibility.backstory = false;
    assert.equal((await edit({ biography: { backstory: 'x' } })).length, 2);
    assert.equal((await edit({ biography: { appearance: 'x' } })).length, 2);
  });
}

test('hiding the last visible PC section before a push does not clear Archivist', async (t) => {
  const biography = {
    appearance: 'Green cloak.',
    backstory: '',
    visibility: {},
  };
  const { edit, sync } = setupPf2e(t, 'pf2e', 'character', { biography });
  await sync.handleUpdate(sync.doc, {
    system: { details: { biography: { appearance: 'x' } } },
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
  biography.appearance = '';
  assert.deepEqual(await edit({ biography: { appearance: '' } }), ['']);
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
