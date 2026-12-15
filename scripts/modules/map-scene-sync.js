import { CONFIG } from './config.js';
import { settingsManager } from './settings-manager.js';
import { archivistApi } from '../services/archivist-api.js';

const TEXT = 'ARCHIVIST_SYNC.MapSync';
const FLAG = 'mapImage';
const SOURCE = 'data';
const UPLOAD_TIMEOUT_MS = 30_000;
const DEFAULTS = {
  base_image: true,
  pins: 'none',
  paths: false,
  regions: false,
  labels: false,
  fog: true,
  grid: false,
  visibility: 'public',
};
const TOGGLES = {
  base_image: 'BaseImage',
  paths: 'Paths',
  regions: 'Regions',
  labels: 'Labels',
  fog: 'Fog',
  grid: 'Grid',
};
let busy = false;

const translate = (key) => game.i18n.localize(`${TEXT}.${key}`);
const hasAccess = () =>
  game.user?.isGM &&
  game.user.can('FILES_UPLOAD') &&
  settingsManager.isApiConfigured() &&
  settingsManager.isWorldSelected();

function addField(parent, title, control) {
  const row = document.createElement('label');
  row.className = 'form-group';
  const label = document.createElement('span');
  label.textContent = title;
  row.append(label, control);
  parent.append(row);
}

function selectField(parent, key, name, choices) {
  const select = document.createElement('select');
  select.name = name;
  for (const [value, title] of choices) select.add(new Option(title, value));
  addField(parent, translate(key), select);
  return select;
}

function paragraph(text) {
  const node = document.createElement('p');
  node.textContent = text;
  return node;
}

function confirm(key, message) {
  const content = document.createElement('div');
  content.append(paragraph(message));
  return foundry.applications.api.DialogV2.wait({
    window: { title: translate(key) },
    content,
    modal: true,
    rejectClose: false,
    buttons: [
      {
        action: 'cancel',
        label: translate('Cancel'),
        default: true,
        callback: () => false,
      },
      { action: 'proceed', label: translate('Continue'), callback: () => true },
    ],
  });
}

function mapChoices(maps) {
  const counts = new Map();
  for (const { name } of maps) counts.set(name, (counts.get(name) ?? 0) + 1);
  return maps.map(({ id, name, width, height }) => {
    const size = width > 0 && height > 0 ? ` (${width} × ${height})` : '';
    const suffix = counts.get(name) > 1 ? ` · ${id}` : '';
    return [id, `${name}${size}${suffix}`];
  });
}

