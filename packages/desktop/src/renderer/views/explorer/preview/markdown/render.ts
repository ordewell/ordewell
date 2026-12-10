import MarkdownIt from 'markdown-it';
import type { StateCore, Token } from 'markdown-it';

/**
 * Markdown to the preview's HTML (docs/adr/surfaces/0064, Previews). The
 * preview's own markdown-it, never core's: `html: false`, so raw HTML in a
 * file is text, and markdown-it's own link check drops `javascript:`,
 * `vbscript:`, `file:` and non-image `data:` URLs.
 *
 * Nothing in the output loads or goes anywhere by itself. A link keeps its
 * href for the keyboard and is classed by `data-md-link`, which the viewer's
 * one click handler acts on; an image is a slot holding its alt text, which
 * the viewer fills with a blob: URL for a file of the repository; a code
 * block names its language for Monaco to colour later.
 */

export type LinkKind = 'anchor' | 'external' | 'file' | 'inert';

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

/** Where a link in the document goes: a heading of it, the browser, a file of the repository, or nowhere. */
export function linkKind(href: string): LinkKind {
  if (href.startsWith('#')) return 'anchor';
  // `//host/x` is another site with no scheme: not a file of the repository.
  if (href.startsWith('//')) return 'inert';
  // Read as the loosest reader would, decoded and without the whitespace a URL parser skips, so `java%0ascript:` is no file.
  const scheme = SCHEME.exec(decode(href).replace(/[\s\p{Cc}]/gu, ''))?.[1]?.toLowerCase();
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

/** A heading's anchor as GitHub writes it: lower case, punctuation gone, spaces as hyphens. */
export function slugOf(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
}

function inlineText(token: Token | undefined): string {
  return (token?.children ?? []).filter((child) => child.type === 'text' || child.type === 'code_inline').map((child) => child.content).join('');
}

/** Gives each heading its anchor, the second "Set up" `set-up-1`, as GitHub does. */
function anchorHeadings(state: StateCore): void {
  const seen = new Map<string, number>();
  state.tokens.forEach((token, at) => {
    if (token.type !== 'heading_open') return;
    const base = slugOf(inlineText(state.tokens[at + 1]));
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    token.attrSet('data-md-anchor', count === 0 ? base : `${base}-${count}`);
    // Focusable by script only, so a followed #link moves the keyboard there too.
    token.attrSet('tabindex', '-1');
  });
}

function create(): MarkdownIt {
  const md = new MarkdownIt({ html: false, linkify: false, typographer: false });
  const escape = md.utils.escapeHtml;
  md.core.ruler.push('ordewell_anchors', anchorHeadings);

  md.renderer.rules.link_open = (tokens, at, options, _env, self) => {
    const token = tokens[at] as Token;
    const href = token.attrGet('href') ?? '';
    const kind = linkKind(href);
    token.attrSet('data-md-link', kind);
    if (kind === 'external') token.attrSet('title', href);
    if (kind === 'inert') {
      // Shown as the link's text, going nowhere and offering nothing to the keyboard.
      token.attrs = (token.attrs ?? []).filter(([name]) => name !== 'href');
      token.attrSet('class', 'md-inert');
    }
    return self.renderToken(tokens, at, options);
  };

  md.renderer.rules.image = (tokens, at, options, env, self) => {
    const token = tokens[at] as Token;
    const alt = self.renderInlineAsText(token.children ?? [], options, env);
    const src = token.attrGet('src') ?? '';
    const title = token.attrGet('title');
    return `<span class="md-image" data-md-src="${escape(src)}"${title ? ` data-md-title="${escape(title)}"` : ''}>`
      + `<span class="md-image-alt">${escape(alt)}</span></span>`;
  };

  const code = (text: string, info: string): string => {
    const language = info.trim().split(/\s+/)[0] ?? '';
    return `<pre class="md-code"><code${language ? ` data-md-lang="${escape(language)}"` : ''}>${escape(text)}</code></pre>\n`;
  };
  md.renderer.rules.fence = (tokens, at) => { const token = tokens[at] as Token; return code(token.content, md.utils.unescapeAll(token.info)); };
  md.renderer.rules.code_block = (tokens, at) => code((tokens[at] as Token).content, '');
  return md;
}

let instance: MarkdownIt | undefined;

export function renderMarkdown(text: string): string {
  instance ??= create();
  return instance.render(text);
}
