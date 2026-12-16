import { Utils } from './utils.js';

// A link may target a heading on a page: @UUID[JournalEntry.a.JournalEntryPage.b#slug].
const UUID_LINK = /@UUID\[([.\w-]+(?:#[^\]\s#{}]+)?)\](?:\{([^{}\r\n]*)\})?/g;
const UUID = /^[.\w-]+$/;
const HASH = /^[^\]\s#{}]+$/;
const EXCLUDED_TEXT = 'a, code, pre, script, style, textarea';
const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, td, th, dt, dd, blockquote, div';

function linkLabel(uuid, label, page) {
  if (label) return label;
  try {
    const resolve =
      globalThis.foundry?.utils?.fromUuidSync ?? globalThis.fromUuidSync;
    return (
      resolve?.(uuid.split('#')[0], { relative: page })?.name ||
      'Foundry document'
    );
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
      .replace(/[\\`*_[\]{}<>#|~!&]/g, '\\$&')
      .replace(/^(\s*)([-+=])/, '$1\\$2')
      .replace(/^(\s*\d+)([.)])/, '$1\\$2');
  if (!tableCell) return escape(text);
  return text
    .split(/(\\*\|)/)
    .map((part, i) => (i % 2 ? part : escape(part)))
    .join('');
}

// A link's label, written or resolved, is plain text where Foundry shows it,
// so it is escaped wherever the result is read as Markdown.
function labelsForJournalText(
  text,
  page,
  { escape = false, tableCell = false } = {}
) {
  return text.replace(UUID_LINK, (_token, uuid, label) => {
    const text = linkLabel(uuid, label, page);
    return escape ? escapeMarkdownText(text, { tableCell }) : text;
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
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;

// Replace tokens in prose only: a token inside a fenced or indented code
// block or an inline code span is a literal example and is kept as written.
function labelsForMarkdown(text, page) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let prose = '';
  const labelsForMarkdownProse = (chunk) =>
    labelsForJournalText(chunk, page, { escape: true });
  const flush = () => {
    // A backtick inside a whole token's {label} is label text, not code:
    // hide it while finding code spans. Same length, so offsets hold.
    const masked = prose.replace(UUID_LINK, (token) =>
      token.replaceAll('`', ' ')
    );
    let i = 0;
    for (const span of Utils._markdownCodeSpans(masked)) {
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
      const close = body.match(/^\s*(`+|~+)\s*$/);
      if (
        close &&
        indentOf(body) < 4 &&
        close[1][0] === fence[0] &&
        close[1].length >= fence.length
      ) {
        fence = null;
        prev = 'blank';
      }
      continue;
    }
    const open = body.match(FENCE_OPEN);
    // A backtick fence's info string can't hold a backtick: ```a``` is an
    // inline code span, not the start of a block.
    const isFence =
      open &&
      indentOf(body) < 4 &&
      !(open[1][0] === '`' && body.slice(open[0].length).includes('`'));
    if (isFence) {
      flush();
      out.push(line);
      fence = open[1];
      prev = 'text';
      continue;
    }
    // A blank line ends a paragraph, and a code span can't cross one.
    if (!body.trim()) {
      flush();
      out.push(line);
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
    const hash = anchor.dataset.hash;
    if (!UUID.test(uuid ?? '') || (hash && !HASH.test(hash))) continue;
    const label = anchor.textContent.trim();
    const safeLabel = label && !/[{}\r\n]/.test(label) ? `{${label}}` : '';
    const token = `@UUID[${uuid}${hash ? `#${hash}` : ''}]${safeLabel}`;
    anchor.replaceWith(root.ownerDocument.createTextNode(token));
  }
  return template.innerHTML;
}

export function journalHtmlForSync(html, page, { markdown = false } = {}) {
  if (!hasDocumentLinks(html)) return html;
  const template = journalFragment(journalLinkTokens(html));
  for (const node of journalTextNodes(template.content)) {
    node.data = labelsForJournalText(node.data, page, {
      escape: markdown,
      tableCell: markdown && !!node.parentElement?.closest('td, th'),
    });
  }
  return template.innerHTML;
}

// HTML journal text as the Markdown sent to Archivist. Link labels are
// escaped, since the HTML around them is stripped to Markdown.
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

// Render a Markdown journal's source with each @UUID token kept whole: a
// label like {*Bob*} would otherwise be rendered as Markdown and split the
// token across elements. Tokens stand in as private-use placeholders, apart
// from the renderer's own \uE000-\uE004, which carry no Markdown meaning,
// and come back as escaped text.
export function markdownToHtmlKeepingLinks(markdown) {
  const tokens = [];
  const guarded = markdown.replace(UUID_LINK, (token) => {
    tokens.push(token);
    return `\uE010${tokens.length - 1}\uE011`;
  });
  if (!tokens.length) return Utils.markdownToStoredHtml(markdown);
  return Utils.markdownToStoredHtml(guarded).replace(
    /\uE010(\d+)\uE011/g,
    (placeholder, i) =>
      i < tokens.length ? foundry.utils.escapeHTML(tokens[i]) : placeholder
  );
}

export function journalPageHtml(page) {
  const stored = Utils.extractPageHtml(page);
  return Number(page?.text?.format) === 2
    ? markdownToHtmlKeepingLinks(stored)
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

const PASSAGE_PREFIX = /^[ \t\n\r\f]*(?:•\s*)?/;

// Compare passages the way they read after a trip through Archivist, which
// flattens inline formatting and writes list items as "• " lines.
function passageKey(text) {
  return Utils._foldHtmlWhitespace(text.replace(PASSAGE_PREFIX, ''));
}

// Whitespace runs read as one space after a sync (table cells collapse them),
// so occurrences are counted on folded text.
function foldWhitespace(text, { stripBullet = false } = {}) {
  const start = stripBullet ? text.match(PASSAGE_PREFIX)[0].length : 0;
  let folded = '';
  const spans = [];
  for (let i = start; i < text.length; i += 1) {
    if (/[ \t\n\r\f]/.test(text[i])) {
      if (folded.endsWith(' ')) {
        spans[spans.length - 1].end = i + 1;
        continue;
      }
      folded += ' ';
    } else {
      folded += text[i];
    }
    spans.push({ start: i, end: i + 1 });
  }
  return { folded, spans };
}

// Matches may overlap ("ana" twice in "banana"), so the search steps one
// character at a time; both sides count over the whole passage the same way.
function matchesBefore(text, label, before) {
  let count = 0;
  for (let i = text.indexOf(label); i !== -1 && i < before; ) {
    count += 1;
    i = text.indexOf(label, i + 1);
  }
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
      links.push({ label, token: match[0], start: plain.length });
      plain += label;
      cursor = match.index + match[0].length;
    }
    plain += node.data.slice(cursor);
  }
  // Number each link by the label matches that start before it in the
  // whole folded passage, including ones that overlap its own label.
  const { folded, spans } = foldWhitespace(plain, { stripBullet: true });
  const matched = [];
  for (const link of links) {
    const at = spans.findIndex((span) => span.end > link.start);
    const needle = foldWhitespace(link.label).folded;
    if (
      at === -1 ||
      !needle ||
      spans[at].start > link.start ||
      !folded.startsWith(needle, at)
    ) {
      continue;
    }
    matched.push({
      label: link.label,
      token: link.token,
      index: matchesBefore(folded, needle, at),
    });
  }
  return { key: passageKey(plain), links: matched };
}

// Put each link back on the same occurrence of its label in the incoming
// passage. Occurrences are counted across all of the passage's text, code and
// anchors included, as on the local side; a label that lands in code or an
// anchor, or is split across formatting, stays text.
function spliceLinks(nodes, editable, links) {
  const { folded, spans } = foldWhitespace(
    nodes.map((node) => node.data).join(''),
    { stripBullet: true }
  );
  const ranges = [];
  let offset = 0;
  for (const node of nodes) {
    ranges.push({ node, start: offset, end: offset + node.data.length });
    offset += node.data.length;
  }
  let limit = offset;
  // Later occurrences first, so earlier offsets stay valid.
  for (const { label, token, index } of [...links].reverse()) {
    const needle = foldWhitespace(label).folded;
    if (!needle) continue;
    let found = folded.indexOf(needle);
    for (let n = 0; found !== -1 && n < index; n += 1) {
      found = folded.indexOf(needle, found + 1);
    }
    if (found === -1) continue;
    const leadingSpaces = label.match(/^[ \t\n\r\f]+/)?.[0].length ?? 0;
    const trailingSpaces = label.match(/[ \t\n\r\f]+$/)?.[0].length ?? 0;
    const first = spans[found];
    const last = spans[found + needle.length - 1];
    const at = leadingSpaces
      ? Math.max(first.start, Math.min(first.end, limit) - leadingSpaces)
      : first.start;
    const endOffset = trailingSpaces
      ? Math.min(
          last.end,
          limit,
          (last === first ? at : last.start) + trailingSpaces
        )
      : last.end;
    if (endOffset > limit || endOffset <= at) continue;
    for (const { node, start, end } of ranges) {
      if (at < end) {
        if (editable.has(node) && endOffset <= end) {
          const local = at - start;
          node.data =
            node.data.slice(0, local) +
            token +
            node.data.slice(local + (endOffset - at));
          limit = at;
        }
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
