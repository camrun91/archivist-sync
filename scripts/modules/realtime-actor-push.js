import { CONFIG } from './config.js';
import {
  extractArchivistSection,
  hasArchivistSection,
} from './projection/merge.js';

export const DEFAULT_ACTOR_PUSH_DEBOUNCE_MS = 1000;

/**
 * The Archivist character fields that live sync sends. `projected` names the
 * update option that carries Archivist's own text when a projection writes it.
 */
const FIELDS = {
  description: {
    projected: 'projectedDescription',
    label: 'Description',
    tooLong: 'isDescriptionTooLong',
    maxLength: '10,000',
  },
  backstory: {
    projected: 'projectedBackstory',
    label: 'Backstory',
    tooLong: 'isBackstoryTooLong',
    maxLength: '20,000',
  },
};

const own = (obj, key) =>
  obj != null &&
  typeof obj === 'object' &&
  Object.prototype.hasOwnProperty.call(obj, key);

/**
 * True when an update carries the projection loop-guard marker, i.e. it was
 * written by `projectDescription` from Archivist content and must not be
 * echoed back. Accepts both the expanded diff Foundry passes to update hooks
 * and a flat dot-path update object.
 * @param {object} changes
 * @param {string} [moduleId]
 * @returns {boolean}
 */
export function hasProjectionOpMarker(changes, moduleId = CONFIG.MODULE_ID) {
  return hasOwnPath(changes, ['flags', moduleId, 'op']);
}

/**
 * Walk `segments` through `obj`, accepting any mix of nested objects and flat
 * dot-path keys (`{ system: { 'details.biography': { value } } }`).
 * @param {unknown} obj
 * @param {string[]} segments
 * @returns {boolean}
 */
function hasOwnPath(obj, segments) {
  if (!obj || typeof obj !== 'object') return false;
  for (let i = segments.length; i >= 1; i--) {
    const key = segments.slice(0, i).join('.');
    if (!own(obj, key)) continue;
    if (i === segments.length) return true;
    if (hasOwnPath(obj[key], segments.slice(i))) return true;
  }
  return false;
}

/**
 * True when `changes` writes `path`, including writes of an empty string
 * (clearing a description).
 * @param {object} changes
 * @param {string} path - dot path, e.g. `system.details.biography.value`
 * @returns {boolean}
 */
export function hasChangedPath(changes, path) {
  if (!changes || typeof changes !== 'object' || !path) return false;
  try {
    if (globalThis.foundry?.utils?.hasProperty?.(changes, path)) return true;
  } catch (_) {
    /* fall through to own-property traversal */
  }
  return hasOwnPath(changes, String(path).split('.'));
}

function readPath(doc, path) {
  try {
    const value = globalThis.foundry?.utils?.getProperty?.(doc, path);
    if (value !== undefined) return value;
  } catch (_) {
    /* fall back to manual traversal */
  }
  return String(path)
    .split('.')
    .reduce((node, key) => (node == null ? undefined : node[key]), doc);
}

async function defaultPickDescriptionSlot(doc) {
  // The adapter registry needs Foundry's Hooks when it loads.
  const { pickDescriptionSlot } = await import('./projection/slot-resolver.js');
  return pickDescriptionSlot(doc, { silent: true });
}

// Resolve the live world Actor at push time so a pending push for an Actor
// deleted during the debounce window is dropped.
function defaultResolveDoc(doc) {
  const actors = globalThis.game?.actors;
  if (!actors?.get || !doc?.id) return doc;
  return actors.get(doc.id) ?? null;
}

// Every connected client receives `updateActor`, so one GM sends for all.
function defaultIsActiveWriter() {
  const { user, users } = globalThis.game ?? {};
  return !!user?.isGM && !!user.id && users?.activeGM?.id === user.id;
}

