import {
  checkArchivistText,
  expectFailedText,
  expectTextBeforeEdit,
  recordBaseline,
} from './archivist-text.js';
import { CONFIG } from './config.js';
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
 * Record on a character sheet the description that Archivist has, so that a
 * later edit of the sheet may replace it. Other sheets are left alone.
 * @param {JournalEntry|null} journal
 * @param {string} [description] - Markdown, as Archivist stores it
 */
export async function recordSheetDescription(journal, description) {
  const { sheetType, archivistId } =
    journal?.getFlag(CONFIG.MODULE_ID, 'archivist') ?? {};
  if (!description || !archivistId || !isCharacterSheet(sheetType)) return;
  const page = journal.pages.contents.find((p) => p.type === 'text');
  if (page) await recordBaseline(page, archivistId, description);
}

const CONFLICTS = {
  unchecked: "Archivist's current version could not be checked.",
  changed:
    'it has changed in Archivist since this sheet was last synced. Copy your edit, sync the sheet from Archivist, then make the edit again.',
};

/**
 * The last save for each character. A save compares Archivist's text with what
 * the save before it left there, so they run one at a time.
 * @type {Map<string, Promise<void>>}
 */
const lastSaves = new Map();

function runInTurn(archivistId, save) {
  const run = (lastSaves.get(archivistId) ?? Promise.resolve()).then(save);
  const settled = run
    .catch(() => {})
    .then(() => {
      if (lastSaves.get(archivistId) === settled) lastSaves.delete(archivistId);
    });
  lastSaves.set(archivistId, settled);
  return run;
}

/**
 * Save an edit made on an Archivist character sheet. Archivist's AI also writes
 * the description, so it is only sent while Archivist has none, or while the GM
 * changed it and Archivist still holds the text that Foundry last knew of.
 * Emptying the sheet does not empty Archivist. The other fields are always sent.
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
 * @param {JournalEntryPage} [edit.page] - the page that shows the text
 * @param {object} [edit.fields] - other fields to send
 * @returns {Promise<object|null>} the API result, or null when nothing was sent
 */
export function saveCharacterDescription(deps, archivistId, edit) {
  return runInTurn(archivistId, () => save(deps, archivistId, edit));
}

async function save(
  { archivistApi, ui = globalThis.ui, apiKey },
  archivistId,
  { before, after, name, page, fields = {} }
) {
  const isChanged = !Utils.isSameText(before, after);
  const doc = page ?? {};
  if (isChanged) expectTextBeforeEdit(doc, archivistId, before);
  let conflict;

  const mayReplaceTheirs = async () => {
    const status = await checkArchivistText(
      { archivistApi, apiKey },
      { doc, archivistId, field: 'description', text: after }
    );
    conflict = CONFLICTS[status];
    return status === 'empty' || (isChanged && status === 'known');
  };

  if (!Utils.isSameText(after, '')) {
    const res = await archivistApi.updateCharacter(
      apiKey,
      archivistId,
      Utils.markMarkdownPayload({ ...fields, description: after }),
      { shouldSend: mayReplaceTheirs }
    );
    if (!res.cancelled) {
      if (res.success) await recordBaseline(doc, archivistId, after);
      else expectFailedText(doc, archivistId, after);
      return res;
    }
    if (isChanged && conflict)
      ui?.notifications?.warn?.(
        `${name}: the description was saved in Foundry only, because ${conflict}`,
        { permanent: true }
      );
  }
  if (!Object.keys(fields).length) return null;
  return archivistApi.updateCharacter(
    apiKey,
    archivistId,
    Utils.markMarkdownPayload({ ...fields })
  );
}

/**
 * Give Archivist an Actor's description if it has none.
 * @param {object} deps - as for `saveCharacterDescription`
 * @param {string} archivistId
 * @param {Actor} actor
 * @returns {Promise<object|null>} the API result, or null when nothing was sent
 */
export async function fillEmptyDescription(deps, archivistId, actor) {
  const text = Utils.readActorDescription(actor);
  return saveCharacterDescription(deps, archivistId, {
    before: text,
    after: text,
    name: actor.name,
  });
}
