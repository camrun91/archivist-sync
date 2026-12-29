import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { recordKnownText } from '../scripts/modules/archivist-text.js';
import {
  saveCharacterDescription,
  sheetTextFlags,
} from '../scripts/modules/character-description.js';
import { createActorBackstoryPusher } from '../scripts/modules/realtime-actor-push.js';
import { Utils } from '../scripts/modules/utils.js';
import { ArchivistApiService } from '../scripts/services/archivist-api.js';

const moduleId = 'archivist-sync';
const field = 'system.details.biography.backstory';
const webText = 'A long backstory written in the Archivist web app';

const getProperty = (object, path) =>
  path.split('.').reduce((value, key) => value?.[key], object);
globalThis.window = {};
globalThis.Hooks = { on() {} };
globalThis.foundry = {
  utils: {
    cleanHTML: (html) => html,
    escapeHTML: (text) => text,
    getProperty,
    hasProperty: (object, path) => getProperty(object, path) !== undefined,
  },
};
globalThis.document = {
  createElement: () => ({
    querySelectorAll: () => [],
    set innerHTML(html) {
      this.textContent = html.replace(/<[^>]*>/g, '');
    },
  }),
};
const { projectCharacter } = await import(
  '../scripts/modules/projection/slot-resolver.js'
);

