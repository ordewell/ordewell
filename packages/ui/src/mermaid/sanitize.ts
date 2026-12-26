/**
 * Strict SVG sanitizer for rendered Mermaid diagrams so they can be injected
 * inline under Desktop and VS Code CSPs without loosening any policy.
 */

const FORBIDDEN_ELEMENTS = new Set([
  'script',
  'style', // An inline SVG stylesheet can target the host document.
  'iframe',
  'object',
  'embed',
  'applet',
  'frame',
  'frameset',
  'base',
  'meta',
  'link',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'audio',
  'video',
  'source',
  'track',
  'img',
  'image',
  'feimage',
  'animate',
  'set',
  'animatemotion',
  'animatetransform',
  'discard',
  'handler',
  'listener',
  'template',
  'noscript',
  'xmp',
  'noembed',
  'noframes',
  'plaintext',
]);

const URL_ATTRIBUTES = new Set([
  'href',
  'xlink:href',
  'src',
  'srcdoc',
  'action',
  'formaction',
  'poster',
  'data',
  'ping',
  'srcset',
  'background',
]);

const SAFE_FRAGMENT_REF = /^#[A-Za-z0-9_.:-]+$/;

/** Keep only internal `#id` fragment URLs inside CSS `url(...)` calls; neutralize any external or active scheme. */
function sanitizeCssUrls(value: string): string {
  return value.replace(/url\s*\(\s*([^)]*)\s*\)/gi, (_match, raw: string) => {
    const trimmed = raw.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    if (SAFE_FRAGMENT_REF.test(trimmed)) return `url(${trimmed})`;
    return 'none';
  });
}

function sanitizeStyleText(css: string): string {
  // Strip CSS comments first so obfuscations like `@im/*x*/port` or `u/*x*/rl(...)` cannot hide.
  // Every removal leaves a space, so the text around it cannot join into a new token.
  const withoutComments = decodeCssEscapes(css).replace(/\/\*[\s\S]*?\*\//g, ' ');
  const cleaned = sanitizeCssUrls(
    withoutComments
      .replace(/@import\b[^;]*(?:;|$)/gi, ' ')
      .replace(/expression\s*\([^)]*\)/gi, 'none')
      .replace(/-moz-binding\s*:[^;]*(?:;|$)/gi, ' ')
      .replace(/behavior\s*:[^;]*(?:;|$)/gi, ' '),
  );
  return CSS_LOADS.test(cleaned) ? '' : cleaned;
}

/** Resolve CSS escapes so `u\72l(` is filtered as `url(`; a backslash left after one pass is dropped. */
function decodeCssEscapes(css: string): string {
  return css
    .replace(/\\(?:([0-9a-f]{1,6})\s?|([\s\S]))/gi, (_match, hex: string | undefined, char: string | undefined) => {
      if (hex === undefined) return char ?? '';
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/\\/g, '');
}

/** Anything that could still load a resource once the known forms were filtered. */
const CSS_LOADS = /@import|(?:image-set|image|src)\s*\(|url\s*\((?!#[A-Za-z0-9_.:-]+\))/i;

function removeAttr(el: Element, attr: Attr): void {
  if (attr.namespaceURI) {
    el.removeAttributeNS(attr.namespaceURI, attr.localName);
  }
  el.removeAttribute(attr.name);
}

function sanitizeElementTree(root: Element): void {
  const walk = (el: Element): void => {
    // CDATA, comments and processing instructions parse differently as XML and as HTML.
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.CDATA_SECTION_NODE) {
        node.replaceWith(el.ownerDocument.createTextNode(node.textContent ?? ''));
      } else if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.TEXT_NODE) {
        node.remove();
      }
    }
    for (const child of Array.from(el.children)) {
      const tag = child.localName.toLowerCase();
      if (FORBIDDEN_ELEMENTS.has(tag)) {
        child.remove();
        continue;
      }
      walk(child);
    }

    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const local = attr.localName.toLowerCase();
      const value = attr.value;

      // Strip all inline event handlers (onclick, onload, onerror, etc.), regardless of XML prefix.
      if (name.startsWith('on') || local.startsWith('on')) {
        removeAttr(el, attr);
        continue;
      }

      if (URL_ATTRIBUTES.has(name) || URL_ATTRIBUTES.has(local)) {
        const trimmed = value.trim();
        // Only internal SVG fragment references (e.g. #marker-id) are allowed on href / *:href,
        // and none on a link: following one would change the host page's own address.
        if (local === 'href' && el.localName.toLowerCase() !== 'a' && SAFE_FRAGMENT_REF.test(trimmed)) {
          continue;
        }
        removeAttr(el, attr);
        continue;
      }

      if (local === 'style') {
        const cleaned = sanitizeStyleText(value).trim();
        if (cleaned) el.setAttribute(attr.name, cleaned);
        else removeAttr(el, attr);
        continue;
      }

      if (/(?:url|image-set|image|src)\s*\(/i.test(decodeCssEscapes(value))) {
        el.setAttribute(attr.name, sanitizeStyleText(value));
      }
    }
  };

  walk(root);
}

function parseSvgRoot(svg: string): Element | null {
  if (typeof DOMParser !== 'undefined') {
    const xmlDoc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const hasParseError = xmlDoc.querySelector('parsererror') !== null;
    if (!hasParseError && xmlDoc.documentElement.localName.toLowerCase() === 'svg') {
      return xmlDoc.documentElement;
    }
  }
  if (typeof document !== 'undefined') {
    const template = document.createElement('template');
    template.innerHTML = svg;
    const svgEl = template.content.querySelector('svg');
    if (svgEl) return svgEl;
  }
  return null;
}

/**
 * Parse and strictly sanitize a rendered Mermaid SVG string, returning an inline-safe
 * `<svg>...</svg>` string or `''` if the input is not a valid SVG document.
 */
export function sanitizeMermaidSvg(svg: string): string {
  const root = parseSvgRoot(svg);
  if (!root) return '';
  sanitizeElementTree(root);
  const clean = new XMLSerializer().serializeToString(root);
  // Read it back the way it will be injected: whatever the HTML parser sees must be clean too.
  const injected = document.createElement('template');
  injected.innerHTML = clean;
  return isClean(injected.content) ? clean : '';
}

function isClean(fragment: DocumentFragment): boolean {
  if (fragment.children.length !== 1) return false;
  return Array.from(fragment.querySelectorAll('*')).every((el) => (
    !FORBIDDEN_ELEMENTS.has(el.localName.toLowerCase())
    && Array.from(el.attributes).every((attr) => !attr.name.toLowerCase().startsWith('on'))
  ));
}
