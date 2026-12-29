import {
  checkArchivistText,
  expectFailedText,
  expectTextBeforeEdit,
  expectTexts,
  recordBaseline,
} from './archivist-text.js';
import { fillEmptyDescription } from './character-description.js';
import { CONFIG } from './config.js';
import {
  archivistSectionField,
  extractArchivistSection,
} from './projection/merge.js';

export const DEFAULT_ACTOR_PUSH_DEBOUNCE_MS = 1000;

const own = (obj, key) =>
  obj != null &&
  typeof obj === 'object' &&
  Object.prototype.hasOwnProperty.call(obj, key);

/**
 * True when an update carries the projection loop-guard marker, i.e. it was
 * written by the slot resolver from Archivist content and must not be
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

// Resolve the live world Actor at push time so a pending push for an Actor
// deleted during the debounce window is dropped.
function defaultResolveDoc(doc) {
  const actors = globalThis.game?.actors;
  if (!actors?.get || !doc?.id) return doc;
  return actors.get(doc.id) ?? null;
}

// Every connected client receives `updateActor`, so one GM sends for all.
export function isActiveGM() {
  const { user, users } = globalThis.game ?? {};
  return !!user?.isGM && !!user.id && users?.activeGM?.id === user.id;
}

/** @returns {string|null} the Archivist character that a world Actor is linked to */
function getLinkedCharacterId(doc, moduleId) {
  // Token and compendium Actors can carry the same link as a world Actor.
  if (doc?.isToken || doc?.pack) return null;
  return doc?.getFlag?.(moduleId, 'archivistId') || null;
}

const BACKSTORY_CONFLICTS = {
  unchecked:
    "Archivist's current version could not be checked. Your next edit tries again.",
  changed:
    "Archivist has a different one. Copy your edit and save the Archivist backstory in this Actor's Backstory. Wait a few seconds, then make the edit again.",
};

const isRealtimeActive = (settingsManager) =>
  !!settingsManager?.isRealtimeSyncEnabled?.() &&
  !settingsManager?.isRealtimeSyncSuppressed?.();

/**
 * Create the debounced handler that sends an edited Actor's description if
 * Archivist has none. Archivist's AI maintains the description, which holds more
 * than any Actor field, so an Actor edit must never replace it.
 *
 * @param {object} deps - as for `createActorBackstoryPusher`
 */
export function createEmptyDescriptionFiller(deps = {}) {
  const {
    settingsManager,
    archivistApi,
    Utils,
    ui = globalThis.ui,
    resolveDoc = defaultResolveDoc,
    isActiveWriter = isActiveGM,
    debounceMs = DEFAULT_ACTOR_PUSH_DEBOUNCE_MS,
    moduleId = CONFIG.MODULE_ID,
    setTimeout: schedule = globalThis.setTimeout,
    clearTimeout: unschedule = globalThis.clearTimeout,
  } = deps;
  /** @type {Map<string, unknown>} */
  const timers = new Map();

  const canSend = () =>
    isRealtimeActive(settingsManager) &&
    isActiveWriter() &&
    !!settingsManager.getApiKey?.();

  async function fill(archivistId, doc) {
    timers.delete(archivistId);
    const actor = resolveDoc(doc);
    if (!canSend() || getLinkedCharacterId(actor, moduleId) !== archivistId)
      return;
    try {
      const res = await fillEmptyDescription(
        { archivistApi, ui, apiKey: settingsManager.getApiKey() },
        archivistId,
        actor
      );
      if (res?.isDescriptionTooLong)
        ui?.notifications?.error?.(
          `Failed to sync ${actor.name}: Description exceeds the maximum length of 10,000 characters. Please shorten the description and try again.`,
          { permanent: true }
        );
    } catch (e) {
      console.warn('[RTS] updateActor description failed', e);
    }
  }

  /**
   * Handle a Foundry `updateActor` event.
   * @param {object} doc - the updated Actor
   * @param {object} changes - the update diff
   */
  function handleUpdate(doc, changes) {
    const archivistId = getLinkedCharacterId(doc, moduleId);
    if (!archivistId || hasProjectionOpMarker(changes, moduleId)) return;
    const paths = Utils.getActorDescriptionReadPaths(doc);
    if (!paths.some((path) => hasChangedPath(changes, path))) return;
    unschedule(timers.get(archivistId));
    timers.set(
      archivistId,
      schedule(() => fill(archivistId, doc), debounceMs)
    );
  }

  return { handleUpdate };
}

