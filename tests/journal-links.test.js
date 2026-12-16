import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// jsdom is optional: the DOM round-trip tests run where it resolves.
let JSDOM = null;
try {
  ({ JSDOM } = createRequire(import.meta.url)('jsdom'));
} catch (_) {
  /* not installed */
}
const domSkip = !JSDOM && 'jsdom is not installed';

globalThis.foundry = {
  applications: {
    api: {
      DocumentSheetV2: class {
        static DEFAULT_OPTIONS = { window: {} };
      },
      HandlebarsApplicationMixin: (Base) => Base,
    },
  },
  utils: {
    escapeHTML: (text) =>
      text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;'),
  },
};
globalThis.game = { user: { isGM: true } };
globalThis.window ??= {};

const { JournalPageSheetV2 } = await import(
  '../scripts/modules/sheets/page-sheet-v2.js'
);
const { journalLinkTokens, journalPageToMarkdown, restoreJournalLinks } =
  await import('../scripts/modules/journal-links.js');
const { Utils } = await import('../scripts/modules/utils.js');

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

test('literal UUID examples in Markdown code are synced as written', () => {
  const markdown = [
    `Run ${scene} or \`${scene}\`.`,
    '',
    '```',
    scene,
    '```',
    '',
    `    ${scene}`,
    '',
    `- ${scene}`,
    `    - ${scene}`,
  ].join('\n');
  const page = { type: 'text', text: { format: 2, markdown } };
  assert.equal(
    journalPageToMarkdown(page),
    [
      `Run Unwelcome Party or \`${scene}\`.`,
      '',
      '```',
      scene,
      '```',
      '',
      `    ${scene}`,
      '',
      '- Unwelcome Party',
      '    - Unwelcome Party',
    ].join('\n')
  );
});

function withDom(t) {
  const { window } = new JSDOM('');
  globalThis.document = window.document;
  t.after(() => delete globalThis.document);
}

// Send a local page to Archivist and bring the text back, as a sync does.
function roundTrip(content, edit = (md) => md, format = 1) {
  const text =
    format === 2 ? { markdown: content, format } : { content, format };
  const page = { type: 'text', text };
  const markdown = edit(journalPageToMarkdown(page));
  return restoreJournalLinks(page, Utils.markdownToStoredHtml(markdown));
}

test(
  'links survive a round trip through inline formatting',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<p>Meet @UUID[Actor.a]{Bob} at the <strong>inn</strong>.</p>'
    );
    assert.match(restored, /Meet @UUID\[Actor\.a\]\{Bob\} at the inn\./);
  }
);

test(
  'links survive a round trip through a list item',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<ul><li><p>Meet @UUID[Actor.a]{Bob}</p></li><li>Pay the toll</li></ul>'
    );
    assert.match(restored, /Meet @UUID\[Actor\.a\]\{Bob\}/);
  }
);

test(
  'a link returns to the same occurrence of a repeated label',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip('<p>Bob thanked @UUID[Actor.a]{Bob} twice.</p>');
    assert.match(restored, /Bob thanked @UUID\[Actor\.a\]\{Bob\} twice\./);
  }
);

test(
  'an edited passage follows Archivist and keeps unchanged links',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<p>Meet @UUID[Actor.a]{Bob}.</p><p>Find @UUID[Item.b]{the key}.</p>',
      (md) => md.replace('Meet Bob.', 'Meet Bob tomorrow.')
    );
    assert.ok(!restored.includes('Actor.a'));
    assert.match(restored, /Find @UUID\[Item\.b\]\{the key\}\./);
  }
);

test(
  'passages that appear twice are left as Archivist sent them',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<p>Meet @UUID[Actor.a]{Bob}.</p><p>Meet Bob.</p>'
    );
    assert.ok(!restored.includes('@UUID'));
  }
);

test(
  'a parent list item keeps its link beside a nested list',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<ul><li>Meet @UUID[Actor.a]{Bob}<ul><li>Bring coins</li></ul></li></ul>'
    );
    assert.match(restored, /• Meet @UUID\[Actor\.a\]\{Bob\}<br>• Bring coins/);
  }
);

test('resolved document names are escaped as Markdown text', (t) => {
  const page = {
    type: 'text',
    text: {
      format: 2,
      markdown: '| @UUID[Scene.a] | Second |\n| --- | --- |\n\n@UUID[Scene.b]',
    },
  };
  const names = { 'Scene.a': 'A | B', 'Scene.b': '# Notes' };
  foundry.utils.fromUuidSync = (uuid) => ({ name: names[uuid] });
  t.after(() => delete foundry.utils.fromUuidSync);
  assert.equal(
    journalPageToMarkdown(page),
    '| A \\| B | Second |\n| --- | --- |\n\n\\# Notes'
  );
});