/** Put the real API client in front of an Archivist that holds `remote`. */
function setupArchivist(t, remote) {
  const archivist = {
    remote,
    /** The value of the tested field in every PATCH that Archivist received. */
    received: [],
    /** Replace these to fail or delay a request. */
    onGet: async () => 200,
    onPatch: async () => 200,
    warnings: [],
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  for (const level of ['log', 'warn', 'error'])
    t.mock.method(console, level, () => {});
  t.mock.method(globalThis, 'fetch', async (_url, { method, body }) => {
    if (method === 'GET') {
      const data = { ...archivist.remote };
      const status = await archivist.onGet();
      return Response.json(status === 200 ? data : {}, { status });
    }
    const payload = JSON.parse(body);
    archivist.received.push(payload.backstory ?? payload.description);
    const status = await archivist.onPatch(payload);
    if (status === 200) Object.assign(archivist.remote, payload);
    return Response.json({}, { status });
  });
  archivist.ui = {
    notifications: {
      warn: (message, options) => {
        assert.equal(options.permanent, true);
        archivist.warnings.push(message);
      },
      error: (message) => archivist.warnings.push(message),
    },
  };
  archivist.api = new ArchivistApiService();
  /** Let every pause and backoff pass. Bounded, so a retry loop cannot hang. */
  archivist.settle = async () => {
    for (let i = 0; i < 40; i += 1) {
      await setImmediate();
      t.mock.timers.tick(1_000);
    }
    await setImmediate();
  };
  return archivist;
}

const once = (archivist, name, status) => {
  const usual = archivist[name];
  archivist[name] = async () => {
    archivist[name] = usual;
    return status;
  };
};

/** Connect a linked PF2e PC to an Archivist that holds `remote`. */
function setupPc(t, { backstory = '', remote = '' } = {}) {
  const archivist = setupArchivist(t, { backstory: remote });
  const state = { enabled: true, activeGM: 0 };
  /** Every connected GM has a copy of the Actor and receives each update. */
  const clients = [];
  const actor = {
    id: 'actor-1',
    name: 'Elowen',
    documentName: 'Actor',
    type: 'character',
    system: {
      details: { biography: { backstory, visibility: { backstory: true } } },
    },
    flags: { [moduleId]: { archivistId: 'character-1' } },
    getFlag(scope, key) {
      return this.flags[scope]?.[key];
    },
    async update(changes, options = {}) {
      const apply = (doc) => {
        for (const [path, value] of Object.entries(changes)) {
          const keys = path.split('.');
          const leaf = keys.pop();
          keys.reduce((node, key) => (node[key] ??= {}), doc)[leaf] = value;
        }
      };
      apply(this);
      for (const { doc, pusher } of clients) {
        apply(doc);
        pusher.handleUpdate(doc, changes, options);
      }
    },
  };
  globalThis.game = {
    system: { id: 'pf2e' },
    actors: new Map([[actor.id, actor]]),
  };
  t.after(() => delete globalThis.game);
  /** Start a GM's session, with nothing left in memory from an earlier one. */
  const connect = (gm = 0) => {
    const doc = {
      ...actor,
      system: structuredClone(actor.system),
      flags: structuredClone(actor.flags),
      update: (...args) => actor.update(...args),
    };
    const pusher = createActorBackstoryPusher({
      settingsManager: {
        isRealtimeSyncEnabled: () => state.enabled,
        isRealtimeSyncSuppressed: () => false,
        getApiKey: () => 'key',
      },
      archivistApi: archivist.api,
      Utils,
      ui: archivist.ui,
      resolveDoc: () => doc,
      isActiveWriter: () => state.activeGM === gm,
    });
    pusher.track(doc);
    clients[gm] = { doc, pusher };
  };
  connect();
  const edit = async (text) => {
    await actor.update({ [field]: text });
    await archivist.settle();
  };
  return {
    actor,
    archivist,
    state,
    connect,
    type: (text) => actor.update({ [field]: text }),
    edit,
    /** Edit the Archivist block of the backstory. */
    async editBlock(from, to) {
      const { backstory: current } = actor.system.details.biography;
      assert.ok(current.includes(from));
      await edit(current.replace(from, to));
    },
    show: (isVisible) =>
      actor.update({
        'system.details.biography.visibility.backstory': isVisible,
      }),
  };
}

for (const [name, from, to, remote = webText] of [
  ['an edit', 'Orphan.', 'Orphan!'],
  ['the first text', '', 'x'],
  ['clearing the text', 'Orphan.', ''],
  ['the first text', '', 'x', '<p><img src="map.png"></p>'],
]) {
  test(`backstory: ${name} never replaces ${remote}`, async (t) => {
    const { edit, archivist, actor } = setupPc(t, { backstory: from, remote });
    await edit(to);
    assert.deepEqual(archivist.received, []);
    assert.equal(archivist.remote.backstory, remote);
    assert.equal(actor.system.details.biography.backstory, to);
    assert.equal(archivist.warnings.length, 1);
    assert.match(
      archivist.warnings[0],
      /Elowen: the backstory was saved in Foundry only, because .*Archivist/
    );
  });
}

test('backstory: matching the Archivist text makes later edits sync again', async (t) => {
  const { edit, archivist } = setupPc(t, {
    backstory: 'Orphan.',
    remote: '**Raised** by wolves',
  });
  await edit('Orphan!');
  assert.equal(archivist.warnings.length, 1);
  // Already the same, so there is nothing to send.
  await edit('<p><strong>Raised</strong> by  wolves</p>');
  assert.deepEqual(archivist.received, []);
  await edit('Raised by bears');
  assert.deepEqual(archivist.received, ['Raised by bears']);
  assert.equal(archivist.warnings.length, 1);
});

test('backstory: clearing the Archivist text makes later edits sync again', async (t) => {
  const { edit, archivist } = setupPc(t, {
    backstory: 'Orphan.',
    remote: webText,
  });
  await edit('Orphan!');
  archivist.remote.backstory = '';
  await edit('Orphan?');
  assert.deepEqual(archivist.received, ['Orphan?']);
  assert.equal(archivist.warnings.length, 1);
});

test('backstory: an edit after a projection is held back if Archivist changed since', async (t) => {
  const { actor, archivist, connect, editBlock } = setupPc(t, {
    backstory: 'Mine.',
    remote: 'old',
  });
  await projectCharacter(actor, { backstory: 'old' });
  connect();
  await editBlock('old', 'old.');
  assert.deepEqual(archivist.received, ['old.']);

  archivist.remote.backstory = 'newer';
  await editBlock('old.', 'old..');
  assert.deepEqual(archivist.received, ['old.']);
  assert.equal(archivist.remote.backstory, 'newer');
  assert.equal(archivist.warnings.length, 1);
});

test('backstory: clearing it clears Archivist when nothing changed there', async (t) => {
  const { edit, archivist } = setupPc(t, {
    backstory: 'Orphan.',
    remote: 'Orphan.',
  });
  await edit('');
  assert.deepEqual(archivist.received, ['']);
  assert.deepEqual(archivist.warnings, []);
});

test('backstory: the text before the first of several quick edits is compared', async (t) => {
  for (const [remote, received, warnings] of [
    ['One', ['Three'], 0],
    ['Two', [], 1],
  ]) {
    await t.test(remote, async (t) => {
      const { type, archivist } = setupPc(t, { backstory: 'One', remote });
      await type('Two');
      await type('Three');
      await archivist.settle();
      assert.deepEqual(archivist.received, received);
      assert.equal(archivist.warnings.length, warnings);
    });
  }
});

test('backstory: an edit after a failed PATCH is sent', async (t) => {
  for (const landed of [false, true]) {
    await t.test(`landed: ${landed}`, async (t) => {
      const { edit, archivist } = setupPc(t, {
        backstory: 'One',
        remote: 'One',
      });
      once(archivist, 'onPatch', 500);
      await edit('Two');
      // A server can store the text and still answer with an error.
      if (landed) archivist.remote.backstory = 'Two';
      await edit('Three');
      assert.deepEqual(archivist.received, ['Two', 'Three']);
      assert.deepEqual(archivist.warnings, []);
    });
  }
});

test('backstory: a failed PATCH is no conflict after a reload either', async (t) => {
  const { edit, archivist, connect } = setupPc(t, {
    backstory: 'One',
    remote: 'One',
  });
  once(archivist, 'onPatch', 500);
  await edit('Two');
  connect();
  await edit('Three');
  assert.deepEqual(archivist.received, ['Two', 'Three']);
  assert.deepEqual(archivist.warnings, []);
});

test('backstory: a failed check sends nothing and does not block the next edit', async (t) => {
  const { edit, archivist } = setupPc(t, { backstory: 'One', remote: 'One' });
  once(archivist, 'onGet', 500);
  await edit('Two');
  assert.deepEqual(archivist.received, []);
  assert.equal(archivist.warnings.length, 1);
  assert.match(archivist.warnings[0], /could not be checked/);

  await edit('Three');
  assert.deepEqual(archivist.received, ['Three']);
  assert.equal(archivist.warnings.length, 1);
});

test('backstory: edits made while sync could not send them are no conflict', async (t) => {
  for (const [name, pause, resume] of [
    ['hidden', ({ show }) => show(false), ({ show }) => show(true)],
    [
      'sync off',
      ({ state }) => (state.enabled = false),
      ({ state }) => (state.enabled = true),
    ],
  ]) {
    await t.test(name, async (t) => {
      const pc = setupPc(t, { backstory: 'One', remote: 'One' });
      await pause(pc);
      await pc.edit('Two');
      await resume(pc);
      await pc.archivist.settle();
      assert.deepEqual(pc.archivist.received, []);
      await pc.edit('Three');
      assert.deepEqual(pc.archivist.received, ['Three']);

      // Archivist's text is known now, so this holds after a reload too.
      await pause(pc);
      await pc.edit('Four');
      await resume(pc);
      pc.connect();
      await pc.edit('Five');
      assert.deepEqual(pc.archivist.received, ['Three', 'Five']);
      assert.deepEqual(pc.archivist.warnings, []);
    });
  }
});

test('backstory: hiding it during the check sends nothing', async (t) => {
  const { type, show, archivist } = setupPc(t, {
    backstory: 'One',
    remote: 'One',
  });
  archivist.onGet = async () => {
    await show(false);
    return 200;
  };
  await type('Two');
  await archivist.settle();
  assert.deepEqual(archivist.received, []);
  assert.deepEqual(archivist.warnings, []);
});

test('backstory: a rate-limited edit is not retried over newer Archivist text', async (t) => {
  const { type, archivist } = setupPc(t, { backstory: 'One', remote: 'One' });
  archivist.onPatch = async () => {
    archivist.remote.backstory = webText;
    return 429;
  };
  await type('Two');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['Two']);
  assert.equal(archivist.remote.backstory, webText);
  assert.equal(archivist.warnings.length, 1);
});

