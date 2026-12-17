import assert from 'node:assert/strict';
import test from 'node:test';

const catalog = {
  dropByUuid: new Map(),
  syncByUuid: new Map(),
};

globalThis.foundry = {
  applications: {
    api: {
      DocumentSheetV2: class {
        static DEFAULT_OPTIONS = { window: {} };
        async _onRender() {}
      },
      HandlebarsApplicationMixin: (Base) => Base,
    },
  },
  utils: {
    escapeHTML: (text) =>
      String(text)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;'),
    randomID: () => 'test-id',
    fromUuidSync: (uuid) => {
      const key = String(uuid);
      if (!key.includes('.')) {
        throw new Error(`bare id is not a uuid: ${key}`);
      }
      return catalog.syncByUuid.get(key) || null;
    },
  },
};
globalThis.game = {
  user: { isGM: true },
  journal: { contents: [] },
  actors: { contents: [], get: () => null },
  scenes: { contents: [], get: () => null },
  items: { contents: [] },
};
globalThis.fromUuid = async (uuid) =>
  catalog.dropByUuid.get(String(uuid)) || null;
globalThis.ui = { notifications: { info() {}, warn() {}, error() {} } };
globalThis.Hooks = { on() {}, callAll() {} };
globalThis.document = {
  createElement() {
    const image = { src: '' };
    const openButton = {
      addEventListener(_type, handler) {
        this.click = handler;
      },
    };
    return {
      className: '',
      innerHTML: '',
      dataset: {},
      style: {},
      children: [],
      querySelector(selector) {
        if (selector === 'img') return image;
        if (selector === '[data-action="open-linked-item"]') return openButton;
        return null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
    };
  },
};

const { ItemPageSheetV2 } = await import(
  '../scripts/modules/sheets/page-sheet-v2.js'
);

function sheetRoot() {
  const dropTarget = {
    style: {},
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
  };
  const cardWrap = {
    children: [],
    _html: '',
    set innerHTML(value) {
      this._html = String(value);
      if (this._html === '') this.children = [];
    },
    get innerHTML() {
      return this._html;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  };
  const root = {
    classList: { add() {}, toggle() {} },
    style: {},
    dataset: {},
    listeners: {},
    dropTarget,
    cardWrap,
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    querySelector(sel) {
      if (sel === '[data-drop="item"]') return dropTarget;
      if (sel === '.linked-item-card') return cardWrap;
      if (sel === '.archivist-content') return root;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  return root;
}

function journal(flags) {
  const state = {
    flags: structuredClone(flags),
  };
  return {
    id: 'journal-1',
    name: 'Relic sheet',
    img: '',
    uuid: 'JournalEntry.journal-1',
    documentName: 'JournalEntry',
    pages: { contents: [] },
    state,
    getFlag(_module, key) {
      if (key === 'archivist') return state.flags;
      return null;
    },
    async setFlag(_module, key, value) {
      if (key === 'archivist') state.flags = value;
    },
  };
}

function itemSheet(flags) {
  const sheet = new ItemPageSheetV2();
  sheet.document = journal(flags);
  sheet.element = sheetRoot();
  sheet.render = () => {};
  return sheet;
}

function registerItem({ uuid, id, name, img, sync = null }) {
  const dropped = {
    documentName: 'Item',
    id,
    uuid,
    name,
    img,
    sheet: { render() {} },
  };
  catalog.dropByUuid.set(uuid, dropped);
  catalog.syncByUuid.set(uuid, sync || dropped);
  return dropped;
}

async function dropItem(sheet, uuid) {
  await sheet._onRender();
  const drop = sheet.element.dropTarget.listeners.drop?.[0];
  assert.equal(typeof drop, 'function');
  await drop({
    preventDefault() {},
    dataTransfer: {
      getData() {
        return JSON.stringify({ type: 'Item', uuid });
      },
    },
  });
}

function cardHtml(sheet) {
  return sheet.element.cardWrap.children[0]?.innerHTML || '';
}

async function observe(sheet) {
  const context = await sheet._prepareContext();
  await sheet._renderActorItemCards();
  return {
    stored: sheet.document.state.flags.foundryRefs?.items || [],
    card: cardHtml(sheet),
    cardImage: sheet.element.cardWrap.children[0]?.querySelector('img').src,
    headerImage: context.setup.image,
    sheetImage: sheet._resolveSheetImage(sheet.document),
    uploadImage: sheet._resolveLocalImageForUpload(),
  };
}

function assertShowsItem(seen, { name, img }) {
  const problems = [];
  if (!seen.card.includes(name)) problems.push(`card missing ${name}`);
  if (seen.cardImage !== img) problems.push(`card image ${seen.cardImage}`);
  if (!seen.card.includes('data-action="open-linked-item"')) {
    problems.push('card missing Open');
  }
  if (!seen.card.includes('data-action="unlink-linked-item"')) {
    problems.push('card missing Unlink');
  }
  if (seen.headerImage !== img)
    problems.push(`header image ${seen.headerImage}`);
  if (seen.sheetImage !== img) problems.push(`sheet image ${seen.sheetImage}`);
  if (seen.uploadImage !== img)
    problems.push(`upload image ${seen.uploadImage}`);
  assert.deepEqual(problems, [], `stored ${JSON.stringify(seen.stored)}`);
}

test('a legacy world Item id still shows the linked card and image', async () => {
  registerItem({
    uuid: 'Item.worldSword',
    id: 'worldSword',
    name: 'Longsword',
    img: 'icons/weapons/longsword.webp',
  });
  const sheet = itemSheet({
    sheetType: 'item',
    foundryRefs: { items: ['worldSword'] },
  });
  assertShowsItem(await observe(sheet), {
    name: 'Longsword',
    img: 'icons/weapons/longsword.webp',
  });
});

test('dropping a world Item still shows that item after the sheet reloads', async () => {
  registerItem({
    uuid: 'Item.worldBow',
    id: 'worldBow',
    name: 'Shortbow',
    img: 'icons/weapons/shortbow.webp',
  });
  const sheet = itemSheet({
    sheetType: 'item',
    foundryRefs: { actors: [], items: [], scenes: [], journals: [] },
  });
  await dropItem(sheet, 'Item.worldBow');
  const reloaded = itemSheet(sheet.document.state.flags);
  const seen = await observe(reloaded);
  assert.deepEqual(seen.stored, ['worldBow']);
  assertShowsItem(seen, {
    name: 'Shortbow',
    img: 'icons/weapons/shortbow.webp',
  });
});

test('dropping an Actor-owned Item shows that item after the sheet reloads', async () => {
  registerItem({
    uuid: 'Actor.hero.Item.sunblade',
    id: 'sunblade',
    name: 'Sunblade',
    img: 'icons/weapons/sunblade.webp',
  });
  const sheet = itemSheet({
    sheetType: 'item',
    foundryRefs: { actors: [], items: [], scenes: [], journals: [] },
  });
  await dropItem(sheet, 'Actor.hero.Item.sunblade');
  const reloaded = itemSheet(sheet.document.state.flags);
  assertShowsItem(await observe(reloaded), {
    name: 'Sunblade',
    img: 'icons/weapons/sunblade.webp',
  });
});

test('a linked compendium Item shows index data and opens its sheet after reload', async () => {
  const uuid = 'Compendium.dnd5e.equipment.Item.bagOfHolding';
  const item = registerItem({
    uuid,
    id: 'bagOfHolding',
    name: 'Bag of Holding',
    img: 'icons/containers/bag.webp',
    sync: {
      name: 'Bag of Holding',
      img: 'icons/containers/bag.webp',
      uuid,
    },
  });
  const renderCalls = [];
  item.sheet.render = (force) => renderCalls.push(force);
  const sheet = itemSheet({
    sheetType: 'item',
    foundryRefs: { actors: [], items: [], scenes: [], journals: [] },
  });
  await dropItem(sheet, uuid);
  const reloaded = itemSheet(sheet.document.state.flags);
  assertShowsItem(await observe(reloaded), {
    name: 'Bag of Holding',
    img: 'icons/containers/bag.webp',
  });
  const card = reloaded.element.cardWrap.children[0];
  const openButton = card.querySelector('[data-action="open-linked-item"]');
  await openButton.click({ preventDefault() {} });
  assert.deepEqual(renderCalls, [true]);
});
