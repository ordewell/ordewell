import MarkdownIt from 'markdown-it';
import type { StateCore, Token } from 'markdown-it';
import footnote from 'markdown-it-footnote';
import { addCodeTools } from '@ordewell/ui';
import { MARK, sanitize, schemeOf } from './sanitize';

/**
 * Markdown to the preview's HTML (docs/adr/surfaces/0064, Previews), drawn as
 * GitHub draws a README. The preview's own markdown-it, never core's: raw
 * HTML on, GitHub's extensions (task lists, footnotes, alerts, autolinks,
 * aligned tables), front matter hidden as VS Code hides it.
 *
 * Everything it renders, Markdown's own output and the file's HTML alike,
 * goes through sanitize.ts in one pass. Only then does decorate() add the
 * preview's own attributes, on the sanitized tree, and never HTML of the
 * file's: markup this module means to survive the pass (a code block's
 * language, a task's checkbox, a footnote's anchor, an alert) travels in a
 * `data-ow` mark holding a nonce made for that one render, which no file can
 * know, so a file that writes its own mark has it dropped.
 *
 * Nothing in the output loads or goes anywhere by itself. A link keeps its
 * href for the keyboard and is classed by `data-md-link`, which the viewer's
 * one click handler acts on; an image or a <picture> becomes a slot holding
 * its alt text and its candidates, which the viewer fills with a blob: URL
 * for a file of the repository; a code block names its language for Monaco
 * to colour later.
 */

export type LinkKind = 'anchor' | 'external' | 'file' | 'inert';

/** Where a link in the document goes: a heading of it, the browser, a file of the repository, or nowhere. */
export function linkKind(href: string): LinkKind {
  if (href.startsWith('#')) return 'anchor';
  // `//host/x` is another site with no scheme: not a file of the repository.
  if (href.startsWith('//')) return 'inert';
  const scheme = schemeOf(href);
  if (scheme === undefined) return href === '' ? 'inert' : 'file';
  return scheme === 'http' || scheme === 'https' ? 'external' : 'inert';
}

function decode(part: string): string {
  try { return decodeURIComponent(part); } catch { return part; }
}

/**
 * A relative reference in the file at `from`, as a path in the repository:
 * `../img/a.png` from `docs/guide.md` is `img/a.png`, and `/img/a.png` is from
 * the repository's root, as GitHub reads it. Undefined for one that climbs out.
 */
export function resolveInRepo(from: string, reference: string): string | undefined {
  const bare = reference.replace(/[?#].*$/, '');
  if (bare === '') return undefined;
  const parts = bare.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const raw of bare.split('/')) {
    const part = decode(raw);
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length === 0 ? undefined : parts.join('/');
}

/** The fragment of a link, decoded: `guide.md#set-up` is `set-up`. */
export function fragmentOf(href: string): string {
  const at = href.indexOf('#');
  return at < 0 ? '' : decode(href.slice(at + 1));
}

/** A heading's anchor as GitHub writes it: lower case, punctuation and symbols gone, spaces as hyphens, other scripts' letters kept. */
export function slugOf(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\p{Pc}\s-]/gu, '').replace(/\s/g, '-');
}

/** Unique anchors as GitHub's slugger makes them: the second "Set up" is `set-up-1`, skipping any a heading already took. */
function slugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text) => {
    const base = slugOf(text);
    let slug = base;
    while (seen.has(slug)) {
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      slug = `${base}-${count}`;
    }
    seen.set(slug, 0);
    return slug;
  };
}

interface Env { nonce: string }

/** A mark of this render's own, for decorate() to read once the tree is sanitized. */
function mark(env: Env, ...parts: string[]): string {
  return `${env.nonce};${parts.map((part) => part.split('=').map(encodeURIComponent).join('=')).join(';')}`;
}

const markAttr = (env: Env, ...parts: string[]): string => ` ${MARK}="${mark(env, ...parts)}"`;

const TASK = /^\[([ xX])\](?=[ \t]|$)[ \t]*/;

/** `- [x] done` as GitHub draws it: a disabled checkbox, ticked or not, in an item without its bullet. */
function taskLists(state: StateCore): void {
  const env = state.env as Env;
  state.tokens.forEach((token, at) => {
    if (token.type !== 'inline' || state.tokens[at - 1]?.type !== 'paragraph_open' || state.tokens[at - 2]?.type !== 'list_item_open') return;
    const first = token.children?.[0];
    const found = first?.type === 'text' ? TASK.exec(first.content) : null;
    if (!first || !found) return;
    first.content = first.content.slice(found[0].length);
    const box = new state.Token('html_inline', '', 0);
    box.content = `<span${markAttr(env, `task=${found[1] === ' ' ? 'open' : 'done'}`)}></span>`;
    token.children?.unshift(box);
    (state.tokens[at - 2] as Token).attrSet(MARK, mark(env, 'task-item'));
  });
}

