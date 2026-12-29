import {
  KNOWN_TEXTS_FLAG,
  noteTextBeforeEdit,
  plainForms,
  recordTextBeforeEdit,
  sendText,
  toKnownText,
} from './archivist-text.js';
import { CONFIG } from './config.js';
import { Utils } from './utils.js';

const CHARACTER_SHEETS = new Set(['pc', 'npc', 'creature', 'character']);

export const isCharacterSheet = (sheetType) =>
  CHARACTER_SHEETS.has(String(sheetType || '').toLowerCase());

/**
 * The module flags for the text page of a sheet that gets a description from
 * Archivist. A later edit may then replace it. `op` is new for every import: it
 * keeps the other GMs' clients from sending the text back, and stops saves that
 * still wait.
 * @param {string} sheetType
 * @param {string} archivistId
 * @param {string} description - Markdown, as Archivist stores it
 * @returns {object|undefined} undefined for other sheets
 */
export function sheetTextFlags(sheetType, archivistId, description) {
  if (!isCharacterSheet(sheetType)) return undefined;
  return {
    [KNOWN_TEXTS_FLAG]: toKnownText(archivistId, description),
    op: foundry.utils?.randomID?.() || Math.random().toString(36).slice(2),
  };
}

const CONFLICTS = {
  unchecked: "Archivist's current version could not be checked.",
  changed:
    'it has changed in Archivist since this sheet was last synced. Copy your edit, sync the sheet from Archivist or clear the description there, then make the edit again.',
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

/** The sheet's editor drops the notation of a Markdown page, which is no edit. */
const isEdit = (before, after) =>
  !plainForms(before).includes(Utils.normalizeText(after));

const latestImport = (page) => page?.getFlag?.(CONFIG.MODULE_ID, 'op');

/**
 * Save an edit made on an Archivist character sheet. Archivist's AI also writes
 * the description, so it is only sent while Archivist has none, or while the GM
 * changed it and Archivist still holds a text that Foundry knows. Emptying the
 * sheet does not empty Archivist. The other fields are always sent.
 *
 * @param {object} deps
 * @param {object} deps.archivistApi - `getCharacter`, `updateCharacter`
 * @param {object} [deps.ui] - Foundry `ui` (notifications)
 * @param {string} deps.apiKey
 * @param {string} archivistId
 * @param {object} edit
 * @param {string} edit.before - `Utils.toMarkdownForPage` before the edit
 * @param {string} edit.after - and after it
 * @param {string} edit.name - the character's name, for messages
 * @param {JournalEntryPage} [edit.page] - the page that shows the text
 * @param {object} [edit.fields] - other fields to send
 * @returns {Promise<object|null>} the API result, or null when nothing was sent
 */
export function saveCharacterDescription(
  { archivistApi, ui = globalThis.ui, apiKey },
  archivistId,
  { before, after, name, page, fields = {} }
) {
  const doc = page ?? {};
  const isChanged = isEdit(before, after);
  const importBefore = latestImport(page);
  noteTextBeforeEdit(doc, archivistId, before);

  return runInTurn(archivistId, async () => {
    await recordTextBeforeEdit(doc, archivistId);
    if (after.trim()) {
      const res = await sendText(
        { archivistApi, apiKey },
        {
          doc,
          archivistId,
          field: 'description',
          text: after,
          fields,
          // A later import or edit of the page replaces this one.
          isCurrent: () =>
            !page ||
            (latestImport(page) === importBefore &&
              !isEdit(after, Utils.toMarkdownForPage(page))),
          isFill: !isChanged,
        }
      );
      if (!res.cancelled) return res;
      const conflict = CONFLICTS[res.status];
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
  });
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
