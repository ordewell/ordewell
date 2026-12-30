import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileBytes } from '../../../../files/api';
import type { ViewerProps } from '../types';
import MarkdownViewer from '../viewers/markdown';

/**
 * The Markdown viewer through its props (preview/types.ts): what a document
 * draws, where its links go, how its images load, and that nothing in it runs.
 * The tab around it (the toggle, Mod+Shift+V, unsaved edits) is tested in
 * markdownTab.test.tsx.
 */

const colorize = vi.fn(async (text: string, language: string) => `<span class="mtk5" data-colorized="${language}">${text.replace(/</g, '&lt;')}</span>`);
vi.mock('../../../../monaco', () => ({
  loadMonaco: async () => ({
    editor: { colorize },
    languages: { getLanguages: () => [{ id: 'typescript', aliases: ['TypeScript', 'ts'], extensions: ['.ts'] }, { id: 'shell', aliases: ['Shell', 'sh'], extensions: ['.sh'] }] },
  }),
}));

const openExternal = vi.fn(async (): Promise<{ ok: boolean; message?: string }> => ({ ok: true }));
let blobs: string[] = [];
let revoked: string[] = [];

beforeEach(() => {
  colorize.mockClear();
  openExternal.mockClear();
  blobs = [];
  revoked = [];
  Object.defineProperty(window, 'ordewell', { configurable: true, value: { shell: { openExternal } } });
  URL.createObjectURL = vi.fn(() => { const url = `blob:app://renderer/${blobs.length + 1}`; blobs.push(url); return url; });
  URL.revokeObjectURL = vi.fn((url: string) => { revoked.push(url); });
});
afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

const PNG: FileBytes = { kind: 'bytes', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), contentType: 'image/png', size: 4 };
const missing = (): Promise<FileBytes> => Promise.reject(new Error('That file does not exist.'));

interface Drawn { container: HTMLElement; props: ViewerProps; rerender(text: string): void; unmount(): void }

function draw(text: string, overrides: Partial<ViewerProps> = {}): Drawn {
  const props: ViewerProps = {
    path: 'docs/guide.md',
    file: { kind: 'text', text },
    readBytes: vi.fn(missing),
    onError: vi.fn(),
    fallback: null,
    openFile: vi.fn(),
    ...overrides,
  };
  const view = render(<MarkdownViewer {...props} />);
  return {
    container: view.container,
    props,
    rerender: (next) => view.rerender(<MarkdownViewer {...props} file={{ kind: 'text', text: next }} />),
    unmount: view.unmount,
  };
}

const doc = (): HTMLElement => screen.getByRole('document', { name: 'Markdown preview' });