test('backstory: text that our own PATCH overwrote is restored without a comparison', async (t) => {
  const { type, archivist, actor } = setupPc(t, {
    backstory: 'One',
    remote: 'One',
  });
  archivist.onPatch = async () => {
    archivist.onPatch = async () => 200;
    // Archivist changed, and was projected, while the PATCH was in flight.
    await projectCharacter(actor, { backstory: '**Newer** lore' });
    // Something else in Archivist by the time of the repair would block an edit.
    archivist.onGet = async () => 500;
    return 200;
  };
  await type('Two');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['Two', '**Newer** lore']);
  assert.equal(archivist.remote.backstory, '**Newer** lore');
  assert.deepEqual(archivist.warnings, []);
});

test('backstory: a projection during the check stops the edit', async (t) => {
  const { type, archivist, actor, editBlock } = setupPc(t, {
    backstory: 'One',
    remote: 'One',
  });
  archivist.onGet = async () => {
    archivist.onGet = async () => 200;
    archivist.remote.backstory = 'Newer';
    await projectCharacter(actor, { backstory: 'Newer' });
    return 200;
  };
  await type('Two');
  await archivist.settle();
  assert.deepEqual(archivist.received, []);
  assert.deepEqual(archivist.warnings, []);

  await editBlock('Newer', 'Newest');
  assert.deepEqual(archivist.received, ['Newest']);
});

