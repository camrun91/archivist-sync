import assert from 'node:assert/strict';
import { test } from 'node:test';

const savedGlobals = {
  Hooks: globalThis.Hooks,
  foundry: globalThis.foundry,
  game: globalThis.game,
  CONFIG: globalThis.CONFIG,
  CONST: globalThis.CONST,
  window: globalThis.window,
};

test.after(() => {
  for (const [key, value] of Object.entries(savedGlobals)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

const hookHandlers = [];
globalThis.Hooks = {
  on: (name, fn) => {
    hookHandlers.push({ name, fn });
  },
};

globalThis.foundry = {
  applications: {
    api: {
      ApplicationV2: class {},
      HandlebarsApplicationMixin: (Base) => Base,
    },
  },
  utils: {
    escapeHTML: (text) =>
      String(text)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;'),
    getProperty: (obj, path) =>
      String(path)
        .split('.')
        .reduce((acc, k) => (acc && k in acc ? acc[k] : undefined), obj),
    hasProperty: (obj, path) => {
      try {
        return (
          foundry.utils.getProperty(obj, path) !== undefined ||
          String(path)
            .split('.')
            .reduce((acc, k) => acc && typeof acc === 'object' && k in acc, obj) !==
            undefined
        );
      } catch (_) {
        return false;
      }
    },
    randomID: () => 'test-id',
  },
};
globalThis.window = {};
globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { OWNER: 3 } };

const { Utils } = await import('../scripts/modules/utils.js');
const { getAdapter } = await import(
  '../scripts/modules/projection/adapter-registry.js'
);
const { pickDescriptionSlot, projectDescription } = await import(
  '../scripts/modules/projection/slot-resolver.js'
);

function setSystemItemTypes(types) {
  globalThis.CONFIG = {
    Item: {
      documentClass: {
        metadata: { types: [...types] },
      },
    },
  };
  globalThis.game = {
    system: { id: 'pf2e', model: { Item: Object.fromEntries(types.map((t) => [t, {}])) } },
    users: { contents: [] },
  };
}

test('markdownToStoredHtml sanitizes with foundry.utils.cleanHTML', (t) => {
  const prevClean = globalThis.foundry.utils.cleanHTML;
  const cleanHtmlCalls = [];
  globalThis.foundry.utils.cleanHTML = (html) => {
    cleanHtmlCalls.push(String(html));
    return `<clean>${html}</clean>`;
  };
  t.after(() => {
    if (prevClean === undefined) delete globalThis.foundry.utils.cleanHTML;
    else globalThis.foundry.utils.cleanHTML = prevClean;
  });

  cleanHtmlCalls.length = 0;
  delete globalThis.foundry.utils.TextEditor;
  const md = '# Title';
  const out = Utils.markdownToStoredHtml(md);
  assert.ok(out.includes('<clean>'), out);
  assert.equal(cleanHtmlCalls.length, 1);
  assert.ok(!('TextEditor' in (globalThis.foundry.utils || {})));

  cleanHtmlCalls.length = 0;
  const stored = '<p>Already HTML</p>';
  const storedOut = Utils.markdownToStoredHtml(stored);
  assert.ok(storedOut.includes('<clean>'));
  assert.equal(cleanHtmlCalls.length, 1);
  assert.equal(cleanHtmlCalls[0], stored);
});

test('resolveActorPlayerName uses system.details.player when set', () => {
  globalThis.game = { users: { contents: [] } };
  assert.equal(
    Utils.resolveActorPlayerName({
      id: 'a1',
      type: 'character',
      system: { details: { player: '  Alice  ' } },
    }),
    'Alice'
  );
});

test('resolveActorPlayerName matches assigned user.character and skips GM listed first', () => {
  globalThis.game = {
    users: {
      contents: [
        { id: 'gm', name: 'GM', isGM: true, character: { id: 'pc1' } },
        { id: 'u1', name: 'Bob', isGM: false, character: { id: 'pc1' } },
      ],
    },
  };
  assert.equal(
    Utils.resolveActorPlayerName({ id: 'pc1', type: 'character', system: {} }),
    'Bob'
  );
});

test('resolveActorPlayerName prefers explicit ownership over inherited default OWNER', () => {
  globalThis.game = {
    users: {
      contents: [
        { id: 'gm', name: 'GM', isGM: true },
        { id: 'u1', name: 'Alice', isGM: false },
        { id: 'u2', name: 'Carol', isGM: false },
      ],
    },
  };
  const actor = {
    id: 'pc2',
    type: 'character',
    system: {},
    ownership: { default: 3, u2: 3 },
    testUserPermission: (user, level) =>
      level === 'OWNER' && (user.id === 'u1' || user.id === 'u2'),
  };
  assert.equal(Utils.resolveActorPlayerName(actor), 'Carol');
});

test('resolveActorPlayerName uses testUserPermission only when no explicit owners', () => {
  globalThis.game = {
    users: {
      contents: [
        { id: 'gm', name: 'GM', isGM: true },
        { id: 'u2', name: 'Carol', isGM: false },
      ],
    },
  };
  const actor = {
    id: 'pc3',
    type: 'character',
    system: {},
    ownership: { default: 3 },
    testUserPermission: (user, level) => level === 'OWNER' && user.id === 'u2',
  };
  assert.equal(Utils.resolveActorPlayerName(actor), 'Carol');
});

test('resolveActorPlayerName returns empty when multiple explicit owners', () => {
  globalThis.game = {
    users: {
      contents: [
        { id: 'gm', name: 'GM', isGM: true },
        { id: 'u1', name: 'Alice', isGM: false },
        { id: 'u2', name: 'Bob', isGM: false },
      ],
    },
  };
  const actor = {
    id: 'pc4',
    type: 'character',
    system: {},
    ownership: { u1: 3, u2: 3 },
    testUserPermission: () => true,
  };
  assert.equal(Utils.resolveActorPlayerName(actor), '');
});

test('resolveActorPlayerName returns empty for unowned NPCs', () => {
  globalThis.game = {
    users: { contents: [{ id: 'u3', name: 'Dave', isGM: false }] },
  };
  assert.equal(
    Utils.resolveActorPlayerName({ id: 'npc1', type: 'npc', system: {} }),
    ''
  );
});

test('toApiCharacterPayload uses resolveActorPlayerName', () => {
  globalThis.game = {
    users: {
      contents: [{ id: 'u1', name: 'Erin', isGM: false, character: 'pc9' }],
    },
  };
  const payload = Utils.toApiCharacterPayload(
    { id: 'pc9', name: 'Hero', type: 'character', system: {} },
    'world-1'
  );
  assert.equal(payload.player_name, 'Erin');
});

test('transformActorsForSync is removed', () => {
  assert.equal(Utils.transformActorsForSync, undefined);
});

test('resolveItemType maps loot to equipment on pf2e-like type sets', () => {
  setSystemItemTypes([
    'weapon',
    'equipment',
    'treasure',
    'consumable',
    'backpack',
  ]);
  assert.equal(Utils.resolveItemType({ type: 'loot' }), 'equipment');
  assert.equal(Utils.resolveItemType({ type: 'generic' }), 'equipment');
  assert.equal(Utils.resolveItemType({ type: 'treasure' }), 'treasure');
});

test('resolveItemType keeps native loot on dnd5e-like type sets', () => {
  setSystemItemTypes(['weapon', 'equipment', 'loot', 'consumable']);
  globalThis.game.system.id = 'dnd5e';
  assert.equal(Utils.resolveItemType({ type: 'loot' }), 'loot');
});

test('getAdapter does not log to console', () => {
  globalThis.game = { system: { id: 'pf2e' } };
  let logged = false;
  const original = console.log;
  console.log = (...args) => {
    if (String(args[0] || '').includes('[Projection.AdapterRegistry]')) {
      logged = true;
    }
    original(...args);
  };
  try {
    assert.ok(getAdapter());
    assert.equal(logged, false);
  } finally {
    console.log = original;
  }
});

test('isPrivateDescriptionPath flags GM and unidentified paths', () => {
  assert.equal(Utils.isPrivateDescriptionPath('system.description.gm'), true);
  assert.equal(
    Utils.isPrivateDescriptionPath('system.identification.unidentified'),
    true
  );
  assert.equal(Utils.isPrivateDescriptionPath('system.details.privateNotes'), true);
  assert.equal(Utils.isPrivateDescriptionPath('system.description.value'), false);
});

test('isUnidentifiedItem detects PF2e identification state', () => {
  assert.equal(
    Utils.isUnidentifiedItem({
      system: { identification: { status: 'unidentified' } },
    }),
    true
  );
  assert.equal(Utils.isUnidentifiedItem({ isIdentified: false }), true);
  assert.equal(
    Utils.isUnidentifiedItem({
      system: { identification: { status: 'identified' } },
    }),
    false
  );
});

test('readItemDescription ignores GM text, unidentified text, and object coercion', () => {
  assert.equal(
    Utils.readItemDescription({
      system: {
        description: { value: 'Mysterious vial', gm: '<p>Secret</p>' },
        identification: { status: 'unidentified' },
      },
    }),
    ''
  );
  const publicMd = Utils.readItemDescription({
    system: {
      description: { value: '<p>Public</p>', gm: '<p>Secret</p>' },
    },
  });
  assert.match(publicMd, /Public/);
  assert.doesNotMatch(publicMd, /Secret/);
  assert.equal(
    Utils.readItemDescription({
      system: { description: { value: 'plain', gm: 'nope' } },
    }),
    'plain'
  );
  assert.equal(
    Utils.readItemDescription({
      system: { description: '<p>Bare string</p>' },
    }).length > 0,
    true
  );
  assert.match(
    Utils.readItemDescription({
      system: { description: '<p>Bare string</p>' },
    }),
    /Bare string/
  );
  assert.equal(
    Utils.readItemDescription({
      system: { description: { gm: '<p>Secret only</p>' } },
    }),
    ''
  );
});

test('readActorDescription skips private paths in the candidate list', () => {
  const originalPaths = Utils.getActorDescriptionReadPaths;
  Utils.getActorDescriptionReadPaths = () => [
    'system.description.gm',
    'system.details.publicNotes',
  ];
  globalThis.game = { system: { id: 'pf2e' } };
  try {
    const md = Utils.readActorDescription({
      type: 'npc',
      system: {
        description: { gm: 'GM only' },
        details: { publicNotes: 'Player safe' },
      },
    });
    assert.match(md, /Player safe/);
    assert.doesNotMatch(md, /GM only/);
  } finally {
    Utils.getActorDescriptionReadPaths = originalPaths;
  }
});

test('pickDescriptionSlot ignores hooked private item paths on isolated system', async () => {
  const register = hookHandlers.find((h) => h.name === 'archivist:registerSlot')?.fn;
  assert.ok(register);
  const isolatedId = 'handoff-slot-test';
  register(isolatedId, 'Item', {
    path: 'system.description.gm',
    weight: 500,
    html: true,
  });
  register(isolatedId, 'Item', {
    path: 'system.identification.unidentified',
    weight: 400,
    html: true,
  });

  globalThis.game = { system: { id: isolatedId } };
  const onlyPrivate = {
    documentName: 'Item',
    name: 'Cloak',
    system: {
      description: { value: '', gm: '<p>Hidden lore</p>' },
      identification: { unidentified: { data: { description: { value: 'x' } } } },
    },
  };
  const privateSlot = await pickDescriptionSlot(onlyPrivate);
  assert.equal(privateSlot.kind, 'none');

  register(isolatedId, 'Item', {
    path: 'system.description.value',
    weight: 100,
    html: true,
  });
  const withValue = {
    documentName: 'Item',
    name: 'Sword',
    system: {
      description: { value: '<p>Visible</p>', gm: '<p>Hidden lore</p>' },
    },
  };
  const valueSlot = await pickDescriptionSlot(withValue);
  assert.equal(valueSlot.kind, 'field');
  assert.equal(valueSlot.path, 'system.description.value');
});

test('projectDescription merges _source text for unidentified items', async () => {
  globalThis.game = { system: { id: 'pf2e' } };
  let updatePayload;
  const item = {
    documentName: 'Item',
    name: 'Blade',
    system: {
      description: { value: '<p>Mysterious blade</p>' },
      identification: { status: 'unidentified' },
    },
    _source: {
      system: {
        description: { value: '<p>Real sword</p>' },
        identification: { status: 'unidentified' },
      },
    },
    update: async (data) => {
      updatePayload = data;
    },
  };
  await projectDescription(item, '<p>From Archivist</p>');
  assert.ok(updatePayload);
  const next = String(updatePayload['system.description.value'] ?? '');
  assert.match(next, /Real sword/);
  assert.match(next, /From Archivist/);
  assert.doesNotMatch(next, /Mysterious blade/);
});