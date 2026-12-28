import { Utils } from './utils.js';

const CHARACTER_SHEETS = new Set(['pc', 'npc', 'creature', 'character']);

export const isCharacterSheet = (sheetType) =>
  CHARACTER_SHEETS.has(String(sheetType || '').toLowerCase());

/**
 * A sheet page's text as HTML, to pass as `before` after a later edit.
 * @param {JournalEntryPage|null} page
 * @returns {string}
 */
export function readSheetHtml(page) {
  const text = Utils.extractPageHtml(page);
  return Number(page?.text?.format ?? 0) === 2
    ? Utils.markdownToStoredHtml(text)
    : text;
}

/**
 * Save an edit made on an Archivist character sheet. Archivist's AI also writes
 * the description, so it is only sent when the GM changed it and Archivist still
 * holds the text that the GM started from. Emptying the sheet does not empty
 * Archivist. The other fields are always sent.
 *
 * @param {object} deps
 * @param {object} deps.archivistApi - `getCharacter`, `updateCharacter`
 * @param {object} [deps.ui] - Foundry `ui` (notifications)
 * @param {string} deps.apiKey
 * @param {string} archivistId
 * @param {object} edit
 * @param {string} edit.before - `readSheetHtml` before the edit
 * @param {string} edit.after - the sheet's text now, as Markdown
 * @param {string} edit.name - the character's name, for messages
 * @param {object} [edit.fields] - other fields to send
 * @returns {Promise<object|null>} the API result, or null when nothing was sent
 */
export async function saveCharacterDescription(
  { archivistApi, ui = globalThis.ui, apiKey },
  archivistId,
  { before, after, name, fields = {} }
) {
  const payload = { ...fields };
  if (!Utils.isSameText(after, '') && !Utils.isSameText(before, after)) {
    const remote = await archivistApi.getCharacter(apiKey, archivistId);
    const theirs = String(remote.data?.description ?? '');
    // Storing Markdown as HTML can change its notation, so compare both forms.
    const isTheirs = (text) =>
      Utils.isSameText(theirs, text) ||
      Utils.isSameText(Utils.markdownToStoredHtml(theirs), text);
    if (!remote.success) {
      ui?.notifications?.warn?.(
        `${name}: the description was saved in Foundry only, because Archivist's current version could not be checked.`,
        { permanent: true }
      );
    } else if (isTheirs(before) || isTheirs('')) {
      payload.description = after;
    } else if (!isTheirs(after)) {
      ui?.notifications?.warn?.(
        `${name}: the description was saved in Foundry only, because it has changed in Archivist since this sheet was last synced. Copy your edit, sync the sheet from Archivist, then make the edit again.`,
        { permanent: true }
      );
    }
  }
  if (!Object.keys(payload).length) return null;
  return archivistApi.updateCharacter(
    apiKey,
    archivistId,
    Utils.markMarkdownPayload(payload)
  );
}