describe('the document', () => {
  it('draws headings, emphasis, lists, quotes, rules and inline code', () => {
    draw('# Title\n\n## Part\n\nSome **bold**, _soft_ and `code`.\n\n- one\n- two\n\n1. first\n\n> quoted\n\n---\n');
    expect(screen.getByRole('heading', { level: 1, name: 'Title' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Part' })).toBeInTheDocument();
    expect(doc().querySelector('strong')?.textContent).toBe('bold');
    expect(doc().querySelector('em')?.textContent).toBe('soft');
    expect(doc().querySelector('p code')?.textContent).toBe('code');
    expect(within(doc()).getAllByRole('list')).toHaveLength(2);
    expect(doc().querySelector('ol li')?.textContent).toBe('first');
    expect(doc().querySelector('blockquote')?.textContent?.trim()).toBe('quoted');
    expect(doc().querySelector('hr')).not.toBeNull();
  });
});

describe('tables, task lists and code', () => {
  it('draws a table with its header and cells, and a task list as disabled checkboxes', () => {
    draw('| Kind | Count |\n| --- | ---: |\n| Tasks | 3 |\n\n- [x] done\n- [ ] open\n');
    const table = within(doc()).getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Kind', 'Count']);
    expect(within(table).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Tasks', '3']);
    // As GitHub draws a task list: a box for each, ticked or not, and nothing to tick.
    const boxes = within(doc()).getAllByRole('checkbox');
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, false]);
    for (const box of boxes) expect(box).toBeDisabled();
    expect([...doc().querySelectorAll('li')].map((li) => li.textContent)).toEqual(['done', 'open']);
  });

  it('colours a fenced block in Monaco\'s colours by its language, and leaves an unknown one plain', async () => {
    draw('```ts\nconst a = 1;\n```\n\n```klingon\nqapla\n```\n\n    indented\n');
    await waitFor(() => expect(doc().querySelector('[data-colorized="typescript"]')?.textContent).toBe('const a = 1;'));
    expect(colorize).toHaveBeenCalledTimes(1);
    expect(colorize).toHaveBeenCalledWith('const a = 1;', 'typescript', { tabSize: 4 });
    const blocks = [...doc().querySelectorAll('pre code')];
    expect(blocks.map((block) => block.textContent)).toEqual(['const a = 1;', 'qapla\n', 'indented\n']);
  });

  it('colours its code again in the other theme\'s colours when the colour scheme changes', async () => {
    const scheme = Object.assign(new EventTarget(), { matches: false, media: '(prefers-color-scheme: dark)' });
    vi.spyOn(window, 'matchMedia').mockReturnValue(scheme as unknown as MediaQueryList);
    draw('```ts\nconst a = 1;\n```\n');
    await waitFor(() => expect(colorize).toHaveBeenCalledTimes(1));
    // Monaco's own listener has set the dark theme by now (monaco/index.ts); the classes it wrote index the old colours.
    act(() => { scheme.matches = true; scheme.dispatchEvent(new Event('change')); });
    await waitFor(() => expect(colorize).toHaveBeenCalledTimes(2));
    expect(colorize).toHaveBeenLastCalledWith('const a = 1;', 'typescript', { tabSize: 4 });
  });

  it('gives each code block its copy and wrap tools, and copies a coloured one\'s source', async () => {
    let copied = '';
    // copyText copies the field it focused (ui shared/copyText.ts).
    const exec = vi.fn(() => { copied = (document.activeElement as HTMLTextAreaElement).value; return true; });
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    try {
      draw('```ts\nconst a = 1;\n```\n\n    indented\n');
      await waitFor(() => expect(doc().querySelector('[data-colorized="typescript"]')).not.toBeNull());
      expect(doc().querySelectorAll('.code-block > pre')).toHaveLength(2);
      expect(doc().querySelectorAll('.code-block .code-wrap input[type="checkbox"]')).toHaveLength(2);

      fireEvent.click(doc().querySelector('.code-copy')!);
      expect(copied).toBe('const a = 1;');
    } finally {
      // jsdom has no execCommand of its own.
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('leaves no no-break space in a coloured block, so a wrapped line breaks between words', async () => {
    colorize.mockResolvedValueOnce('<span>const&#160;a\u00a0=</span>');
    draw('```ts\nconst a =\n```\n');

    await waitFor(() => expect(doc().querySelector('[data-colorized]') ?? doc().querySelector('.md-colorized')).not.toBeNull());

    expect(doc().querySelector('.md-colorized')!.textContent).toBe('const a =');
  });

  it('watches the drawn blocks\' widths, and follows no link a copy button sits in', () => {
    const observed: Element[] = [];
    vi.stubGlobal('ResizeObserver', class {
      observe(target: Element): void { observed.push(target); }
      disconnect(): void {}
    });
    Object.defineProperty(document, 'execCommand', { value: () => true, configurable: true });
    try {
      draw('<a href="https://example.com/">\n<pre><code>x</code></pre>\n</a>\n');
      expect(observed).toContain(doc().querySelector('.code-block > pre'));

      expect(fireEvent.click(doc().querySelector('.code-copy')!)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('says an empty file is empty, not an error', () => {
    const { props } = draw('\n  \n');
    expect(doc().textContent).toBe('This file is empty.');
    expect(props.onError).not.toHaveBeenCalled();
  });
});

describe('links', () => {
  const link = (name: string): HTMLElement => within(doc()).getByRole('link', { name });

  it('opens an http(s) link in the browser, never in the window', () => {
    draw('[Site](https://example.com/a?b=1) and [plain](http://example.org)');
    expect(fireEvent.click(link('Site'))).toBe(false);
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a?b=1');
    fireEvent.click(link('plain'));
    expect(openExternal).toHaveBeenLastCalledWith('http://example.org');
  });

  it('says why a link did not open, in main\'s words, so the click is not silently dead', async () => {
    openExternal.mockResolvedValueOnce({ ok: false, message: 'Only web pages open from here.' });
    draw('See [the site](http://example.com).\n');
    fireEvent.click(link('the site'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only web pages open from here.');
    // A link that opens clears it.
    fireEvent.click(link('the site'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('opens a relative link as a file of the same repository, resolved from the document\'s folder', () => {
    const { props } = draw('[Setup](setup.md) [Up](../README.md#install) [Root](/src/a%20b.ts) [Out](../../x.md)');
    expect(fireEvent.click(link('Setup'))).toBe(false);
    expect(props.openFile).toHaveBeenLastCalledWith('docs/setup.md');
    fireEvent.click(link('Up'));
    expect(props.openFile).toHaveBeenLastCalledWith('README.md');
    fireEvent.click(link('Root'));
    expect(props.openFile).toHaveBeenLastCalledWith('src/a b.ts');
    // Above the repository's root: nowhere to go.
    fireEvent.click(link('Out'));
    expect(props.openFile).toHaveBeenCalledTimes(3);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('scrolls to a heading for an #anchor, and for a link to the document itself', () => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this.textContent ?? ''); });
    const { props } = draw('[Go](#set-up-the-app) [Again](guide.md#second) [Case](#Second)\n\n## Set up the app!\n\n## Second\n\n## Second\n');
    fireEvent.click(link('Go'));
    expect(scrolled).toEqual(['Set up the app!']);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Set up the app!' }));
    fireEvent.click(link('Again'));
    fireEvent.click(link('Case'));
    expect(scrolled).toEqual(['Set up the app!', 'Second', 'Second']);
    expect(doc().querySelectorAll('[data-md-anchor="second-1"]')).toHaveLength(1);
    expect(props.openFile).not.toHaveBeenCalled();
  });

  it('leaves javascript:, file:, data: and other schemes inert', () => {
    const { props } = draw('[js](javascript:alert(1)) [file](file:///etc/passwd) [data](data:text/html,<b>x</b>) [mail](mailto:a@b.c) [far](//evil.example/x)');
    for (const anchor of doc().querySelectorAll('a')) {
      expect(anchor.getAttribute('href') ?? '').not.toMatch(/^(javascript|file|data|mailto):|^\/\//i);
      expect(fireEvent.click(anchor)).toBe(false);
    }
    // Inert links have no href, so they are no link to the keyboard either.
    expect(within(doc()).queryAllByRole('link')).toHaveLength(0);
    expect(openExternal).not.toHaveBeenCalled();
    expect(props.openFile).not.toHaveBeenCalled();
  });

  it('opens nothing on a middle click', () => {
    draw('[Site](https://example.com)');
    expect(fireEvent(link('Site'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('images', () => {
  it('loads a relative image through the daemon as a blob: URL, once however often it is shown', async () => {
    const readBytes = vi.fn(async (path: string): Promise<FileBytes> => (path === 'docs/img/bands.png' ? PNG : missing()));
    draw('![Four bands](img/bands.png "Bands") and again ![Again](./img/bands.png)', { readBytes });
    const image = await screen.findByRole('img', { name: 'Four bands' });
    expect(image).toHaveAttribute('src', 'blob:app://renderer/1');
    expect(image).toHaveAttribute('title', 'Bands');
    expect(await screen.findByRole('img', { name: 'Again' })).toHaveAttribute('src', 'blob:app://renderer/1');
    expect(readBytes.mock.calls.map(([path]) => path).filter((path) => path !== 'docs/guide.md')).toEqual(['docs/img/bands.png']);
  });

  it('never gives an image a src that is not its blob: URL', async () => {
    let release: (read: FileBytes) => void = () => undefined;
    const readBytes = vi.fn((path: string) => (path === 'docs/a.png' ? new Promise<FileBytes>((resolve) => { release = resolve; }) : missing()));
    draw('![A](a.png)', { readBytes });
    // While the bytes are on their way the image is its alt text: no <img>, so nothing asks app://renderer/a.png.
    expect(doc().querySelector('img')).toBeNull();
    expect(doc().textContent).toContain('A');
    await act(async () => { release(PNG); });
    expect(screen.getByRole('img', { name: 'A' }).getAttribute('src')).toMatch(/^blob:/);
  });

  it('draws an SVG only as an <img>, typed as SVG', async () => {
    const blobTypes: string[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => { blobTypes.push(blob.type); return 'blob:app://renderer/svg'; });
    const svg: FileBytes = { kind: 'bytes', data: new TextEncoder().encode('<svg onload="alert(1)"></svg>'), contentType: 'application/octet-stream', size: 29 };
    draw('![Shapes](shapes.svg)', { readBytes: vi.fn(async (path: string) => (path === 'docs/shapes.svg' ? svg : missing())) });
    expect((await screen.findByRole('img', { name: 'Shapes' })).tagName).toBe('IMG');
    expect(blobTypes).toEqual(['image/svg+xml']);
    expect(doc().querySelector('svg')).toBeNull();
  });

  it('does not load a remote image: its alt text stands in, with why', async () => {
    const { props } = draw('![Badge](https://example.com/badge.png)');
    const slot = doc().querySelector<HTMLElement>('.md-image') as HTMLElement;
    expect(slot.dataset.mdState).toBe('remote');
    expect(slot.textContent).toBe('BadgeRemote image not loaded');
    expect(doc().querySelector('img')).toBeNull();
    expect(props.readBytes).not.toHaveBeenCalledWith('https://example.com/badge.png');
  });

  it('shows a missing, refused or too-large image as its alt text', async () => {
    const huge: FileBytes = { kind: 'bytes', data: new Uint8Array(1), contentType: 'image/png', size: 21 * 1024 * 1024 };
    const readBytes = vi.fn(async (path: string): Promise<FileBytes> => {
      if (path === 'docs/huge.png') return huge;
      if (path === 'docs/capped.png') return { kind: 'too-large', size: 60 * 1024 * 1024, limit: 50 * 1024 * 1024 };
      if (path === 'docs/old.png') return { kind: 'unsupported', content: { kind: 'binary', size: 4 } };
      return missing();
    });
    draw('![Gone](gone.png) ![Huge](huge.png) ![Capped](capped.png) ![Old](old.png) ![Out](../../x.png) ![Inline](data:image/png;base64,AAAA)', { readBytes });
    await waitFor(() => expect([...doc().querySelectorAll<HTMLElement>('.md-image')].every((slot) => slot.dataset.mdState === 'missing')).toBe(true));
    expect(doc().querySelector('img')).toBeNull();
    expect([...doc().querySelectorAll('.md-image-alt')].map((alt) => alt.textContent)).toEqual(['Gone', 'Huge', 'Capped', 'Old', 'Out', 'Inline']);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('shows an image that will not decode as its alt text', async () => {
    draw('![Broken](broken.png)', { readBytes: vi.fn(async (path: string) => (path === 'docs/broken.png' ? PNG : missing())) });
    const image = await screen.findByRole('img', { name: 'Broken' });
    fireEvent.error(image);
    expect(doc().querySelector<HTMLElement>('.md-image')?.dataset.mdState).toBe('missing');
    expect(doc().textContent).toContain('Image could not be shown');
  });

  it('revokes its blob: URLs when the document changes and when the tab closes', async () => {
    const readBytes = vi.fn(async (path: string) => (path.endsWith('.png') ? PNG : missing()));
    const drawn = draw('![A](a.png)', { readBytes });
    await screen.findByRole('img', { name: 'A' });
    drawn.rerender('![B](b.png)');
    await screen.findByRole('img', { name: 'B' });
    await waitFor(() => expect(revoked).toEqual(['blob:app://renderer/1']));
    drawn.unmount();
    await waitFor(() => expect(revoked).toEqual(['blob:app://renderer/1', 'blob:app://renderer/2']));
  });
});

describe('nothing in the file runs', () => {
  it('draws raw HTML through the allowlist: scripts, frames, handlers and styles gone, and nothing runs', async () => {
    const ran = vi.fn();
    (window as unknown as { ran: () => void }).ran = ran;
    const { props } = draw([
      '<script>window.ran()</script>',
      '',
      '<img src="x" onerror="window.ran()">',
      '',
      'Inline <b onclick="window.ran()">bold</b> and <iframe src="https://example.com"></iframe>',
      '',
      '<div style="position:fixed">styled</div>',
    ].join('\n'));
    expect(doc().querySelector('b')?.textContent).toBe('bold');
    expect(doc().querySelector('div')?.textContent).toBe('styled');
    expect(doc().querySelector('script, iframe, [onerror], [onclick], [style]')).toBeNull();
    expect(doc().textContent).not.toContain('window.ran()');
    // The image is a slot, never an <img> holding the file's src: x is no file, so its slot says so.
    await waitFor(() => expect(doc().querySelector<HTMLElement>('.md-image')?.dataset.mdState).toBe('missing'));
    expect(props.readBytes).toHaveBeenCalledWith('docs/x');
    expect(doc().querySelector('img')).toBeNull();
    for (const element of doc().querySelectorAll('*')) {
      for (const attribute of element.attributes) expect(attribute.name).not.toMatch(/^on/i);
    }
    expect(ran).not.toHaveBeenCalled();
  });

  it('makes no javascript: link, in any spelling, and runs none on a click', () => {
    const ran = vi.fn();
    (window as unknown as { ran: () => void }).ran = ran;
    draw('[a](javascript:window.ran()) [b](JaVaScRiPt:window.ran()) [c](java%0ascript:window.ran()) [d](&#106;avascript:window.ran()) <javascript:window.ran()>\n\n[e]: javascript:window.ran()\n\n[e]');
    for (const anchor of doc().querySelectorAll('a')) {
      // As a browser would read it: decoded, with the whitespace and control characters it skips taken out.
      const href = decodeURIComponent(anchor.getAttribute('href') ?? '').replace(/[\s\p{Cc}]/gu, '');
      expect(href).not.toMatch(/javascript/i);
      fireEvent.click(anchor);
    }
    expect(ran).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('puts no attribute of the file\'s own on a code block, an image or a link', () => {
    draw('```ts" onmouseover="x\ncode\n```\n\n![a" onerror="x](p.png "t\\" onload=\\"x")\n\n[l](https://e.com "t\\" onclick=\\"x")');
    for (const element of doc().querySelectorAll('*')) {
      for (const attribute of element.attributes) expect(attribute.name).not.toMatch(/^on/i);
    }
  });
});

describe('the file on disk', () => {
  // The daemon's answer to a read naming `unlessHash`: the text stands for its own hash here.
  const disk = (text: () => string) => vi.fn(async (path: string, unlessHash?: string): Promise<FileBytes> => {
    if (path !== 'docs/guide.md') return missing();
    const data = new TextEncoder().encode(text());
    return unlessHash === text()
      ? { kind: 'unchanged', size: data.length }
      : { kind: 'bytes', data, contentType: 'text/markdown', size: data.length, hash: text() };
  });

  it('reads nothing to open, asks by hash on focus, and draws the file again only once it changed', async () => {
    let onDisk = '# One\n';
    const readBytes = disk(() => onDisk);
    draw('# One\n', { readBytes, file: { kind: 'text', text: '# One\n', hash: '# One\n' } });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(readBytes.mock.calls).toEqual([['docs/guide.md', '# One\n']]);
    expect(screen.getByRole('heading', { name: 'One' })).toBeInTheDocument();
    onDisk = '# Two\n';
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByRole('heading', { name: 'Two' })).toBeInTheDocument();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(readBytes.mock.calls.at(-1)).toEqual(['docs/guide.md', '# Two\n']);
  });

  it('keeps an unsaved buffer it was handed, whatever is on disk, and reads nothing for it', async () => {
    const readBytes = disk(() => '# On disk\n');
    draw('# Unsaved\n', { readBytes });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(readBytes).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Unsaved' })).toBeInTheDocument();
  });

  it('keeps what it shows against a daemon too old for bytes', async () => {
    const readBytes = vi.fn(async (): Promise<FileBytes> => ({ kind: 'unsupported', content: { kind: 'text', text: '# Other\n', hash: 'h', size: 8 } }));
    draw('# One\n', { readBytes, file: { kind: 'text', text: '# One\n', hash: 'h1' } });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(readBytes).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'One' })).toBeInTheDocument();
  });
});
