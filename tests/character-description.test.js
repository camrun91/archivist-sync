import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  isCharacterSheet,
  saveCharacterDescription,
} from '../scripts/modules/character-description.js';
import { Utils } from '../scripts/modules/utils.js';
import { ArchivistApiService } from '../scripts/services/archivist-api.js';

// What the Markdown renderer needs outside a browser.
globalThis.window = {};
globalThis.foundry = {
  utils: { cleanHTML: (html) => html, escapeHTML: (text) => text },
};
globalThis.document = {
  createElement: () => ({
    querySelectorAll: () => [],
    set innerHTML(html) {
      this.textContent = html.replace(/<[^>]*>/g, '');
    },
  }),
};

/** Save an edit against an Archivist that holds `remote`. */
async function save(t, { remote, before, after, fields }) {
  const sent = [];
  const warn = t.mock.fn();
  const getCharacter = t.mock.fn(async () =>
    remote === undefined
      ? { success: false }
      : { success: true, data: { description: remote } }
  );
  const result = await saveCharacterDescription(
    {
      apiKey: 'key',
      ui: { notifications: { warn } },
      archivistApi: {
        getCharacter,
        updateCharacter: async (_key, id, payload, { shouldSend } = {}) => {
          assert.equal(id, 'character-1');
          if (shouldSend && !(await shouldSend()))
            return { success: false, cancelled: true };
          assert.equal(payload[Utils.MARKDOWN_PAYLOAD], true);
          sent.push({ ...payload });
          return { success: true };
        },
      },
    },
    'character-1',
    { before, after, name: 'Elowen', fields }
  );
  return {
    result,
    warnings: warn.mock.calls.map(({ arguments: [message] }) => message),
    // Drop the marker, which is a symbol.
    sent: sent.map((payload) => Object.fromEntries(Object.entries(payload))),
  };
}

test('an edit reaches Archivist when its description has not changed', async (t) => {
  for (const remote of ['AI lore', '**AI**  lore\n', '', null]) {
    const { sent, warnings } = await save(t, {
      remote,
      before: '<p>AI lore</p>',
      after: 'My lore',
    });
    assert.deepEqual(sent, [{ description: 'My lore' }], String(remote));
    assert.deepEqual(warnings, []);
  }
});

test('an edit never replaces a description that changed in Archivist', async (t) => {
  const { result, sent, warnings } = await save(t, {
    remote: 'AI lore, and much more',
    before: '<p>AI lore</p>',
    after: 'My lore',
  });
  assert.equal(result, null);
  assert.deepEqual(sent, []);
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0],
    /Elowen.*saved in Foundry only.*changed in Archivist/
  );
});

test('an edit is not sent when Archivist cannot be checked', async (t) => {
  const { sent, warnings } = await save(t, {
    remote: undefined,
    before: 'AI lore',
    after: 'My lore',
  });
  assert.deepEqual(sent, []);
  assert.match(warnings[0], /could not be checked/);
});

test('an edit that Archivist already holds is not sent again', async (t) => {
  const { sent, warnings } = await save(t, {
    remote: '**My** lore',
    before: 'AI lore',
    after: '**My** lore',
  });
  assert.deepEqual([sent, warnings], [[], []]);
});

test('text that Archivist does not have fills an empty description', async (t) => {
  for (const remote of ['', ' \n', null]) {
    const { sent, warnings } = await save(t, {
      remote,
      before: '<p>Lore</p>',
      after: 'Lore',
    });
    assert.deepEqual(sent, [{ description: 'Lore' }], String(remote));
    assert.deepEqual(warnings, []);
  }
});

test('a rate-limited edit is not retried over a newer description', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.mock.method(console, 'warn', () => {});
  let remote = 'AI lore';
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, { method, body }) => {
    if (method === 'GET') return Response.json({ description: remote });
    sent.push(JSON.parse(body).description);
    return Response.json({}, { status: 429 });
  });
  const warn = t.mock.fn();
  const run = saveCharacterDescription(
    {
      apiKey: 'key',
      ui: { notifications: { warn } },
      archivistApi: new ArchivistApiService(),
    },
    'character-1',
    { before: 'AI lore', after: 'My lore', name: 'Elowen' }
  );
  await setImmediate();
  assert.deepEqual(sent, ['My lore']);
  remote = 'Newer AI lore';
  t.mock.timers.tick(60_000);
  assert.equal(await run, null);
  assert.deepEqual(sent, ['My lore']);
  assert.match(warn.mock.calls[0].arguments[0], /changed in Archivist/);
});

test('saving without a text change, or emptying the sheet, sends no description', async (t) => {
  for (const [remote, after] of [
    ['AI lore', 'AI lore'],
    ['Newer lore', 'AI lore'],
    ['AI lore', ''],
    ['AI lore', '  \n'],
  ]) {
    const edit = { remote, before: '<p>AI lore</p>', after };
    const unchanged = await save(t, edit);
    assert.deepEqual([unchanged.sent, unchanged.warnings], [[], []]);
    const renamed = await save(t, {
      ...edit,
      fields: { character_name: 'Elowen' },
    });
    assert.deepEqual(renamed.sent, [{ character_name: 'Elowen' }]);
  }
});

test('saving without a text change does not warn when the check fails', async (t) => {
  const { sent, warnings } = await save(t, {
    remote: undefined,
    before: 'AI lore',
    after: 'AI lore',
  });
  assert.deepEqual([sent, warnings], [[], []]);
});

test('the other fields are sent when the description is held back', async (t) => {
  const { sent } = await save(t, {
    remote: 'Newer lore',
    before: 'AI lore',
    after: 'My lore',
    fields: { character_name: 'Elowen' },
  });
  assert.deepEqual(sent, [{ character_name: 'Elowen' }]);
});

test('only character sheets hold an AI-maintained description', () => {
  assert.ok(['pc', 'NPC', 'creature', 'character'].every(isCharacterSheet));
  assert.ok(!['item', 'location', '', undefined].some(isCharacterSheet));
});
