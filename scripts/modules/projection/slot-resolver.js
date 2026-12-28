import { AdapterRegistry } from './adapter-registry.js';
import {
  extractArchivistSection,
  hasArchivistSection,
  mergeArchivistPlainSection,
  mergeArchivistSection,
  removeArchivistSection,
  toArchivistBlock,
} from './merge.js';
import { CONFIG } from '../config.js';
import { Utils } from '../utils.js';

function defaultHeuristics() {
  return [
    { path: 'system.description.value', weight: 90, html: true },
    { path: 'system.details.description', weight: 85, html: true },
    { path: 'flags.core.summary', weight: 70, html: true },
  ];
}

const PF2E_FAMILY_SYSTEMS = new Set(['pf2e', 'sf2e']);
// Where Archivist text lands for each PF2e-family actor type.
const PF2E_ACTOR_DYNAMIC_SLOTS = new Map([
  ['npc', 'system.details.privateNotes'],
  ['character', 'system.details.biography.appearance'],
  ['party', 'system.details.description'],
  ['hazard', 'system.details.description'],
  ['loot', 'system.details.description'],
  ['vehicle', 'system.details.description'],
]);

// Leaf field names we are willing to project prose into when a candidate is
// discovered by schema probing.
const PROSE_LEAF_ALLOW =
  /^(description|biography|bio|background|backstory|notes|publicNotes|appearance|summary|value|public)$/i;
// Generic leaves that are only prose when nested in a known container.
// `system.value` / `system.public` are often mechanical (price, quantity) and
// must not be treated as a sheet description just because Array#every is true
// for an empty ancestor list.
const GENERIC_PROSE_LEAVES = /^(value|public)$/i;
// Containers a prose field may legitimately sit inside. Anything else (an
// action's `attack.description`, an inventory entry, a status effect) is not a
// sheet description and must never be written to, even when its leaf name looks
// right.
const PROSE_CONTAINER_ALLOW =
  /^(details|biography|bio|description|notes|attributes)$/i;
// Never write player-facing content into fields that read as GM-only or as
// system internals.
const PROSE_PATH_DENY =
  /(gm|private|secret|hidden|unidentified|source|formula|uuid|_id)/i;
const MAX_SCHEMA_DEPTH = 3;

/**
 * Discover projectable text fields by walking the document's own DataModel.
 *
 * The registry and defaultHeuristics() both hardcode dnd5e-shaped paths, so a
 * system that stores prose anywhere else resolves to no slot at all. Rather
 * than guess more paths, ask the schema what actually exists. Weights stay
 * below the registered adapters so an explicit adapter always wins.
 *
 * @param {ClientDocument} doc
 * @param {boolean} silent
 * @returns {{ path: string, weight: number, html: boolean }[]}
 */
function schemaHeuristics(doc, silent) {
  const out = [];
  try {
    const fields = foundry?.data?.fields;
    const schema = doc?.system?.schema;
    if (!fields || !schema?.fields) return out;

    const walk = (node, prefix, depth) => {
      if (!node?.fields || depth > MAX_SCHEMA_DEPTH) return;
      for (const [key, field] of Object.entries(node.fields)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (fields.SchemaField && field instanceof fields.SchemaField) {
          walk(field, path, depth + 1);
          continue;
        }
        // v13 systems often wrap nested models in EmbeddedDataField, which is
        // not always instanceof SchemaField. Only descend when the field
        // itself is a plausible prose container so we do not walk into
        // attack / inventory / effect models.
        const embeddedSchema = field?.model?.schema;
        if (embeddedSchema?.fields && PROSE_CONTAINER_ALLOW.test(key)) {
          walk(embeddedSchema, path, depth + 1);
          continue;
        }
        const isHtml = !!(
          fields.HTMLField && field instanceof fields.HTMLField
        );
        const isString = !!(
          fields.StringField && field instanceof fields.StringField
        );
        if (!isHtml && !isString) continue;
        const segments = path.split('.');
        const leaf = segments[segments.length - 1];
        const ancestors = segments.slice(0, -1);
        if (!PROSE_LEAF_ALLOW.test(leaf)) continue;
        if (PROSE_PATH_DENY.test(path)) continue;
        if (GENERIC_PROSE_LEAVES.test(leaf) && !ancestors.length) continue;
        // Every ancestor must be a plausible prose container, so we never
        // target a description belonging to a nested action, item or effect
        // rather than to the sheet itself.
        if (!ancestors.every((seg) => PROSE_CONTAINER_ALLOW.test(seg)))
          continue;
        // Prefer real rich-text fields, and prose-named ones over generic notes.
        let weight = isHtml ? 60 : 40;
        if (/^(description|biography|bio|background|backstory)$/i.test(leaf))
          weight += 20;
        out.push({ path: `system.${path}`, weight, html: isHtml });
      }
    };

    walk(schema, '', 0);
    out.sort((a, b) => b.weight - a.weight);
    if (!silent && out.length) {
      console.log('[Projection] Schema-derived candidates', {
        system: game?.system?.id,
        docType: doc?.documentName,
        actorType: doc?.type,
        paths: out.map((c) => c.path),
      });
    }
  } catch (e) {
    console.warn('[Projection] schemaHeuristics failed', e);
  }
  return out;
}

