import assert from 'node:assert/strict';
import test from 'node:test';
import { backstoryPath, setupPc, setupSheet } from './foundry-clients.js';

const image = '![new map](https://example.test/new-map.png)';
const secret =
  '<section class="secret">A GM wrote this in Archivist.</section>';

/** Assert that nothing was sent, that Archivist kept `text`, and one warning. */
function assertHeldBack({ archivist }, field, text) {
  assert.deepEqual(archivist.received, []);
  assert.equal(archivist.remote[field], text);
  assert.equal(archivist.warnings.length, 1);
}

const DOCUMENTS = [
  ['backstory', (t, text, more) => setupPc(t, { backstory: text, ...more })],
  ['description', (t, text, more) => setupSheet(t, { text, ...more })],
];

for (const [field, setup] of DOCUMENTS) {
  for (const [name, added] of [
    ['an image', image],
    ['a secret', secret],
    ['a rule', '---'],
    ['a comment', '<!-- Keep this. -->'],
  ]) {
    test(`${field}: ${name} that was added in Archivist is never lost`, async (t) => {
      const doc = await setup(t, 'One', { remote: 'One' });
      const { archivist, edit } = doc;
      await edit('Two');
      assert.deepEqual(archivist.received.splice(0), ['Two']);
      archivist.remote[field] = `Two\n\n${added}`;
      await edit('Three');
      assertHeldBack(doc, field, `Two\n\n${added}`);
    });

    test(`${field}: ${name} is never lost if nothing was synced yet`, async (t) => {
      const remote = `Two\n\n${added}`;
      const doc = await setup(t, 'Two', { remote });
      await doc.edit('Three');
      assertHeldBack(doc, field, remote);
    });

    test(`${field}: ${name} alone is not an empty text`, async (t) => {
      const doc = await setup(t, '', { remote: added });
      await doc.edit('Hello');
      assertHeldBack(doc, field, added);
    });
  }

  test(`${field}: other notation for the same text is no conflict`, async (t) => {
    const remote = '# Two\n\n**bold** and [a link](https://example.test)';
    const { archivist, edit } = await setup(t, 'Two bold and a link', {
      remote,
    });
    await edit('Three');
    assert.deepEqual(archivist.received, ['Three']);
    assert.deepEqual(archivist.warnings, []);
  });

  test(`${field}: a failed first check is no conflict after a reload`, async (t) => {
    const { archivist, connect, edit } = await setup(t, 'One', {
      remote: 'One',
    });
    archivist.once('onGet', 500);
    await edit('Two');
    assert.match(archivist.warnings.splice(0).join(), /could not be checked/);
    await connect(0);
    await edit('Three');
    assert.deepEqual(archivist.received, ['Three']);
    assert.deepEqual(archivist.warnings, []);
  });

  for (const [name, nextGM] of [
    ['this GM', 0],
    ['the next GM', 1],
  ]) {
    test(`${field}: a PATCH that failed but was stored is known to ${name}`, async (t) => {
      const { archivist, edit, state } = await setup(t, 'One', {
        remote: 'One',
        gms: 2,
      });
      await edit('Two');
      archivist.once('onPatch', (store) => {
        store();
        return 500;
      });
      await edit('Three');
      state.activeGM = nextGM;
      await edit('Four');
      assert.deepEqual(archivist.received, ['Two', 'Three', 'Four']);
      assert.deepEqual(archivist.warnings, []);
    });
  }

  test(`${field}: an edit during the retry of a PATCH that was stored is no conflict`, async (t) => {
    const { archivist, type, edit } = await setup(t, 'One', { remote: 'One' });
    // The answer is lost, so the module does not know that this was stored.
    archivist.once('onPatch', (store) => {
      store();
      throw new TypeError('Failed to fetch');
    });
    await type('Two');
    await archivist.settle(2);
    assert.deepEqual(archivist.received, ['Two']);
    await edit('Three');
    assert.equal(archivist.remote[field], 'Three');
    assert.deepEqual(archivist.warnings, []);
  });

  test(`${field}: a PATCH that failed and was not stored is no conflict either`, async (t) => {
    const { archivist, connect, edit } = await setup(t, 'One', {
      remote: 'One',
    });
    archivist.once('onPatch', 500);
    await edit('Two');
    await connect(0);
    await edit('Three');
    assert.deepEqual(archivist.received, ['Two', 'Three']);
    assert.deepEqual(archivist.warnings, []);
  });

  test(`${field}: a GM that takes over does not trust what it saw first`, async (t) => {
    const doc = await setup(t, 'One', { remote: 'One', gms: 2 });
    const { archivist, edit, state } = doc;
    await edit('Two');
    assert.deepEqual(archivist.received.splice(0), ['Two']);
    archivist.remote[field] = 'One';
    state.activeGM = 1;
    await edit('Three');
    assertHeldBack(doc, field, 'One');
  });
}

