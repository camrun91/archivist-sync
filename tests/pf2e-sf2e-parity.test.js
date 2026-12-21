import assert from 'node:assert/strict';
import { after, test } from 'node:test';

const saved = {
  game: globalThis.game,
  foundry: globalThis.foundry,
  Hooks: globalThis.Hooks,
};

const walk = (obj, path) => {
  let cur = obj;
  for (const key of path.split('.')) {
    if (cur == null || typeof cur !== 'object' || !(key in cur)) {
      return { found: false, value: undefined };
    }
    cur = cur[key];
  }
  return { found: true, value: cur };
};

let registerSlot = null;
globalThis.Hooks = {
  on: (name, fn) => {
    if (name === 'archivist:registerSlot') registerSlot = fn;
  },
};
globalThis.foundry = {
  utils: {
    getProperty: (obj, path) => walk(obj, path).value,
    hasProperty: (obj, path) => walk(obj, path).found,
    randomID: () => 'test-op-id',
  },
};
globalThis.game = { system: { id: 'pf2e' } };

const { AdapterRegistry } =
  await import('../scripts/modules/projection/adapter-registry.js');
const { SlotResolver } =
  await import('../scripts/modules/projection/slot-resolver.js');
const { Utils } = await import('../scripts/modules/utils.js');

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

const SYSTEMS = ['pf2e', 'sf2e'];
const DESCRIPTION_TYPES = ['party', 'hazard', 'loot', 'vehicle'];
const NONEXISTENT = 'system.details.notes.description';

function useSystem(id) {
  globalThis.game = { system: { id } };
}

// Shapes follow the PF2e data models: only the prose fields each type defines.
function actorOf(type, details) {
  return {
    documentName: 'Actor',
    name: `${type} actor`,
    type,
    system: { details },
  };
}

const realistic = {
  character: (text = '') =>
    actorOf('character', { biography: { backstory: text } }),
  npc: (text = '') =>
    actorOf('npc', { publicNotes: text, privateNotes: 'gm only' }),
  description: (type, text = '') => actorOf(type, { description: text }),
};