// One toast per system + document type + subtype, so a bulk import cannot spam
// the user with the same finding hundreds of times.
const _noSlotWarned = new Set();

function warnNoSlot(doc) {
  const sysId = game?.system?.id || 'unknown';
  const docType = doc?.documentName || 'Document';
  const subtype = doc?.type || '';
  console.warn('[Projection] No viable slot found', {
    system: sysId,
    docType,
    subtype,
    name: doc?.name,
  });
  const key = `${sysId}|${docType}|${subtype}`;
  if (_noSlotWarned.has(key)) return;
  _noSlotWarned.add(key);
  try {
    ui?.notifications?.warn?.(
      `Archivist Sync: no description field found on ${docType}${
        subtype ? ` (${subtype})` : ''
      } for the "${sysId}" system, so descriptions were not written to those sheets. The Archivist journal sheets still have the full text. Filter the console for "[Projection]" for details.`
    );
  } catch (_) {
    /* notifications unavailable */
  }
}

/**
 * Score a candidate list against a document and return its best existing slot.
 * @param {ClientDocument} doc
 * @param {{ path: string, weight: number, html?: boolean }[]} candidates
 * @returns {{ path: string, html: boolean, score: number } | null}
 */
function pickBest(doc, candidates) {
  const sysId = String(game?.system?.id || '').toLowerCase();
  const allowedDynamicPath =
    doc?.documentName === 'Actor' && PF2E_FAMILY_SYSTEMS.has(sysId)
      ? PF2E_ACTOR_DYNAMIC_SLOTS.get(String(doc?.type || '').toLowerCase())
      : null;
  const viable = (candidates || [])
    .filter((c) => {
      const p = String(c?.path || '');
      return p === allowedDynamicPath || !PROSE_PATH_DENY.test(p);
    })
    .map((c) => ({
      ...c,
      val: foundry.utils.getProperty(doc, c.path),
      has: foundry.utils.hasProperty(doc, c.path),
    }))
    // Only consider paths that exist on the document; prevents writing to non-schema fields (e.g., PF2e NPC backstory)
    .filter((c) => c.has && (typeof c.val === 'string' || c.val == null));
  if (!viable.length) return null;
  return viable
    .map((c) => {
      const s = String(c.val ?? '');
      const html = !!c.html || /<\/?[a-z][\s\S]*>/i.test(s);
      const score = (c.weight || 0) + (s.length ? 15 : 0) + (html ? 10 : 0);
      return { path: c.path, html, score };
    })
    .sort((a, b) => b.score - a.score)[0];
}

// Sidecar journals removed: projection now only targets best-matched fields

/**
 * @param {ClientDocument} doc
 * @param {{silent?: boolean}} [options] - suppress routine logs and missing-slot warnings
 * @returns {Promise<{kind:'field', path:string, html:boolean} | {kind:'journal', entry: JournalEntry}>}
 */
export async function pickDescriptionSlot(doc, { silent = false } = {}) {
  try {
    const docType = doc?.documentName;
    const systemId = String(game?.system?.id || '').toLowerCase();
    const actorType =
      docType === 'Actor' ? String(doc?.type || '').toLowerCase() : undefined;
    if (!silent) {
      console.log('[Projection] pickDescriptionSlot for', {
        docType,
        name: doc?.name,
        systemId,
        actorType,
      });
    }

    // Dynamic front-of-queue candidates when we can infer subtype
    /** @type {{ path: string, weight: number, html?: boolean }[]} */
    let dynamic = [];
    if (PF2E_FAMILY_SYSTEMS.has(systemId) && docType === 'Actor') {
      const path = PF2E_ACTOR_DYNAMIC_SLOTS.get(actorType);
      if (path) dynamic = [{ path, weight: 125, html: true }];
    }

    const reg = AdapterRegistry.getCandidates(docType, { silent }) || [];
    const declared = dynamic.length
      ? [...dynamic, ...reg]
      : reg.length
        ? reg
        : defaultHeuristics();
    if (!silent && !declared.length) {
      console.warn('[Projection] No candidates; using default heuristics only');
    }

    // Tier 1 is the registered adapter (or the dnd5e-shaped defaults); tier 2 is
    // whatever the document's own schema offers. Tier 1 is scored on its own
    // first, so adding the probe cannot change which slot dnd5e/pf2e resolve to.
    for (const tier of [declared, schemaHeuristics(doc, silent)]) {
      const best = pickBest(doc, tier);
      if (best) {
        if (!silent) console.log('[Projection] Selected slot', best);
        return { kind: 'field', path: best.path, html: best.html };
      }
    }

    if (!silent) warnNoSlot(doc);
    return { kind: 'none' };
  } catch (e) {
    console.warn('[Projection] pickDescriptionSlot error:', e);
    return { kind: 'none' };
  }
}