test('backstory: clearing it never deletes an addition in Archivist', async (t) => {
  for (const added of [image, secret]) {
    await t.test(added, async (t) => {
      const pc = await setupPc(t, { backstory: 'One', remote: 'One' });
      await pc.edit('Two');
      assert.deepEqual(pc.archivist.received.splice(0), ['Two']);
      pc.archivist.remote.backstory = `Two\n\n${added}`;
      await pc.edit('');
      assertHeldBack(pc, 'backstory', `Two\n\n${added}`);
    });
  }
});

test('backstory: clearing it does not make an image in Archivist known', async (t) => {
  const pc = await setupPc(t, { backstory: 'Two', remote: image });
  await pc.edit('');
  assertHeldBack(pc, 'backstory', image);
  await pc.edit('Hello');
  assert.deepEqual(pc.archivist.received, []);
});

test('backstory: old text that was restored after a clear is not known', async (t) => {
  const pc = await setupPc(t, { backstory: 'One', remote: 'One' });
  await pc.edit('Two');
  await pc.edit('');
  assert.deepEqual(pc.archivist.received.splice(0), ['Two', '']);
  pc.archivist.remote.backstory = 'Two';
  await pc.edit('Hello');
  assertHeldBack(pc, 'backstory', 'Two');
});

test('backstory: a relinked Actor starts from its text at that time', async (t) => {
  for (const [name, theirs, received, warnings] of [
    ["the old character's text", 'One', [], 1],
    ["the Actor's text", 'Mine', ['Edited'], 0],
  ]) {
    await t.test(`the new character has ${name}`, async (t) => {
      const { archivist, type, edit, link } = await setupPc(t, {
        backstory: 'One',
        remote: 'One',
        others: { 'character-2': { backstory: theirs, description: 'Lore' } },
      });
      await link(null);
      await type('Mine');
      await link('character-2');
      await edit('Edited');
      assert.deepEqual(archivist.received, received);
      assert.equal(archivist.warnings.length, warnings);
    });
  }
});

test('backstory: an image is still shown if the Actor has the rest of the text', async (t) => {
  for (const added of [image, secret]) {
    await t.test(added, async (t) => {
      const pc = await setupPc(t, {
        backstory: 'Two',
        remote: `Two\n\n${added}`,
      });
      await pc.project();
      const { doc } = pc.clients[0];
      assert.match(
        doc.system.details.biography.backstory,
        /new-map\.png|A GM wrote this/
      );
    });
  }
});

for (const status of [429, 'offline']) {
  test(`description: a save that waits (${status}) never replaces an import`, async (t) => {
    const { archivist, type, edit, project } = await setupSheet(t, {
      text: 'v0',
      remote: 'v0',
    });
    archivist.once('onPatch', () => {
      if (status === 429) return status;
      throw new TypeError('Failed to fetch');
    });
    await type('v1');
    await archivist.settle(0);
    archivist.remote.description = 'Newer lore';
    await project();
    await archivist.settle();
    assert.deepEqual(archivist.received, ['v1']);
    assert.equal(archivist.remote.description, 'Newer lore');
    assert.deepEqual(archivist.warnings, []);

    await edit('Newest lore');
    assert.deepEqual(archivist.received, ['v1', 'Newest lore']);
  });
}

