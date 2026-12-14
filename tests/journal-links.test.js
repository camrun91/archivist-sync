import assert from 'node:assert/strict';
import { test } from 'node:test';

globalThis.foundry = {
  applications: {
    api: {
      DocumentSheetV2: class {
        static DEFAULT_OPTIONS = { window: {} };
      },
      HandlebarsApplicationMixin: (Base) => Base,
    },
  },
  utils: {},
};
globalThis.game = { user: { isGM: true } };

const { JournalPageSheetV2 } = await import(
  '../scripts/modules/sheets/page-sheet-v2.js'
);
const { journalPageToMarkdown } = await import(
  '../scripts/modules/journal-links.js'
);

const scene = '@UUID[Scene.AbCd1234EfGh5678]{Unwelcome Party}';

test('the Archivist Journal enriches document links for viewing and edits the original tokens', async (t) => {
  const body = `<p>${scene}</p>`;
  const linkedBody = '<p><a class="content-link">Unwelcome Party</a></p>';
  const page = {
    type: 'text',
    text: { content: body, format: 1 },
    getFlag: () => ({ sheetType: 'journal' }),
  };
  let enrichmentCalls = 0;
  foundry.applications.ux = {
    TextEditor: {
      implementation: {
        enrichHTML: async (html, options) => {
          enrichmentCalls++;
          assert.equal(html, body);
          assert.equal(options.relativeTo, page);
          assert.equal(options.documents, true);
          assert.equal(options.embeds, false);
          return linkedBody;
        },
      },
    },
  };
  t.after(() => delete foundry.applications.ux);
  const sheet = new JournalPageSheetV2();
  sheet.document = {
    name: 'Encounter',
    getFlag: () => ({ sheetType: 'journal' }),
    pages: { contents: [page] },
  };

  const reading = await sheet._prepareContext();
  assert.equal(reading.htmlContent, linkedBody);
  assert.equal(reading.setup.rawContent, body);

  sheet._editMode = true;
  const editing = await sheet._prepareContext();
  assert.equal(editing.htmlContent, body);
  assert.equal(editing.setup.rawContent, body);
  assert.equal(enrichmentCalls, 1);
});

test('legacy Markdown journals sync a scene label and keep their Markdown formatting', () => {
  const page = {
    type: 'text',
    text: {
      format: 2,
      markdown: `# Encounter\r\n\r\n- ${scene}\r\n- **Initiative**`,
    },
  };
  assert.equal(
    journalPageToMarkdown(page),
    '# Encounter\n\n- Unwelcome Party\n- **Initiative**'
  );
  assert.ok(page.text.markdown.includes(scene));
});

test('unlabeled links resolve relative to the journal page without sending a UUID', (t) => {
  const page = {
    type: 'text',
    text: {
      format: 2,
      markdown: '@UUID[.JournalEntryPage.abc123]\n@UUID[Scene.unknown]',
    },
  };
  foundry.utils.fromUuidSync = (uuid, { relative }) => {
    assert.equal(relative, page);
    return uuid.startsWith('.') ? { name: 'Encounter notes' } : null;
  };
  t.after(() => delete foundry.utils.fromUuidSync);
  assert.equal(
    journalPageToMarkdown(page),
    'Encounter notes\nFoundry document'
  );
});
