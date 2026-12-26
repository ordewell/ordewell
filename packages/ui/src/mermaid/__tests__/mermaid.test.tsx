import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { renderMermaid, sanitizeMermaidSvg } from '../index';

describe('renderMermaid', () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  beforeAll(() => {
    // jsdom logs an error when Mermaid probes canvas 2D text measurement before falling back to metric tables.
    HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof originalGetContext;
  });
  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  it('renders valid Mermaid flowchart syntax into a sanitized SVG string', async () => {
    const svg = await renderMermaid('flowchart LR\n  A[Start] --> B[End]', { dark: false });

    expect(svg).toMatch(/^<svg\b/);
    expect(svg).toContain('</svg>');
    expect(svg).toContain('Start');
    expect(svg).toContain('End');
  });

  it('rejects a compact flowchart that expands past the edge budget', async () => {
    const names = (prefix: string) => Array.from({ length: 23 }, (_, i) => prefix + i).join(' & ');
    await expect(renderMermaid(`flowchart TD\n${names('a')} --> ${names('b')}`, { dark: false })).rejects.toThrow();
  });

  it('switches themes cleanly even when light and dark renders run concurrently', async () => {
    const source = 'flowchart TD\n  A[Alpha] --> B[Beta]';
    const [light, dark] = await Promise.all([
      renderMermaid(source, { dark: false }),
      renderMermaid(source, { dark: true }),
    ]);

    expect(light).toMatch(/^<svg\b/);
    expect(dark).toMatch(/^<svg\b/);
    expect(light).not.toBe(dark);
    // Distinct per-render IDs so two diagrams never collide in the same document.
    const lightId = /\bid="([^"]+)"/.exec(light)?.[1];
    const darkId = /\bid="([^"]+)"/.exec(dark)?.[1];
    expect(lightId).toBeTruthy();
    expect(darkId).toBeTruthy();
    expect(lightId).not.toBe(darkId);
  });

  it('rejects on invalid Mermaid syntax and leaves no stray error elements in document.body', async () => {
    const beforeCount = document.body.children.length;

    await expect(renderMermaid('flowchart LR\n  A --> --> --> {{{', { dark: false })).rejects.toThrow();

    expect(document.body.children.length).toBe(beforeCount);
    expect(document.body.querySelector('[aria-roledescription="error"]')).toBeNull();
  });
});

describe('sanitizeMermaidSvg', () => {
  it('strips scripts, event handlers, unsafe URLs (including custom XML prefixes), and external CSS references while keeping internal fragments', () => {
    const dirty = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:x="http://www.w3.org/1999/xlink" onload="alert(1)">',
      '<style>@im/*x*/port url("https://evil.test/x.css"); .a { fill: url(#grad1); background: url(https://evil.test/bg.png); }</style>',
      '<script>alert(2)</script>',
      '<defs><linearGradient id="grad1"></linearGradient><marker id="arrow"></marker></defs>',
      '<path d="M0 0 L10 10" marker-end="url(#arrow)" onclick="alert(3)" style="filter: url(https://evil.test/f.svg#x); stroke: red" />',
      '<use xlink:href="#arrow" />',
      '<a href="javascript:alert(4)" x:href="javascript:alert(5)"><text>Link</text></a>',
      '<a xlink:href="https://evil.test/steal"><text>External</text></a>',
      '<a href="#settings"><text>Internal</text></a>',
      '<image href="https://evil.test/pixel.png" width="10" height="10" />',
      '<foreignObject><div><img src="https://evil.test/i.png" onerror="alert(6)" /><iframe src="https://evil.test/"></iframe></div></foreignObject>',
      '<set attributeName="href" to="javascript:alert(7)" />',
      '</svg>',
    ].join('');

    const clean = sanitizeMermaidSvg(dirty);

    expect(clean).toMatch(/^<svg\b/);
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('onload');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('javascript:');
    expect(clean).not.toContain('evil.test');
    expect(clean).not.toContain('@import');
    expect(clean).not.toContain('<image');
    expect(clean).not.toContain('<img');
    expect(clean).not.toContain('<iframe');
    expect(clean).not.toContain('<set');
    // Internal SVG references stay intact.
    expect(clean).toContain('url(#arrow)');
    expect(clean).not.toContain('<style');
    expect(clean).toContain('href="#arrow"');
    // A diagram is only looked at: a link in it must not change the page's own address.
    expect(clean).not.toContain('#settings');
    expect(clean).toContain('stroke: red');
  });

  it('returns an empty string for non-SVG input', () => {
    expect(sanitizeMermaidSvg('<div>not an svg</div>')).toBe('');
    expect(sanitizeMermaidSvg('')).toBe('');
  });
});