test('an update that is stopped during its check is not sent', async (t) => {
  const archivist = setupArchivist(t, {});
  const stop = new AbortController();
  const result = await archivist.api.updateCharacter(
    'key',
    'character-1',
    { backstory: 'Two' },
    {
      signal: stop.signal,
      shouldSend: async () => {
        stop.abort();
        return true;
      },
    }
  );
  assert.equal(result.cancelled, true);
  assert.deepEqual(archivist.received, []);
});

test('backstory: Archivist already having the edit is not a conflict', async (t) => {
  const { edit, archivist } = setupPc(t, { backstory: 'One', remote: 'Two' });
  await edit('Two');
  assert.deepEqual([archivist.received, archivist.warnings], [[], []]);
  await edit('Three');
  assert.deepEqual(archivist.received, ['Three']);
});

test('backstory: a relinked Actor does not reuse what it knew of its old character', async (t) => {
  const { edit, archivist, actor, state } = setupPc(t, {
    backstory: 'One',
    remote: 'One',
  });
  await edit('Two');
  await actor.update({ [`flags.${moduleId}.archivistId`]: 'character-2' });
  await edit('Three');
  assert.deepEqual(archivist.received, ['Two', 'Three']);

  state.enabled = false;
  await edit('Four');
  state.enabled = true;
  // The new character happens to have what the old one had.
  await actor.update({ [`flags.${moduleId}.archivistId`]: 'character-3' });
  await edit('Five');
  assert.deepEqual(archivist.received, ['Two', 'Three']);
  assert.equal(archivist.warnings.length, 1);
});

test('backstory: text from Archivist or World Setup is known after a reload', async (t) => {
  for (const [name, link] of [
    [
      'projected before the Actor is linked',
      (actor) =>
        projectCharacter(actor, { id: 'character-2', backstory: '**Lore**' }),
    ],
    [
      'created by World Setup',
      (actor) => recordKnownText(actor, 'character-2', '**Lore**'),
    ],
  ]) {
    await t.test(name, async (t) => {
      const { actor, archivist, connect, edit, state } = setupPc(t, {
        backstory: 'Mine.',
        remote: '**Lore**',
      });
      const updates = t.mock.method(actor, 'update').mock;
      await link(actor);
      assert.equal(updates.callCount(), 1);
      const [changes, options] = updates.calls[0].arguments;
      assert.equal(options.render, false);
      // Players can read flags.
      assert.doesNotMatch(
        JSON.stringify(
          Object.entries(changes).filter(([key]) => key.startsWith('flags.'))
        ),
        /Lore/
      );
      await actor.update({ [`flags.${moduleId}.archivistId`]: 'character-2' });
      state.enabled = false;
      await edit('Edited while sync was off');
      state.enabled = true;
      connect();
      await edit('Edited');
      assert.deepEqual(archivist.received, ['Edited']);
      assert.deepEqual(archivist.warnings, []);
    });
  }
});

test('backstory: failing to store what Archivist has does not stop sync', async (t) => {
  const { edit, archivist, actor } = setupPc(t, {
    backstory: 'One',
    remote: 'One',
  });
  const { update } = actor;
  actor.update = async function (changes, options) {
    if (!Object.hasOwn(changes, field)) throw new Error('no permission');
    return update.call(this, changes, options);
  };
  await edit('Two');
  await edit('Three');
  assert.deepEqual(archivist.received, ['Two', 'Three']);
  assert.deepEqual(archivist.warnings, []);
});

