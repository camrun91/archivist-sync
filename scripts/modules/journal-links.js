import { Utils } from './utils.js';

const UUID_LINK = /@UUID\[([.\w-]+)\](?:\{([^{}\r\n]*)\})?/g;
const UUID = /^[.\w-]+$/;
const EXCLUDED_TEXT = 'a, code, pre, script, style, textarea';
const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, td, th, dt, dd, blockquote, div';

function linkLabel(uuid, label, page) {
  if (label) return label;
  try {
    const resolve =
      globalThis.foundry?.utils?.fromUuidSync ?? globalThis.fromUuidSync;
    return resolve?.(uuid, { relative: page })?.name || 'Foundry document';
  } catch (_) {
    return 'Foundry document';
  }
}

function labelsForJournalText(text, page) {
  return text.replace(UUID_LINK, (_token, uuid, label) =>
    linkLabel(uuid, label, page)
  );
}

// Leading columns, a tab advancing to the next multiple of 4, as the
// Markdown renderer counts them.
function indentOf(line) {
  let col = 0;
  for (const ch of line) {
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
  }
  return col;
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const FENCE_OPEN = /^\s*([`~]{3,})/;

// Replace tokens in prose only: a token inside a fenced or indented code
// block or an inline code span is a literal example and is kept as written.
function labelsForMarkdown(text, page) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let prose = '';
  const flush = () => {
    let i = 0;
    for (const span of Utils._markdownCodeSpans(prose)) {
      out.push(labelsForJournalText(prose.slice(i, span.openIdx), page));
      out.push(prose.slice(span.openIdx, span.closeEnd));
      i = span.closeEnd;
    }
    out.push(labelsForJournalText(prose.slice(i), page));
    prose = '';
  };

  let fence = null;
  let prev = 'blank';
  let inList = false;
  for (const line of lines) {
    const body = line.replace(/\r?\n$/, '');
    if (fence) {
      out.push(line);
      const close = body.match(/^\s*([`~]+)\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length)
        fence = null;
      continue;
    }
    const open = body.match(FENCE_OPEN);
    if (open && indentOf(body) < 4) {
      flush();
      out.push(line);
      fence = open[1];
      prev = 'text';
      continue;
    }
    if (!body.trim()) {
      prose += line;
      prev = prev === 'code' ? 'code-blank' : 'blank';
      continue;
    }
    const indented = indentOf(body) >= 4;
    // Indented code starts after a blank line outside a list, and continues
    // across blank lines while the indentation holds.
    if (
      indented &&
      (prev === 'code' ||
        prev === 'code-blank' ||
        (prev === 'blank' && !inList))
    ) {
      flush();
      out.push(line);
      prev = 'code';
      continue;
    }
    if (LIST_ITEM.test(body)) inList = true;
    else if (!indented && prev !== 'text') inList = false;
    prose += line;
    prev = 'text';
  }
  flush();
  return out.join('');
}

// Parse through an inert <template>: a live element would run inline
// handlers and start image loads while a journal is only being compared.
function journalFragment(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template;
}

function* journalTextNodes(root) {
  const walker = (root.ownerDocument ?? root).createTreeWalker(root, 4); // NodeFilter.SHOW_TEXT
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest(EXCLUDED_TEXT)) yield node;
  }
}

function hasDocumentLinks(html) {
  return html.includes('@UUID[') || html.includes('data-uuid');
}

// The editor normally stores @UUID tokens. Normalize Foundry content-link
// anchors too, so a link survives editing and importing older journal pages.
export function journalLinkTokens(html) {
  if (!html.includes('data-uuid')) return html;
  const template = journalFragment(html);
  const root = template.content;
  for (const anchor of root.querySelectorAll('a.content-link[data-uuid]')) {
    const uuid = anchor.dataset.uuid;
    if (!UUID.test(uuid ?? '')) continue;
    const label = anchor.textContent.trim();
    const safeLabel = label && !/[{}\r\n]/.test(label) ? `{${label}}` : '';
    const token = `@UUID[${uuid}]${safeLabel}`;
    anchor.replaceWith(root.ownerDocument.createTextNode(token));
  }
  return template.innerHTML;
}

