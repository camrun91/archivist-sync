import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

// Foundry loads every module's CSS into one document, so a bare `.panel` or
// `@keyframes spin` restyles other modules' windows (issue #65).
const ROOT = new URL('../', import.meta.url);
const OWNED = /archivist|\.sync-dialog(?![\w-])|\.world-setup-dialog(?![\w-])/;

function sources() {
  const sheets = ['styles/archivist-sync.css', 'styles/sync-dialog.css'].map(
    (file) => [file, readFileSync(new URL(file, ROOT), 'utf8')]
  );
  const inline = readdirSync(new URL('templates/', ROOT), { recursive: true })
    .filter((file) => file.endsWith('.hbs'))
    .flatMap((file) => {
      const html = readFileSync(new URL(`templates/${file}`, ROOT), 'utf8');
      return [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(
        (m) => [`templates/${file}`, m[1]]
      );
    });
  return [...sheets, ...inline];
}

function splitSelectors(list) {
  const parts = [''];
  let depth = 0;
  for (const ch of list) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += ch;
  }
  return parts.map((s) => s.trim());
}

function collect(css) {
  const selectors = [];
  const keyframes = [];
  const open = [];
  let prelude = '';
  for (const ch of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (ch === '{') {
      const head = prelude.trim();
      if (head.startsWith('@keyframes')) keyframes.push(head.split(/\s+/)[1]);
      else if (
        !head.startsWith('@') &&
        !(open.at(-1) ?? '').startsWith('@keyframes')
      ) {
        selectors.push(...splitSelectors(head));
      }
      open.push(head);
      prelude = '';
    } else if (ch === '}') {
      open.pop();
      prelude = '';
    } else if (ch === ';') {
      prelude = '';
    } else {
      prelude += ch;
    }
  }
  return { selectors, keyframes };
}

for (const [file, css] of sources()) {
  test(`${file} only styles Archivist's own windows`, () => {
    const { selectors, keyframes } = collect(css);
    assert.deepEqual(
      selectors.filter((s) => !OWNED.test(s)),
      []
    );
    assert.deepEqual(
      keyframes.filter((name) => !name.startsWith('archivist')),
      []
    );
  });
}
