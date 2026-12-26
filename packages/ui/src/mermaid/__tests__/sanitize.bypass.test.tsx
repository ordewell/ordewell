import { describe, expect, it } from 'vitest';
import { sanitizeMermaidSvg } from '../sanitize';

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const DIV = '<div xmlns="http://www.w3.org/1999/xhtml">';

/** Every element an injected SVG gives the page, template contents included. */
function injected(svg: string): Element[] {
  const host = document.createElement('div');
  host.innerHTML = svg;
  return [host, ...Array.from(host.querySelectorAll('template')).map((t) => t.content)]
    .flatMap((node) => Array.from(node.querySelectorAll('*')));
}

describe('sanitizeMermaidSvg bypasses', () => {
  it.each([
    ['CDATA in a label', `<svg ${NS}><foreignObject>${DIV}<![CDATA[><img src="x" onerror="alert(1)"><script>alert(2)</script>]]></div></foreignObject></svg>`],
    ['CDATA in a description', `<svg ${NS}><desc><![CDATA[</desc><script>alert(1)</script>]]></desc></svg>`],
    ['a template, through the HTML fallback', '<svg><foreignObject><template><script>alert(1)</script><img src=x onerror=alert(1)></template></foreignObject><br></svg>'],
  ])('leaves nothing active from %s', (_name, svg) => {
    const elements = injected(sanitizeMermaidSvg(svg));
    expect(elements.filter((el) => ['script', 'img', 'template'].includes(el.localName) || el.hasAttribute('onerror'))).toEqual([]);
  });

  it.each([
    ['escaped @import', '@\\69mport "https://evil.test/x";'],
    ['escaped url()', 'a{background:u\\72l(https://evil.test/x)}'],
    ['image-set()', 'a{background:image-set("https://evil.test/x" 1x)}'],
    ['an @import joined by a removal', '@im@import x;port "https://evil.test/x";'],
    ['an unterminated url()', 'a{background:url(https://evil.test/x'],
  ])('drops %s from a stylesheet and a style attribute', (_name, css) => {
    const attr = css.replace(/"/g, '&quot;');
    const out = sanitizeMermaidSvg(`<svg ${NS}><style>${css}</style><rect style="${attr}" fill="${attr}"/></svg>`);
    const sheet = injected(out).find((el) => el.localName === 'style')?.textContent ?? '';
    expect(sheet).not.toMatch(/@import|(?:url|image-set)\(/i);
    const rect = injected(out).find((el) => el.localName === 'rect');
    expect(`${rect?.getAttribute('style')} ${rect?.getAttribute('fill')}`).not.toMatch(/(?:url|image-set)\(/i);
  });

  it('drops the background attribute, which loads an image on a table', () => {
    const out = sanitizeMermaidSvg(`<svg ${NS}><foreignObject>${DIV}<table background="https://evil.test/x"><tbody><tr><td background="https://evil.test/y">a</td></tr></tbody></table></div></foreignObject></svg>`);
    expect(out).toContain('<td>a</td>');
    expect(out).not.toContain('evil.test');
  });

  it('keeps internal references and labels', () => {
    const out = sanitizeMermaidSvg(`<svg ${NS}><style>[data-region]{opacity:0.1}</style><path fill="url(#g)" marker-end="url(#m)"/><foreignObject>${DIV}a &lt;b&gt;<br/>c</div></foreignObject></svg>`);
    expect(out).not.toContain('data-region');
    expect(out).toContain('fill="url(#g)"');
    expect(out).toContain('marker-end="url(#m)"');
    expect(out).toContain('a &lt;b&gt;');
  });
});