async function chooseImage(campaignId, maps, players, scene, levels) {
  const content = document.createElement('div');
  if (scene)
    content.append(
      paragraph(game.i18n.format(`${TEXT}.Destination`, { name: scene.name }))
    );
  if (scene)
    selectField(
      content,
      'Level',
      'levelId',
      levels.map(({ id, name }) => [id, name])
    );
  selectField(content, 'Map', 'mapId', [
    ['', translate('ChooseMap')],
    ...mapChoices(maps),
  ]).required = true;
  selectField(content, 'Visibility', 'visibility', [
    ['public', translate('Public')],
    ['gm', translate('GM')],
    ...players.map(({ id, name }) => [
      `player:${id}`,
      game.i18n.format(`${TEXT}.Player`, { name }),
    ]),
  ]);
  selectField(content, 'Pins', 'pins', [
    ['none', translate('NoPins')],
    ['pins', translate('PinsOnly')],
    ['labels', translate('PinNames')],
  ]);
  for (const [name, key] of Object.entries(TOGGLES)) {
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.name = name;
    checkbox.checked = DEFAULTS[name];
    addField(content, translate(key), checkbox);
  }

  const action = scene ? 'Update' : 'Create';
  return foundry.applications.api.DialogV2.wait({
    window: { title: translate(action) },
    content,
    modal: true,
    rejectClose: false,
    render: (_event, dialog) => {
      const fields = dialog.element.querySelector('form').elements;
      const onLevelChange = () => {
        const level = levels.find(({ id }) => id === fields.levelId?.value);
        const saved = level?.getFlag(CONFIG.MODULE_ID, FLAG);
        const sameCampaign = saved?.campaignId === campaignId;
        const locationId = scene?.getFlag(CONFIG.MODULE_ID, 'archivistId');
        const linkedMaps = locationId
          ? maps.filter((map) => map.location_id === locationId)
          : [];
        const mapId = sameCampaign
          ? saved.mapId
          : linkedMaps.length === 1
            ? linkedMaps[0].id
            : '';
        fields.mapId.value = maps.some(({ id }) => id === mapId) ? mapId : '';
        const options =
          sameCampaign && fields.mapId.value
            ? { ...DEFAULTS, ...saved.options }
            : DEFAULTS;
        for (const name of Object.keys(TOGGLES))
          fields[name].checked = options[name];
        fields.pins.value = options.pins;
        // A repeat sync still starts in the public view.
        fields.visibility.value = DEFAULTS.visibility;
      };
      if (fields.levelId) {
        fields.levelId.value = scene.initialLevel?.id ?? levels[0].id;
        fields.levelId.addEventListener('change', onLevelChange);
      }
      onLevelChange();
    },
    buttons: [
      { action: 'cancel', label: translate('Cancel') },
      {
        action: 'apply',
        label: translate(action),
        default: true,
        callback: (_event, button) => {
          const fields = new FormData(button.form);
          const perspective = String(fields.get('visibility'));
          const playerId = perspective.startsWith('player:')
            ? perspective.slice(7)
            : null;
          return {
            mapId: fields.get('mapId'),
            levelId: fields.get('levelId'),
            options: {
              ...Object.fromEntries(
                Object.keys(TOGGLES).map((name) => [name, fields.has(name)])
              ),
              pins: fields.get('pins'),
              visibility: playerId ? 'player' : perspective,
              ...(playerId && { player_id: playerId }),
            },
          };
        },
      },
    ],
  });
}

async function saveMapImage(blob, worldId) {
  const { FilePicker } = foundry.applications.apps;
  const worldFolder = `worlds/${worldId}`;
  const folder = `${worldFolder}/archivist-maps`;
  const root = await FilePicker.browse(SOURCE, worldFolder);
  if (!root.dirs.includes(folder)) {
    try {
      await FilePicker.createDirectory(SOURCE, folder);
    } catch (error) {
      // Another client may have created it since the browse call.
      const current = await FilePicker.browse(SOURCE, worldFolder);
      if (!current.dirs.includes(folder)) throw error;
    }
  }

  // Identical renders reuse the existing file on secure contexts. A fresh name
  // on HTTP avoids replacing an asset that could be in use by other Scenes.
  let id = foundry.utils.randomID(24);
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      await blob.arrayBuffer()
    );
    id = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
  }
  const filename = `map-${id}.png`;
  const path = `${folder}/${filename}`;
  const listing = await FilePicker.browse(SOURCE, folder);
  if (listing.files.includes(path)) return path;

  const file = new File([blob], filename, { type: 'image/png' });
  let uploadTimer;
  const uploadTimeout = new Promise((_, reject) => {
    uploadTimer = setTimeout(
      () => reject(new Error(translate('UploadTimeout'))),
      UPLOAD_TIMEOUT_MS
    );
  });
  try {
    // FilePicker cannot cancel the upload. A late result never updates the Scene.
    const upload = FilePicker.upload(
      SOURCE,
      folder,
      file,
      {},
      { notify: false }
    );
    // A late failure after the timeout wins the race must not go unhandled.
    upload.catch(() => {});
    const uploaded = await Promise.race([upload, uploadTimeout]);
    if (uploaded?.path !== path) throw new Error(translate('UploadFailed'));
    return path;
  } finally {
    clearTimeout(uploadTimer);
  }
}

