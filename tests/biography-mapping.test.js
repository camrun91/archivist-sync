import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeArchivistSection } from '../scripts/modules/projection/merge.js';
import { Utils } from '../scripts/modules/utils.js';

const getProperty = (object, path) =>
  path.split('.').reduce((value, key) => value?.[key], object);

globalThis.game = { system: { id: 'pf2e' } };
globalThis.foundry = {
  utils: {
    getProperty,
    hasProperty: (object, path) => getProperty(object, path) !== undefined,
  },
};
globalThis.Hooks = { on: () => {} };
globalThis.document = {
  createElement() {
    return {
      querySelectorAll: () => [],
      set innerHTML(html) {
        this.textContent = html.replace(/<[^>]*>/g, '');
      },
    };
  },
};

const { SlotResolver } = await import(
  '../scripts/modules/projection/slot-resolver.js'
);

const pc = (biography, details = {}, description) => ({
  documentName: 'Actor',
  type: 'character',
  system: { details: { ...details, biography }, description },
});

const npc = (details = {}, description) => ({
  documentName: 'Actor',
  type: 'npc',
  system: { details, description },
});

const fullBiography = {
  appearance: '<p>Green cloak.</p>',
  backstory: 'Raised in Otari.',
  beliefs: 'Everyone deserves a second chance.',
  edicts: ['  Help a traveler.  ', '', null, 42, ' <p>Keep your word.</p> '],
  anathema: ['Break an oath.', '   '],
  allies: 'The lighthouse keeper.',
  enemies: 'The smugglers.',
  organizations: 'The town guard.',
  campaignNotes: 'Investigate the ruins.',
};

test('PF2e PCs export all visible biography fields in order', () => {
  const actor = pc(fullBiography);
  assert.equal(
    Utils.readActorDescription(actor),
    [
      '## Appearance\n\nGreen cloak.',
      '## Backstory\n\nRaised in Otari.',
      '## Beliefs\n\nEveryone deserves a second chance.',
      '## Edicts\n\n- Help a traveler.\n- Keep your word.',
      '## Anathema\n\n- Break an oath.',
      '## Allies\n\nThe lighthouse keeper.',
      '## Enemies\n\nThe smugglers.',
      '## Organizations\n\nThe town guard.',
      '## Campaign Notes\n\nInvestigate the ruins.',
    ].join('\n\n')
  );
  assert.deepEqual(Utils.getActorDescriptionReadPaths(actor), [
    ...Object.keys(fullBiography).map((key) => `system.details.biography.${key}`),
    'system.details.publicNotes',
    'system.description.value',
  ]);
});

