import { CONFIG } from './config.js';
import {
  extractArchivistSection,
  hasArchivistSection,
} from './projection/merge.js';

export const DEFAULT_ACTOR_PUSH_DEBOUNCE_MS = 1000;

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

/**
 * Create the debounced, per-character pusher behind the `updateActor` hook.
 *
 * @param {object} deps
 * @param {object} deps.settingsManager - `isRealtimeSyncEnabled`, `isRealtimeSyncSuppressed`, `getApiKey`
 * @param {object} deps.archivistApi - `updateCharacter(apiKey, id, payload)`
 * @param {object} deps.Utils - `toMarkdownIfHtml`, `markMarkdownPayload`, `readActorDescription`,
 *   `getComposedDescriptionPaths`, `isRestrictedDescriptionPath`
 * @param {object} [deps.ui] - Foundry `ui` (notifications)
 * @param {(doc: object) => Promise<{kind: string, path?: string, html?: boolean}>} [deps.pickDescriptionSlot]
 * @param {(doc: object) => object | null} [deps.resolveDoc]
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
    debounceMs = DEFAULT_ACTOR_PUSH_DEBOUNCE_MS,
    moduleId = CONFIG.MODULE_ID,
    setTimeout: schedule = globalThis.setTimeout,
    clearTimeout: unschedule = globalThis.clearTimeout,
  } = deps;
  /** @type {Map<string, { timer: unknown, doc: object, slot: { path: string, html: boolean } }>} */
  const pending = new Map();
  /** @type {Map<string, number>} */
  const generation = new Map();
  /** @type {Map<string, Promise<void>>} */
  const inFlight = new Map();

  const realtimeActive = () =>
    !!settingsManager?.isRealtimeSyncEnabled?.() &&
    !settingsManager?.isRealtimeSyncSuppressed?.();

  function cancel(archivistId) {
    const entry = pending.get(archivistId);
    if (!entry) return;
    unschedule(entry.timer);
    pending.delete(archivistId);
  }

  function cancelAll() {
    for (const id of pending.keys()) cancel(id);
  }

  /**
   * The fields whose edits may be sent to Archivist. The projection slot can be
   * a private field (PF2e NPC privateNotes), so it is not always one of them.
   * Once the slot holds an Archivist block, that block is the description, so
   * only an edit to the slot itself counts: sending anything after an edit to
   * another field could overwrite newer or fuller text in Archivist.
   */
  function outboundPaths(doc, slot) {
    let paths = Utils.getComposedDescriptionPaths(doc) ?? [slot.path];
    if (hasArchivistSection(readPath(doc, slot.path), slot.html))
      paths = paths.filter((path) => path === slot.path);
    return paths.filter((path) => !Utils.isRestrictedDescriptionPath(path));
  }

  /** @returns {string|null} Markdown to send, or null to send nothing */
  function readOutboundDescription(doc, slot) {
    // Nothing sendable is not the same as an empty description.
    if (!outboundPaths(doc, slot).length) return null;
    const raw = readPath(doc, slot.path);
    if (
      Utils.getComposedDescriptionPaths(doc) &&
      !hasArchivistSection(raw, slot.html)
    )
      return Utils.readActorDescription(doc);
    const extracted = extractArchivistSection(raw, slot.html);
    return slot.html
      ? Utils.toMarkdownIfHtml(extracted)
      : String(extracted ?? '').trim();
  }

  async function sendLatestDescription(archivistId, { doc, slot }) {
    for (;;) {
      if (!realtimeActive()) return;
      const apiKey = settingsManager.getApiKey?.();
      if (!apiKey) return;
      const latestDoc = resolveDoc(doc);
      const currentId = latestDoc?.getFlag?.(moduleId, 'archivistId');
      if (currentId !== archivistId) return;

      const description = readOutboundDescription(latestDoc, slot);
      if (description === null) return;
      const genBeforeSend = generation.get(archivistId) || 0;
      const res = await archivistApi.updateCharacter(
        apiKey,
        currentId,
        Utils.markMarkdownPayload({ description })
      );
      if (!res?.success) {
        if (res?.isDescriptionTooLong) {
          ui?.notifications?.error?.(
            `Failed to sync ${latestDoc?.name || res.entityName || 'character'}: Description exceeds the maximum length of 10,000 characters. Please shorten the description and try again.`,
            { permanent: true }
          );
        } else {
          console.warn('[RTS] updateActor failed', res?.message || '');
        }
      }

      // The PATCH may have overwritten a projection that arrived while it was
      // in flight. Send the live description unless a newer edit will send it.
      if (
        (generation.get(archivistId) || 0) === genBeforeSend ||
        pending.has(archivistId)
      )
        return;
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
        await sendLatestDescription(archivistId, entry);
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
   */
  async function handleUpdate(doc, changes) {
    // Token and compendium Actors can carry the same link as a world Actor.
    if (doc?.isToken || doc?.pack) return;
    const archivistId = doc?.getFlag?.(moduleId, 'archivistId');

    if (hasProjectionOpMarker(changes, moduleId)) {
      // Our own projection: do not echo it, and drop any pending push that
      // would overwrite the newer Archivist content. This runs even while
      // realtime sync is suppressed (bulk sync projects under suppression), so
      // a push queued before the bulk run cannot fire after it ends.
      if (archivistId) {
        generation.set(archivistId, (generation.get(archivistId) || 0) + 1);
        cancel(archivistId);
      }
      return;
    }
    if (!settingsManager?.getApiKey?.()) return;
    if (!realtimeActive()) return;
    if (!archivistId) return;

    const gen = generation.get(archivistId) || 0;
    const slot = await pickDescriptionSlot(doc);
    if (slot?.kind !== 'field' || !slot.path) return;
    // A projection landed while the slot was resolving.
    if ((generation.get(archivistId) || 0) !== gen) return;
    if (!outboundPaths(doc, slot).some((path) => hasChangedPath(changes, path)))
      return;

    cancel(archivistId);
    const timer = schedule(() => push(archivistId), debounceMs);
    pending.set(archivistId, {
      timer,
      doc,
      slot: { path: slot.path, html: !!slot.html },
    });
  }

  return { handleUpdate, cancel, cancelAll };
}
