import { render, screen, waitFor } from '@testing-library/react';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileBytes } from '../../../../files/api';
import { fragmentOf, renderMarkdown, resolveInRepo } from '../markdown/render';
import MarkdownViewer from '../viewers/markdown';

/**
 * The repository's own READMEs, as the owner previews them: every tag drawn
 * as an element, every picture of the repository found, each <picture> in
 * the theme's own variant, the features table a table, and every anchor a
 * link names a heading of the file it names.
 */

vi.mock('../../../../monaco', () => ({ loadMonaco: () => new Promise(() => undefined) }));

// The page's URL is jsdom's here, so the path is worked out from the string.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../../..');
const READMES = ['README.md', 'README.zh-CN.md', 'README.ja.md', 'README.ko.md', 'README.id.md', 'README.bn.md', 'README.hi.md'];

const text = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/** The daemon's bytes read, from the repository on disk. */
const fromDisk = vi.fn(async (path: string): Promise<FileBytes> => {
  if (!existsSync(join(ROOT, path))) throw new Error('That file does not exist.');
  const data = new Uint8Array(readFileSync(join(ROOT, path)));
  return { kind: 'bytes', data, contentType: 'application/octet-stream', size: data.length };
});

function theme(dark: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation((media: string) => Object.assign(new EventTarget(), {
    matches: media === '(prefers-color-scheme: dark)' ? dark : false, media,
  }) as unknown as MediaQueryList);
}

beforeEach(() => {
  fromDisk.mockClear();
  let made = 0;
  URL.createObjectURL = vi.fn(() => `blob:app://renderer/${++made}`);
  URL.revokeObjectURL = vi.fn();
  Object.defineProperty(window, 'ordewell', { configurable: true, value: { shell: { openExternal: vi.fn(async () => ({ ok: true })) } } });
});
afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

const doc = (): HTMLElement => screen.getByRole('document', { name: 'Markdown preview' });

async function preview(path: string): Promise<HTMLElement[]> {
  render(<MarkdownViewer path={path} file={{ kind: 'text', text: text(path) }} readBytes={fromDisk} onError={vi.fn()} fallback={null} openFile={vi.fn()} />);
  await waitFor(() => expect(doc().querySelectorAll('.md-image:not([data-md-state])')).toHaveLength(0));
  return [...doc().querySelectorAll<HTMLElement>('.md-image')];
}

/** The text a reader sees: everything but code, where a tag may be the point. */
function visibleText(): string {
  const copy = doc().cloneNode(true) as HTMLElement;
  for (const code of copy.querySelectorAll('pre, code')) code.remove();
  return copy.textContent ?? '';
}

/** The anchors of a file's headings, as its preview gives them. */
function anchorsOf(path: string): Set<string> {
  const holder = document.createElement('div');
  holder.innerHTML = renderMarkdown(text(path));
  return new Set([...holder.querySelectorAll<HTMLElement>('[data-md-anchor]')].map((heading) => heading.dataset.mdAnchor ?? ''));
}

describe.each(READMES)('%s', (path) => {
  it('draws its HTML as elements, never as text', async () => {
    theme(false);
    await preview(path);
    expect(visibleText()).not.toMatch(/<(p|img|picture|table|source|sub|br)\b|<a |<\/a>/);
    expect(doc().querySelector('p[align="center"]')).not.toBeNull();
  });

  it('finds every picture of the repository it names, and leaves only remote badges unloaded', async () => {
    theme(false);
    const slots = await preview(path);
    const local = slots.filter((slot) => slot.dataset.mdState !== 'remote');
    expect(local.length).toBeGreaterThanOrEqual(3);
    expect(local.map((slot) => slot.dataset.mdState)).toEqual(local.map(() => 'loaded'));
    for (const [read] of fromDisk.mock.calls) expect(existsSync(join(ROOT, read))).toBe(true);
    for (const slot of slots.filter((each) => each.dataset.mdState === 'remote')) expect(slot.dataset.mdRemote).toMatch(/^https:\/\//);
  });

  it.each([[true, 'dark'], [false, 'light']])('shows each <picture> in its %s variant in the %s theme', async (dark) => {
    theme(dark);
    const slots = await preview(path);
    const pictures = slots.filter((slot) => slot.dataset.mdSources);
    expect(pictures.length).toBeGreaterThanOrEqual(2);
    for (const picture of pictures) {
      const sources = JSON.parse(picture.dataset.mdSources ?? '[]') as Array<{ media: string; srcset: string }>;
      const own = sources.find((source) => source.media.includes(dark ? 'dark' : 'light'))?.srcset ?? picture.dataset.mdSrc;
      expect(picture.dataset.mdChosen).toBe(own);
      expect(own).toMatch(dark ? /-dark\./ : /-light\./);
      expect(picture.dataset.mdState).toBe('loaded');
      expect(fromDisk).toHaveBeenCalledWith(resolveInRepo(path, own ?? ''));
    }
  });

  it('draws the features table as a table of rows and cells', async () => {
    theme(false);
    await preview(path);
    const features = [...doc().querySelectorAll('table')].find((table) => table.querySelector('td b'));
    expect(features?.querySelectorAll('tr')).toHaveLength(7);
    expect(features?.querySelectorAll('td')).toHaveLength(14);
  });

  it('has a heading for every anchor its links name, here and in the Markdown files they open', async () => {
    theme(false);
    await preview(path);
    const own = anchorsOf(path);
    const links = [...doc().querySelectorAll<HTMLAnchorElement>('a[data-md-link="anchor"], a[data-md-link="file"]')]
      .map((link) => link.getAttribute('href') ?? '')
      .filter((href) => fragmentOf(href) !== '');
    expect(links.length).toBeGreaterThan(0);
    for (const href of links) {
      const target = href.startsWith('#') ? path : resolveInRepo(path, href) ?? '';
      const anchors = target === path ? own : anchorsOf(target);
      expect(anchors, `${href} in ${path}`).toContain(fragmentOf(href));
    }
  });
});