test(
  'code in the incoming passage still counts toward a label occurrence',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const page = {
      type: 'text',
      text: {
        content: '<p>Bob and @UUID[Actor.a]{Bob} greeted Bob.</p>',
        format: 1,
      },
    };
    const restored = restoreJournalLinks(
      page,
      '<p><code>Bob</code> and Bob greeted Bob.</p>'
    );
    assert.equal(
      restored,
      '<p><code>Bob</code> and @UUID[Actor.a]{Bob} greeted Bob.</p>'
    );
  }
);

test(
  'resolved names in HTML journals are escaped in the synced Markdown',
  { skip: domSkip },
  (t) => {
    withDom(t);
    foundry.utils.fromUuidSync = () => ({ name: '# Notes *draft*' });
    t.after(() => delete foundry.utils.fromUuidSync);
    const page = {
      type: 'text',
      text: {
        content:
          '<p>@UUID[Scene.a]</p><p>See @UUID[Scene.a]{the map}.</p>' +
          '<p>@UUID[Scene.a]{# Old *map*}</p>',
        format: 1,
      },
    };
    assert.equal(
      journalPageToMarkdown(page),
      '\\# Notes \\*draft\\*\n\nSee the map.\n\n\\# Old \\*map\\*'
    );
  }
);

test(
  'resolved names in HTML table cells are escaped once',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const names = { 'Scene.a': 'A | B', 'Scene.b': 'C\\|D' };
    foundry.utils.fromUuidSync = (uuid) => ({ name: names[uuid] });
    t.after(() => delete foundry.utils.fromUuidSync);
    const content =
      '<table><thead><tr><th>Scene</th><th>Note</th></tr></thead>' +
      '<tbody><tr><td>@UUID[Scene.a]</td><td>@UUID[Scene.b]</td></tr></tbody></table>';
    const page = { type: 'text', text: { content, format: 1 } };
    const markdown = journalPageToMarkdown(page);
    const html = Utils.markdownToStoredHtml(markdown);
    const cells = [...new JSDOM(html).window.document.querySelectorAll('td')];
    assert.deepEqual(
      cells.map((cell) => cell.textContent),
      ['A | B', 'C\\|D']
    );
  }
);

const heading = '@UUID[JournalEntry.a.JournalEntryPage.b#my-heading]';

test('heading links sync their label and resolve the page without the hash', (t) => {
  const page = {
    type: 'text',
    text: { format: 2, markdown: `${heading}{My Heading} and ${heading}` },
  };
  foundry.utils.fromUuidSync = (uuid) => {
    assert.equal(uuid, 'JournalEntry.a.JournalEntryPage.b');
    return { name: 'Lore' };
  };
  t.after(() => delete foundry.utils.fromUuidSync);
  assert.equal(journalPageToMarkdown(page), 'My Heading and Lore');
});

test(
  'heading content links keep their hash as tokens and round trip',
  { skip: domSkip },
  (t) => {
    withDom(t);
    assert.equal(
      journalLinkTokens(
        '<p><a class="content-link" data-uuid="JournalEntry.a.JournalEntryPage.b" ' +
          'data-hash="my-heading">My Heading</a></p>'
      ),
      `<p>${heading}{My Heading}</p>`
    );
    const restored = roundTrip(`<p>See ${heading}{My Heading}.</p>`);
    assert.equal(restored, `<p>See ${heading}{My Heading}.</p>`);
  }
);

test('explicit labels in Markdown journals are escaped as Markdown text', () => {
  const page = {
    type: 'text',
    text: {
      format: 2,
      markdown:
        '| @UUID[Scene.a]{A | B} | Second |\n| --- | --- |\n\n' +
        '@UUID[Scene.b]{# Notes}\n\n@UUID[Actor.a]{- bullet}',
    },
  };
  assert.equal(
    journalPageToMarkdown(page),
    '| A \\| B | Second |\n| --- | --- |\n\n\\# Notes\n\n\\- bullet'
  );
});

test(
  'explicit labels in Markdown journals round trip without changing structure',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '@UUID[Scene.b]{# Notes}\n\n@UUID[Actor.a]{- bullet}',
      undefined,
      2
    );
    assert.match(restored, /<p>@UUID\[Scene\.b\]\{# Notes\}<\/p>/);
    assert.match(restored, /<p>@UUID\[Actor\.a\]\{- bullet\}<\/p>/);
  }
);