test('PF2e PC visibility hides appearance, backstory, personality, and campaign groups', () => {
  for (const [group, hiddenLabels] of Object.entries({
    appearance: ['Appearance'],
    backstory: ['Backstory'],
    personality: ['Beliefs', 'Edicts', 'Anathema'],
    campaign: ['Allies', 'Enemies', 'Organizations', 'Campaign Notes'],
  })) {
    const actor = pc({ ...fullBiography, visibility: { [group]: false } });
    const description = Utils.readActorDescription(actor);
    const labels = [...description.matchAll(/^## (.+)$/gm)].map(
      (match) => match[1]
    );
    assert.equal(labels.length, 9 - hiddenLabels.length, group);
    for (const label of hiddenLabels) assert.ok(!labels.includes(label), label);
  }
});

test('PF2e PCs with the default visibility export only their appearance', () => {
  // Defaults from the PF2e system's template.json.
  const visibility = {
    appearance: true,
    backstory: false,
    personality: false,
    campaign: false,
  };
  assert.equal(
    Utils.readActorDescription(pc({ ...fullBiography, visibility })),
    '## Appearance\n\nGreen cloak.'
  );
});

test('PF2e PC visibility can hide one field within a visible group', () => {
  const actor = pc({
    allies: 'The lighthouse keeper.',
    campaignNotes: 'Keep this secret.',
    visibility: { campaign: true, campaignNotes: false },
  });
  assert.equal(
    Utils.readActorDescription(actor),
    '## Allies\n\nThe lighthouse keeper.'
  );
});

test('PF2e PCs with no visible biography use only public fallback fields', () => {
  const biography = {
    visibility: { backstory: false },
    get backstory() {
      return assert.fail('Read hidden backstory');
    },
    edicts: [null, ' ', '<p></p>'],
    value: 'Legacy biography value.',
  };
  assert.equal(Utils.readActorDescription(pc(biography)), '');
  assert.equal(
    Utils.readActorDescription(pc(biography, {}, { value: 'Public description.' })),
    'Public description.'
  );
  assert.equal(
    Utils.readActorDescription(
      pc(
        biography,
        { publicNotes: '<p>Public notes.</p>' },
        { value: 'Public description.' }
      )
    ),
    'Public notes.'
  );
});

test('PF2e NPCs export their blurb and public notes in order', () => {
  const blurb = '<p>A retired captain.</p>';
  const publicNotes = '<p>Runs the ferry.</p>';
  const actor = npc({ blurb, publicNotes, privateNotes: 'Secret passenger.' });
  assert.deepEqual(Utils.getActorDescriptionReadPaths(actor), [
    'system.details.blurb',
    'system.details.publicNotes',
    'system.description.value',
  ]);
  assert.equal(
    Utils.readActorDescription(actor),
    'A retired captain.\n\nRuns the ferry.'
  );
  assert.equal(Utils.readActorDescription(npc({ blurb })), 'A retired captain.');
  assert.equal(Utils.readActorDescription(npc({ publicNotes })), 'Runs the ferry.');
});

test('PF2e NPCs fall back to public descriptions and never read restricted fields', () => {
  const details = {
    blurb: ' ',
    publicNotes: '<p></p>',
    get privateNotes() {
      return assert.fail('Read private notes');
    },
  };
  const description = {
    value: '',
    get gm() {
      return assert.fail('Read GM description');
    },
  };
  const actor = npc(details, description);
  actor.system.identification = {
    get unidentified() {
      return assert.fail('Read unidentified description');
    },
  };
  assert.equal(Utils.readActorDescription(actor), '');
  description.value = '<p>Public description.</p>';
  assert.equal(Utils.readActorDescription(actor), 'Public description.');
});

test('PF2e NPC projection uses empty private notes and preserves existing public notes', async () => {
  const publicNotes = '<p>The ferry runs at dawn.</p>';
  const actor = npc({ publicNotes, privateNotes: '' });
  actor.update = async (updates) => {
    for (const [path, value] of Object.entries(updates)) {
      if (!path.startsWith('system.details.')) continue;
      const key = path.slice('system.details.'.length);
      actor.system.details[key] = value;
    }
  };
  const path = 'system.details.privateNotes';
  assert.equal(Utils.getActorDescriptionWritePath(actor), path);
  assert.deepEqual(await SlotResolver.pickDescriptionSlot(actor), {
    kind: 'field',
    path,
    html: true,
  });
  const incoming = '<p>The ferry carries contraband.</p>';
  assert.deepEqual(await SlotResolver.projectDescription(actor, incoming), {
    target: 'field',
    path,
  });
  assert.ok(actor.system.details.privateNotes.includes(incoming));
  assert.equal(actor.system.details.publicNotes, publicNotes);
  assert.equal(Utils.readActorDescription(actor), 'The ferry runs at dawn.');
});

test('PF2e NPC projection moves a 2.2.1 Archivist block out of public notes in one update', async () => {
  const actor = npc({
    publicNotes: `${mergeArchivistSection('<p>Runs the ferry.</p>', '<p>Old lore.</p>')}<p>Tips well.</p>`,
    privateNotes: '<p>Smuggler.</p>',
  });
  const updates = [];
  actor.update = async (update) => updates.push(update);
  await SlotResolver.projectDescription(actor, '<p>New lore.</p>');
  assert.equal(updates.length, 1);
  assert.equal(
    updates[0]['system.details.publicNotes'],
    '<p>Runs the ferry.</p><p>Tips well.</p>'
  );
  assert.equal(
    updates[0]['system.details.privateNotes'],
    mergeArchivistSection('<p>Smuggler.</p>', '<p>New lore.</p>')
  );
});

test('PF2e NPC exports leave out a 2.2.1 Archivist block', () => {
  const block = mergeArchivistSection('', '<p>Old lore.</p>');
  const read = (details, description) =>
    Utils.readActorDescription(npc(details, description));
  assert.equal(
    read({
      blurb: 'Captain.',
      publicNotes: mergeArchivistSection('Runs the ferry.', 'Old lore.'),
    }),
    'Captain.\n\nRuns the ferry.'
  );
  assert.equal(read({ publicNotes: block }), '');
  assert.equal(
    read({ publicNotes: block }, { value: 'Public description.' }),
    'Public description.'
  );
});

test('exports drop unrevealed secrets and keep public and revealed text', () => {
  for (const [html, expected] of [
    ['A<section class="secret">X</section>B', 'AB'],
    ["A<SECTION id='s' class = 'gm secret'>X</SECTION >B", 'AB'],
    ['A<section class=secret>X</section>B', 'AB'],
    ['A<section class="secret\n revealed">R</section>B', 'ARB'],
    [
      'A<section class="secret">X<section class="secret revealed">Y</section>Z</section>B',
      'AB',
    ],
    [
      'A<section class="secret revealed">R<section class="secret">X</section></section>B',
      'ARB',
    ],
    [
      'A<section class="secret">X<!-- </section> -->Y<a title="</section>">Z</a></section>B',
      'AB',
    ],
    ['A<section class="secret">X', 'A'],
    // HTML does not separate classes at a non-breaking space.
    ['A<section class="secret gm\u00a0revealed">X</section>B', 'AB'],
    ['A<section class="secretary">R</section>B', 'ARB'],
    ['A<section:x class="secret">R</section:x>B', 'ARB'],
    ['A<section class="secret">X</section:x>Y</section>B', 'AB'],
    ['A<section data-class="secret">R</section>B', 'ARB'],
    ['A<section title="class=revealed" class="secret">X</section>B', 'AB'],
  ]) {
    const text = Utils.toMarkdownIfHtml(html).replace(/\s+/g, '');
    assert.equal(text, expected, html);
  }

  const secret = '<section class="secret">Spy.</section>';
  // Saving a Markdown page in Foundry must not delete the GM's secret.
  assert.equal(Utils.toMarkdownIfHtml(secret, { keepSecrets: true }), 'Spy.');
  assert.equal(
    Utils.readActorDescription(
      pc({
        appearance: `Green cloak.${secret.replace('secret', 'secret gm\u00a0revealed')}`,
        edicts: [`Help.${secret}`],
      })
    ),
    '## Appearance\n\nGreen cloak.\n\n## Edicts\n\n- Help.'
  );
  assert.equal(
    Utils.readActorDescription(npc({ blurb: secret, publicNotes: 'Ferry.' })),
    'Ferry.'
  );
});

test('PF2e PC projection still targets backstory', async () => {
  const actor = pc({ backstory: '' }, { publicNotes: '<p>Old notes.</p>' });
  const path = 'system.details.biography.backstory';
  assert.equal(Utils.getActorDescriptionWritePath(actor), path);
  assert.deepEqual(await SlotResolver.pickDescriptionSlot(actor), {
    kind: 'field',
    path,
    html: true,
  });
});

test('description privacy guard matches restricted path segments case-insensitively', () => {
  for (const path of [
    'system.description.gm',
    'system.identification.unidentified.data.description.value',
    'system.details.privateNotes',
    'DESCRIPTION.GM.value',
  ]) {
    assert.equal(Utils.isRestrictedDescriptionPath(path), true, path);
  }

  for (const path of [
    'system.description.value',
    'system.details.publicNotes',
    'system.details.privateNotesExtra',
    null,
    undefined,
    42,
    Symbol('path'),
  ]) {
    assert.equal(Utils.isRestrictedDescriptionPath(path), false);
  }
});

test('PF2e NPC re-projection merges into existing private notes without touching public notes', async () => {
  const publicNotes = '<p>Public bio.</p>';
  const actor = npc({ publicNotes, privateNotes: '<p>Existing GM note.</p>' });
  actor.update = async (updates) => {
    for (const [path, value] of Object.entries(updates)) {
      if (!path.startsWith('system.details.')) continue;
      actor.system.details[path.slice('system.details.'.length)] = value;
    }
  };
  await SlotResolver.projectDescription(actor, '<p>First sync.</p>');
  assert.ok(actor.system.details.privateNotes.includes('<p>Existing GM note.</p>'));
  assert.ok(actor.system.details.privateNotes.includes('<p>First sync.</p>'));
  assert.equal(actor.system.details.publicNotes, publicNotes);

  await SlotResolver.projectDescription(actor, '<p>Updated sync.</p>');
  assert.ok(actor.system.details.privateNotes.includes('<p>Existing GM note.</p>'));
  assert.ok(actor.system.details.privateNotes.includes('<p>Updated sync.</p>'));
  assert.ok(!actor.system.details.privateNotes.includes('<p>First sync.</p>'));
  assert.equal(actor.system.details.publicNotes, publicNotes);
});

test('non-PF2e systems keep dnd5e and generic bare biography fallbacks', () => {
  const prevSystem = globalThis.game.system.id;
  try {
    globalThis.game.system.id = 'dnd5e';
    const dndPc = {
      type: 'character',
      system: { details: { biography: { value: '<p>5e bio.</p>' } } },
    };
    assert.equal(Utils.readActorDescription(dndPc), '5e bio.');
    assert.equal(
      Utils.getActorDescriptionWritePath(dndPc),
      'system.details.biography.value'
    );

    globalThis.game.system.id = 'custom-system';
    const genericActor = {
      type: 'character',
      system: { details: { biography: '<p>Bare biography.</p>' } },
    };
    assert.equal(Utils.readActorDescription(genericActor), 'Bare biography.');
  } finally {
    globalThis.game.system.id = prevSystem;
  }
});

test('item descriptions use public text without reading GM or unidentified content', () => {
  const description = {
    value: '',
    get gm() {
      return assert.fail('Read GM description');
    },
  };
  const item = {
    system: {
      description,
      identification: {
        get unidentified() {
          return assert.fail('Read unidentified description');
        },
      },
    },
  };
  assert.equal(Utils.readItemDescription(item), '');
  description.value = '<p>A mundane compass.</p>';
  assert.equal(Utils.readItemDescription(item), 'A mundane compass.');
  item.system.description = 'A silver compass.';
  assert.equal(Utils.readItemDescription(item), 'A silver compass.');
});
