import assert from 'node:assert/strict';
import test from 'node:test';
import {
  backstoryPath,
  moduleId,
  setupPc,
  setupSheet,
} from './foundry-clients.js';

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

  test(`${field}: a link that was added in Archivist is never lost`, async (t) => {
    const remote = '[Two](https://example.test)';
    const doc = await setup(t, 'Two', { remote });
    await doc.edit('Three');
    assertHeldBack(doc, field, remote);
  });

  test(`${field}: other notation for the same text is no conflict`, async (t) => {
    const remote = '# Two\n\n**bold** and *more*';
    const { archivist, edit } = await setup(t, 'Two bold and more', {
      remote,
    });
    await edit('Three');
    assert.deepEqual(archivist.received, ['Three']);
    assert.deepEqual(archivist.warnings, []);
  });

  test(`${field}: only a sync's own notation and line endings are known`, async (t) => {
    const doc = await setup(t, 'One', { remote: 'One' });
    const { archivist, edit } = doc;
    await edit('Two\nlines');
    archivist.remote[field] = 'Two\r\nlines\n';
    await edit('Two');
    assert.deepEqual(archivist.received.splice(0), ['Two\nlines', 'Two']);
    archivist.remote[field] = '**Two**';
    await edit('Three');
    assertHeldBack(doc, field, '**Two**');
  });

  test(`${field}: what Archivist makes of a text is known`, async (t) => {
    for (const [name, answer] of [
      ['in its answer', () => Response.json({ [field]: 'Two, corrected' })],
      ['without the text in its answer', () => Response.json({})],
    ]) {
      await t.test(name, async (t) => {
        const { archivist, edit } = await setup(t, 'One', { remote: 'One' });
        archivist.once('onPatch', async (store) => {
          store();
          const response = answer();
          Object.assign(archivist.remote, await response.clone().json());
          return response;
        });
        await edit('Two');
        await edit('Three');
        assert.deepEqual(archivist.received, ['Two', 'Three']);
        assert.deepEqual(archivist.warnings, []);
      });
    }
  });

  test(`${field}: using Archivist's Markdown ends a conflict`, async (t) => {
    const remote = `Two\n\n${image}`;
    const { archivist, edit } = await setup(t, 'One', { remote });
    await edit('Three');
    assert.equal(archivist.warnings.length, 1);
    await edit(remote);
    assert.deepEqual(archivist.received, []);
    await edit('Four');
    assert.deepEqual(archivist.received, ['Four']);
    assert.equal(archivist.warnings.length, 1);
  });

  test(`${field}: a sync writes to the document once`, async (t) => {
    const { clients, edit } = await setup(t, 'One', { remote: 'One' });
    await edit('Two');
    const { mock } = t.mock.method(clients[0].doc, 'update');
    await edit('Three');
    assert.equal(mock.callCount(), 1);
    // The sheets that are open must not lose what the user types.
    assert.equal(mock.calls[0].arguments[1].render, false);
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

  test(`${field}: an edit of text that was imported during a slow PATCH is no conflict`, async (t) => {
    const { archivist, type, edit, project } = await setup(t, 'One', {
      remote: 'One',
    });
    archivist.once('onPatch', async (store) => {
      store();
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return 200;
    });
    await type('Two');
    await archivist.settle(3);
    assert.deepEqual(archivist.received, ['Two']);
    archivist.remote[field] = 'Newer lore';
    await project();
    await edit('Newest lore');
    assert.deepEqual(archivist.received, ['Two', 'Newest lore']);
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

test('backstory: a text that shows nothing is not an empty text', async (t) => {
  const pc = await setupPc(t, { backstory: 'Two', remote: '>' });
  await pc.edit('');
  assertHeldBack(pc, 'backstory', '>');
});

test('backstory: the address of a reference link is never lost', async (t) => {
  // Some modules add this renderer, which hides the line with the address.
  globalThis.MarkdownIt = class {
    render = () => '<p><a href="https://example.test">Two</a></p>';
  };
  t.after(() => delete globalThis.MarkdownIt);
  const remote = '[Two][1]\n\n[1]: https://example.test';
  const pc = await setupPc(t, { backstory: 'Two', remote });
  await pc.edit('Three');
  assertHeldBack(pc, 'backstory', remote);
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

test('backstory: only the text at the time of a link counts', async (t) => {
  const others = { 'character-2': { backstory: 'One', description: 'Lore' } };
  for (const [name, relink] of [
    [
      'linked again after an edit',
      async ({ type, link }) => {
        await link(null);
        await type('Mine');
        await link('character-1');
      },
    ],
    [
      'edited while sync was off, then linked again',
      async ({ edit, link, state }) => {
        state.enabled = false;
        await edit('Mine');
        await link(null);
        await link('character-1');
        state.enabled = true;
      },
    ],
    [
      'edited and linked in one update',
      ({ update }) =>
        update(0, {
          [backstoryPath]: 'Mine',
          [`flags.${moduleId}.archivistId`]: 'character-2',
        }),
    ],
  ]) {
    await t.test(name, async (t) => {
      const pc = await setupPc(t, { backstory: 'One', remote: 'One', others });
      await relink(pc);
      await pc.edit('Edited');
      assert.deepEqual(pc.archivist.received, []);
      assert.notEqual(pc.archivist.warnings.length, 0);
    });
  }
});

test('backstory: nothing is sent if the Actor changes during the check', async (t) => {
  for (const [name, change] of [
    ['another GM takes over', ({ state }) => (state.activeGM = 1)],
    ['another character is linked', ({ link }) => link('character-2')],
  ]) {
    await t.test(name, async (t) => {
      const pc = await setupPc(t, {
        backstory: 'One',
        remote: 'One',
        others: { 'character-2': { backstory: '', description: 'Lore' } },
        gms: 2,
      });
      pc.archivist.once('onGet', async () => {
        await change(pc);
        return 200;
      });
      await pc.edit('Two');
      assert.deepEqual(
        [pc.archivist.received, pc.archivist.warnings],
        [[], []]
      );
    });
  }
});

test('backstory: a GM that is no longer active stops restoring a projection', async (t) => {
  const { archivist, type, project, state } = await setupPc(t, {
    backstory: 'One',
    remote: 'One',
    gms: 2,
  });
  archivist.once('onPatch', async () => {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    archivist.once('onPatch', () => {
      state.activeGM = 1;
      return 429;
    });
    return 200;
  });
  await type('Two');
  await archivist.settle(3);
  archivist.remote.backstory = 'Newer lore';
  await project();
  await archivist.settle();
  assert.deepEqual(archivist.received, ['Two', 'Newer lore']);
});

test('backstory: a projection during the check is known', async (t) => {
  const pc = await setupPc(t, { backstory: 'One', remote: 'One' });
  const { archivist, edit, project } = pc;
  archivist.once('onGet', async () => {
    archivist.remote.backstory = '**Two**';
    await project();
    return 200;
  });
  await edit('Two');
  await edit('Three');
  assert.deepEqual(archivist.received, ['Three']);
  assert.deepEqual(archivist.warnings, []);
});

test('backstory: a failed check of a text that was hidden is no conflict later', async (t) => {
  const { archivist, edit, update } = await setupPc(t, {
    backstory: 'One',
    isVisible: false,
    remote: '**Two**',
  });
  archivist.once('onGet', 500);
  await update(0, {
    'system.details.biography.visibility.backstory': true,
    [backstoryPath]: 'Two',
  });
  await archivist.settle();
  assert.match(archivist.warnings.splice(0).join(), /could not be checked/);
  await edit('Three');
  assert.deepEqual(archivist.received, ['Three']);
  assert.deepEqual(archivist.warnings, []);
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

test('description: a save after an import does not revive one that waits', async (t) => {
  for (const [name, next, received] of [
    ['a clear', '', ['v1']],
    ['an edit that fails', 'Newest lore', ['v1', 'Newest lore']],
  ]) {
    await t.test(name, async (t) => {
      const { archivist, type, project } = await setupSheet(t, {
        text: 'v0',
        remote: 'v0',
      });
      archivist.once('onPatch', 429);
      await type('v1');
      await archivist.settle(0);
      archivist.remote.description = 'Newer lore';
      await project();
      archivist.onPatch = async () => 500;
      await type(next);
      await archivist.settle();
      assert.deepEqual(archivist.received, received);
      assert.equal(archivist.remote.description, 'Newer lore');
    });
  }
});

test('description: a save that waits stops when the sheet is cleared', async (t) => {
  const { archivist, type, edit } = await setupSheet(t, {
    text: 'v0',
    remote: 'v0',
  });
  archivist.once('onPatch', 429);
  await type('v1');
  await archivist.settle(0);
  await edit('');
  assert.deepEqual(archivist.received, ['v1']);
  assert.equal(archivist.remote.description, 'v0');
  assert.deepEqual(archivist.warnings, []);
});

test('description: a save that waits goes on if only notation changed', async (t) => {
  const { archivist, type, edit } = await setupSheet(t, {
    text: 'v0',
    remote: 'v0',
  });
  archivist.once('onPatch', 429);
  await type('<p>v1</p>');
  await archivist.settle(0);
  await edit('<p><strong>v1</strong></p>');
  assert.equal(archivist.remote.description, 'v1');
  assert.deepEqual(archivist.warnings, []);
});

test('description: an import that only adds an image stops a save that waits', async (t) => {
  const { archivist, type, project } = await setupSheet(t, {
    text: 'v0',
    remote: 'v0',
  });
  archivist.once('onPatch', 429);
  await type('v1');
  await archivist.settle(0);
  archivist.remote.description = `v1\n\n${image}`;
  await project();
  await archivist.settle();
  assert.equal(archivist.remote.description, `v1\n\n${image}`);
});

test('description: two imports at the same time are both not sent back', async (t) => {
  const { archivist, project } = await setupSheet(t, {
    text: 'v0',
    remote: `One\n\n${image}`,
    gms: 2,
  });
  await project(1);
  archivist.remote.description = `Two\n\n${image}`;
  await project(1);
  await archivist.settle();
  assert.deepEqual([archivist.received, archivist.warnings], [[], []]);
});

test('backstory: a slow PATCH leaves the record of a new link alone', async (t) => {
  const pc = await setupPc(t, {
    backstory: 'One',
    remote: 'One',
    others: { 'character-2': { backstory: 'Two' } },
  });
  const { archivist, clients, type, edit } = pc;
  archivist.once('onPatch', async () => {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return 200;
  });
  await type('One!');
  await archivist.settle(3);
  await pc.link('character-2');
  const { doc, load, run } = clients[0];
  const { projectCharacter } = await load(
    'modules/projection/slot-resolver.js'
  );
  const theirs = `Two\n\n${image}`;
  archivist.characters['character-2'].backstory = theirs;
  await run(() =>
    projectCharacter(doc, { id: 'character-2', backstory: theirs })
  );
  await archivist.settle();
  await edit('Three');
  assert.equal(archivist.characters['character-2'].backstory, 'Three');
  assert.deepEqual(archivist.warnings, []);
});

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
        remote: `Newer lore\n\n${added}`,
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

test('description: a save without an edit never replaces a known text', async (t) => {
  const { archivist, edit, state, openEditor } = await setupSheet(t, {
    text: 'v0',
    remote: 'v0',
  });
  state.enabled = false;
  await edit('v1');
  state.enabled = true;
  const editor = await openEditor();
  await editor.save('v1');
  assert.deepEqual([archivist.received, archivist.warnings], [[], []]);
  assert.deepEqual(archivist.names, ['Elowen']);
});

test('description: the name is sent with an edit in the sheet', async (t) => {
  const { archivist, openEditor } = await setupSheet(t, {
    text: 'v0',
    remote: 'v0',
    gms: 2,
  });
  const editor = await openEditor(1);
  await editor.save('v1');
  // The editing client and the active GM's client can both send it.
  assert.deepEqual([...new Set(archivist.received)], ['v1']);
  assert.deepEqual(archivist.names, ['Elowen']);
  assert.deepEqual(archivist.warnings, []);
});

test('description: a sheet that is linked to another character starts again', async (t) => {
  const sheet = await setupSheet(t, {
    text: 'One',
    remote: 'One',
    others: { 'character-2': { description: 'One' } },
  });
  sheet.state.enabled = false;
  await sheet.edit('Two');
  sheet.link('character-2');
  sheet.state.enabled = true;
  await sheet.edit('Three');
  assert.deepEqual(sheet.archivist.received, []);
  assert.equal(sheet.archivist.warnings.length, 1);
});

test('description: HTML in the text of a Markdown sheet is no conflict', async (t) => {
  const text = 'The <u>old</u> lore';
  const { archivist, edit } = await setupSheet(t, {
    text,
    format: 2,
    remote: text,
  });
  await edit('New lore');
  assert.deepEqual(archivist.received, ['New lore']);
  assert.deepEqual(archivist.warnings, []);
});

test('description: blank lines that Archivist never gets are no conflict', async (t) => {
  for (const [name, answer] of [
    ['a failure', () => 500],
    ['an answer without the text', () => Response.json({})],
    [
      'no answer, and no check after it',
      (archivist) => {
        archivist.once('onGet', 500);
        throw new TypeError('Failed to fetch');
      },
    ],
  ]) {
    await t.test(name, async (t) => {
      const { archivist, edit } = await setupSheet(t, {
        text: 'v0',
        format: 2,
        remote: 'v0',
      });
      archivist.once('onPatch', (store) => {
        store();
        return answer(archivist);
      });
      await edit('v1\n\n\n\nMore');
      await edit('v2');
      assert.deepEqual(archivist.received, ['v1\n\nMore', 'v2']);
      assert.doesNotMatch(archivist.warnings.join(), /has changed/);
    });
  }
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

for (const refused of [false, true]) {
  test(`description: clearing an imported sheet does not send its old Markdown${refused ? ' (after a 429)' : ''}`, async (t) => {
    const { archivist, clients, type, project, openEditor } = await setupSheet(
      t,
      { text: 'v0', format: 2, remote: 'v0' }
    );
    if (refused) archivist.once('onPatch', 429);
    await type('v1');
    await archivist.settle(refused ? 0 : undefined);
    archivist.remote.description = 'Newer lore';
    await project();
    // The import stores HTML and leaves the Markdown of the page as it was.
    const { text } = clients[0].doc;
    assert.deepEqual([text.format, text.markdown], [1, 'v1']);
    const editor = await openEditor();
    await editor.save('');
    assert.equal(archivist.remote.description, 'Newer lore');
    const { load, doc } = clients[0];
    const { NPCPageSheetV2 } = await load('modules/sheets/page-sheet-v2.js');
    assert.equal(NPCPageSheetV2.prototype._getInfoHtml.call({}, doc), '');
    assert.deepEqual(archivist.warnings, []);
  });
}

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