test('an unmatched backtick does not pair with one past a blank line', () => {
  const markdown = `Typo \` here.\n\nMeet ${scene}.\n\nAnother \` here.`;
  const page = { type: 'text', text: { format: 2, markdown } };
  assert.equal(
    journalPageToMarkdown(page),
    'Typo ` here.\n\nMeet Unwelcome Party.\n\nAnother ` here.'
  );
});

test('a line starting with an inline triple-backtick span is not a fence', () => {
  const markdown = `\`\`\`code\`\`\` and ${scene}\n\nLater ${scene}`;
  const page = { type: 'text', text: { format: 2, markdown } };
  assert.equal(
    journalPageToMarkdown(page),
    '```code``` and Unwelcome Party\n\nLater Unwelcome Party'
  );
});

test('an indented fence inside a code block does not close it', () => {
  const markdown = ['```', '    ```', scene, '```', '', scene].join('\n');
  const page = { type: 'text', text: { format: 2, markdown } };
  assert.equal(
    journalPageToMarkdown(page),
    ['```', '    ```', scene, '```', '', 'Unwelcome Party'].join('\n')
  );
});

test(
  'Markdown punctuation in a label does not split the local token',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      'Meet @UUID[Actor.a]{*Bob*} & co.\n\nOld news.',
      (md) => md.replace('Old news.', 'New news.'),
      2
    );
    assert.match(
      restored,
      /<p>Meet @UUID\[Actor\.a\]\{\*Bob\*\} &amp; co\.<\/p>/
    );
    assert.match(restored, /New news\./);
  }
);

test('character references and backticks in labels stay literal', () => {
  const page = {
    type: 'text',
    text: {
      format: 2,
      markdown:
        'Meet @UUID[Actor.a]{&copy;} and @UUID[Actor.b]{`Bob`}, ' +
        'not `@UUID[Actor.c]{Code}`.',
    },
  };
  assert.equal(
    journalPageToMarkdown(page),
    'Meet \\&copy; and \\`Bob\\`, not `@UUID[Actor.c]{Code}`.'
  );
});

test(
  'a label with a character reference round trips',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      'Meet @UUID[Actor.a]{&copy;}.\n\nOld news.',
      (md) => md.replace('Old news.', 'New news.'),
      2
    );
    assert.match(restored, /<p>Meet @UUID\[Actor\.a\]\{&amp;copy;\}\.<\/p>/);
  }
);

test('the journal editor keeps a Markdown label token whole', async () => {
  const markdown = 'Meet @UUID[Actor.a]{*Bob*}.';
  const page = {
    type: 'text',
    text: { format: 2, markdown },
    getFlag: () => ({ sheetType: 'journal' }),
  };
  const sheet = new JournalPageSheetV2();
  sheet.document = {
    name: 'Encounter',
    getFlag: () => ({ sheetType: 'journal' }),
    pages: { contents: [page] },
  };
  sheet._editMode = true;
  const editing = await sheet._prepareContext();
  assert.equal(editing.setup.rawContent, '<p>Meet @UUID[Actor.a]{*Bob*}.</p>');
});

test(
  'occurrences are counted the way a table cell collapses whitespace',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<table><thead><tr><th>Who</th></tr></thead><tbody><tr>' +
        '<td>Bob  Smith and @UUID[Actor.a]{Bob Smith} greeted Bob Smith.</td>' +
        '</tr></tbody></table><p>Old news.</p>',
      (md) => md.replace('Old news.', 'New news.')
    );
    assert.match(
      restored,
      /Bob Smith and @UUID\[Actor\.a\]\{Bob Smith\} greeted Bob Smith\./
    );
  }
);

test(
  'a link keeps its place when its label overlaps the text before it',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<p>ban@UUID[Actor.a]{ana} and ana@UUID[Actor.b]{nas}</p><p>Old news.</p>',
      (md) => md.replace('Old news.', 'New news.')
    );
    assert.match(
      restored,
      /<p>ban@UUID\[Actor\.a\]\{ana\} and ana@UUID\[Actor\.b\]\{nas\}<\/p>/
    );
  }
);

test('a mixed backtick-tilde span at line start is not a fence opener', () => {
  const markdown = ['`~` inline', scene, ''].join('\n');
  const page = { type: 'text', text: { format: 2, markdown } };
  assert.equal(
    journalPageToMarkdown(page),
    '`~` inline\nUnwelcome Party'
  );
});

