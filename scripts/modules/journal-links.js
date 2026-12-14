import { Utils } from './utils.js';

const UUID_LINK = /@UUID\[([.\w-]+)\](?:\{([^{}\r\n]*)\})?/g;
const UUID = /^[.\w-]+$/;
const EXCLUDED_TEXT = 'a, code, pre, script, style, textarea';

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

function journalFragment(html) {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

function* journalTextNodes(root) {
  const walker = document.createTreeWalker(root, 4); // NodeFilter.SHOW_TEXT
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
  const root = journalFragment(html);
  for (const anchor of root.querySelectorAll('a.content-link[data-uuid]')) {
    const uuid = anchor.dataset.uuid;
    if (!UUID.test(uuid ?? '')) continue;
    const label = anchor.textContent.trim();
    const safeLabel = label && !/[{}\r\n]/.test(label) ? `{${label}}` : '';
    const token = `@UUID[${uuid}]${safeLabel}`;
    anchor.replaceWith(document.createTextNode(token));
  }
  return root.innerHTML;
}

export function journalHtmlForSync(html, page) {
  if (!hasDocumentLinks(html)) return html;
  const root = journalFragment(journalLinkTokens(html));
  for (const node of journalTextNodes(root)) {
    node.data = labelsForJournalText(node.data, page);
  }
  return root.innerHTML;
}

export function journalPageToMarkdown(page) {
  const stored = Utils.extractPageHtml(page);
  if (
    Number(page?.text?.format) === 2 &&
    typeof page?.text?.markdown === 'string'
  ) {
    return Utils.toMarkdownForPage(page, labelsForJournalText(stored, page));
  }
  return Utils.toMarkdownIfHtml(journalHtmlForSync(stored, page));
}

export function journalPageHtml(page) {
  const stored = Utils.extractPageHtml(page);
  return Number(page?.text?.format) === 2
    ? Utils.markdownToStoredHtml(stored)
    : stored;
}

// Reattach a link when its surrounding text is unchanged and appears once on
// each side. A renamed, removed, or ambiguous passage follows Archivist.
export function restoreJournalLinks(page, incomingHtml) {
  const localHtml = journalPageHtml(page);
  if (!hasDocumentLinks(localHtml) || !incomingHtml) return incomingHtml;
  const local = journalFragment(journalLinkTokens(localHtml));
  local.normalize();
  const sources = new Map();
  for (const node of journalTextNodes(local)) {
    const raw = node.data;
    const plain = labelsForJournalText(raw, page);
    sources.set(plain, sources.has(plain) || plain === raw ? null : raw);
  }

  const incoming = journalFragment(incomingHtml);
  const targets = new Map();
  for (const node of journalTextNodes(incoming)) {
    if (sources.get(node.data)) {
      targets.set(node.data, targets.has(node.data) ? null : node);
    }
  }
  for (const [plain, node] of targets) {
    if (node) node.data = sources.get(plain);
  }
  return incoming.innerHTML;
}
