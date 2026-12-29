import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createCharacterWithOptionalBackstory } from '../scripts/modules/create-character.js';
import { Utils } from '../scripts/modules/utils.js';
import { ArchivistApiService } from '../scripts/services/archivist-api.js';

/** Create a character in an Archivist that enforces its text limits. */
async function create(
  t,
  { backstory, description = 'A | B', tooLong = (detail) => [detail] }
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.mock.method(console, 'error', () => {});
  const received = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const payload = JSON.parse(body);
    received.push(payload);
    const field = Object.entries({ backstory: 20_000, description: 10_000 })
      .filter(([key, limit]) => payload[key]?.length > limit)
      .map(([key]) => key)[0];
    if (!field) return Response.json({ id: 'character-1' });
    const detail = tooLong({ type: 'string_too_long', loc: ['body', field] });
    return Response.json({ detail }, { status: 422 });
  });
  const run = createCharacterWithOptionalBackstory(
    new ArchivistApiService(),
    'key',
    Utils.markMarkdownPayload({
      character_name: 'Elowen',
      description,
      ...(backstory ? { backstory } : {}),
    })
  );
  // Let the pauses between writes pass.
  for (let i = 0; i < 10; i += 1) {
    await setImmediate();
    t.mock.timers.tick(1_000);
  }
  return { res: await run, received };
}

test('a character whose backstory fits is created with it', async (t) => {
  const { res, received } = await create(t, { backstory: 'Orphan.' });
  assert.equal(res.data.id, 'character-1');
  assert.equal(res.sent.backstory, 'Orphan.');
  assert.equal(received.length, 1);
});

test(
  'a character whose backstory is too long is created without it',
  { timeout: 5_000 },
  async (t) => {
    const { res, received } = await create(t, {
      backstory: 'x'.repeat(20_001),
    });
    assert.equal(res.success, true);
    assert.equal(res.data.id, 'character-1');
    assert.equal('backstory' in res.sent, false);
    assert.deepEqual(received.slice(1), [
      { character_name: 'Elowen', description: 'A | B' },
    ]);
  }
);

test(
  'a character whose description is also too long is reported for that',
  { timeout: 5_000 },
  async (t) => {
    const { res, received } = await create(t, {
      backstory: 'x'.repeat(20_001),
      description: 'x'.repeat(10_001),
    });
    assert.equal(res.success, false);
    assert.equal(res.isDescriptionTooLong, true);
    assert.equal(received.length, 2);
  }
);

test('a description that is too long is also reported as one sentence', async (t) => {
  const { res } = await create(t, {
    description: 'x'.repeat(10_001),
    tooLong: () => 'Description exceeds the maximum length',
  });
  assert.equal(res.isDescriptionTooLong, true);
});