test('a mixed backtick-tilde line does not close a backtick fence', () => {
  const markdown = ['```', '`~`', scene, '```', '', scene].join('\n');
  const page = { type: 'text', text: { format: 2, markdown } };
  assert.equal(
    journalPageToMarkdown(page),
    ['```', '`~`', scene, '```', '', 'Unwelcome Party'].join('\n')
  );
});

test(
  'a leading-space link label keeps the correct occurrence beside plain text',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<p>Meet @UUID[Actor.a]{ Bob} and Bob today.</p>'
    );
    assert.match(
      restored,
      /Meet @UUID\[Actor\.a\]\{ Bob\} and Bob today\./
    );
  }
);

test(
  'a leading-space link label survives when it is the only occurrence',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip('<p>Meet @UUID[Actor.a]{ Bob} today.</p>');
    assert.match(restored, /Meet @UUID\[Actor\.a\]\{ Bob\} today\./);
  }
);

test(
  'a bullet-only link label keeps the list prefix on restore',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const restored = roundTrip(
      '<ul><li>See @UUID[Actor.a]{•}</li></ul>'
    );
    assert.match(restored, /• See @UUID\[Actor\.a\]\{•\}/);
    assert.doesNotMatch(restored, /<p>@UUID\[Actor\.a\]\{•\} See/);
  }
);

test(
  'a link inside a stripped leading prefix does not jump to a later occurrence',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const leadingSpace = roundTrip('<p>@UUID[Actor.a]{ Bob} and Bob today.</p>');
    assert.equal(leadingSpace, '<p>Bob and Bob today.</p>');

    const leadingBullet = roundTrip('<p>@UUID[Actor.a]{•} and •</p>');
    assert.equal(leadingBullet, '<p>• and •</p>');
  }
);

test(
  'adjacent links sharing collapsed table whitespace never nest or jump',
  { skip: domSkip },
  (t) => {
    withDom(t);
    const adjacent = roundTrip(
      '<table><thead><tr><th>H</th></tr></thead><tbody><tr>' +
        '<td>See @UUID[Actor.a]{Bob }@UUID[Actor.b]{ Bob Smith}.</td>' +
        '</tr></tbody></table><p>Old.</p>',
      (md) => md.replace('Old.', 'New.')
    );
    assert.match(
      adjacent,
      /<td>See @UUID\[Actor\.a\]\{Bob \}@UUID\[Actor\.b\]\{ Bob Smith\}\.<\/td>/
    );

    const spacesOnly = roundTrip(
      '<table><thead><tr><th>H</th></tr></thead><tbody><tr>' +
        '<td>A@UUID[Actor.a]{ }@UUID[Actor.b]{ }B</td>' +
        '</tr></tbody></table><p>Old.</p>',
      (md) => md.replace('Old.', 'New.')
    );
    assert.doesNotMatch(spacesOnly, /@UUID\[Actor\.b\]\{[^}]*@UUID/);
  }
);

test(
  'Utils.createCustomJournalForImport adopts a journal page and restores its link',
  { skip: domSkip },
  async (t) => {
    withDom(t);
    const archivistId = 'import-journal-1';
    let savedContent = '';
    const page = {
      type: 'text',
      text: {
        content: '<p>See @UUID[Actor.a]{Bob}</p>',
        format: 1,
      },
      update: async (data) => {
        if (data.text?.content != null) savedContent = data.text.content;
      },
    };
    const existing = {
      id: 'journal-existing',
      name: 'Lore',
      img: null,
      sort: 0,
      folder: null,
      flags: { core: {} },
      pages: { contents: [page] },
      getFlag: (_module, key) =>
        key === 'archivist'
          ? { archivistId, sheetType: 'journal' }
          : undefined,
      setFlag: async () => {},
      update: async () => {},
    };
    game.journal = { contents: [existing] };
    t.after(() => delete game.journal);
    const ensureFolders = Utils.ensureArchivistFolders;
    const getFolder = Utils.getArchivistFolder;
    Utils.ensureArchivistFolders = async () => {};
    Utils.getArchivistFolder = () => null;
    t.after(() => {
      Utils.ensureArchivistFolders = ensureFolders;
      Utils.getArchivistFolder = getFolder;
    });

    const incoming = Utils.markdownToStoredHtml('See Bob');
    const journal = await Utils.createCustomJournalForImport({
      name: 'Lore',
      html: incoming,
      sheetType: 'journal',
      archivistId,
    });
    assert.equal(journal, existing);
    assert.match(savedContent, /See @UUID\[Actor\.a\]\{Bob\}/);
  }
);