test('description: a save that waits for another one never replaces an import', async (t) => {
  const { archivist, type, edit, project } = await setupSheet(t, {
    text: 'v0',
    remote: 'v0',
  });
  archivist.once('onPatch', 429);
  await type('v1');
  await archivist.settle(0);
  await type('v2');
  archivist.remote.description = 'Newer lore';
  await project();
  await archivist.settle();
  assert.equal(archivist.remote.description, 'Newer lore');
  assert.deepEqual(archivist.warnings, []);

  await edit('Newest lore');
  assert.equal(archivist.received.at(-1), 'Newest lore');
});

test("description: another GM's import is not sent back to Archivist", async (t) => {
  for (const added of [image, '**bold**']) {
    await t.test(added, async (t) => {
      const { archivist, project } = await setupSheet(t, {
        text: 'v0',
        remote: `v0\n\n${added}`,
        gms: 2,
      });
      await project(1);
      await archivist.settle();
      assert.deepEqual([archivist.received, archivist.warnings], [[], []]);
    });
  }
});

test('description: an edit made while sync was off is no conflict', async (t) => {
  const { archivist, edit, state } = await setupSheet(t, {
    text: 'v0',
    remote: 'v0',
  });
  state.enabled = false;
  await edit('v1');
  state.enabled = true;
  await edit('v2');
  assert.deepEqual(archivist.received, ['v2']);
  assert.deepEqual(archivist.warnings, []);
});

test('description: saving a Markdown sheet without an edit is no edit', async (t) => {
  const text = '**AI** lore';
  const { archivist, update, openEditor } = await setupSheet(t, {
    text,
    format: 2,
    remote: 'Newer lore',
  });
  // Foundry's Markdown editor also stores what the text renders as.
  await update(0, { text: { content: '<p><strong>AI</strong> lore</p>' } });
  await archivist.settle();
  const editor = await openEditor();
  await editor.save('<p><strong>AI</strong> lore</p>');
  assert.deepEqual([archivist.received, archivist.warnings], [[], []]);
});

const hidden = '<section class="secret">Hidden.</section>';

test('description: a secret on a Markdown sheet is no conflict', async (t) => {
  const { archivist, edit } = await setupSheet(t, {
    text: `Public.\n\n${hidden}`,
    format: 2,
    remote: 'Public.',
  });
  await edit(`Public!\n\n${hidden}`);
  assert.deepEqual(archivist.received, ['Public!']);
  assert.deepEqual(archivist.warnings, []);
});

for (const format of [1, 2]) {
  for (const [name, inEditor] of [
    ['as a block', `<p>Public!</p>${hidden}`],
    [
      'as text',
      `<p>Public!</p><p>${hidden.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</p>`,
    ],
  ]) {
    // An HTML page shows its secrets as blocks.
    if (format === 1 && name === 'as text') continue;
    test(`description: the editor of a sheet in format ${format} shows a secret ${name} and never sends it`, async (t) => {
      const { archivist, edit, clients, openEditor } = await setupSheet(t, {
        text: `Public.\n\n${hidden}`,
        format,
        remote: 'Public.',
      });
      const editor = await openEditor();
      await editor.save(inEditor);
      assert.deepEqual(archivist.received, ['Public!']);
      // The secret is still one, so a later edit leaves it out too.
      const { text } = clients[0].doc;
      const stored = text.format === 2 ? text.markdown : text.content;
      assert.match(stored, /<section class="secret">Hidden/);
      if (text.format === format) {
        await edit(stored.replace('Public!', 'Public?'));
        assert.deepEqual(archivist.received, ['Public!', 'Public?']);
      }
    });
  }
}

test('a hidden backstory is never sent', async (t) => {
  const { archivist, edit, update } = await setupPc(t, {
    backstory: 'One',
    remote: 'One',
  });
  await update(0, {
    'system.details.biography.visibility.backstory': false,
  });
  await update(0, { [backstoryPath]: 'Two' });
  await edit('Three');
  assert.deepEqual(archivist.received, []);
});
