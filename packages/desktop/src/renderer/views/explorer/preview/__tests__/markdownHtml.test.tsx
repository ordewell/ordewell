import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addCodeTools } from '@ordewell/ui';
import type { FileBytes } from '../../../../files/api';
import type { ViewerProps } from '../types';
import { pickCandidate } from '../markdown/images';
import MarkdownViewer from '../viewers/markdown';

/**
 * Raw HTML in a Markdown file (preview/markdown/sanitize.ts): drawn through
 * GitHub's allowlist, with nothing in it able to run or load. The viewer is
 * driven through its props, as markdown.test.tsx drives it.
 */

vi.mock('../../../../monaco', () => ({ loadMonaco: () => new Promise(() => undefined) }));

let blobs: string[] = [];

beforeEach(() => {
  blobs = [];
  Object.defineProperty(window, 'ordewell', { configurable: true, value: { shell: { openExternal: vi.fn(async () => ({ ok: true })) } } });
  URL.createObjectURL = vi.fn(() => { const url = `blob:app://renderer/${blobs.length + 1}`; blobs.push(url); return url; });
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

const missing = (): Promise<FileBytes> => Promise.reject(new Error('That file does not exist.'));

function draw(text: string, overrides: Partial<ViewerProps> = {}): ViewerProps {
  const props: ViewerProps = {
    path: 'docs/guide.md',
    file: { kind: 'text', text },
    readBytes: vi.fn(missing),
    onError: vi.fn(),
    fallback: null,
    openFile: vi.fn(),
    ...overrides,
  };
  render(<MarkdownViewer {...props} />);
  return props;
}

const doc = (): HTMLElement => screen.getByRole('document', { name: 'Markdown preview' });

describe('raw HTML through the allowlist', () => {
  it('draws the tags a README uses as elements, never as their text', () => {
    draw([
      '<p align="center">',
      '  <b>Bold</b> <sub>low</sub> <sup>high</sup><br>',
      '  <kbd>Ctrl</kbd> <ins>in</ins> <del>out</del>',
      '</p>',
      '',
      '<table><tr><th align="right">Head</th></tr><tr><td colspan="2">Cell</td></tr></table>',
      '',
      '<details open><summary>More</summary>',
      '',
      'Hidden **text**.',
      '',
      '</details>',
    ].join('\n'));
    const centred = doc().querySelector('p[align="center"]');
    expect(centred).not.toBeNull();
    expect(centred?.querySelector('b')?.textContent).toBe('Bold');
    expect(centred?.querySelector('sub')?.textContent).toBe('low');
    expect(centred?.querySelector('sup')?.textContent).toBe('high');
    expect(centred?.querySelector('br')).not.toBeNull();
    expect(centred?.querySelector('kbd')?.textContent).toBe('Ctrl');
    const table = within(doc()).getByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Head' })).toHaveAttribute('align', 'right');
    expect(within(table).getByRole('cell', { name: 'Cell' })).toHaveAttribute('colspan', '2');
    expect(doc().querySelector('details')).toHaveAttribute('open');
    expect(doc().querySelector('details summary')?.textContent).toBe('More');
    expect(doc().querySelector('details strong')?.textContent).toBe('text');
    expect(doc().textContent).not.toMatch(/<\/?(p|b|table|details|summary|br)\b/);
  });
});

describe('nothing in the file runs or loads', () => {
  // Each attack, and what must be absent once it is drawn. All of them share the checks in `assertInert`.
  const ATTACKS: Array<[string, string, string]> = [
    ['a script', '<script>window.ran()</script>', 'script'],
    ['an inline handler', '<p onclick="window.ran()" onmouseover="window.ran()">p</p>', '[onclick], [onmouseover]'],
    ['a javascript: link', '<a href="javascript:window.ran()">x</a> <a href="JaVaScRiPt:window.ran()">y</a> <a href="jav&#x09;ascript:window.ran()">z</a>', 'a[href]'],
    ['an entity-spelt javascript: link', '<a href="&#x6A;avascript:window.ran()">x</a> <a href="&#106;&#97;vascript:window.ran()">y</a>', 'a[href]'],
    ['a vbscript: link', '<a href="vbscript:msgbox(1)">x</a>', 'a[href]'],
    ['a data: link', '<a href="data:text/html,&lt;script&gt;window.ran()&lt;/script&gt;">x</a>', 'a[href]'],
    ['a file: link', '<a href="file:///etc/passwd">x</a>', 'a[href]'],
    ['a javascript: src and srcset', '<img src="javascript:window.ran()" srcset="javascript:window.ran() 1x" alt="a">', 'img'],
    ['a data: src and srcset', '<img src="data:image/svg+xml,&lt;svg onload=window.ran()&gt;" srcset="data:image/png;base64,AAAA 2x" alt="d">', 'img'],
    ['a file: src and srcset', '<img src="file:///etc/passwd" srcset="ok.png 1x, file:///etc/x.png 2x" alt="f">', 'img'],
    ['a vbscript: src', '<img src="vbscript:msgbox(1)" alt="v">', 'img'],
    ['an onerror image', '<img src=x onerror="window.ran()">', 'img, [onerror]'],
    ['an svg with onload', '<svg onload="window.ran()"><circle r="1"/></svg>', 'svg, circle, [onload]'],
    ['math', '<math><mi xlink:href="javascript:window.ran()">x</mi><maction actiontype="statusline">y</maction></math>', 'math, mi, maction, [xlink\\:href]'],
    ['an iframe with srcdoc', '<iframe srcdoc="<script>window.ran()</script>" src="https://example.com"></iframe>', 'iframe, [srcdoc]'],
    ['an object', '<object data="https://example.com/x.swf" type="application/x-shockwave-flash"><param name="x" value="y">fallback</object>', 'object, param'],
    ['an embed', '<embed src="https://example.com/x.swf">', 'embed'],
    ['a base', '<base href="https://example.com/">', 'base'],
    ['a meta refresh', '<meta http-equiv="refresh" content="0;url=https://example.com">', 'meta'],
    ['a stylesheet link', '<link rel="stylesheet" href="https://example.com/x.css"><link rel="prefetch" href="https://example.com/p">', 'link'],
    ['a style element', '<style>@import url(https://example.com/x.css); body { background: url(https://example.com/b.png) }</style>', 'style'],
    ['a style attribute with url()', '<p style="background:url(https://example.com/b.png)">p</p><div style="position:fixed;inset:0">d</div>', '[style]'],
    ['a form with action and formaction', '<form action="https://example.com/steal"><button formaction="javascript:window.ran()">Go</button><input type="submit" formaction="https://example.com"></form>', 'form, button, input, [action], [formaction]'],
    ['an autofocused input', '<input autofocus onfocus="window.ran()"><textarea autofocus onfocus="window.ran()">t</textarea><select><option>o</option></select>', 'input, textarea, select, option, [autofocus], [onfocus]'],
    ['a details ontoggle', '<details open ontoggle="window.ran()"><summary>s</summary>d</details>', '[ontoggle]'],
    ['a remote video and audio', '<video src="https://example.com/v.mp4" autoplay poster="https://example.com/p.png"><source src="https://example.com/v.webm"></video><audio src="https://example.com/a.mp3" autoplay></audio>', 'video, audio, source, [poster]'],
    ['a link target', '<a href="https://example.com" target="_blank" rel="opener">x</a>', '[target], [rel]'],
    ['id and name clobbering', '<img name="getElementById" id="cookie" src="a.png" alt="i"><a id="defaultView" name="body" href="#x">a</a><form name="attributes"></form>', '[id], [name], form'],
    ['classes and data attributes of the file', '<pre class="md-code"><code data-md-lang="ts" class="language-ts">x</code></pre><p class="md-alert" data-md-alert="note" data-ow="0;task=done" data-md-anchor="x">p</p>', '[class], [data-md-alert], [data-ow], [data-md-lang], p[data-md-anchor]'],
    ['a forged task box', '<span data-ow="00000000000000000000000000000000;task=done"></span> and [ ] text', 'input'],
    ['a template', '<template><img src=x onerror="window.ran()"></template>', 'template, img'],
    ['a noscript', '<noscript><p title="</noscript><img src=x onerror=window.ran()>"></p></noscript>', 'noscript, img, [onerror]'],
    ['an xmp', '<xmp><img src=x onerror=window.ran()></xmp>', 'xmp, img'],
    ['a comment hiding markup', '<!-- <img src=x onerror=window.ran()> --><p>after</p>', 'img'],
    ['mXSS through svg and style', '<svg></p><style><a id="</style><img src=1 onerror=window.ran()>">', 'svg, style, img, [onerror]'],
    ['mXSS through math and mglyph', '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=window.ran()&gt;">', 'math, mglyph, style, [onerror]'],
    ['mXSS through nested forms', '<form><math><mtext></form><form><mglyph><style></math><img src onerror=window.ran()>', 'form, math, mglyph, style, [onerror]'],
    ['mXSS through a textarea title', '<textarea><img title="</textarea><img src=x onerror=window.ran()>"></textarea>', 'textarea, [onerror]'],
    ['mXSS through a select', '<select><template><style><!--</style><a rel="--></style></template></select><img src=x onerror=window.ran()>">', 'select, template, style, [onerror]'],
  ];

  /**
   * The drawn document without the preview's own code tools (ui codeTools.ts),
   * each first checked to be exactly the markup the preview makes, so nothing
   * of the file is in it.
   */
  function withoutCodeTools(): HTMLElement {
    const made = document.createElement('div');
    made.innerHTML = '<pre></pre>';
    addCodeTools(made);
    const tools = made.querySelector('.code-tools')!.outerHTML;
    const copy = doc().cloneNode(true) as HTMLElement;
    for (const block of [...copy.querySelectorAll('.code-block')]) {
      expect(block.children).toHaveLength(2);
      expect(block.firstElementChild!.outerHTML).toBe(tools);
      expect(block.lastElementChild!.localName).toBe('pre');
      block.replaceWith(block.lastElementChild!);
    }
    return copy;
  }

  /** No running, loading or clobbering thing in the drawn document, whatever the attack. */
  function assertInert(): void {
    const drawn = withoutCodeTools();
    const forbidden = 'script, style, iframe, frame, object, embed, applet, link, meta, base, svg, math, form, button, textarea, select, video, audio, template, noscript';
    expect(drawn.querySelector(forbidden)).toBeNull();
    for (const element of drawn.querySelectorAll('*')) {
      for (const { name, value } of element.attributes) {
        expect(name).not.toMatch(/^(on|style$|id$|name$|target$|action$|formaction$|srcdoc$|xlink:)/i);
        // As the loosest reader would read it: decoded, without the whitespace and controls a URL parser skips.
        let read = value;
        try { read = decodeURIComponent(value); } catch { /* as written */ }
        expect(read.replace(/[\s\p{Cc}]/gu, '')).not.toMatch(/(javascript|vbscript|data|file):/i);
      }
      // Only the preview's own checkboxes are inputs, and they are disabled.
      if (element.tagName === 'INPUT') expect(element).toBeDisabled();
    }
    // An <img> only ever holds a blob: URL.
    for (const image of doc().querySelectorAll('img')) expect(image.getAttribute('src')).toMatch(/^blob:/);
    expect(doc().querySelector('[src]:not(img), [srcset], [poster], [background]')).toBeNull();
  }

  it.each(ATTACKS)('draws %s inertly', async (_name, attack, absent) => {
    const ran = vi.fn();
    (window as unknown as { ran: () => void }).ran = ran;
    draw(`Before\n\n${attack}\n\nInline ${attack} too\n`);
    await waitFor(() => expect(doc().querySelectorAll('.md-image:not([data-md-state])')).toHaveLength(0));
    expect(withoutCodeTools().querySelector('article')?.querySelector(absent)).toBeNull();
    assertInert();
    expect(ran).not.toHaveBeenCalled();
  });

  // An HTML parser that meets <frameset> before any text drops the <body>, and everything drawn with it.
  it.each([
    ['after a comment', '<!-- top -->\n<frameset>\n\n# Title\n\nText after.\n'],
    ['with a handler', '<frameset onload=window.ran()>\n\n# Title\n\nText after.\n'],
    ['after an element with no text', '<div></div>\n<frameset><frame src="https://example.com">\n\n# Title\n\nText after.\n'],
  ])('draws a file whose HTML opens with a <frameset> %s, the frameset dropped', (_name, text) => {
    const ran = vi.fn();
    (window as unknown as { ran: () => void }).ran = ran;
    draw(text);
    expect(screen.getByRole('heading', { level: 1, name: 'Title' })).toBeInTheDocument();
    expect(doc().textContent?.trim()).toMatch(/^Title\s+Text after\.$/);
    expect(doc().querySelector('frameset, frame')).toBeNull();
    assertInert();
    expect(ran).not.toHaveBeenCalled();
  });
});

/** The page's prefers-color-scheme, which follows the app's theme (frame/themePref.ts), as a test sets it. */
function theme(dark: boolean): { set(dark: boolean): void } {
  const scheme = Object.assign(new EventTarget(), { matches: dark, media: '(prefers-color-scheme: dark)' });
  vi.spyOn(window, 'matchMedia').mockImplementation((media: string) => (media === '(prefers-color-scheme: dark)'
    ? scheme as unknown as MediaQueryList
    : Object.assign(new EventTarget(), { matches: true, media }) as unknown as MediaQueryList));
  return { set: (next) => { scheme.matches = next; scheme.dispatchEvent(new Event('change')); } };
}

const PNG: FileBytes = { kind: 'bytes', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), contentType: 'image/png', size: 4 };
const files = (...paths: string[]) => vi.fn(async (path: string): Promise<FileBytes> => (paths.includes(path) ? PNG : missing()));
const read = (props: ViewerProps): string[] => (props.readBytes as ReturnType<typeof vi.fn>).mock.calls.map(([path]) => path as string);

const PICTURE = [
  '<p align="center">',
  '  <picture>',
  '    <source media="(prefers-color-scheme: dark)" srcset="img/logo-dark.png">',
  '    <img src="img/logo-light.png" width="380" alt="Logo">',
  '  </picture>',
  '</p>',
].join('\n');

describe('pictures', () => {
  it('draws a <picture> with its light source in the light theme, and its dark one once the theme turns dark', async () => {
    const scheme = theme(false);
    const props = draw(PICTURE, { readBytes: files('docs/img/logo-light.png', 'docs/img/logo-dark.png') });
    const light = await screen.findByRole('img', { name: 'Logo' });
    expect(light).toHaveAttribute('src', 'blob:app://renderer/1');
    expect(light).toHaveAttribute('width', '380');
    expect(light.closest('p')).toHaveAttribute('align', 'center');
    expect(read(props)).toEqual(['docs/img/logo-light.png']);

    act(() => scheme.set(true));
    await waitFor(() => expect(screen.getByRole('img', { name: 'Logo' })).toHaveAttribute('src', 'blob:app://renderer/2'));
    expect(read(props)).toEqual(['docs/img/logo-light.png', 'docs/img/logo-dark.png']);
    // Back to light: the light picture's URL is still alive, so nothing is read again.
    act(() => scheme.set(false));
    await waitFor(() => expect(screen.getByRole('img', { name: 'Logo' })).toHaveAttribute('src', 'blob:app://renderer/1'));
    expect(read(props)).toHaveLength(2);
  });

  it('starts on the dark source in the dark theme', async () => {
    theme(true);
    const props = draw(PICTURE, { readBytes: files('docs/img/logo-dark.png') });
    await screen.findByRole('img', { name: 'Logo' });
    expect(read(props)).toEqual(['docs/img/logo-dark.png']);
  });

  it('shows the <img> for a media query other than the colour scheme', async () => {
    theme(true);
    const props = draw('<picture><source media="(min-width: 600px)" srcset="wide.png"><img src="narrow.png" alt="Pic"></picture>', { readBytes: files('docs/narrow.png') });
    await screen.findByRole('img', { name: 'Pic' });
    expect(read(props)).toEqual(['docs/narrow.png']);
  });

  it('picks one candidate of a srcset', async () => {
    const props = draw('<img srcset="small.png 1x, big.png 2x" src="small.png" alt="A"> <img srcset="w1.png 400w, w2.png 900w" alt="B">', { readBytes: files('docs/small.png', 'docs/w2.png') });
    await screen.findByRole('img', { name: 'A' });
    await screen.findByRole('img', { name: 'B' });
    expect(read(props).sort()).toEqual(['docs/small.png', 'docs/w2.png']);
  });

  it('keeps the commas of a URL in a srcset, as capsule-render and Cloudinary write them', async () => {
    theme(true);
    draw('<picture><source media="(prefers-color-scheme: dark)" srcset="https://capsule-render.vercel.app/api?type=waving&customColorList=0,2,30&fontColor=fff"><img src="https://capsule-render.vercel.app/api?type=waving" alt="Banner"></picture>');
    await waitFor(() => expect(doc().querySelector('[data-md-remote]')).toHaveAttribute('data-md-remote', 'https://capsule-render.vercel.app/api?type=waving&customColorList=0,2,30&fontColor=fff'));
    expect(pickCandidate('https://x.io/w_300,h_200/a.png 1x, https://x.io/w_600,h_400/a.png 2x', 2)).toBe('https://x.io/w_600,h_400/a.png');
    expect(pickCandidate('a.png, b.png 2x', 2)).toBe('b.png');
    expect(pickCandidate('a.png 1x,b.png 2x', 2)).toBe('b.png');
    expect(pickCandidate(' , ')).toBeUndefined();
    // No stopwatch: in one pass this takes a moment, and a strip that rescans the run from each comma takes minutes.
    const long = `a${','.repeat(1_000_000)}b`;
    expect(pickCandidate(long)).toBe(long);
  });

  it('draws an image from raw HTML and from Markdown the same way, sized as the file says', async () => {
    const props = draw('![Md](a.png) <img src="a.png" alt="Html" width="20" height="10" align="right" title="T">', { readBytes: files('docs/a.png') });
    const html = await screen.findByRole('img', { name: 'Html' });
    expect(await screen.findByRole('img', { name: 'Md' })).toHaveAttribute('src', html.getAttribute('src'));
    expect(html).toHaveAttribute('width', '20');
    expect(html).toHaveAttribute('height', '10');
    expect(html).toHaveAttribute('align', 'right');
    expect(html).toHaveAttribute('title', 'T');
    expect(read(props)).toEqual(['docs/a.png']);
  });

  it('types an animated GIF and WebP as themselves, so they animate', async () => {
    const types: string[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => { types.push(blob.type); return `blob:app://renderer/${types.length}`; });
    const octet = (path: string): Promise<FileBytes> => (path.endsWith('.gif') || path.endsWith('.webp')
      ? Promise.resolve({ ...PNG, contentType: 'application/octet-stream' })
      : missing());
    draw('<img src="run.gif" alt="G"> <img src="hero.webp" alt="W">', { readBytes: vi.fn(octet) });
    await screen.findByRole('img', { name: 'G' });
    await screen.findByRole('img', { name: 'W' });
    expect(types.sort()).toEqual(['image/gif', 'image/webp']);
  });
});

describe('remote images', () => {
  const REMOTE = [
    '<p align="center">',
    '  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache-blue.svg" alt="License: Apache 2.0"></a>',
    '  <a href="https://www.npmjs.com/package/x"><img src="https://img.shields.io/npm/v/x" alt="npm"></a>',
    '</p>',
    '',
    '<picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.png"><img src="https://example.com/light.png" alt="Remote picture"></picture>',
    '',
    '<img srcset="https://example.com/a.png 1x, https://example.com/b.png 2x" alt="Remote set">',
    '',
    '![Md remote](http://example.com/m.png)',
  ].join('\n');

  it('requests nothing for any remote URL, through any tag or attribute, and keeps each one\'s alt text and URL', async () => {
    theme(false);
    const props = draw(REMOTE);
    const slots = [...doc().querySelectorAll<HTMLElement>('.md-image')];
    expect(slots.map((slot) => slot.dataset.mdState)).toEqual(['remote', 'remote', 'remote', 'remote', 'remote']);
    expect(slots.map((slot) => slot.dataset.mdRemote)).toEqual([
      'https://img.shields.io/badge/License-Apache-blue.svg',
      'https://img.shields.io/npm/v/x',
      'https://example.com/light.png',
      'https://example.com/a.png',
      'http://example.com/m.png',
    ]);
    expect(slots.map((slot) => slot.querySelector('.md-image-alt')?.textContent)).toEqual(['License: Apache 2.0', 'npm', 'Remote picture', 'Remote set', 'Md remote']);
    expect(props.readBytes).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(doc().querySelector('img, source, picture, [src], [srcset]')).toBeNull();
  });

  it('keeps a badge inside its link clickable', () => {
    const props = draw(REMOTE);
    fireEvent.click(doc().querySelector('.md-image') as HTMLElement);
    expect(props.openFile).toHaveBeenCalledWith('docs/LICENSE');
  });
});

describe('GitHub-flavoured Markdown', () => {
  it('strikes through, autolinks a bare http(s) URL and nothing that only looks like a domain', () => {
    draw('~~gone~~ see https://example.com/a?b=1. and http://example.org, not README.md or user@example.com\n');
    expect(doc().querySelector('s, del')?.textContent).toBe('gone');
    const links = within(doc()).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['https://example.com/a?b=1', 'http://example.org']);
    expect(links.map((link) => link.dataset.mdLink)).toEqual(['external', 'external']);
  });

  it('autolinks a www. address as GitHub does, over https as main opens only that, and still no bare domain', () => {
    draw('Visit www.example.com/docs today, or WWW.Example.org. Not README.md, example.com or foo.www.example.net.\n');
    const links = within(doc()).getAllByRole('link');
    expect(links.map((link) => [link.textContent, link.getAttribute('href'), link.dataset.mdLink])).toEqual([
      ['www.example.com/docs', 'https://www.example.com/docs', 'external'],
      ['WWW.Example.org', 'https://WWW.Example.org', 'external'],
    ]);
    fireEvent.click(links[0] as Element);
    expect(window.ordewell.shell.openExternal).toHaveBeenCalledWith('https://www.example.com/docs');
  });

  it('aligns table columns with the align attribute, not a style', () => {
    draw('| L | C | R | N |\n|:--|:-:|--:|---|\n| 1 | 2 | 3 | 4 |\n');
    const heads = within(doc()).getAllByRole('columnheader');
    expect(heads.map((head) => head.getAttribute('align'))).toEqual(['left', 'center', 'right', null]);
    expect(within(doc()).getAllByRole('cell').map((cell) => cell.getAttribute('align'))).toEqual(['left', 'center', 'right', null]);
    expect(doc().querySelector('[style]')).toBeNull();
  });

  it('numbers footnotes, and their links go to the note and back', () => {
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this.textContent ?? ''); });
    draw('Claim[^src] and another[^2].\n\n[^src]: The source.\n[^2]: Second.\n');
    const refs = [...doc().querySelectorAll('sup a')];
    expect(refs.map((ref) => ref.textContent)).toEqual(['1', '2']);
    expect(refs.map((ref) => ref.getAttribute('href'))).toEqual(['#user-content-fn-1', '#user-content-fn-2']);
    const notes = doc().querySelector('.md-footnotes') as HTMLElement;
    expect([...notes.querySelectorAll('li')].map((li) => li.textContent?.replace(/\s*↩︎/, '').trim())).toEqual(['The source.', 'Second.']);
    fireEvent.click(refs[0] as Element);
    expect(scrolled.at(-1)).toContain('The source.');
    fireEvent.click(notes.querySelector('a') as Element);
    expect(scrolled.at(-1)).toBe('1');
  });

  it('draws GitHub\'s five alerts with their titles, the marker gone', () => {
    draw(['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'].map((kind) => `> [!${kind}]\n> About ${kind.toLowerCase()}.\n`).join('\n'));
    const alerts = [...doc().querySelectorAll<HTMLElement>('blockquote.md-alert')];
    expect(alerts.map((alert) => alert.dataset.mdAlert)).toEqual(['note', 'tip', 'important', 'warning', 'caution']);
    expect(alerts.map((alert) => alert.querySelector('.md-alert-title')?.textContent)).toEqual(['Note', 'Tip', 'Important', 'Warning', 'Caution']);
    expect(alerts[0]?.textContent?.trim()).toMatch(/^Note\s+About note\.$/);
    expect(doc().textContent).not.toContain('[!');
  });

  it('leaves a quote that only starts like an alert a quote', () => {
    draw('> [!NOTE] inline text\n\n> [!UNKNOWN]\n> x\n');
    expect(doc().querySelector('.md-alert')).toBeNull();
    expect(doc().textContent).toContain('[!NOTE] inline text');
  });

  it('nests lists, starts a numbered one where the file says, and breaks lines as the file asks', () => {
    draw('3. three\n4. four\n   - nested\n     1. deep\n\nhard  \nbreak and back\\\nslash\nsoft\n');
    const ordered = doc().querySelector('ol');
    expect(ordered).toHaveAttribute('start', '3');
    expect(ordered?.querySelector('li ul li ol li')?.textContent).toBe('deep');
    expect(doc().querySelectorAll('p br')).toHaveLength(2);
    expect(doc().querySelector('p:last-child')?.textContent).toBe('hard\nbreak and back\nslash\nsoft');
  });

  it('draws <details> closed, with its summary', () => {
    draw('<details>\n<summary>Click</summary>\n\nInside.\n\n</details>\n');
    const details = doc().querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.firstElementChild?.tagName).toBe('SUMMARY');
    expect(details.textContent).toContain('Inside.');
  });

  it('hides YAML front matter, as VS Code does', () => {
    draw('---\ntitle: Hidden\ntags: [a, b]\n---\n# Shown\n');
    expect(doc().textContent).not.toContain('Hidden');
    expect(screen.getByRole('heading', { level: 1, name: 'Shown' })).toBeInTheDocument();
  });

  it('shows no HTML comment', () => {
    draw('Before <!-- inline --> after\n\n<!--\nblock\n-->\n');
    expect(doc().textContent).not.toMatch(/inline|block|<!--/);
  });
});

