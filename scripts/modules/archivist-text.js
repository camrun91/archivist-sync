import { CONFIG } from './config.js';
import { Utils } from './utils.js';

// The texts that Archivist may hold and Foundry knows, as `{ id, texts }`. It is
// on the Actor for the backstory, and on the sheet's text page for the
// description. Players can read flags, so the texts are only stored as hashes.
export const KNOWN_TEXTS_FLAG = 'archivistTexts';

/**
 * Stands in for the flag while a document has none for its character.
 * @type {WeakMap<object, { id: string, texts: string[] }>}
 */
const unrecorded = new WeakMap();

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

/** The fingerprint of a text as Archivist stores it. */
const exact = (text) => hash(text.replace(/\r\n?/g, '\n').trim());

// Foundry often only has what a text says, without its notation. The tag keeps
// that fingerprint apart from the exact ones.
const tagged = (plain) => `~${hash(plain)}`;

// What a text loses without a trace when Foundry reduces it to what it says:
// images, the addresses of links, HTML and rules.
const LOSSY =
  /\]\(|<[a-z/!?]|^[ \t>]*\[[^\]\n]*\]:|^(?:[ \t>+]|\d+[.)][ \t])*(?:[-*_][ \t]*){3,}$/im;

/**
 * What Foundry can have of a Markdown text: the text itself, or what is left
 * after it was shown as HTML.
 * @param {string} markdown
 * @returns {string[]}
 */
export const plainForms = (markdown) =>
  [markdown, Utils.markdownToStoredHtml(markdown)].map((form) =>
    Utils.normalizeText(form)
  );

/** Every fingerprint that stands for a text of Archivist's. */
function fingerprintsOf(theirs) {
  const plain = LOSSY.test(theirs) ? [] : plainForms(theirs).filter(Boolean);
  return [exact(theirs), ...plain.map(tagged)];
}

/** The fingerprints of a text in Foundry, which may lack its notation. */
const foundryFingerprints = (text) => [
  exact(text),
  tagged(Utils.normalizeText(text)),
];

const isAnyOf = (theirs, fingerprints) =>
  fingerprintsOf(theirs).some((print) => fingerprints.includes(print));

/**
 * Whether a text in Foundry says all that a text of Archivist's says.
 * @param {string} theirs - Markdown, as Archivist stores it
 * @param {string} text - HTML or Markdown
 * @returns {boolean}
 */
export const isSameAsTheirs = (theirs, text) =>
  isAnyOf(theirs, foundryFingerprints(text));

const recordedTexts = (doc, archivistId) => {
  const record = doc.getFlag?.(CONFIG.MODULE_ID, KNOWN_TEXTS_FLAG);
  return record?.id === archivistId ? record.texts : undefined;
};

/** @returns {string[]} the fingerprints that Archivist's text may have */
function knownTexts(doc, archivistId) {
  const standIn = unrecorded.get(doc);
  return (
    recordedTexts(doc, archivistId) ??
    (standIn?.id === archivistId ? standIn.texts : [])
  );
}

/**
 * The value of `KNOWN_TEXTS_FLAG` for a document that shows a text of
 * Archivist's. Write it in the same update as the text.
 * @param {string} archivistId
 * @param {string} text - Markdown, as Archivist stores it
 */
export const toKnownText = (archivistId, text) => ({
  id: archivistId,
  texts: [exact(String(text ?? ''))],
});

/** Store what Archivist may hold. A failure must not stop a sync. */
async function record(doc, archivistId, texts) {
  if (!texts.length) return;
  if (String(recordedTexts(doc, archivistId)) === String(texts)) return;
  const value = { id: archivistId, texts };
  try {
    await doc.update?.(
      { [`flags.${CONFIG.MODULE_ID}.${KNOWN_TEXTS_FLAG}`]: value },
      { render: false }
    );
  } catch (e) {
    unrecorded.set(doc, value);
    console.warn('[Archivist Sync] Could not record the synced text', e);
  }
}

/**
 * Record on a document the text that Archivist has.
 * @param {Actor|JournalEntryPage} doc - the document that shows the text
 * @param {string} archivistId
 * @param {string} text - Markdown, as Archivist stores it
 */
