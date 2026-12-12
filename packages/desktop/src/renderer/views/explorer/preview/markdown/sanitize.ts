import createDOMPurify, { type DOMPurify, type UponSanitizeAttributeHookEvent } from 'dompurify';

/**
 * The one pass every rendered Markdown document goes through before it nears
 * the page (docs/adr/surfaces/0064, Previews): Markdown's own output and the
 * file's raw HTML alike, through DOMPurify and an allowlist modelled on
 * GitHub's. What it returns is a <body> of DOMPurify's inert document, where
 * nothing loads or runs, for render.ts to mark up with the preview's own data
 * attributes before it becomes the page's HTML.
 *
 * Nothing kept can run code or reach the network: no script, style, frame,
 * object, form, svg or math, no handler, style, class, id or name, no target,
 * and a URL only when it is http, https, mailto or relative. An element's id
 * or name lives on only as `data-md-id`, which the viewer's #links alone read. Images keep
 * their src here; render.ts turns each into a slot the viewer fills from a
 * blob: URL, so no <img> ever reaches the page holding the file's own src.
 */

export const ALLOWED_TAGS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'div', 'span', 'br', 'hr',
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'sub', 'sup', 'small', 'mark',
  'abbr', 'cite', 'q', 'kbd', 'samp', 'var', 'tt', 'code', 'pre', 'blockquote',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  'a', 'img', 'picture', 'source', 'details', 'summary', 'figure', 'figcaption', 'ruby', 'rt', 'rp', 'wbr',
];

export const ALLOWED_ATTRIBUTES = [
  'align', 'alt', 'title', 'width', 'height', 'href', 'src', 'srcset', 'media',
  'colspan', 'rowspan', 'open', 'start', 'reversed', 'lang', 'dir',
];

/** The attribute render.ts's own markup travels in, kept only when it carries this render's nonce. */
export const MARK = 'data-ow';

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

function decode(part: string): string {
  try { return decodeURIComponent(part); } catch { return part; }
}

/** The scheme a URL has as the loosest reader would read it: decoded, and without the whitespace and controls a URL parser skips. */
export function schemeOf(url: string): string | undefined {
  return SCHEME.exec(decode(url).replace(/[\s\p{Cc}]/gu, ''))?.[1]?.toLowerCase();
}

/** Whether a URL may stay in the document: http, https, a relative path, and for a link mailto too. */
function allowedUrl(url: string, attribute: string): boolean {
  const scheme = schemeOf(url);
  if (scheme === undefined) return true;
  return scheme === 'http' || scheme === 'https' || (attribute === 'href' && scheme === 'mailto');
}

/** A srcset's URLs, cut at every comma: a URL that holds one is judged in pieces, which only ever refuses more. */
function srcsetUrls(srcset: string): string[] {
  return srcset.split(',').map((candidate) => candidate.trim().split(/\s+/)[0] ?? '').filter((url) => url !== '');
}

let nonce = '';

/** The id and name each element of the file had, which the pass drops: a #link of the file may still name one. */
const named = new Map<Element, Partial<Record<'id' | 'name', string>>>();

/** The attribute that keeps an element's id or name for the viewer's #links alone, where no script or selector of the page sees it as an id. */
export const ID = 'data-md-id';

function checkAttribute(node: Element, event: UponSanitizeAttributeHookEvent): void {
  const name = event.attrName;
  if (name === MARK) {
    const own = nonce !== '' && event.attrValue.startsWith(`${nonce};`);
    event.keepAttr = own;
    event.forceKeepAttr = own || undefined;
    return;
  }
  if (name === 'id' || name === 'name') named.set(node, { ...named.get(node), [name]: event.attrValue });
  if (name === 'href' || name === 'src') {
    if (!allowedUrl(event.attrValue, name)) event.keepAttr = false;
  } else if (name === 'srcset') {
    if (!srcsetUrls(event.attrValue).every((url) => allowedUrl(url, name))) event.keepAttr = false;
  }
  // A media query is only read by the viewer, and only on a <picture>'s <source>.
  if (name === 'media' && node.nodeName !== 'SOURCE') event.keepAttr = false;
}

const LEAD = 'x';

let purifier: DOMPurify | undefined;

function instance(): DOMPurify {
  if (purifier) return purifier;
  // An instance of its own: Monaco's Markdown hover uses DOMPurify's shared one, with hooks of its own.
  purifier = createDOMPurify(window);
  purifier.addHook('uponSanitizeAttribute', checkAttribute);
  return purifier;
}

/**
 * HTML, sanitized, as the <body> of an inert document. `ownNonce` is the
 * secret render.ts wrote into its own `data-ow` marks; a mark without it, as
 * a file could write one, is dropped like any other attribute.
 */
export function sanitize(html: string, ownNonce: string): HTMLElement {
  const purify = instance();
  nonce = ownNonce;
  try {
    // RETURN_DOM answers the <body> it parsed the HTML into. A character first, which LEAD is, puts the
    // parser in that body before the file's HTML: a <frameset> met earlier would replace the body.
    const body = purify.sanitize(`${LEAD}${html}`, {
      ALLOWED_TAGS,
      ALLOWED_ATTR: [...ALLOWED_ATTRIBUTES, MARK],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      ALLOW_UNKNOWN_PROTOCOLS: false,
      // Every attribute DOMPurify reads as a URL meets this too: http, https, mailto, or no scheme at all.
      ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
      // Dropped with their content, as DOMPurify already drops script, style, iframe, svg, math, audio and video.
      ADD_FORBID_CONTENTS: ['object', 'embed', 'applet', 'frame', 'frameset', 'noembed', 'select', 'textarea', 'option', 'datalist', 'button', 'canvas', 'map', 'portal'],
      RETURN_DOM: true,
    }) as HTMLElement;
    const lead = body.firstChild;
    if (lead?.nodeType === Node.TEXT_NODE && (lead as Text).data.startsWith(LEAD)) {
      (lead as Text).deleteData(0, LEAD.length);
      if ((lead as Text).data === '') lead.remove();
    }
    for (const [element, { id, name }] of named) {
      const anchor = id || name;
      if (anchor && body.contains(element)) element.setAttribute(ID, anchor);
    }
    return body;
  } finally {
    nonce = '';
    named.clear();
  }
}
