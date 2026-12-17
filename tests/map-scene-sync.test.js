import { File } from 'node:buffer';
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerMapSceneSync } from '../scripts/modules/map-scene-sync.js';
import { settingsManager } from '../scripts/modules/settings-manager.js';
import {
  archivistApi,
  ArchivistApiService,
} from '../scripts/services/archivist-api.js';

const options = {
  base_image: true,
  pins: 'labels',
  paths: false,
  regions: false,
  labels: true,
  fog: true,
  grid: true,
  visibility: 'public',
};
const map = {
  id: 'map_1',
  name: 'Cave',
  campaign_id: 'campaign_1',
  location_id: 'loc_1',
  encounter_grid: {
    type: 'square',
    cell_size_km: 0.001524,
    origin: { x: 0, y: 0 },
  },
};
const folder = 'worlds/test-world/archivist-maps';

test('map image download uses the authenticated PNG route and sends explicit export choices', async (t) => {
  const api = new ArchivistApiService();
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response('png', {
        headers: { 'Content-Type': 'image/png' },
      })
  );
  const blob = await api.fetchMapImage('test-key', 'map/id', options);
  const [url, request] = fetch.mock.calls[0].arguments;
  assert.equal(new URL(url).pathname, '/v1/maps/map%2Fid/image');
  assert.deepEqual(
    Object.fromEntries(new URL(url).searchParams),
    Object.fromEntries(
      Object.entries(options).map(([key, value]) => [key, String(value)])
    )
  );
  assert.equal(request.headers['x-api-key'], 'test-key');
  assert.equal(request.redirect, 'error');
  assert.equal(await blob.text(), 'png');
});

function mockFoundry(t, archivistMap = map) {
  const calls = { created: [], uploads: [], updates: [], errors: [] };
  const hooks = new Map();
  const level = {
    id: 'level_1',
    name: 'Second Floor',
    background: { src: 'earlier.png' },
    async update(changes) {
      calls.updates.push(changes);
      this.background.src = changes['background.src'];
      return this;
    },
  };
  const untouchedLevel = {
    id: 'ground',
    name: 'Ground',
    background: { src: 'ground.png' },
  };
  const scene = {
    id: 'scene_1',
    name: 'Living Dungeon',
    height: 800,
    width: 1000,
    initialLevel: untouchedLevel,
    getEmbeddedCollection: () => ({ contents: [untouchedLevel, level] }),
    getEmbeddedDocument: (_type, id) =>
      id === level.id ? level : untouchedLevel,
  };
  const choice = { mapId: map.id, levelId: level.id, options: { ...options } };
  const element = () => ({ append() {}, add() {}, querySelector() {} });
  Object.assign(globalThis, {
    File,
    Option: function Option() {},
    Hooks: { on: (name, cb) => hooks.set(name, cb) },
    document: { createElement: element },
    game: {
      user: { isGM: true, can: () => true },
      world: { id: 'test-world' },
      scenes: new Map([[scene.id, scene]]),
      i18n: { localize: (key) => key, format: (key) => key },
    },
    ui: {
      notifications: {
        info() {},
        error: (message) => calls.errors.push(message),
      },
    },
    Scene: { create: async (data) => calls.created.push(data) },
    createImageBitmap: async () => ({ width: 1000, height: 800, close() {} }),
    foundry: {
      utils: { randomID: () => 'asset' },
      applications: {
        api: {
          DialogV2: {
            wait: async ({ window }) =>
              window.title.endsWith('SharingTitle') ? null : choice,
          },
        },
        apps: {
          FilePicker: {
            browse: async () => ({ dirs: [folder], files: [] }),
            upload: async (_source, path, file) => {
              const asset = `${path}/${file.name}`;
              calls.uploads.push(asset);
              return { path: asset };
            },
          },
        },
      },
    },
  });
  t.mock.method(settingsManager, 'isApiConfigured', () => true);
  t.mock.method(settingsManager, 'isWorldSelected', () => true);
  t.mock.method(settingsManager, 'getApiKey', () => 'test-key');
  t.mock.method(settingsManager, 'getSelectedWorldId', () => map.campaign_id);
  t.mock.method(archivistApi, 'listMaps', async () => [archivistMap]);
  t.mock.method(archivistApi, 'listMapPerspectives', async () => []);
  const download = t.mock.method(
    archivistApi,
    'fetchMapImage',
    async () => new Blob(['png'])
  );
  registerMapSceneSync();
  const menu = [];
  hooks.get('getSceneContextOptions')(null, menu);
  const target = { closest: () => ({ dataset: { entryId: scene.id } }) };
  assert.equal(menu[0].visible(target), true);
  return {
    calls,
    download,
    level,
    untouchedLevel,
    choice,
    update: () => menu[0].onClick(null, target),
    create: () => {
      let click;
      const header = { querySelector() {}, append() {} };
      t.mock.method(globalThis.document, 'createElement', (tag) =>
        tag === 'button'
          ? {
              addEventListener: (_event, handler) => {
                click = handler;
              },
            }
          : element()
      );
      hooks.get('renderSceneDirectory')(null, { querySelector: () => header });
      return click();
    },
  };
}