export const recordKnownText = (doc, archivistId, text) =>
  record(doc, archivistId, toKnownText(archivistId, text).texts);

/**
 * Note the text before an edit. It only counts before the first sync, because
 * the flag says more after that.
 * @param {Actor|JournalEntryPage} doc
 * @param {string} archivistId
 * @param {string} text
 */
export function noteTextBeforeEdit(doc, archivistId, text) {
  if (!knownTexts(doc, archivistId).length)
    unrecorded.set(doc, { id: archivistId, texts: foundryFingerprints(text) });
}

/** Forget the text before an edit, because the document's link changed. */
export const forgetTextBeforeEdit = (doc) => unrecorded.delete(doc);

/** Store the noted text, so that a failed check survives a reload. */
export const recordTextBeforeEdit = (doc, archivistId) =>
  record(doc, archivistId, knownTexts(doc, archivistId));

/**
 * Send a text to Archivist, unless Archivist holds one that Foundry does not
 * know. This is checked right before every attempt.
 * @param {object} deps
 * @param {object} deps.archivistApi - `getCharacter`, `updateCharacter`
 * @param {string} deps.apiKey
 * @param {object} edit
 * @param {Actor|JournalEntryPage} edit.doc - the document that shows the text
 * @param {string} edit.archivistId
 * @param {'description'|'backstory'} edit.field
 * @param {string} edit.text - the outgoing Markdown
 * @param {object} [edit.fields] - other fields to send with it
 * @param {() => boolean} edit.isCurrent - false once something replaced the edit
 * @param {boolean} [edit.isFill] - only send it if Archivist has none
 * @param {boolean} [edit.isRepair] - send it without looking at Archivist's
 * @param {AbortSignal} [edit.signal]
 * @returns {Promise<object>} the API result, with what the last check found as
 *   `status`: `same`, `empty`, `known`, `changed` or `unchecked`
 */
export async function sendText(
  { archivistApi, apiKey },
  { doc, archivistId, field, text, fields, isCurrent, isFill, isRepair, signal }
) {
  let status;
  /** What was known when the text was sent, or undefined if it never was. */
  let knownBefore;

  const check = async () => {
    const remote = await archivistApi.getCharacter(apiKey, archivistId);
    if (!isCurrent()) return undefined;
    if (!remote?.success) return 'unchecked';
    const theirs = String(remote.data?.[field] ?? '');
    let found = 'changed';
    if (isSameAsTheirs(theirs, text)) found = 'same';
    else if (!theirs.trim()) found = 'empty';
    else if (isAnyOf(theirs, knownTexts(doc, archivistId))) found = 'known';
    if (found !== 'changed') await recordKnownText(doc, archivistId, theirs);
    return found;
  };

  const shouldSend = async () => {
    if (!isRepair) {
      status = await check();
      if (status !== 'empty' && (isFill || status !== 'known')) return false;
    }
    if (!isCurrent()) return false;
    knownBefore = knownTexts(doc, archivistId);
    return true;
  };

  const res = await archivistApi.updateCharacter(
    apiKey,
    archivistId,
    Utils.markMarkdownPayload({ ...fields, [field]: text }),
    { signal, shouldSend }
  );
  // The document can have been linked to another character in the meantime.
  const recordId = doc.getFlag?.(CONFIG.MODULE_ID, KNOWN_TEXTS_FLAG)?.id;
  if (recordId && recordId !== archivistId) return { ...res, status };
  const sent = res.sent?.[field] ?? text;
  const known = knownTexts(doc, archivistId);
  if (res.success) {
    const held = res.data?.[field];
    await record(doc, archivistId, [
      exact(typeof held === 'string' ? held : sent),
      // Text that was imported in the meantime can have arrived there later.
      ...known.filter((print) => !knownBefore?.includes(print)),
    ]);
  } else if (knownBefore) {
    // Archivist may have stored the text and still have failed to say so.
    await record(doc, archivistId, [...known, exact(sent)]);
  }
  return { ...res, status };
}
