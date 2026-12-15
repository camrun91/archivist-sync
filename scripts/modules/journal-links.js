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

// A resolved document name is plain text: escape Markdown syntax in it, so a
// name like "A | B" or "# Notes" can't split a table cell or start a heading.
// In an HTML table cell, the table serializer (`Utils._markdownTableFromCells`)
// escapes each pipe and the backslash run before it, so those are left to it.
function escapeMarkdownText(text, { tableCell = false } = {}) {
  const escape = (part) =>
    part
      .replace(/[\\`*_[\]{}<>#|~!]/g, '\\$&')
      .replace(/^(\s*)([-+=])/, '$1\\$2')
      .replace(/^(\s*\d+)([.)])/, '$1\\$2');
  if (!tableCell) return escape(text);
  return text
    .split(/(\\*\|)/)
    .map((part, i) => (i % 2 ? part : escape(part)))
    .join('');
}

// escape: 'none' keeps labels as written; 'names' escapes resolved document
// names only, for Markdown journals whose {labels} are already Markdown
// source; 'all' escapes {labels} too, for HTML text converted to Markdown.
function labelsForJournalText(
  text,
  page,
  { escape = 'none', tableCell = false } = {}
) {
  return text.replace(UUID_LINK, (_token, uuid, label) => {
    const text = linkLabel(uuid, label, page);
    const literal = escape === 'all' || (escape === 'names' && !label);
    return literal ? escapeMarkdownText(text, { tableCell }) : text;
  });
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
  const labelsForMarkdownProse = (chunk) =>
    labelsForJournalText(chunk, page, { escape: 'names' });
  const flush = () => {
    let i = 0;
    for (const span of Utils._markdownCodeSpans(prose)) {
      out.push(labelsForMarkdownProse(prose.slice(i, span.openIdx)));
      out.push(prose.slice(span.openIdx, span.closeEnd));
      i = span.closeEnd;
    }
    out.push(labelsForMarkdownProse(prose.slice(i)));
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

export function journalHtmlForSync(html, page, { markdown = false } = {}) {
  if (!hasDocumentLinks(html)) return html;
  const template = journalFragment(journalLinkTokens(html));
  for (const node of journalTextNodes(template.content)) {
    node.data = labelsForJournalText(node.data, page, {
      escape: markdown ? 'all' : 'none',
      tableCell: markdown && !!node.parentElement?.closest('td, th'),
    });
  }
  return template.innerHTML;
}

// HTML journal text as the Markdown sent to Archivist. Resolved document
// names are escaped, since the HTML around them is stripped to Markdown.
export function journalHtmlToMarkdown(html, page) {
  return Utils.toMarkdownIfHtml(
    journalHtmlForSync(html, page, { markdown: true })
  );
}

export function journalPageToMarkdown(page) {
  const stored = Utils.extractPageHtml(page);
  if (
    Number(page?.text?.format) === 2 &&
    typeof page?.text?.markdown === 'string'
  ) {
    return Utils.toMarkdownForPage(page, labelsForMarkdown(stored, page));
  }
  return journalHtmlToMarkdown(stored, page);
}

export function journalPageHtml(page) {
  const stored = Utils.extractPageHtml(page);
  return Number(page?.text?.format) === 2
    ? Utils.markdownToStoredHtml(stored)
    : stored;
}

// Split a fragment into passages: runs of text that share their nearest
// block and aren't separated by a line break or a nested block. A parent
// list item's own text is its own passage, apart from its nested list, and a
// "• a<br>• b" paragraph from Archivist splits into one passage per line.
function journalPassages(root) {
  const passages = [];
  const visit = (parent) => {
    let current = [];
    const close = () => {
      if (current.length) passages.push(current);
      current = [];
    };
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) current.push(child);
        else if (child.nodeType !== 1) continue;
        else if (child.matches('br')) close();
        else if (child.matches(BLOCKS)) {
          close();
          visit(child);
        } else walk(child);
      }
    };
    walk(parent);
    close();
  };
  visit(root);
  return passages;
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

// Read a local passage: its text as it syncs to Archivist, and each link with
// which occurrence of its label in that text it is.
function readLocalPassage(nodes, included, page) {
  const links = [];
  let plain = '';
  for (const node of nodes) {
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
// passage. Occurrences are counted across all of the passage's text, code and
// anchors included, as on the local side; a label that lands in code or an
// anchor, or is split across formatting, stays text.
function spliceLinks(nodes, editable, links) {
  // Later occurrences first, so earlier offsets stay valid.
  for (const { label, token, index } of [...links].reverse()) {
    const text = nodes.map((node) => node.data).join('');
    let at = text.indexOf(label);
    for (let n = 0; at !== -1 && n < index; n += 1) {
      at = text.indexOf(label, at + label.length);
    }
    if (at === -1) continue;
    let offset = 0;
    for (const node of nodes) {
      const end = offset + node.data.length;
      if (at < end) {
        if (editable.has(node) && at + label.length <= end) {
          const local = at - offset;
          node.data =
            node.data.slice(0, local) +
            token +
            node.data.slice(local + label.length);
        }
        break;
      }
      offset = end;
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
  const localIncluded = new Set(journalTextNodes(local));
  const sources = new Map();
  for (const nodes of journalPassages(local)) {
    const { key, links } = readLocalPassage(nodes, localIncluded, page);
    sources.set(key, sources.has(key) || !links.length ? null : links);
  }

  const template = journalFragment(incomingHtml);
  const incoming = template.content;
  const incomingIncluded = new Set(journalTextNodes(incoming));
  const targets = new Map();
  for (const nodes of journalPassages(incoming)) {
    const key = passageKey(nodes.map((node) => node.data).join(''));
    if (!sources.get(key)) continue;
    targets.set(key, targets.has(key) ? null : nodes);
  }
  for (const [key, nodes] of targets) {
    if (nodes) spliceLinks(nodes, incomingIncluded, sources.get(key));
  }
  return template.innerHTML;
}
