import { parseAsync, renderDocument, type Options } from 'docx-preview';

/**
 * A Word document made into inert DOM for the viewer's shadow root
 * (viewers/docx.tsx). docx-preview lays the document out; what it hands back
 * is then cleaned, since the document is untrusted: no script, frame, form or
 * embed survives, no event handler, and nothing that would load from outside
 * the page. The CSP stops the same things; this keeps them out of the tree.
 */

const OPTIONS: Partial<Options> = {
  className: 'docx',
  inWrapper: true,
  breakPages: true,
  // An embedded font is a blob: stylesheet font, which the CSP's font-src refuses.
  ignoreFonts: true,
  renderHeaders: true,
  renderFooters: true,
  renderFootnotes: true,
  renderEndnotes: true,
  renderChanges: false,
  renderComments: false,
  // An altChunk is a whole HTML page, which docx-preview draws in an iframe.
  renderAltChunks: false,
  useBase64URL: false,
  experimental: false,
  debug: false,
};

export class DocxError extends Error {}

export interface PreparedDocument {
  /** The laid-out document, cleaned, not yet in any page. */
  nodes: DocumentFragment;
  /** The layout failed, so `nodes` holds the document's text alone. */
  plain: boolean;
  /** The blob: URLs its images were drawn from, to revoke when it goes. */
  urls: string[];
}

/** The document in `data`, laid out, or its text when it cannot be. A file that is not a Word document throws {@link DocxError}. */
export async function prepareDocument(data: Uint8Array): Promise<PreparedDocument> {
  let parsed: unknown;
  try {
    parsed = await parseAsync(data, OPTIONS);
  } catch {
    throw new DocxError('This file is not a Word document the preview can read.');
  }
  const nodes = document.createDocumentFragment();
  let plain = false;
  try {
    nodes.append(...await renderDocument(parsed, OPTIONS));
  } catch {
    const text = plainText(parsed);
    if (text === undefined) throw new DocxError('This file is not a Word document the preview can read.');
    nodes.replaceChildren(plainPage(text));
    plain = true;
  }
  clean(nodes);
  return { nodes, plain, urls: blobUrls(nodes) };
}

// ---------------------------------------------------------------- plain text

type Parsed = { type?: unknown; text?: unknown; children?: unknown };

const isNode = (value: unknown): value is Parsed => typeof value === 'object' && value !== null;

/** The text of a parsed document, a line per paragraph and a tab between cells; undefined when it has no body. */
function plainText(parsed: unknown): string | undefined {
  const body = isNode(parsed) && isNode((parsed as { documentPart?: unknown }).documentPart)
    ? ((parsed as { documentPart: { body?: unknown } }).documentPart.body)
    : undefined;
  if (!isNode(body)) return undefined;
  const walk = (node: unknown): string => {
    if (!isNode(node)) return '';
    if (node.type === 'text' && typeof node.text === 'string') return node.text;
    if (node.type === 'tab') return '\t';
    if (node.type === 'break') return '\n';
    const inner = Array.isArray(node.children) ? node.children.map(walk).join('') : '';
    if (node.type === 'paragraph' || node.type === 'row') return `${inner}\n`;
    if (node.type === 'cell') return `${inner.replace(/\n$/, '')}\t`;
    return inner;
  };
  return walk(body).trim();
}

function plainPage(text: string): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'docx-wrapper';
  const page = document.createElement('section');
  page.className = 'docx docx-plain';
  page.textContent = text;
  wrapper.append(page);
  return wrapper;
}

// --------------------------------------------------------------------- clean

/** Elements that run, load, submit or frame something: none has a place in a read-only document. */
const BLOCKED = new Set([
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'meta', 'base', 'form', 'input', 'button',
  'textarea', 'select', 'option', 'audio', 'video', 'source', 'track', 'portal', 'template', 'noscript', 'animate', 'set',
]);

/** Attributes that name a resource to load or a place to go. */
const URL_ATTRIBUTES = new Set(['src', 'srcset', 'href', 'xlink:href', 'action', 'formaction', 'poster', 'background', 'data', 'srcdoc', 'ping']);