test('backstory: a GM that takes over continues from what the other GM sent', async (t) => {
  const { edit, connect, state, archivist } = setupPc(t, {
    backstory: 'One',
    remote: 'One',
  });
  connect(1);
  await edit('Two');
  state.activeGM = 1;
  await edit('Three');
  assert.deepEqual(archivist.received, ['Two', 'Three']);
  assert.deepEqual(archivist.warnings, []);
});

/** An Archivist character sheet whose text is `text`. */
function setupSheet(t, { text, remote }) {
  const archivist = setupArchivist(t, { description: remote });
  const page = {
    type: 'text',
    text: { format: 1, content: text },
    flags: {},
    getFlag(scope, key) {
      return this.flags[scope]?.[key];
    },
    async update(changes) {
      for (const [path, value] of Object.entries(changes)) {
        const [, scope, key] = path.split('.');
        (this.flags[scope] ??= {})[key] = value;
      }
    },
  };
  return {
    archivist,
    page,
    /** Save an edit, without waiting for it. */
    save(after, before = Utils.toMarkdownForPage(page)) {
      page.text.content = after;
      return saveCharacterDescription(
        { archivistApi: archivist.api, ui: archivist.ui, apiKey: 'key' },
        'character-1',
        { before, after, name: 'Elowen', page }
      );
    },
  };
}

test('description: an edit after a failed save is sent', async (t) => {
  for (const failing of ['onPatch', 'onGet']) {
    await t.test(failing, async (t) => {
      const { save, archivist } = setupSheet(t, { text: 'v0', remote: 'v0' });
      once(archivist, failing, 500);
      save('v1');
      await archivist.settle();
      save('v2');
      await archivist.settle();
      assert.equal(archivist.received.at(-1), 'v2');
      assert.equal(archivist.remote.description, 'v2');
      assert.deepEqual(
        archivist.warnings.filter((message) => /changed/.test(message)),
        []
      );
    });
  }
});

test('description: two overlapping saves both reach Archivist in order', async (t) => {
  const { save, archivist } = setupSheet(t, { text: 'v0', remote: 'v0' });
  // The first PATCH lands after the second save has started.
  archivist.onPatch = async () => {
    archivist.onPatch = async () => 200;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return 200;
  };
  save('v1');
  while (!archivist.received.length) await setImmediate();
  assert.equal(archivist.remote.description, 'v0');
  save('v2');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['v1', 'v2']);
  assert.equal(archivist.remote.description, 'v2');
  assert.deepEqual(archivist.warnings, []);
});

test('description: of two quick saves, only the last one is sent', async (t) => {
  const { save, archivist } = setupSheet(t, { text: 'v0', remote: 'v0' });
  save('v1');
  save('v2');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['v2']);
  assert.deepEqual(archivist.warnings, []);
});

test('description: the hook and the sheet saving the same edit is no conflict', async (t) => {
  const { save, archivist } = setupSheet(t, { text: 'v0', remote: 'v0' });
  save('v1', 'v0');
  save('v1', 'v0');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['v1']);
  assert.deepEqual(archivist.warnings, []);
  save('v2');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['v1', 'v2']);
});

test('description: a save after a reload knows what Archivist last had', async (t) => {
  const { save, archivist, page } = setupSheet(t, { text: 'v0', remote: 'v0' });
  save('v1');
  await archivist.settle();
  // Edited while sync was off, so nothing saved v2.
  page.text.content = 'v2';
  save('v3');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['v1', 'v3']);

  archivist.remote.description = 'AI lore';
  save('v4');
  await archivist.settle();
  assert.equal(archivist.remote.description, 'AI lore');
  assert.equal(archivist.warnings.length, 1);
  assert.match(archivist.warnings[0], /changed in Archivist/);
});

test('description: an imported sheet knows what Archivist had', async (t) => {
  const { save, archivist, page } = setupSheet(t, {
    text: 'v1',
    remote: '**v0**',
  });
  assert.equal(sheetTextFlags('location', 'character-1', '**v0**'), undefined);
  page.flags[moduleId] = sheetTextFlags('npc', 'character-1', '**v0**');
  save('v2');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['v2']);
});

test('description: retyping an emptied sheet is no conflict', async (t) => {
  const { save, archivist } = setupSheet(t, { text: 'v0', remote: 'v0' });
  save('');
  await archivist.settle();
  assert.deepEqual(archivist.received, []);
  save('v1');
  await archivist.settle();
  assert.deepEqual(archivist.received, ['v1']);
  assert.deepEqual(archivist.warnings, []);
});
