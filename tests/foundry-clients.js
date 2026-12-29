import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { register } from 'node:module';
import { setImmediate } from 'node:timers/promises';

export const moduleId = 'archivist-sync';
export const backstoryPath = 'system.details.biography.backstory';

// A client's query string follows its imports, so every client has its own copy
// of the module, and nothing in memory survives a reload.
register(
  `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, next) {
      const resolved = await next(specifier, context);
      const client = /\\?client=\\d+$/.exec(context.parentURL ?? '')?.[0];
      return client && resolved.url.startsWith('file:')
        ? { ...resolved, url: resolved.url + client }
        : resolved;
    }`)}`
);

const running = new AsyncLocalStorage();
/** The client whose modules are being evaluated, which has no async context. */
let loading;
let loads = 0;

for (const name of ['game', 'ui', 'Hooks'])
  Object.defineProperty(globalThis, name, {
    configurable: true,
    get: () => (running.getStore() ?? loading)?.[name],
  });

const getProperty = (object, path) =>
  path.split('.').reduce((value, key) => value?.[key], object);
const entities = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&amp;': '&' };
globalThis.window = {};
globalThis.CONST = {};
globalThis.foundry = {
  applications: {
    api: {
      ApplicationV2: class {},
      DocumentSheetV2: class {
        static DEFAULT_OPTIONS = { window: {} };
        constructor({ document } = {}) {
          this.document = document;
        }
        async render() {}
      },
      HandlebarsApplicationMixin: (Base) => Base,
    },
  },
  utils: {
    cleanHTML: (html) => html,
    // Only used for the options of settings menus.
    deepClone: () => ({}),
    mergeObject: () => ({}),
    escapeHTML: (text) =>
      text.replace(/[&<>"]/g, (character) =>
        Object.keys(entities).find((key) => entities[key] === character)
      ),
    getProperty,
    hasProperty: (object, path) => getProperty(object, path) !== undefined,
  },
};
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({
    querySelectorAll: () => [],
    set innerHTML(html) {
      this.textContent = html
        .replace(/<[^>]*>/g, '')
        .replace(/&(?:lt|gt|quot|amp);/g, (entity) => entities[entity]);
    },
  }),
};

/** Put the real API client in front of an Archivist with these characters. */
function setupArchivist(t, characters) {
  const archivist = {
    characters,
    get remote() {
      return characters['character-1'];
    },
    /** Every description or backstory that Archivist received, in order. */
    received: [],
    /** Every name that Archivist received. */
    names: [],
    warnings: [],
    /** Replace these to fail or delay a request, or to answer a PATCH. */
    onGet: async () => 200,
    onPatch: async () => 200,
    /** Answer the next request of this kind in another way. */
    once(name, answer) {
      const usual = archivist[name];
      archivist[name] = async (...args) => {
        archivist[name] = usual;
        return typeof answer === 'function' ? answer(...args) : answer;
      };
    },
    /** Let every pause and backoff pass. Bounded, so a loop cannot hang. */
    async settle(seconds = 40) {
      for (let i = 0; i <= seconds; i += 1) {
        if (i) t.mock.timers.tick(1_000);
        // Enough turns for a request and the updates that follow it.
        for (let turn = 0; turn < 10; turn += 1) await setImmediate();
      }
    },
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { setTimeout: mocked } = globalThis;
  globalThis.setTimeout = (callback, ms) =>
    mocked(AsyncResource.bind(callback), ms);
  t.after(() => (globalThis.setTimeout = mocked));
  for (const level of ['log', 'warn', 'error', 'debug'])
    t.mock.method(console, level, () => {});
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    const character = characters[url.split('/').at(-1)];
    if (method === 'GET') {
      const data = { ...character };
      const status = await archivist.onGet();
      return Response.json(status === 200 ? data : {}, { status });
    }
    const payload = JSON.parse(body);
    if (method === 'POST') {
      const id = `created-${payload.character_name}`;
      characters[id] = payload;
      return Response.json({ ...payload, id });
    }
    const { description, backstory = description } = payload;
    if (payload.character_name) archivist.names.push(payload.character_name);
    if (backstory !== undefined) archivist.received.push(backstory);
    let stored;
    const store = () => (stored ??= { ...Object.assign(character, payload) });
    const status = await archivist.onPatch(store);
    if (status instanceof Response) return status;
    return Response.json(status === 200 ? store() : {}, { status });
  });
  return archivist;
}

/** Turn `{ text: { content } }` and `{ 'text.content' }` into dot paths. */
function* leaves(changes, prefix = '') {
  for (const [key, value] of Object.entries(changes)) {
    if (value?.constructor === Object) yield* leaves(value, `${prefix}${key}.`);
    else yield [`${prefix}${key}`, value];
  }
}

/** Expand dot paths, as Foundry does before any hook sees an update. */
function expand(changes) {
  const expanded = {};
  for (const [path, value] of leaves(changes)) {
    const keys = path.split('.');
    const leaf = keys.pop();
    keys.reduce((parent, key) => (parent[key] ??= {}), expanded)[leaf] = value;
  }
  return expanded;
}

/** Apply an update like Foundry does, and return the difference it made. */
function applyUpdate(data, changes) {
  const diff = {};
  for (const [path, value] of leaves(changes)) {
    const keys = path.split('.');
    const leaf = keys.pop();
    const node = keys.reduce((parent, key) => (parent[key] ??= {}), data);
    const isDeletion = leaf.startsWith('-=');
    if (JSON.stringify(node[leaf]) === JSON.stringify(value) && !isDeletion)
      continue;
    if (isDeletion) delete node[leaf.slice(2)];
    else node[leaf] = structuredClone(value);
    keys.reduce((parent, key) => (parent[key] ??= {}), diff)[leaf] = value;
  }
  return diff;
}

const flagMethods = {
  getFlag(scope, key) {
    return this.flags[scope]?.[key];
  },
  setFlag(scope, key, value) {
    return this.update({ [`flags.${scope}.${key}`]: value });
  },
  unsetFlag(scope, key) {
    return this.update({ [`flags.${scope}.-=${key}`]: null });
  },
};

/** A document that only one client has. */
export const createDocument = (data) =>
  Object.assign(data, flagMethods, {
    async update(changes) {
      applyUpdate(data, changes);
    },
  });

/**
 * A world that several GMs have open. The server keeps one stored document,
 * every client has its own copy, and every client's hooks see each update.
 */
async function setupWorld(t, { archivist, stored, type, link, gms }) {
  const clients = [];
  const state = { enabled: true, activeGM: 0 };
  const settings = () => ({
    apiKey: 'key',
    selectedWorldId: 'campaign-1',
    realtimeSyncEnabled: state.enabled,
  });

  /** Open the world as a GM. A second time for the same GM is a reload. */
  async function connect(gm) {
    const hooks = {};
    const on = (name, callback) => (hooks[name] ??= []).push(callback);
    const doc = Object.assign(structuredClone(stored), flagMethods, {
      update: (changes, options) => update(gm, changes, options),
      ...link,
    });
    const client = {
      doc,
      Hooks: { on, once: on, callAll() {} },
      ui: {
        notifications: {
          info() {},
          warn: (message) => archivist.warnings.push(message),
          error: (message) => archivist.warnings.push(message),
        },
      },
      game: {
        system: { id: 'pf2e' },
        i18n: { localize: (key) => key },
        user: { id: `gm-${gm}`, isGM: true },
        users: {
          get activeGM() {
            return { id: `gm-${state.activeGM}` };
          },
        },
        settings: {
          register() {},
          registerMenu() {},
          get: (_scope, key) => settings()[key],
          set: async () => {},
        },
        actors: new Map(type === 'Actor' ? [[doc.id, doc]] : []),
        journal: new Map(doc.parent ? [[doc.parent.id, doc.parent]] : []),
      },
      /** Run something in this GM's client. */
      run: (action) => running.run(client, action),
      call: (name, ...args) =>
        client.run(() => hooks[name]?.map((callback) => callback(...args))),
    };
    if (doc.parent) doc.parent = { ...doc.parent, pages: { contents: [doc] } };
    if (doc.parent) client.game.journal.set(doc.parent.id, doc.parent);
    client.game.actors[Symbol.iterator] = client.game.actors.values;
    const query = `?client=${(loads += 1)}`;
    client.load = async (path) => {
      loading = client;
      try {
        return await import(`../scripts/${path}${query}`);
      } finally {
        loading = undefined;
      }
    };
    await client.load('archivist-sync.js');
    await Promise.all(client.call('ready'));
    clients[gm] = client;
  }

  async function update(gm, data, options = {}) {
    const changes = expand(data);
    const shared = structuredClone(options);
    clients[gm].call(`preUpdate${type}`, clients[gm].doc, changes, shared);
    // The server has to answer before any client changes its copy.
    await setImmediate();
    const diff = applyUpdate(stored, changes);
    if (!Object.keys(diff).length) return;
    for (const { doc, call } of clients) {
      applyUpdate(doc, changes);
      call(`update${type}`, doc, diff, structuredClone(shared));
    }
  }

  for (let gm = 0; gm < gms; gm += 1) await connect(gm);
  return { archivist, clients, state, connect, update };
}

/** A linked PF2e PC. Archivist has `remote` as its backstory. */
export async function setupPc(
  t,
  { backstory = '', isVisible = true, remote = '', others = {}, gms = 1 } = {}
) {
  const archivist = setupArchivist(t, {
    'character-1': { backstory: remote, description: 'AI lore' },
    ...others,
  });
  const world = await setupWorld(t, {
    archivist,
    gms,
    type: 'Actor',
    stored: {
      id: 'actor-1',
      name: 'Elowen',
      documentName: 'Actor',
      type: 'character',
      system: {
        details: {
          biography: { backstory, visibility: { backstory: isVisible } },
        },
      },
      flags: { [moduleId]: { archivistId: 'character-1' } },
    },
  });
  const type = (text, gm = world.state.activeGM) =>
    world.update(gm, { [backstoryPath]: text });
  return {
    ...world,
    type,
    async edit(...args) {
      await type(...args);
      await archivist.settle();
    },
    link: (archivistId, gm = 0) =>
      archivistId
        ? world.clients[gm].doc.setFlag(moduleId, 'archivistId', archivistId)
        : world.clients[gm].doc.unsetFlag(moduleId, 'archivistId'),
    /** Import what Archivist has, as the sync dialog does. */
    async project(gm = 0) {
      const { doc, load, run } = world.clients[gm];
      const { projectCharacter } = await load(
        'modules/projection/slot-resolver.js'
      );
      await run(() =>
        projectCharacter(doc, { id: 'character-1', ...archivist.remote })
      );
    },
  };
}

/** An Archivist character sheet. Archivist has `remote` as its description. */
export async function setupSheet(
  t,
  { text = '', format = 1, remote = '', others = {}, gms = 1 } = {}
) {
  const archivist = setupArchivist(t, {
    'character-1': { description: remote },
    ...others,
  });
  const key = format === 2 ? 'markdown' : 'content';
  const journalFlags = { sheetType: 'npc', archivistId: 'character-1' };
  const world = await setupWorld(t, {
    archivist,
    gms,
    type: 'JournalEntryPage',
    stored: {
      id: 'page-1',
      type: 'text',
      text: { format, [key]: text },
      flags: {},
    },
    link: {
      parent: {
        id: 'journal-1',
        name: 'Elowen',
        getFlag: (_scope, flag) =>
          flag === 'archivist' ? journalFlags : undefined,
      },
    },
  });
  const type = (next, gm = world.state.activeGM) =>
    world.update(gm, { text: { [key]: next } });
  return {
    ...world,
    type,
    link: (archivistId) => Object.assign(journalFlags, { archivistId }),
    async edit(...args) {
      await type(...args);
      await archivist.settle();
    },
    /** Import what Archivist has, as the sync dialog does. */
    async project(gm = 0) {
      const { load, run } = world.clients[gm];
      const { SyncDialog } = await load('dialogs/sync-dialog.js');
      const { settingsManager } = await load('modules/settings-manager.js');
      settingsManager.suppressRealtimeSync();
      const { description } = archivist.remote;
      await run(() =>
        SyncDialog.prototype._applyDiff({
          type: 'Character',
          journalId: 'journal-1',
          changes: { description: { to: description } },
        })
      );
      settingsManager.resumeRealtimeSync();
    },
    /** Open the sheet's own editor. `save` closes it with the given HTML. */
    async openEditor(gm = 0) {
      const { doc, load, run } = world.clients[gm];
      const { NPCPageSheetV2 } = await load('modules/sheets/page-sheet-v2.js');
      const sheet = run(() => new NPCPageSheetV2({ document: doc.parent }));
      await run(() => sheet._toggleEditMode());
      return {
        async save(value) {
          sheet.element = {
            querySelector: (selector) =>
              selector.startsWith('prose-mirror') ? { value } : null,
          };
          const saved = run(() => sheet._toggleEditMode());
          await archivist.settle();
          await saved;
        },
      };
    },
  };
}