for (const sid of SYSTEMS) {
  test(`${sid}: adapter registered with PF2e-family Actor candidates`, () => {
    useSystem(sid);
    const adapter = AdapterRegistry.getAdapter();
    assert.equal(adapter?.id, sid);
    const paths = AdapterRegistry.getCandidates('Actor').map((c) => c.path);
    assert.deepEqual(paths.slice(0, 3), [
      'system.details.biography.backstory',
      'system.details.publicNotes',
      'system.details.description',
    ]);
    const candidates = AdapterRegistry.getCandidates('Actor');
    const backIdx = paths.indexOf('system.details.biography.backstory');
    const notesIdx = paths.indexOf('system.details.publicNotes');
    const descIdx = paths.indexOf('system.details.description');
    assert.ok(backIdx >= 0 && notesIdx >= 0 && descIdx >= 0);
    assert.ok(backIdx < descIdx);
    assert.ok(notesIdx < descIdx);
    const description = candidates.find(
      (c) => c.path === 'system.details.description'
    );
    assert.equal(description?.path, 'system.details.description');
    assert.equal(description?.html, true);
    assert.ok(typeof description?.weight === 'number');
    assert.ok(!paths.includes(NONEXISTENT));
  });

  test(`${sid}: system id is matched case-insensitively`, () => {
    useSystem(sid.toUpperCase());
    assert.equal(AdapterRegistry.getAdapter()?.id, sid);
  });

  test(`${sid}: character projects into biography.backstory`, async () => {
    useSystem(sid);
    const slot = await SlotResolver.pickDescriptionSlot(realistic.character());
    assert.deepEqual(slot, {
      kind: 'field',
      path: 'system.details.biography.backstory',
      html: true,
    });
  });

  test(`${sid}: npc projects into publicNotes`, async () => {
    useSystem(sid);
    const slot = await SlotResolver.pickDescriptionSlot(realistic.npc());
    assert.deepEqual(slot, {
      kind: 'field',
      path: 'system.details.publicNotes',
      html: true,
    });
  });

  for (const type of DESCRIPTION_TYPES) {
    test(`${sid}: ${type} projects into details.description`, async () => {
      useSystem(sid);
      const slot = await SlotResolver.pickDescriptionSlot(
        realistic.description(type)
      );
      assert.deepEqual(slot, {
        kind: 'field',
        path: 'system.details.description',
        html: true,
      });
    });

    test(`${sid}: ${type} prefers details.description over fallback fields`, async () => {
      useSystem(sid);
      for (const text of ['', '<p>Text</p>']) {
        const doc = actorOf(type, {
          description: text,
          publicNotes: text,
          biography: { backstory: text, value: text },
        });
        doc.system.description = { value: text };
        const slot = await SlotResolver.pickDescriptionSlot(doc);
        assert.equal(slot.path, 'system.details.description');
      }
    });

    test(`${sid}: ${type} reads and writes details.description`, async () => {
      useSystem(sid);
      const doc = realistic.description(type, 'Party lore');
      assert.deepEqual(Utils.getActorDescriptionReadPaths(doc), [
        'system.details.description',
        'system.details.publicNotes',
        'system.description.value',
      ]);
      assert.equal(Utils.readActorDescription(doc), 'Party lore');
      assert.equal(
        Utils.getActorDescriptionWritePath(doc),
        'system.details.description'
      );
      const updates = [];
      doc.update = async (data) => updates.push(data);
      const dest = await Utils.projectActorDescription(doc, 'New lore');
      assert.equal(dest, 'system.details.description');
      assert.deepEqual(Object.keys(updates[0]), ['system.details.description']);
      assert.match(updates[0]['system.details.description'], /New lore/);
    });
  }

  test(`${sid}: character reads and writes biography.backstory`, async () => {
    useSystem(sid);
    const doc = realistic.character('Grew up in Absalom');
    assert.deepEqual(Utils.getActorDescriptionReadPaths(doc), [
      'system.details.biography.backstory',
      'system.details.publicNotes',
      'system.description.value',
    ]);
    assert.equal(Utils.readActorDescription(doc), 'Grew up in Absalom');
    assert.equal(
      Utils.getActorDescriptionWritePath(doc),
      'system.details.biography.backstory'
    );
    const updates = [];
    doc.update = async (data) => updates.push(data);
    await Utils.projectActorDescription(doc, 'Hero');
    assert.deepEqual(Object.keys(updates[0]), [
      'system.details.biography.backstory',
    ]);
  });

  test(`${sid}: npc reads and writes publicNotes`, async () => {
    useSystem(sid);
    const doc = realistic.npc('Runs the tavern');
    assert.deepEqual(Utils.getActorDescriptionReadPaths(doc), [
      'system.details.publicNotes',
      'system.description.value',
    ]);
    assert.equal(Utils.readActorDescription(doc), 'Runs the tavern');
    assert.equal(
      Utils.getActorDescriptionWritePath(doc),
      'system.details.publicNotes'
    );
    const updates = [];
    doc.update = async (data) => updates.push(data);
    await Utils.projectActorDescription(doc, 'Barkeep');
    assert.deepEqual(Object.keys(updates[0]), ['system.details.publicNotes']);
  });

  test(`${sid}: unknown actor type falls back across PF2e prose fields`, async () => {
    useSystem(sid);
    const doc = realistic.description('Mystery', 'Found in description');
    assert.deepEqual(Utils.getActorDescriptionReadPaths(doc), [
      'system.details.biography.backstory',
      'system.details.publicNotes',
      'system.details.description',
      'system.description.value',
    ]);
    assert.equal(Utils.readActorDescription(doc), 'Found in description');
    assert.equal(
      Utils.getActorDescriptionWritePath(doc),
      'system.details.publicNotes'
    );
    const updates = [];
    doc.update = async (data) => updates.push(data);
    await Utils.projectActorDescription(doc, 'Unknown');
    assert.deepEqual(Object.keys(updates[0]), ['system.details.publicNotes']);
  });

  test(`${sid}: actor type matching is case-insensitive`, async () => {
    useSystem(sid);
    const doc = realistic.description('Vehicle', 'Airship');
    assert.equal(
      Utils.getActorDescriptionWritePath(doc),
      'system.details.description'
    );
    const slot = await SlotResolver.pickDescriptionSlot(doc);
    assert.equal(slot.path, 'system.details.description');
  });

  test(`${sid}: read paths never include system.details.notes.description`, () => {
    useSystem(sid);
    for (const type of ['character', 'npc', ...DESCRIPTION_TYPES, 'mystery']) {
      const paths = Utils.getActorDescriptionReadPaths({ type });
      assert.ok(
        !paths.includes(NONEXISTENT),
        `${type} includes ${NONEXISTENT}`
      );
    }
  });
}

