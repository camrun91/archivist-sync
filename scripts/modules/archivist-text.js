import { CONFIG } from './config.js';
import { Utils } from './utils.js';

// The baseline: a hash of the text that Archivist last had, as far as Foundry
// knows. Players can read flags, so the text itself is never stored.
export const BASELINE_FLAG = 'archivistTextHash';

/**
 * Texts that Archivist may hold without that being a conflict, for as long as
 * this client runs. It covers edits that no baseline has recorded yet.
 * @type {WeakMap<object, { archivistId: string, texts: string[] }>}
 */
const expected = new WeakMap();

const expectedTexts = (doc, archivistId) => {
  const entry = expected.get(doc);
  return entry?.archivistId === archivistId ? entry.texts : [];
};

/** Replace what this client expects Archivist to hold. */
export function expectTexts(doc, archivistId, texts) {
  expected.set(doc, { archivistId, texts });
}

/** Note the text before an edit, unless an earlier edit is still unsettled. */
export function expectTextBeforeEdit(doc, archivistId, text) {
  if (!expectedTexts(doc, archivistId).length)
    expectTexts(doc, archivistId, [text]);
}

/** Note a text whose PATCH failed: Archivist may have stored it anyway. */
export function expectFailedText(doc, archivistId, text) {
  expectTexts(doc, archivistId, [...expectedTexts(doc, archivistId), text]);
}

/** cyrb53, a 53-bit non-cryptographic hash. */
function hash(text) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * The baseline flag for a text. It names the character, so that a relinked
 * document does not reuse it.
 * @param {string} archivistId
 * @param {string} text
 * @returns {string}
 */
export const baselineOf = (archivistId, text) =>
  `${archivistId}:${hash(Utils.normalizeText(text))}`;

/**
 * Record on a document the text that Archivist now has. A failure is not
 * reported to the caller, because it must not stop a sync.
 * @param {Actor|JournalEntryPage} doc - the document that shows the text
 * @param {string} archivistId
 * @param {string} text
 */
export async function recordBaseline(doc, archivistId, text) {
  expectTexts(doc, archivistId, [text]);
  // An empty text may always be replaced.
  if (!Utils.normalizeText(text)) return;
  const baseline = baselineOf(archivistId, text);
  try {
    if (doc.getFlag?.(CONFIG.MODULE_ID, BASELINE_FLAG) === baseline) return;
    await doc.update?.(
      { [`flags.${CONFIG.MODULE_ID}.${BASELINE_FLAG}`]: baseline },
      { render: false }
    );
  } catch (e) {
    console.warn('[Archivist Sync] Could not record the synced text', e);
  }
}

/**
 * Compare Archivist's current text with an outgoing one and with what Foundry
 * knows. Only `empty` and `known` text may be replaced.
 * @param {object} deps
 * @param {object} deps.archivistApi - `getCharacter`
 * @param {string} deps.apiKey
 * @param {object} edit
 * @param {Actor|JournalEntryPage} edit.doc - the document that shows the text
 * @param {string} edit.archivistId
 * @param {'description'|'backstory'} edit.field
 * @param {string} edit.text - the outgoing Markdown
 * @param {() => boolean} [edit.isCurrent] - false once something replaced the edit
 * @returns {Promise<'empty'|'known'|'same'|'changed'|'unchecked'|'superseded'>}
 */
export async function checkArchivistText(
  { archivistApi, apiKey },
  { doc, archivistId, field, text, isCurrent = () => true }
) {
  const remote = await archivistApi.getCharacter(apiKey, archivistId);
  if (!isCurrent()) return 'superseded';
  if (!remote?.success) return 'unchecked';

  const theirs = String(remote.data?.[field] ?? '');
  // Storing Markdown as HTML can change its notation, so compare both forms.
  const forms = [theirs, Utils.markdownToStoredHtml(theirs)];
  const isTheirs = (other) =>
    forms.some((form) => Utils.isSameText(form, other));
  const isKnown = () => {
    // Content without text, such as an image, matches every empty text.
    if (!Utils.normalizeText(theirs)) return false;
    if (expectedTexts(doc, archivistId).some(isTheirs)) return true;
    const baseline = doc.getFlag?.(CONFIG.MODULE_ID, BASELINE_FLAG);
    return forms.some((form) => baselineOf(archivistId, form) === baseline);
  };

  let status = 'changed';
  if (isTheirs(text)) status = 'same';
  else if (!theirs.trim()) status = 'empty';
  else if (isKnown()) status = 'known';

  if (status === 'changed') expectTexts(doc, archivistId, [text]);
  else await recordBaseline(doc, archivistId, theirs);
  return status;
}