/**
 * Create the debounced pusher behind the `updateActor` hook. Each field of a
 * character has its own timer, PATCH and projection, so syncing one of them
 * never delays, cancels or replaces the other.
 *
 * @param {object} deps
 * @param {object} deps.settingsManager - `isRealtimeSyncEnabled`, `isRealtimeSyncSuppressed`, `getApiKey`
 * @param {object} deps.archivistApi - `updateCharacter(apiKey, id, payload, { signal, shouldRetry })`
 * @param {object} deps.Utils - `toMarkdownIfHtml`, `markMarkdownPayload`, `readActorDescription`,
 *   `readActorBackstory`, `getActorBackstoryPath`, `getLegacyDescriptionPath`,
 *   `getComposedDescriptionPaths`, `isRestrictedDescriptionPath`, `stripUnrevealedSecrets`
 * @param {object} [deps.ui] - Foundry `ui` (notifications)
 * @param {(doc: object) => Promise<{kind: string, path?: string, html?: boolean}>} [deps.pickDescriptionSlot]
 * @param {(doc: object) => object | null} [deps.resolveDoc]
 * @param {() => boolean} [deps.isActiveWriter] - whether this client is the one GM that sends
 * @param {number} [deps.debounceMs]
 * @param {string} [deps.moduleId]
 * @param {typeof setTimeout} [deps.setTimeout]
 * @param {typeof clearTimeout} [deps.clearTimeout]
 */