test('pf2e and sf2e candidate arrays are not shared', () => {
  useSystem('pf2e');
  const pf2eActor = AdapterRegistry.getCandidates('Actor');
  const pf2eItem = AdapterRegistry.getCandidates('Item');
  useSystem('sf2e');
  const sf2eActor = AdapterRegistry.getCandidates('Actor');
  const sf2eItem = AdapterRegistry.getCandidates('Item');
  assert.notEqual(pf2eActor, sf2eActor);
  assert.notEqual(pf2eItem, sf2eItem);

  assert.equal(typeof registerSlot, 'function');
  const extra = { path: 'system.details.extra', weight: 50, html: true };
  try {
    registerSlot('pf2e', 'Actor', extra);
    registerSlot('pf2e', 'Item', extra);
    assert.ok(pf2eActor.includes(extra));
    assert.ok(pf2eItem.includes(extra));
    assert.ok(!sf2eActor.includes(extra));
    assert.ok(!sf2eItem.includes(extra));
    useSystem('dnd5e');
    assert.ok(!AdapterRegistry.getCandidates('Item').includes(extra));
  } finally {
    for (const arr of [pf2eActor, pf2eItem]) {
      const i = arr.indexOf(extra);
      if (i >= 0) arr.splice(i, 1);
    }
  }
});

test('registerSlot normalizes mixed-case system ids for lookup', () => {
  const extra = {
    path: 'system.details.cocCustom',
    weight: 40,
    html: true,
  };
  const sf2eRuntime = {
    path: 'system.details.sf2eRuntime',
    weight: 41,
    html: true,
  };
  let cocSlots = null;
  let sf2eSlots = null;
  try {
    registerSlot('CoC7', 'Actor', extra);
    useSystem('CoC7');
    assert.equal(AdapterRegistry.getAdapter()?.id, 'coc7');
    cocSlots = AdapterRegistry.getCandidates('Actor');
    assert.ok(cocSlots.includes(extra));

    registerSlot('SF2E', 'Actor', sf2eRuntime);
    useSystem('SF2E');
    assert.equal(AdapterRegistry.getAdapter()?.id, 'sf2e');
    sf2eSlots = AdapterRegistry.getCandidates('Actor');
    assert.ok(sf2eSlots.includes(sf2eRuntime));
  } finally {
    if (cocSlots) {
      const i = cocSlots.indexOf(extra);
      if (i >= 0) cocSlots.splice(i, 1);
    }
    if (sf2eSlots) {
      const j = sf2eSlots.indexOf(sf2eRuntime);
      if (j >= 0) sf2eSlots.splice(j, 1);
    }
  }
});

test('constructor actor type does not break pickDescriptionSlot', async () => {
  useSystem('pf2e');
  const doc = actorOf('constructor', {
    description: 'Prose here',
    publicNotes: '',
    biography: { backstory: '' },
  });
  const slot = await SlotResolver.pickDescriptionSlot(doc);
  assert.notEqual(slot.kind, 'none');
  assert.equal(slot.path, 'system.details.description');
});

test('sf2e projectDescription merges HTML into details.description', async () => {
  useSystem('sf2e');
  const doc = realistic.description('vehicle', '<p>Existing</p>');
  const updates = [];
  doc.update = async (data) => {
    updates.push(data);
    for (const [path, value] of Object.entries(data)) {
      if (path.startsWith('flags.')) continue;
      const { found } = walk(doc, path);
      if (found) {
        let target = doc;
        const keys = path.split('.');
        for (let k = 0; k < keys.length - 1; k++) target = target[keys[k]];
        target[keys[keys.length - 1]] = value;
      }
    }
  };
  const result = await SlotResolver.projectDescription(
    doc,
    '<p>Fleet notes</p>'
  );
  assert.equal(result.target, 'field');
  assert.equal(result.path, 'system.details.description');
  assert.equal(updates.length, 1);
  const merged = updates[0]['system.details.description'];
  assert.match(merged, /Existing/);
  assert.match(merged, /Fleet notes/);
  assert.match(merged, /archivist-desc/);
});