async function imageDimensions(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    return { width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

async function syncSceneMap(scene = null) {
  if (!hasAccess() || busy) return;
  busy = true;
  try {
    const apiKey = settingsManager.getApiKey();
    const campaignId = settingsManager.getSelectedWorldId();
    const worldId = game.world.id;
    const levels = scene ? scene.getEmbeddedCollection('Level').contents : [];
    if (scene && !levels.length) throw new Error(translate('MissingLevel'));
    const sceneWidth = scene?.width;
    const sceneHeight = scene?.height;
    const snapshots = new Map(
      levels.map((level) => [level.id, level.background?.src])
    );
    const [maps, players] = await Promise.all([
      archivistApi.listMaps(apiKey, campaignId),
      archivistApi.listMapPerspectives(apiKey, campaignId).catch(() => []),
    ]);
    if (!maps.length) throw new Error(translate('NoMaps'));

    const choice = await chooseImage(campaignId, maps, players, scene, levels);
    if (!choice || typeof choice !== 'object') return;
    const { mapId, levelId, options } = choice;
    const map = maps.find(({ id }) => id === mapId);
    if (!map) return;
    if (options.visibility !== 'public' || !options.fog) {
      if (!(await confirm('SharingTitle', translate('SharingWarning')))) return;
    }

    const validateDestination = () => {
      if (
        !hasAccess() ||
        game.world.id !== worldId ||
        settingsManager.getSelectedWorldId() !== campaignId ||
        settingsManager.getApiKey() !== apiKey
      ) {
        throw new Error(translate('CampaignChanged'));
      }
      if (!scene) return null;
      const current = game.scenes.get(scene.id);
      const level = current?.getEmbeddedDocument('Level', levelId);
      if (
        !level ||
        level.background?.src !== snapshots.get(levelId) ||
        current.width !== sceneWidth ||
        current.height !== sceneHeight
      ) {
        throw new Error(translate('LevelChanged'));
      }
      return level;
    };

    validateDestination();
    const blob = await archivistApi.fetchMapImage(apiKey, mapId, options);
    const dimensions = await imageDimensions(blob);
    validateDestination();
    if (
      scene &&
      (dimensions.width !== sceneWidth || dimensions.height !== sceneHeight)
    ) {
      const message = game.i18n.format(`${TEXT}.DimensionsWarning`, {
        ...dimensions,
        sceneWidth,
        sceneHeight,
      });
      if (!(await confirm('DimensionsTitle', message))) return;
    }
    validateDestination();
    const path = await saveMapImage(blob, worldId);
    const level = validateDestination();
    const { player_id: _playerId, ...savedOptions } = options;
    const flag = { campaignId, mapId, options: savedOptions, ...dimensions };
    if (level) {
      await level.update({
        'background.src': path,
        [`flags.${CONFIG.MODULE_ID}.${FLAG}`]: flag,
      });
      if (level.background?.src !== path)
        throw new Error(translate('UpdateFailed'));
    } else {
      const created = await Scene.create({
        name: map.name,
        ...dimensions,
        active: false,
        navigation: false,
        ...(options.grid && map.encounter_grid ? { grid: { alpha: 0 } } : {}),
        levels: [
          {
            name: translate('Ground'),
            background: { src: path },
            flags: { [CONFIG.MODULE_ID]: { [FLAG]: flag } },
          },
        ],
      });
      if (!created) throw new Error(translate('UpdateFailed'));
    }
    ui.notifications.info(translate('Complete'));
  } catch (error) {
    ui.notifications.error(`${translate('Failed')} ${error.message}`, {
      clean: true,
    });
  } finally {
    busy = false;
  }
}

export function registerMapSceneSync() {
  Hooks.on('renderSceneDirectory', (_app, root) => {
    if (!hasAccess()) return;
    const header = root.querySelector('.directory-header');
    if (!header || header.querySelector('.archivist-map-scene-import')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'archivist-map-scene-import';
    button.textContent = translate('Create');
    button.addEventListener('click', () => syncSceneMap());
    header.append(button);
  });

  Hooks.on('getSceneContextOptions', (_app, menu) => {
    const getScene = (target) => {
      const row = target.closest(
        '[data-document-id], [data-entry-id], [data-scene-id]'
      );
      const id =
        row?.dataset.documentId ?? row?.dataset.entryId ?? row?.dataset.sceneId;
      return game.scenes.get(id);
    };
    menu.push({
      label: `${TEXT}.Update`,
      icon: 'fa-solid fa-map',
      visible: (target) => hasAccess() && Boolean(getScene(target)),
      onClick: (_event, target) => {
        const scene = getScene(target);
        if (scene) return syncSceneMap(scene);
      },
    });
  });
}
