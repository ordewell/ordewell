/**
 * Strict SVG sanitizer for rendered Mermaid diagrams so they can be injected
 * inline under Desktop and VS Code CSPs without loosening any policy.
 */

const FORBIDDEN_ELEMENTS = new Set([
  'script',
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
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return sanitizeCssUrls(
    withoutComments
      .replace(/@import\b[^;]*(?:;|$)/gi, '')
      .replace(/expression\s*\([^)]*\)/gi, 'none')
      .replace(/-moz-binding\s*:[^;]*(?:;|$)/gi, '')
      .replace(/behavior\s*:[^;]*(?:;|$)/gi, ''),
  );
}

function removeAttr(el: Element, attr: Attr): void {
  if (attr.namespaceURI) {
    el.removeAttributeNS(attr.namespaceURI, attr.localName);
  }
  el.removeAttribute(attr.name);
}

function sanitizeElementTree(root: Element): void {
  const walk = (el: Element): void => {
    for (const child of Array.from(el.children)) {
      const tag = child.localName.toLowerCase();
      if (FORBIDDEN_ELEMENTS.has(tag)) {
        child.remove();
        continue;
      }
      walk(child);
    }

    if (el.localName.toLowerCase() === 'style') {
      el.textContent = sanitizeStyleText(el.textContent ?? '');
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
        // Only internal SVG fragment references (e.g. #marker-id) are allowed on href / *:href.
        if (local === 'href' && SAFE_FRAGMENT_REF.test(trimmed)) {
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

      if (/url\s*\(/i.test(value)) {
        el.setAttribute(attr.name, sanitizeCssUrls(value));
      }
    }
  };

  walk(root);
}

function parseSvgRoot(svg: string): { root: Element; xml: boolean } | null {
  if (typeof DOMParser !== 'undefined') {
    const xmlDoc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const hasParseError = xmlDoc.querySelector('parsererror') !== null;
    if (!hasParseError && xmlDoc.documentElement.localName.toLowerCase() === 'svg') {
      return { root: xmlDoc.documentElement, xml: true };
    }
  }
  if (typeof document !== 'undefined') {
    const template = document.createElement('template');
    template.innerHTML = svg;
    const svgEl = template.content.querySelector('svg');
    if (svgEl) return { root: svgEl, xml: false };
  }
  return null;
}

/**
 * Parse and strictly sanitize a rendered Mermaid SVG string, returning an inline-safe
 * `<svg>...</svg>` string or `''` if the input is not a valid SVG document.
 */
export function sanitizeMermaidSvg(svg: string): string {
  const parsed = parseSvgRoot(svg);
  if (!parsed) return '';
  sanitizeElementTree(parsed.root);
  if (parsed.xml && typeof XMLSerializer !== 'undefined') {
    return new XMLSerializer().serializeToString(parsed.root);
  }
  return parsed.root.outerHTML;
}