/** Where a link may lead: the web, which openExternal opens, or a place in the document. */
export function linkTarget(href: string): { web: string } | { anchor: string } | undefined {
  if (href.startsWith('#') && href.length > 1) return { anchor: href.slice(1) };
  try {
    const url = new URL(href);
    return url.protocol === 'https:' || url.protocol === 'http:' ? { web: url.href } : undefined;
  } catch {
    return undefined;
  }
}

/** A page's own memory: an image docx-preview made of the document's bytes. */
const isLocalImage = (value: string): boolean => /^blob:/i.test(value.trim()) || /^data:image\//i.test(value.trim());

/** CSS with every `@import` gone and every `url()` that is not the page's own memory emptied. */
function cleanCss(css: string): string {
  return css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, _quote: string, target: string) => (isLocalImage(target) ? whole : 'none'));
}

function clean(root: DocumentFragment): void {
  for (const el of [...root.querySelectorAll('*')]) {
    const tag = el.localName.toLowerCase();
    if (BLOCKED.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === 'style') {
      el.textContent = cleanCss(el.textContent ?? '');
      continue;
    }
    for (const { name, value } of [...el.attributes]) {
      const lower = name.toLowerCase();
      if (lower.startsWith('on')) el.removeAttribute(name);
      else if (lower === 'style') {
        if (/url\(|@import/i.test(value)) el.setAttribute(name, cleanCss(value));
      } else if (URL_ATTRIBUTES.has(lower) || lower.endsWith(':href')) {
        const keep = tag === 'a' && lower === 'href' ? linkTarget(value) !== undefined : isLocalImage(value);
        if (!keep) el.removeAttribute(name);
      }
    }
    if (tag === 'a') el.removeAttribute('target');
  }
}

function blobUrls(root: DocumentFragment): string[] {
  const urls = new Set<string>();
  for (const el of root.querySelectorAll('*')) {
    if (el.localName === 'style') for (const match of (el.textContent ?? '').matchAll(/blob:[^\s"')]+/g)) urls.add(match[0]);
    for (const { value } of el.attributes) if (/^blob:/i.test(value)) urls.add(value);
  }
  return [...urls];
}

// ---------------------------------------------------------------- the page

/**
 * The viewer's own rules, after docx-preview's in the shadow root: pages of
 * white paper on the app's neutral sidebar colour, which custom properties
 * carry across the shadow boundary, in either theme.
 */
export const DOCUMENT_CSS = `
:host { display: block; }
.docx-wrapper {
  background: var(--ow-bg-sidebar, #e4e4e7);
  padding: 24px 16px 0;
  align-items: safe center;
  min-width: fit-content;
  min-height: 100%;
  box-sizing: border-box;
}
.docx-wrapper > section.docx {
  box-shadow: 0 1px 4px var(--ow-shadow-color, rgb(0 0 0 / 0.25));
  margin-bottom: 24px;
}
.docx img { max-width: 100%; }
.docx a[href] { cursor: pointer; text-decoration: underline; }
.docx a[href]:focus-visible { outline: var(--ow-focus-width, 2px) solid var(--ow-focus-ring, #2563eb); outline-offset: 2px; border-radius: 2px; }
.docx-plain {
  width: min(794px, 100%);
  min-height: 200px;
  padding: 48px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 14px/1.5 system-ui, sans-serif;
  tab-size: 4;
}
`;

/** Puts a prepared document in the shadow root, in place of what was there; returns what takes it out again. */
export function showDocument(root: ShadowRoot, prepared: PreparedDocument): () => void {
  const style = document.createElement('style');
  style.textContent = DOCUMENT_CSS;
  root.replaceChildren(prepared.nodes, style);
  return () => {
    root.replaceChildren();
    for (const url of prepared.urls) URL.revokeObjectURL(url);
  };
}

/** Revokes a prepared document's images when it is never shown. */
export function discardDocument(prepared: PreparedDocument): void {
  for (const url of prepared.urls) URL.revokeObjectURL(url);
}

/** A cheap fingerprint of a file's bytes, to tell on focus whether it changed (FNV-1a, with the length). */
export function fingerprint(data: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ (data[i] as number), 0x01000193);
  return `${data.length}:${(hash >>> 0).toString(16)}`;
}
