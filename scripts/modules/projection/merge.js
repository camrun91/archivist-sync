// Merge helper: inject Archivist content into an existing field non-destructively

const WRAP_START = '<section class="archivist-desc" data-archivist="true">';
const WRAP_END = '</section>';
const TEXT_WRAP_START = '[Archivist]';
const TEXT_WRAP_END = '[/Archivist]';

const TEXT_BLOCK_RE = /\[Archivist\]\r?\n?([\s\S]*?)\r?\n?\[\/Archivist\]/;

function findHtmlArchivistBlock(html) {
  const opening = /<section\b[^>]*\bdata-archivist=["']true["'][^>]*>/i.exec(
    html
  );
  if (!opening) return null;

  const start = opening.index;
  const innerStart = start + opening[0].length;
  const sectionTags = /<section\b[^>]*>|<\/section>/gi;
  sectionTags.lastIndex = innerStart;
  let depth = 1;
  for (let tag = sectionTags.exec(html); tag; tag = sectionTags.exec(html)) {
    depth += tag[0][1] === '/' ? -1 : 1;
    if (depth === 0) {
      return {
        start,
        innerStart,
        innerEnd: tag.index,
        end: sectionTags.lastIndex,
      };
    }
  }
  return null;
}

/**
 * True when a projected field holds an Archivist block.
 * @param {unknown} value - the field's current value
 * @param {boolean} [html=true] - whether the field holds HTML or plain text
 * @returns {boolean}
 */
export function hasArchivistSection(value, html = true) {
  const current = String(value ?? '');
  return html ? !!findHtmlArchivistBlock(current) : TEXT_BLOCK_RE.test(current);
}

/**
 * Return the inner content of the Archivist block in a projected field, or the
 * whole value when the field has no block. Pushing only the block keeps the
 * wrapper markers and any local notes around it from round-tripping back into
 * Archivist (and from nesting on the next projection).
 * @param {unknown} value - the field's current value
 * @param {boolean} [html=true] - whether the field holds HTML or plain text
 * @returns {string}
 */
export function extractArchivistSection(value, html = true) {
  const current = String(value ?? '');
  if (!html) return TEXT_BLOCK_RE.exec(current)?.[1] ?? current;
  const bounds = findHtmlArchivistBlock(current);
  return bounds ? current.slice(bounds.innerStart, bounds.innerEnd) : current;
}

/**
 * Remove the Archivist block from a field, along with the separator the merge
 * helpers put before it. Text around the block is kept as written.
 * @param {unknown} value - the field's current value
 * @param {boolean} [html=true] - whether the field holds HTML or plain text
 * @returns {string}
 */
export function removeArchivistSection(value, html = true) {
  const current = String(value ?? '');
  if (!html) {
    const block = TEXT_BLOCK_RE.exec(current);
    if (!block) return current;
    return (
      current.slice(0, block.index).replace(/\r?\n\r?\n$/, '') +
      current.slice(block.index + block[0].length)
    );
  }
  const bounds = findHtmlArchivistBlock(current);
  if (!bounds) return current;
  return (
    current.slice(0, bounds.start).replace(/\r?\n?<hr\s*\/?>\s*$/i, '') +
    current.slice(bounds.end)
  );
}

/**
 * Create a wrapped block containing Archivist HTML content.
 * @param {string} html
 */
export function toArchivistBlock(html) {
  const safe = String(html ?? '');
  return `${WRAP_START}${safe}${WRAP_END}`;
}

/**
 * Replace existing Archivist block or append one at the end.
 * @param {string} existingHtml
 * @param {string} archivistHtml
 */
export function mergeArchivistSection(existingHtml, archivistHtml) {
  const current = String(existingHtml ?? '');
  const block = toArchivistBlock(archivistHtml);
  if (!current) return block;
  const bounds = findHtmlArchivistBlock(current);
  if (bounds)
    return current.slice(0, bounds.start) + block + current.slice(bounds.end);
  return `${current}\n<hr/>\n${block}`;
}

/**
 * Strip HTML down to plain text. Foundry exposes no core strip-to-text
 * helper (in v13 or v14), so parse into a detached element and read its
 * text content.
 * @param {string} html
 */
export function stripHtml(html) {
  try {
    const s = String(html ?? '');
    const tmp = document.createElement('div');
    tmp.innerHTML = s;
    return (tmp.textContent || '').trim();
  } catch (_) {
    return String(html || '');
  }
}

/**
 * Create a wrapped block containing Archivist plain text content, marked so a
 * later sync can find and replace just this block (mirrors toArchivistBlock's
 * behavior for the HTML case).
 * @param {string} text
 */
export function toArchivistPlainBlock(text) {
  const safe = String(text ?? '');
  return `${TEXT_WRAP_START}\n${safe}\n${TEXT_WRAP_END}`;
}

/**
 * Non-destructively merge Archivist content into a plain-text (non-HTML)
 * field: appends a marked block (or replaces its own previously-injected
 * block on re-sync) instead of overwriting the field's existing content.
 * @param {string} existingText
 * @param {string} archivistHtml - raw Archivist HTML/markdown; stripped to plain text before merging
 */
export function mergeArchivistPlainSection(existingText, archivistHtml) {
  const current = String(existingText ?? '');
  const block = toArchivistPlainBlock(stripHtml(archivistHtml));
  if (!current) return block;
  if (TEXT_BLOCK_RE.test(current))
    return current.replace(TEXT_BLOCK_RE, () => block);
  return `${current}\n\n${block}`;
}