describe('heading anchors', () => {
  it('slugs as GitHub does: lower case, punctuation gone, spaces as hyphens, other scripts kept, duplicates numbered', () => {
    draw([
      '# What happens on your first run',
      '## C++ & Rust: a tour!',
      '## 터미널 앱 설치',
      '## 初回実行で起きること',
      '## 安装终端应用',
      '## 🚀 Launch',
      '## snake_case and `code`',
      '## Foo', '## Foo', '## Foo-1',
      '<h2 align="center">Raw <em>HTML</em> heading</h2>',
    ].join('\n\n'));
    expect([...doc().querySelectorAll<HTMLElement>('h1, h2')].map((heading) => heading.dataset.mdAnchor)).toEqual([
      'what-happens-on-your-first-run',
      'c--rust-a-tour',
      '터미널-앱-설치',
      '初回実行で起きること',
      '安装终端应用',
      '-launch',
      'snake_case-and-code',
      'foo', 'foo-1', 'foo-1-1',
      'raw-html-heading',
    ]);
  });

  it('scrolls to an element by the id or name the file gave it, as GitHub does, keeping neither attribute', () => {
    const scrolled: Element[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this); });
    draw([
      '<a id="readme-top"></a>',
      '# Title',
      '<a name="install"></a>',
      '## Installation steps',
      '<div id="faq">FAQ</div>',
      '<p id="both" name="other">Both</p>',
      '[back to top](#readme-top) [install](#install) [faq](#user-content-faq) [both](#both)',
    ].join('\n\n'));
    for (const name of ['back to top', 'install', 'faq', 'both']) fireEvent.click(within(doc()).getByRole('link', { name }));
    const [top, install, faq, both] = scrolled;
    expect(top?.tagName).toBe('A');
    expect(top?.parentElement?.nextElementSibling?.textContent).toBe('Title');
    expect(install?.tagName).toBe('A');
    expect(install?.parentElement?.nextElementSibling?.textContent).toBe('Installation steps');
    expect(faq?.textContent).toBe('FAQ');
    expect(both?.textContent).toBe('Both');
    expect(scrolled).toHaveLength(4);
    expect(doc().querySelector('article [id], article [name]')).toBeNull();
  });
});