export function journalHtmlForSync(html, page) {
  if (!hasDocumentLinks(html)) return html;
  const template = journalFragment(journalLinkTokens(html));
  for (const node of journalTextNodes(template.content)) {
    node.data = labelsForJournalText(node.data, page);
  }
  return template.innerHTML;
}

export function journalPageToMarkdown(page) {
  const stored = Utils.extractPageHtml(page);
  if (
    Number(page?.text?.format) === 2 &&
    typeof page?.text?.markdown === 'string'
  ) {
    return Utils.toMarkdownForPage(page, labelsForMarkdown(stored, page));
  }
  return Utils.toMarkdownIfHtml(journalHtmlForSync(stored, page));
}

export function journalPageHtml(page) {
  const stored = Utils.extractPageHtml(page);
  return Number(page?.text?.format) === 2
    ? Utils.markdownToStoredHtml(stored)
    : stored;
}

// Innermost block elements: a list item wrapping a paragraph is matched by
// its paragraph.
function leafBlocks(root) {
  return [...root.querySelectorAll(BLOCKS)].filter(
    (el) => !el.querySelector(BLOCKS) && !el.parentElement?.closest('pre, code')
  );
}

// Compare passages the way they read after a trip through Archivist, which
// flattens inline formatting and writes list items as "• " lines.
function passageKey(text) {
  return Utils._foldHtmlWhitespace(text).replace(/^•\s*/, '');
}

function countOccurrences(text, label) {
  let count = 0;
  for (
    let i = text.indexOf(label);
    i !== -1;
    i = text.indexOf(label, i + label.length)
  )
    count += 1;
  return count;
}

// Read a local block: its text as it syncs to Archivist, and each link with
// which occurrence of its label in that text it is.
function readLocalBlock(block, page) {
  const links = [];
  let plain = '';
  const included = new Set(journalTextNodes(block));
  const walker = block.ownerDocument.createTreeWalker(block, 4);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!included.has(node)) {
      plain += node.data;
      continue;
    }
    let cursor = 0;
    for (const match of node.data.matchAll(UUID_LINK)) {
      plain += node.data.slice(cursor, match.index);
      const label = linkLabel(match[1], match[2], page);
      links.push({
        label,
        token: match[0],
        index: countOccurrences(plain, label),
      });
      plain += label;
      cursor = match.index + match[0].length;
    }
    plain += node.data.slice(cursor);
  }
  return { key: passageKey(plain), links };
}

// Put each link back on the same occurrence of its label in the incoming
// block. A label split across formatting can't be found and stays text.
function spliceLinks(block, links) {
  const nodes = [...journalTextNodes(block)];
  // Later occurrences first, so earlier offsets stay valid.
  for (const { label, token, index } of [...links].reverse()) {
    let remaining = index;
    for (const node of nodes) {
      let at = node.data.indexOf(label);
      while (at !== -1 && remaining > 0) {
        remaining -= 1;
        at = node.data.indexOf(label, at + label.length);
      }
      if (at !== -1) {
        node.data =
          node.data.slice(0, at) + token + node.data.slice(at + label.length);
        break;
      }
    }
  }
}

// Reattach links when a passage's text is unchanged and appears once on each
// side. A renamed, removed, or ambiguous passage follows Archivist.
export function restoreJournalLinks(page, incomingHtml) {
  const localHtml = journalPageHtml(page);
  if (!hasDocumentLinks(localHtml) || !incomingHtml) return incomingHtml;
  const local = journalFragment(journalLinkTokens(localHtml)).content;
  local.normalize();
  const sources = new Map();
  for (const block of leafBlocks(local)) {
    const { key, links } = readLocalBlock(block, page);
    sources.set(key, sources.has(key) || !links.length ? null : links);
  }

  const template = journalFragment(incomingHtml);
  const targets = new Map();
  for (const block of leafBlocks(template.content)) {
    const key = passageKey(block.textContent);
    if (sources.get(key)) targets.set(key, targets.has(key) ? null : block);
  }
  for (const [key, block] of targets) {
    if (block) spliceLinks(block, sources.get(key));
  }
  return template.innerHTML;
}