test('map dialog initializes its nested form in Foundry v14', async (t) => {
  const { calls, create } = mockFoundry(t);
  const fields = Object.fromEntries(
    ['mapId', ...Object.keys(options)].map((name) => [name, {}])
  );
  t.mock.method(
    foundry.applications.api.DialogV2,
    'wait',
    async ({ render }) => {
      render(null, {
        form: null,
        element: {
          querySelector: (selector) =>
            selector === 'form' ? { elements: fields } : null,
        },
      });
      return null;
    }
  );

  await create();
  assert.deepEqual(calls.errors, []);
  assert.equal(fields.mapId.value, '');
  assert.equal(fields.visibility.value, 'public');
  assert.equal(fields.base_image.checked, true);
  assert.equal(fields.fog.checked, true);
  assert.equal(fields.grid.checked, false);
});

test('replacing a map updates only the chosen Level after saving its local file', async (t) => {
  const { calls, update, untouchedLevel } = mockFoundry(t);
  await update();
  assert.equal(calls.errors.length, 0);
  assert.equal(calls.created.length, 0);
  assert.equal(untouchedLevel.background.src, 'ground.png');
  assert.equal(calls.uploads.length, 1);
  assert.deepEqual(calls.updates, [
    {
      'background.src': calls.uploads[0],
      'flags.archivist-sync.mapImage': {
        campaignId: map.campaign_id,
        mapId: map.id,
        options,
        width: 1000,
        height: 800,
      },
    },
  ]);
});

test('a hung Foundry upload times out, leaves the Level alone, and allows a retry', async (t) => {
  const { calls, level, update } = mockFoundry(t);
  const picker = foundry.applications.apps.FilePicker;
  let expireUpload;
  let timerCleared = false;
  const timer = Symbol('map upload timer');
  const setTimer = globalThis.setTimeout;
  const clearTimer = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== 30_000) return setTimer(callback, delay, ...args);
    expireUpload = callback;
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => {
    if (id !== timer) return clearTimer(id);
    timerCleared = true;
  });

  let announceUpload;
  const started = new Promise((resolve) => {
    announceUpload = resolve;
  });
  let completeUpload;
  let latePath;
  const upload = t.mock.method(
    picker,
    'upload',
    (_source, directory, file) =>
      new Promise((resolve) => {
        completeUpload = () => {
          latePath = `${directory}/${file.name}`;
          resolve({ path: latePath });
        };
        announceUpload();
      })
  );
  t.mock.method(picker, 'browse', async () => ({
    dirs: [folder],
    files: latePath ? [latePath] : [],
  }));

  const attempt = update();
  await started;
  expireUpload();
  await attempt;
  assert.match(calls.errors[0], /UploadTimeout/);
  assert.equal(timerCleared, true);
  assert.equal(level.background.src, 'earlier.png');
  assert.equal(calls.updates.length, 0);

  // The original FilePicker request can still finish after the timeout.
  completeUpload();
  await Promise.resolve();
  assert.equal(calls.updates.length, 0);

  await update();
  assert.equal(upload.mock.callCount(), 1);
  assert.equal(calls.updates.length, 1);
  assert.equal(level.background.src, latePath);
});

test('new Scene is inactive and sized from the PNG rendition', async (t) => {
  const { calls, create } = mockFoundry(t);
  await create();
  assert.equal(calls.errors.length, 0);
  assert.equal(calls.updates.length, 0);
  assert.equal(calls.created[0].width, 1000);
  assert.equal(calls.created[0].height, 800);
  assert.equal(calls.created[0].active, false);
  assert.equal(calls.created[0].navigation, false);
  assert.deepEqual(calls.created[0].grid, { alpha: 0 });
  assert.equal(calls.created[0].levels[0].background.src, calls.uploads[0]);
});

test('a new Scene uses the native grid defaults if the PNG has no requested grid', async (t) => {
  const { calls, choice, create } = mockFoundry(t);
  choice.options.grid = false;
  await create();
  assert.equal(calls.created[0].grid, undefined);
});

test('a new Scene keeps its native grid when the selected map has no calibrated grid', async (t) => {
  const { calls, create, download } = mockFoundry(t, {
    ...map,
    encounter_grid: null,
  });
  await create();
  assert.equal(download.mock.calls[0].arguments[2].grid, true);
  assert.equal(calls.created[0].grid, undefined);
});

test('declining a GM export prevents the download and upload', async (t) => {
  const { calls, choice, download, update } = mockFoundry(t);
  choice.options.visibility = 'gm';
  await update();
  assert.equal(download.mock.callCount(), 0);
  assert.equal(calls.uploads.length, 0);
  assert.equal(calls.updates.length, 0);
});

test('a background edited during download wins over a stale import', async (t) => {
  const { calls, level, download, update } = mockFoundry(t);
  download.mock.mockImplementation(async () => {
    level.background.src = 'other-gm.png';
    return new Blob(['png']);
  });
  await update();
  assert.equal(calls.errors.length, 1);
  assert.equal(calls.uploads.length, 0);
  assert.equal(calls.updates.length, 0);
  assert.equal(level.background.src, 'other-gm.png');
});