/**
 * Create the debounced pusher behind the `updateActor` hook. It sends a PC's
 * backstory and nothing else, and it only replaces text in Archivist that
 * Foundry knows.
 *
 * @param {object} deps
 * @param {object} deps.settingsManager - `isRealtimeSyncEnabled`, `isRealtimeSyncSuppressed`, `getApiKey`
 * @param {object} deps.archivistApi - `getCharacter`, `updateCharacter`
 * @param {object} deps.Utils - the module's `Utils`
 * @param {object} [deps.ui] - Foundry `ui` (notifications)
 * @param {(doc: object) => object | null} [deps.resolveDoc]
 * @param {() => boolean} [deps.isActiveWriter] - whether this client is the one GM that sends
 * @param {number} [deps.debounceMs]
 * @param {string} [deps.moduleId]
 * @param {typeof setTimeout} [deps.setTimeout]
 * @param {typeof clearTimeout} [deps.clearTimeout]
 */
export function createActorBackstoryPusher(deps = {}) {
  const {
    settingsManager,
    archivistApi,
    Utils,
    ui = globalThis.ui,
    resolveDoc = defaultResolveDoc,
    isActiveWriter = isActiveGM,
    debounceMs = DEFAULT_ACTOR_PUSH_DEBOUNCE_MS,
    moduleId = CONFIG.MODULE_ID,
    setTimeout: schedule = globalThis.setTimeout,
    clearTimeout: unschedule = globalThis.clearTimeout,
  } = deps;
  /** @type {Map<string, { timer: unknown, doc: object }>} */
  const pending = new Map();
  /**
   * The latest projection per character. `text` is Archivist's own text.
   * @type {Map<string, { text?: string }>}
   */
  const projections = new Map();
  /**
   * What each Actor last had to send, to skip edits that do not change it.
   * @type {WeakMap<object, string|null>}
   */
  const exported = new WeakMap();
  /** @type {Map<string, Promise<void>>} */
  const inFlight = new Map();
  /**
   * Stops the retries of the latest PATCH for each character.
   * @type {Map<string, AbortController>}
   */
  const retries = new Map();

  const realtimeActive = () => isRealtimeActive(settingsManager);

  function cancel(archivistId) {
    const entry = pending.get(archivistId);
    if (!entry) return;
    unschedule(entry.timer);
    pending.delete(archivistId);
  }

  function cancelAll() {
    for (const id of pending.keys()) cancel(id);
  }

  /** @returns {string|null} Markdown to send, or null to send nothing */
  function readOutboundBackstory(doc) {
    const backstory = Utils.readActorBackstory(doc);
    if (backstory === null) return null;
    const path = Utils.getActorBackstoryPath(doc);
    const raw = Utils.pickFirstProperty(doc, [path]);
    if (archivistSectionField(raw) !== 'backstory') return backstory;
    // Once projected, the block is the backstory and the rest is local notes.
    const visible = Utils.stripUnrevealedSecrets(raw);
    // The GM hid the whole block inside a secret.
    if (archivistSectionField(visible) !== 'backstory') return null;
    return Utils.toMarkdownIfHtml(extractArchivistSection(visible));
  }

  /** @returns {string|null} the link of a world Actor that has a backstory */
  function getLinkedId(doc) {
    const archivistId = getLinkedCharacterId(doc, moduleId);
    return archivistId && Utils.getActorBackstoryPath(doc) ? archivistId : null;
  }

  /**
   * Record what an Actor would send now, so a later edit can be compared to it.
   * @param {object} doc
   */
  function track(doc) {
    if (getLinkedId(doc)) exported.set(doc, readOutboundBackstory(doc));
  }

  async function sendLatestBackstory(archivistId, { doc }) {
    let overwritten;
    for (;;) {
      if (!isActiveWriter()) return;
      // Bulk sync projects while realtime sync is suppressed, so undoing our
      // own overwrite cannot wait for it.
      if (overwritten === undefined && !realtimeActive()) return;
      const apiKey = settingsManager.getApiKey?.();
      if (!apiKey) return;
      const latestDoc = resolveDoc(doc);
      if (latestDoc?.getFlag?.(moduleId, 'archivistId') !== archivistId) return;

      const backstory = overwritten ?? readOutboundBackstory(latestDoc);
      if (backstory === null) return;
      const projection = projections.get(archivistId);
      const retry = new AbortController();
      retries.set(archivistId, retry);
      let conflict;
      // The Actor can be edited, hidden or relinked while Archivist is checked.
      const isCurrent = () =>
        !retry.signal.aborted &&
        isActiveWriter() &&
        getLinkedId(latestDoc) === archivistId &&
        readOutboundBackstory(latestDoc) === backstory;
      const mayReplaceTheirs = async () => {
        if (overwritten !== undefined) return isActiveWriter();
        if (!isCurrent()) return false;
        const status = await checkArchivistText(
          { archivistApi, apiKey },
          {
            doc: latestDoc,
            archivistId,
            field: 'backstory',
            text: backstory,
            isCurrent,
          }
        );
        conflict = BACKSTORY_CONFLICTS[status];
        return (status === 'empty' || status === 'known') && isCurrent();
      };
      let res;
      try {
        res = await archivistApi.updateCharacter(
          apiKey,
          archivistId,
          Utils.markMarkdownPayload({ backstory }),
          { signal: retry.signal, shouldSend: mayReplaceTheirs }
        );
      } finally {
        if (retries.get(archivistId) === retry) retries.delete(archivistId);
      }
      if (res?.success) {
        await recordBaseline(latestDoc, archivistId, backstory);
      } else if (conflict) {
        ui?.notifications?.warn?.(
          `${latestDoc.name}: the backstory was saved in Foundry only, because ${conflict}`,
          { permanent: true }
        );
      } else if (!res?.cancelled) {
        expectFailedText(latestDoc, archivistId, backstory);
        if (res?.isBackstoryTooLong) {
          ui?.notifications?.error?.(
            `Failed to sync ${latestDoc?.name || res.entityName || 'character'}: Backstory exceeds the maximum length of 20,000 characters. Please shorten the backstory and try again.`,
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
      const latest = projections.get(archivistId);
      if (latest === projection || pending.has(archivistId)) return;
      overwritten = latest.text;
    }
  }

  async function push(archivistId) {
    const entry = pending.get(archivistId);
    if (!entry) return;

    const previousRun = inFlight.get(archivistId) ?? Promise.resolve();
    const runPromise = previousRun
      .then(async () => {
        // Keep the edit cancellable while waiting for a previous PATCH.
        if (pending.get(archivistId) !== entry) return;
        pending.delete(archivistId);
        await sendLatestBackstory(archivistId, entry);
      })
      .catch((e) => {
        console.warn('[RTS] updateActor failed', e);
      });
    inFlight.set(archivistId, runPromise);
    try {
      await runPromise;
    } finally {
      if (inFlight.get(archivistId) === runPromise)
        inFlight.delete(archivistId);
    }
  }

  /**
   * Handle a Foundry `updateActor` event.
   * @param {object} doc - the updated Actor
   * @param {object} changes - the update diff
   * @param {object} [options] - the update options; a projection carries its Archivist text here
   */
  function handleUpdate(doc, changes, options) {
    const archivistId = getLinkedId(doc);
    if (!archivistId) return;

    const isMarked = hasProjectionOpMarker(changes, moduleId);
    const texts = options?.[moduleId];
    // Without the texts, assume the projection wrote the backstory.
    const isProjection =
      isMarked && (!texts || own(texts, 'projectedBackstory'));
    // Retrying now could replace what the projection or the other GM wrote.
    if (isProjection || !isActiveWriter()) retries.get(archivistId)?.abort();
    if (isProjection) {
      // Our own projection: do not echo it, and drop any pending push that
      // would overwrite the newer Archivist content. This runs even while
      // realtime sync is suppressed (bulk sync projects under suppression), so
      // a push queued before the bulk run cannot fire after it ends.
      projections.set(archivistId, { text: texts?.projectedBackstory });
      cancel(archivistId);
      expectTexts(doc, archivistId, texts ? [texts.projectedBackstory] : []);
    }

    const previous = exported.get(doc);
    track(doc);
    if (isMarked) return;
    const next = exported.get(doc);
    // Noted even while nothing may be sent, because a later edit will be.
    if (typeof previous === 'string' && next !== previous)
      expectTextBeforeEdit(doc, archivistId, previous);
    if (!settingsManager?.getApiKey?.()) return;
    if (!realtimeActive() || !isActiveWriter()) return;
    if (!hasChangedPath(changes, Utils.getActorBackstoryPath(doc))) return;
    // Foundry sends the whole field when only the notes around the block change.
    if (next === null) {
      cancel(archivistId);
      return;
    }
    if (next === previous) return;

    cancel(archivistId);
    const timer = schedule(() => push(archivistId), debounceMs);
    pending.set(archivistId, { timer, doc });
  }

  return { handleUpdate, track, cancel, cancelAll };
}