const ALERT = /^\[!(note|tip|important|warning|caution)\][ \t]*(?=\n|$)/i;

/** `> [!NOTE]` and its four siblings, GitHub's alerts: a quote with a title, the marker gone. */
function alerts(state: StateCore): void {
  const env = state.env as Env;
  state.tokens.forEach((token, at) => {
    if (token.type !== 'blockquote_open' || state.tokens[at + 1]?.type !== 'paragraph_open') return;
    const inline = state.tokens[at + 2];
    const first = inline?.children?.[0];
    const found = first?.type === 'text' ? ALERT.exec(first.content) : null;
    if (!inline || !first || !found) return;
    const children = inline.children ?? [];
    first.content = first.content.slice(found[0].length);
    if (first.content === '') children.shift();
    if (children[0]?.type === 'softbreak' || children[0]?.type === 'hardbreak') children.shift();
    if (children.length === 0) {
      (state.tokens[at + 1] as Token).hidden = true;
      (state.tokens[at + 3] as Token).hidden = true;
    }
    token.attrSet(MARK, mark(env, `alert=${(found[1] as string).toLowerCase()}`));
  });
}

/** A table column's alignment as the `align` attribute the sanitizer keeps, in place of markdown-it's style. */
function alignCells(state: StateCore): void {
  for (const token of state.tokens) {
    if (token.type !== 'th_open' && token.type !== 'td_open') continue;
    const align = /text-align:(left|center|right)/.exec(token.attrGet('style') ?? '')?.[1];
    token.attrs = (token.attrs ?? []).filter(([name]) => name !== 'style');
    if (align) token.attrSet('align', align);
  }
}

/** YAML front matter at the very top of the file, hidden as VS Code hides it. */
const FRONT_MATTER = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

function create(): MarkdownIt {
  const md = new MarkdownIt({ html: true, linkify: true, typographer: false });
  // A URL with its scheme, and one starting `www.`, as GitHub links them: not `README.md`, which a fuzzy
  // match reads as a domain. A `www.` one goes over https, the only scheme main opens.
  md.linkify.set({ fuzzyLink: true, fuzzyEmail: false, fuzzyIP: false });
  const match = md.linkify.match.bind(md.linkify);
  md.linkify.match = (text) => {
    const found = match(text);
    if (!found) return found;
    return found
      .filter((link) => link.schema !== '' || /^www\./i.test(link.text))
      .map((link) => (link.schema === '' ? Object.assign(link, { url: `https://${link.text}` }) : link));
  };
  md.use(footnote);
  const escape = md.utils.escapeHtml;
  md.core.ruler.push('ordewell_tasks', taskLists);
  md.core.ruler.push('ordewell_alerts', alerts);
  md.core.ruler.push('ordewell_align', alignCells);

  const code = (text: string, info: string, env: Env): string => {
    const language = info.trim().split(/\s+/)[0] ?? '';
    return `<pre><code${language ? markAttr(env, `lang=${language}`) : ''}>${escape(text)}</code></pre>\n`;
  };
  md.renderer.rules.fence = (tokens, at, _options, env: Env) => { const token = tokens[at] as Token; return code(token.content, md.utils.unescapeAll(token.info), env); };
  md.renderer.rules.code_block = (tokens, at, _options, env: Env) => code((tokens[at] as Token).content, '', env);

  // Footnotes as GitHub numbers and links them, their targets marked since the sanitizer drops every id.
  const footnoteId = (token: Token): string => String(Number(token.meta.id) + 1);
  const refId = (token: Token): string => `${footnoteId(token)}${Number(token.meta.subId) > 0 ? `-${Number(token.meta.subId)}` : ''}`;
  md.renderer.rules.footnote_ref = (tokens, at, _options, env: Env) => {
    const token = tokens[at] as Token;
    return `<sup><a href="#user-content-fn-${footnoteId(token)}"${markAttr(env, `anchor=user-content-fnref-${refId(token)}`)}>${footnoteId(token)}</a></sup>`;
  };
  md.renderer.rules.footnote_block_open = (_tokens, _at, _options, env: Env) => `<div${markAttr(env, 'footnotes')}><ol>\n`;
  md.renderer.rules.footnote_block_close = () => '</ol></div>\n';
  md.renderer.rules.footnote_open = (tokens, at, _options, env: Env) => `<li${markAttr(env, `anchor=user-content-fn-${footnoteId(tokens[at] as Token)}`)}>`;
  md.renderer.rules.footnote_anchor = (tokens, at) => ` <a href="#user-content-fnref-${refId(tokens[at] as Token)}" title="Back to the reference">\u21a9\uFE0E</a>`;
  return md;
}