/** The field as stored: an unidentified Item shows other text in its place. */
function readStoredField(doc, path) {
  const isUnidentified =
    doc?.documentName === 'Item' && Utils.isUnidentifiedItem(doc);
  const source = isUnidentified ? (doc._source ?? {}) : doc;
  return String(foundry.utils.getProperty(source, path) ?? '');
}

const sameText = (a, b) => {
  const normalize = (html) =>
    Utils.toMarkdownIfHtml(html).replace(/\s+/g, ' ').trim();
  return normalize(a) === normalize(b);
};

/**
 * Write Archivist text into the fields that show it, in one update. An Actor
 * whose description an earlier version put in another field has it moved to the
 * description slot, unless this projection brings newer text.
 * @param {ClientDocument} doc
 * @param {object} texts - `html` to store, and `markdown` as Archivist stores
 *   it, which live sync restores if an older outgoing edit overwrites it
 * @param {{ html: string, markdown: string }} [texts.description]
 * @param {{ html: string, markdown: string }} [texts.backstory] - ignored when
 *   the Actor has no backstory field
 * @returns {Promise<{ target: 'field', path: string } | { target: 'none' }>}
 */
async function projectTexts(doc, { description, backstory }) {
  const slot = await pickDescriptionSlot(doc);
  if (slot.kind !== 'field') return { target: 'none' };

  const update = {};
  const read = (path) => update[path] ?? readStoredField(doc, path);
  const options = {};

  const legacyPath =
    doc?.documentName === 'Actor' ? Utils.getLegacyDescriptionPath(doc) : null;
  if (legacyPath) {
    const legacy = read(legacyPath);
    update[legacyPath] = removeArchivistSection(legacy);
    const current = read(slot.path);
    if (!description && !hasArchivistSection(current)) {
      const text = extractArchivistSection(legacy);
      // The same text twice in one field would only be noise.
      update[slot.path] = sameText(current, text)
        ? toArchivistBlock(current)
        : mergeArchivistSection(current, text);
    }
  }
  if (description) {
    update[slot.path] = slot.html
      ? mergeArchivistSection(read(slot.path), description.html)
      : mergeArchivistPlainSection(read(slot.path), description.html);
    options.projectedDescription = description.markdown;
  }
  const backstoryPath = Utils.getActorBackstoryPath(doc);
  if (backstory && backstoryPath) {
    update[backstoryPath] = mergeArchivistSection(
      read(backstoryPath),
      backstory.html,
      'backstory'
    );
    options.projectedBackstory = backstory.markdown;
  }
  if (!Object.keys(update).length) return { target: 'none' };

  console.log('[Projection] Updating doc fields with Archivist content', {
    paths: Object.keys(update),
  });
  update[`flags.${CONFIG.MODULE_ID}.op`] =
    foundry.utils?.randomID?.() || Math.random().toString(36).slice(2);
  update[`flags.${CONFIG.MODULE_ID}.lastProjectionAt`] = Date.now();
  await doc.update(update, { render: false, [CONFIG.MODULE_ID]: options });
  return { target: 'field', path: slot.path };
}

/**
 * Project an Archivist description into the document's description slot.
 * @param {ClientDocument} doc
 * @param {string} archivistHtml
 * @param {string} [archivistMarkdown] - the text as stored in Archivist
 */
export async function projectDescription(
  doc,
  archivistHtml,
  archivistMarkdown = Utils.toMarkdownIfHtml(archivistHtml)
) {
  return projectTexts(doc, {
    description: {
      html: String(archivistHtml ?? ''),
      markdown: archivistMarkdown,
    },
  });
}

/**
 * Project an Archivist character onto its Actor. Fields that are empty in
 * Archivist leave the Actor as it is.
 * @param {Actor} actor
 * @param {{ description?: string, backstory?: string }} character
 */
export async function projectCharacter(actor, character) {
  const toText = (value) => {
    const markdown = String(value || '');
    return markdown
      ? { html: Utils.markdownToStoredHtml(markdown), markdown }
      : undefined;
  };
  const description = toText(character?.description);
  const backstory = toText(character?.backstory);
  if (!description && !backstory) return { target: 'none' };
  return projectTexts(actor, { description, backstory });
}

/**
 * Move Archivist descriptions that earlier versions put in another field. This
 * changes where Foundry shows the text and sends nothing to Archivist.
 * @param {Iterable<Actor>} actors
 * @returns {Promise<string[]>} the names of the Actors that changed
 */
export async function migrateLegacyDescriptions(actors) {
  const moved = [];
  for (const actor of actors ?? []) {
    try {
      if (!actor.getFlag(CONFIG.MODULE_ID, 'archivistId')) continue;
      if (!Utils.getLegacyDescriptionPath(actor)) continue;
      const { target } = await projectTexts(actor, {});
      if (target === 'field') moved.push(actor.name);
    } catch (e) {
      console.warn(
        '[Projection] Could not move the description of',
        actor?.name,
        e
      );
    }
  }
  return moved;
}

export const SlotResolver = {
  pickDescriptionSlot,
  projectDescription,
  projectCharacter,
};