export function createActorDescriptionPusher(deps = {}) {
  const {
    settingsManager,
    archivistApi,
    Utils,
    ui = globalThis.ui,
    pickDescriptionSlot = defaultPickDescriptionSlot,
    resolveDoc = defaultResolveDoc,
    isActiveWriter = defaultIsActiveWriter,
    debounceMs = DEFAULT_ACTOR_PUSH_DEBOUNCE_MS,
    moduleId = CONFIG.MODULE_ID,
    setTimeout: schedule = globalThis.setTimeout,
    clearTimeout: unschedule = globalThis.clearTimeout,
  } = deps;
  /**
   * @typedef {{ field: 'description'|'backstory', path: string, html: boolean }} Slot
   * Where an Actor shows one Archivist field.
   */
  // Every map below is keyed by character and field, see `keyOf`.
  /** @type {Map<string, { timer: unknown, doc: object, slot: Slot }>} */
  const pending = new Map();
  /**
   * The latest projection. `text` is Archivist's own text.
   * @type {Map<string, { text?: string }>}
   */
  const projections = new Map();
  /** @type {Map<string, Promise<void>>} */
  const inFlight = new Map();
  /**
   * Stops the retries of the latest PATCH.
   * @type {Map<string, AbortController>}
   */
  const retries = new Map();
  /**
   * What each Actor last had to send per field, to skip edits that do not
   * change it.
   * @type {WeakMap<object, Map<string, string|null>>}
   */
  const exported = new WeakMap();
  /**
   * Actors whose Archivist description an earlier version put in another field.
   * Removing it by hand does not make the remaining text newer than
   * Archivist's, so their description stays blocked until a projection moves
   * the text into the slot.
   * @type {WeakSet<object>}
   */
  const legacyBlocked = new WeakSet();

  const keyOf = (archivistId, field) => `${archivistId}/${field}`;

  const realtimeActive = () =>
    !!settingsManager?.isRealtimeSyncEnabled?.() &&
    !settingsManager?.isRealtimeSyncSuppressed?.();

  function cancelKey(key) {
    const entry = pending.get(key);
    if (!entry) return;
    unschedule(entry.timer);
    pending.delete(key);
  }

  function cancel(archivistId) {
    for (const field of Object.keys(FIELDS))
      cancelKey(keyOf(archivistId, field));
  }

  function cancelAll() {
    for (const key of pending.keys()) cancelKey(key);
  }

  /**
   * The paths whose edits may be sent to Archivist. The projection slot can be
   * a private field (PF2e NPC privateNotes), so it is not always one of them.
   * Once the slot holds an Archivist block, that block is the description, so
   * only an edit to the slot itself counts: sending anything after an edit to
   * another field could overwrite newer or fuller text in Archivist.
   */
  function outboundPaths(doc, slot) {
    if (slot.field === 'backstory') {
      // An old description block in the backstory is not backstory text.
      const isSendable =
        Utils.readActorBackstory(doc) !== null &&
        Utils.getLegacyDescriptionPath(doc) !== slot.path;
      return isSendable ? [slot.path] : [];
    }
    let paths = Utils.getComposedDescriptionPaths(doc) ?? [slot.path];
    if (hasArchivistSection(readPath(doc, slot.path), slot.html))
      paths = paths.filter((path) => path === slot.path);
    else if (legacyBlocked.has(doc)) return [];
    return paths.filter((path) => !Utils.isRestrictedDescriptionPath(path));
  }

  /** @returns {string|null} Markdown to send, or null to send nothing */
  function readOutboundText(doc, slot) {
    // Nothing sendable is not the same as empty text.
    if (!outboundPaths(doc, slot).length) return null;
    const raw = readPath(doc, slot.path);
    const hasBlock = hasArchivistSection(raw, slot.html);
    if (
      slot.field === 'description' &&
      !hasBlock &&
      Utils.getComposedDescriptionPaths(doc)
    )
      return Utils.readActorDescription(doc);
    const visible = slot.html ? Utils.stripUnrevealedSecrets(raw) : raw;
    // The GM hid the whole block inside a secret.
    if (hasBlock && !hasArchivistSection(visible, slot.html)) return null;
    const extracted = extractArchivistSection(visible, slot.html);
    return slot.html
      ? Utils.toMarkdownIfHtml(extracted)
      : String(extracted ?? '').trim();
  }

  /** @returns {Promise<Slot[]>} */
  async function findSlots(doc) {
    const slots = [];
    const slot = await pickDescriptionSlot(doc);
    if (slot?.kind === 'field' && slot.path)
      slots.push({ field: 'description', path: slot.path, html: !!slot.html });
    const backstoryPath = Utils.getActorBackstoryPath(doc);
    if (backstoryPath)
      slots.push({ field: 'backstory', path: backstoryPath, html: true });
    return slots;
  }

  /**
   * Record what an Actor would send now, so a later edit can be compared to it.
   * @param {object} doc
   * @returns {Promise<Slot[]>} where the Actor shows each Archivist field
   */
  async function track(doc) {
    // Token and compendium Actors can carry the same link as a world Actor.
    if (doc?.isToken || doc?.pack) return [];
    if (!doc?.getFlag?.(moduleId, 'archivistId')) return [];
    const slots = await findSlots(doc);
    if (Utils.getLegacyDescriptionPath(doc)) legacyBlocked.add(doc);
    exported.set(
      doc,
      new Map(slots.map((slot) => [slot.field, readOutboundText(doc, slot)]))
    );
    return slots;
  }

  async function sendLatestText(archivistId, { doc, slot }) {
    const { field } = slot;
    const key = keyOf(archivistId, field);
    let overwritten;
    for (;;) {
      if (!isActiveWriter()) return;
      // Bulk sync projects while realtime sync is suppressed, so undoing our
      // own overwrite cannot wait for it.
      if (overwritten === undefined && !realtimeActive()) return;
      const apiKey = settingsManager.getApiKey?.();
      if (!apiKey) return;
      const latestDoc = resolveDoc(doc);
      const currentId = latestDoc?.getFlag?.(moduleId, 'archivistId');
      if (currentId !== archivistId) return;

      const text = overwritten ?? readOutboundText(latestDoc, slot);
      if (text === null) return;
      const projection = projections.get(key);
      const retry = new AbortController();
      retries.set(key, retry);
      let res;
      try {
        res = await archivistApi.updateCharacter(
          apiKey,
          currentId,
          Utils.markMarkdownPayload({ [field]: text }),
          { signal: retry.signal, shouldRetry: isActiveWriter }
        );
      } finally {
        if (retries.get(key) === retry) retries.delete(key);
      }
      if (!res?.success && !res?.cancelled) {
        const { label, tooLong, maxLength } = FIELDS[field];
        if (res?.[tooLong]) {
          ui?.notifications?.error?.(
            `Failed to sync ${latestDoc?.name || res.entityName || 'character'}: ${label} exceeds the maximum length of ${maxLength} characters. Please shorten the ${field} and try again.`,
            { permanent: true }
          );
        } else {
          console.warn('[RTS] updateActor failed', res?.message || '');
        }
      }

      // An edit that never landed overwrote nothing, and Archivist may hold
      // newer text than the projection by now. A repair that never landed still
      // has an overwrite to undo.
      if (!res?.success && overwritten === undefined) return;

      // The PATCH may have overwritten a projection that arrived while it was
      // in flight. Send Archivist's text back, never the local field it was
      // projected into, unless a newer edit will replace it.
      const latest = projections.get(key);
      if (latest === projection || pending.has(key)) return;
      overwritten = latest.text;
    }
  }

  async function push(archivistId, key) {
    const entry = pending.get(key);
    if (!entry) return;

    const previousRun = inFlight.get(key) ?? Promise.resolve();
    const runPromise = previousRun
      .then(async () => {
        // Keep the edit cancellable while waiting for a previous PATCH.
        if (pending.get(key) !== entry) return;
        pending.delete(key);
        await sendLatestText(archivistId, entry);
      })
      .catch((e) => {
        console.warn('[RTS] updateActor failed', e);
      });
    inFlight.set(key, runPromise);
    try {
      await runPromise;
    } finally {
      if (inFlight.get(key) === runPromise) inFlight.delete(key);
    }
  }

  /**
   * Handle a Foundry `updateActor` event.
   * @param {object} doc - the updated Actor
   * @param {object} changes - the update diff
   * @param {object} [options] - the update options; a projection carries its Archivist text here
   */
  async function handleUpdate(doc, changes, options) {
    if (doc?.isToken || doc?.pack) return;
    const archivistId = doc?.getFlag?.(moduleId, 'archivistId');
    if (!archivistId) return;

    const isProjection = hasProjectionOpMarker(changes, moduleId);
    const texts = options?.[moduleId];
    const projectionsBefore = new Map();
    for (const [field, { projected }] of Object.entries(FIELDS)) {
      const key = keyOf(archivistId, field);
      // Without the texts, assume the projection wrote every field.
      const isProjected = isProjection && (!texts || own(texts, projected));
      // Retrying now could replace what the projection or the other GM wrote.
      if (isProjected || !isActiveWriter()) retries.get(key)?.abort();
      if (isProjected) {
        // Our own projection: do not echo it, and drop any pending push that
        // would overwrite the newer Archivist content. This runs even while
        // realtime sync is suppressed (bulk sync projects under suppression),
        // so a push queued before the bulk run cannot fire after it ends.
        projections.set(key, { text: texts?.[projected] });
        cancelKey(key);
      }
      projectionsBefore.set(field, projections.get(key));
    }
    if (isProjection) legacyBlocked.delete(doc);

    const previous = exported.get(doc);
    const slots = await track(doc);
    if (isProjection) return;
    if (!settingsManager?.getApiKey?.()) return;
    if (!realtimeActive() || !isActiveWriter()) return;
    for (const slot of slots) {
      const { field } = slot;
      const key = keyOf(archivistId, field);
      // A projection landed while the slot was resolving.
      if (projections.get(key) !== projectionsBefore.get(field)) continue;
      if (
        !outboundPaths(doc, slot).some((path) => hasChangedPath(changes, path))
      )
        continue;
      // Foundry sends the whole field when only the notes around the block change.
      const next = exported.get(doc).get(field);
      if (next === null) {
        cancelKey(key);
        continue;
      }
      const last = previous?.get(field);
      if (next === last) continue;
      // Removing text that was never sendable does not clear Archivist's.
      if (next === '' && last === null) continue;

      cancelKey(key);
      const timer = schedule(() => push(archivistId, key), debounceMs);
      pending.set(key, { timer, doc, slot });
    }
  }

  return { handleUpdate, track, cancel, cancelAll };
}