/** Each image of the document as a slot the viewer fills: its alt text, and every candidate it could show. */
function slotFor(image: Element, sources: Array<{ media: string; srcset: string }>): HTMLElement {
  const slot = image.ownerDocument.createElement('span');
  slot.className = 'md-image';
  slot.setAttribute('data-md-src', image.getAttribute('src') ?? '');
  for (const name of ['srcset', 'title', 'alt', 'width', 'height', 'align']) {
    const value = image.getAttribute(name);
    if (value !== null && value !== '') slot.setAttribute(`data-md-${name}`, value);
  }
  if (sources.length > 0) slot.setAttribute('data-md-sources', JSON.stringify(sources));
  const alt = image.ownerDocument.createElement('span');
  alt.className = 'md-image-alt';
  alt.textContent = image.getAttribute('alt') ?? '';
  slot.append(alt);
  return slot;
}

const ALERT_TITLES: Record<string, string> = { note: 'Note', tip: 'Tip', important: 'Important', warning: 'Warning', caution: 'Caution' };

/** The preview's own attributes, added to a sanitized tree: its marks read, headings anchored, links classed, images slotted. */
function decorate(body: HTMLElement, nonce: string): void {
  const doc = body.ownerDocument;
  for (const element of [...body.querySelectorAll(`[${MARK}]`)]) {
    const value = element.getAttribute(MARK) ?? '';
    element.removeAttribute(MARK);
    if (!value.startsWith(`${nonce};`)) continue;
    for (const part of value.slice(nonce.length + 1).split(';')) {
      const [key = '', raw = ''] = part.split('=');
      const detail = decode(raw);
      if (key === 'lang') element.setAttribute('data-md-lang', detail);
      else if (key === 'anchor') element.setAttribute('data-md-anchor', detail);
      else if (key === 'task-item') element.classList.add('md-task');
      else if (key === 'footnotes') element.classList.add('md-footnotes');
      else if (key === 'task') {
        const box = doc.createElement('input');
        box.setAttribute('type', 'checkbox');
        box.setAttribute('disabled', '');
        if (detail === 'done') box.setAttribute('checked', '');
        element.replaceWith(box);
      } else if (key === 'alert' && ALERT_TITLES[detail]) {
        element.classList.add('md-alert');
        element.setAttribute('data-md-alert', detail);
        const title = doc.createElement('p');
        title.className = 'md-alert-title';
        title.textContent = ALERT_TITLES[detail] as string;
        element.prepend(title);
      }
    }
  }

  // Before images become slots, whose alt text a heading's anchor does not hold.
  const slug = slugger();
  for (const heading of body.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    heading.setAttribute('data-md-anchor', slug(heading.textContent ?? ''));
    // Focusable by script only, so a followed #link moves the keyboard there too.
    heading.setAttribute('tabindex', '-1');
  }

  for (const link of body.querySelectorAll('a')) {
    const href = link.getAttribute('href');
    if (href === null) continue;
    const kind = linkKind(href);
    link.setAttribute('data-md-link', kind);
    if (kind === 'external' && !link.hasAttribute('title')) link.setAttribute('title', href);
    if (kind === 'inert') {
      // Shown as the link's text, going nowhere and offering nothing to the keyboard.
      link.removeAttribute('href');
      link.classList.add('md-inert');
    }
  }

  for (const picture of [...body.querySelectorAll('picture')]) {
    const image = picture.querySelector('img');
    const sources = [...picture.querySelectorAll('source')]
      .map((source) => ({ media: source.getAttribute('media') ?? '', srcset: source.getAttribute('srcset') ?? '' }))
      .filter((source) => source.srcset !== '');
    if (image) picture.replaceWith(slotFor(image, sources));
    else picture.remove();
  }
  for (const source of [...body.querySelectorAll('source')]) source.remove();
  for (const image of [...body.querySelectorAll('img')]) image.replaceWith(slotFor(image, []));

  // A Mermaid block becomes a diagram with its own tools (viewers/markdown.tsx).
  addCodeTools(body, (pre) => (pre.querySelector(':scope > code[data-md-lang]')?.getAttribute('data-md-lang') ?? '').toLowerCase() === 'mermaid');
}

let instance: MarkdownIt | undefined;

function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A Markdown file as the preview's HTML: rendered, sanitized in one pass, then given the preview's own attributes. */
export function renderMarkdown(text: string): string {
  instance ??= create();
  const nonce = newNonce();
  const env: Env = { nonce };
  const body = sanitize(instance.render(text.replace(FRONT_MATTER, ''), env), nonce);
  decorate(body, nonce);
  return body.innerHTML;
}
