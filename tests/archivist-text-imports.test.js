import assert from 'node:assert/strict';
import test from 'node:test';
import { createDocument, moduleId, setupPc } from './foundry-clients.js';

const image = '![map](https://example.test/map.png)';

/** A linked PC in a world where World Setup and the sync dialog can run. */
async function setupImports(t, characters) {
  const pc = await setupPc(t, {
    backstory: 'Orphan.',
    others: Object.fromEntries(
      Object.entries(characters).map(([id, description]) => [
        id,
        { description },
      ])
    ),
  });
  const { archivist, clients } = pc;
  const [client] = clients;
  const journals = [];
  const pageOf = (id) =>
    journals.find(
      (journal) => journal.getFlag(moduleId, 'archivist').archivistId === id
    ).pages.contents[0];
  Object.assign(client.game.journal, { contents: journals });
  globalThis.Folder = { create: async ({ name }) => ({ id: name }) };
  globalThis.JournalEntry = {
    async create(data) {
      const journal = createDocument({
        ...data,
        pages: { contents: [] },
        async createEmbeddedDocuments(_type, pages) {
          for (const page of pages)
            this.pages.contents.push(createDocument({ flags: {}, ...page }));
        },
      });
      journals.push(journal);
      return journal;
    },
  };
  t.after(() => {
    delete globalThis.Folder;
    delete globalThis.JournalEntry;
  });
  return {
    ...pc,
    client,
    pageOf,
    /** Run an import or a save, and let its pauses pass. */
    async run(action) {
      const running = client.run(action);
      await archivist.settle();
      await running;
    },
    /** Edit a sheet, and assert that the edit replaces Archivist's text. */
    async assertKnown(id, before = 'Edited while sync was off') {
      const page = pageOf(id);
      page.text = { format: 1, content: 'Edited' };
      const { saveCharacterDescription } = await client.load(
        'modules/character-description.js'
      );
      const { archivistApi } = await client.load('services/archivist-api.js');
      await this.run(() =>
        saveCharacterDescription({ archivistApi, apiKey: 'key' }, id, {
          before,
          after: 'Edited',
          name: id,
          page,
        })
      );
      assert.equal(archivist.characters[id].description, 'Edited', id);
      assert.deepEqual(archivist.warnings, []);
    },
  };
}

test('World Setup: what Archivist has after it is known', async (t) => {
  const world = await setupImports(t, {
    empty: '',
    same: '**Guard.**',
    imported: `Smith.\n\n${image}`,
  });
  const { archivist, client, state } = world;
  const { WorldSetupDialog } = await client.load(
    'dialogs/world-setup-dialog.js'
  );
  foundry.applications.api.DialogV2 = {
    prompt: async () => ({ project: false, realtime: true }),
  };
  t.after(() => delete foundry.applications.api.DialogV2);
  await world.link(null);
  for (const id of ['new', 'empty', 'same'])
    client.game.actors.set(
      id,
      createDocument({
        id,
        name: id,
        documentName: 'Actor',
        type: 'npc',
        system: { details: { publicNotes: '<p>Guard.</p>', privateNotes: '' } },
        flags: {},
      })
    );
  const dialog = Object.assign(Object.create(WorldSetupDialog.prototype), {
    setupData: {
      apiKey: 'key',
      selectedWorldId: 'campaign-1',
      reconcile: {
        characters: { archivist: [{ id: 'imported', selected: true }] },
      },
    },
    archivistCandidates: {
      characters: [
        { id: 'imported', type: 'NPC', ...archivist.characters.imported },
      ],
    },
    syncPlan: {
      createInArchivist: [
        { kind: 'PC', name: 'Elowen', foundryId: 'actor-1' },
        { kind: 'NPC', name: 'new', foundryId: 'new' },
      ],
      link: ['empty', 'same'].map((id) => ({
        kind: 'NPC',
        name: id,
        foundryId: id,
        archivistId: id,
      })),
    },
    syncStatus: { logs: [], descriptionTooLongErrors: [] },
    render: async () => {},
    _syncRecapsFromSessions: async () => {},
    _hydrateLinksFromArchivist: async () => {},
  });
  await world.run(() => dialog._onBeginSync());
  const created = archivist.characters['created-Elowen'];
  assert.equal(created.backstory, 'Orphan.');
  assert.equal(archivist.characters.empty.description, 'Guard.');

  state.enabled = false;
  await world.edit('Edited while sync was off');
  state.enabled = true;
  await world.connect(0);
  await world.edit('Edited');
  assert.equal(created.backstory, 'Edited');
  assert.deepEqual(archivist.warnings, []);

  for (const id of ['created-new', 'empty', 'imported'])
    await world.assertKnown(id);
  // Nothing was filled in, so the sheet's own text is all that is known.
  await world.assertKnown('same', 'Guard.');
});

test('Sync dialog: an import into a new or an existing sheet is known', async (t) => {
  const world = await setupImports(t, { imported: `Smith.\n\n${image}` });
  const { archivist, client } = world;
  const { SyncDialog } = await client.load('dialogs/sync-dialog.js');
  for (const description of [`Smith.\n\n${image}`, `Baker.\n\n${image}`]) {
    archivist.characters.imported.description = description;
    await world.run(() =>
      SyncDialog.prototype._applyImport(
        {
          type: 'Character',
          characterKind: 'NPC',
          id: 'imported',
          name: 'Bram',
          description,
        },
        'campaign-1',
        'key'
      )
    );
    await world.assertKnown('imported');
  }
});