describe('links between documents', () => {
  it('opens a Markdown file in its preview at the heading its link names, and any other file as before', () => {
    const openPreview = vi.fn();
    const props = draw('[Setup](setup.md#part-two) [Top](../README.md) [Code](src/a.ts) <a href="other.markdown#x">Raw</a>', { openPreview });
    for (const name of ['Setup', 'Top', 'Code', 'Raw']) fireEvent.click(within(doc()).getByRole('link', { name }));
    expect(openPreview.mock.calls).toEqual([['docs/setup.md', 'part-two'], ['README.md', ''], ['docs/other.markdown', 'x']]);
    expect(props.openFile).toHaveBeenCalledTimes(1);
    expect(props.openFile).toHaveBeenCalledWith('docs/src/a.ts');
  });

  it('opens a folder\'s README for a link to the folder, as GitHub shows a folder', () => {
    const openPreview = vi.fn();
    draw('[ADRs](adr/) and [up](../docs/)', { openPreview });
    fireEvent.click(within(doc()).getByRole('link', { name: 'ADRs' }));
    fireEvent.click(within(doc()).getByRole('link', { name: 'up' }));
    expect(openPreview.mock.calls).toEqual([['docs/adr/README.md', ''], ['docs/README.md', '']]);
  });

  it('scrolls to the heading another document\'s link asked for', () => {
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this.textContent ?? ''); });
    draw('# Top\n\n## Part two\n', { anchor: { fragment: 'part-two' } });
    expect(scrolled).toEqual(['Part two']);
  });
});
