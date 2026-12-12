import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteImageResult } from '../../../../../shared/bridge';
import type { FileBytes } from '../../../../files/api';
import type { ViewerProps } from '../types';

/**
 * A document's remote images (viewers/markdown.tsx): nothing asks for one
 * until the user presses "Load remote images", then main is asked once per
 * distinct https URL (main/remoteImage), and the choice holds for that file
 * until the app quits. Main's bridge is the test's: nothing leaves.
 */

vi.mock('../../../../monaco', () => ({ loadMonaco: () => new Promise(() => undefined) }));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
let remoteImage: ReturnType<typeof vi.fn<(url: string) => Promise<RemoteImageResult>>>;
let blobs: Array<{ url: string; type: string }> = [];
let Viewer: ComponentType<ViewerProps>;

/** A fresh viewer module, and with it a fresh memory of the choices made: as a new start of the app has. */
async function freshApp(): Promise<void> {
  vi.resetModules();
  Viewer = (await import('../viewers/markdown')).default;
}

beforeEach(async () => {
  blobs = [];
  remoteImage = vi.fn(async (): Promise<RemoteImageResult> => ({ ok: true, data: PNG, type: 'image/png' }));
  Object.defineProperty(window, 'ordewell', { configurable: true, value: { shell: { openExternal: vi.fn(async () => ({ ok: true })) }, preview: { remoteImage } } });
  URL.createObjectURL = vi.fn((blob: Blob) => { const url = `blob:app://renderer/${blobs.length + 1}`; blobs.push({ url, type: blob.type }); return url; });
  URL.revokeObjectURL = vi.fn();
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }) });
  await freshApp();
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; vi.restoreAllMocks(); });

const PNG_BYTES: FileBytes = { kind: 'bytes', data: PNG, contentType: 'image/png', size: PNG.length };

function props(text: string, overrides: Partial<ViewerProps> = {}): ViewerProps {
  return {
    path: 'README.md',
    fileKey: 'file:checkout:README.md',
    file: { kind: 'text', text },
    readBytes: vi.fn(async (path: string): Promise<FileBytes> => (path === 'logo.png' ? PNG_BYTES : Promise.reject(new Error('gone')))),
    onError: vi.fn(),
    fallback: null,
    openFile: vi.fn(),
    ...overrides,
  };
}

const doc = (): HTMLElement => screen.getByRole('document', { name: 'Markdown preview' });
const loadButton = (): HTMLElement | null => screen.queryByRole('button', { name: 'Load remote images' });

/** Every way a file can name a remote picture, each URL once, one of them twice, beside a picture of the repository. */
const EVERY_WAY = [
  '![Md](https://img.shields.io/badge/md-1-blue.svg)',
  '',
  '<img src="https://img.shields.io/badge/img-2-blue.svg" alt="Img">',
  '<img srcset="https://example.com/set-1x.png 1x, https://example.com/set-2x.png 2x" alt="Srcset">',
  '<picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.png"><source srcset="https://example.com/source.png"><img src="https://example.com/fallback.png" alt="Picture"></picture>',
  '<img src="https://img.shields.io/badge/md-1-blue.svg" alt="Again">',
  '<img src="http://example.com/plain.png" alt="Plain">',
  '<img src="logo.png" alt="Logo">',
  '',
].join('\n');

describe('before the click', () => {
  it('asks main for nothing, through any tag or attribute, and offers the one line', async () => {
    render(<Viewer {...props(EVERY_WAY)} />);
    await screen.findByRole('img', { name: 'Logo' });
    expect(screen.getByText('Remote images are not loaded.')).toBeInTheDocument();
    expect(loadButton()).toBeInTheDocument();
    expect(remoteImage).not.toHaveBeenCalled();
    expect(doc().querySelectorAll('.md-image[data-md-state="remote"]')).toHaveLength(6);
  });

  it('shows no line for a document with no remote image', async () => {
    render(<Viewer {...props('# Title\n\n<img src="logo.png" alt="Logo">\n')} />);
    await screen.findByRole('img', { name: 'Logo' });
    expect(screen.queryByText('Remote images are not loaded.')).toBeNull();
    expect(loadButton()).toBeNull();
  });
});

describe('after the click', () => {
  it('asks main once per distinct https URL the document shows, for nothing else, and draws each from a blob: URL', async () => {
    const shown = props(EVERY_WAY);
    render(<Viewer {...shown} />);
    await screen.findByRole('img', { name: 'Logo' });
    fireEvent.click(loadButton() as HTMLElement);
    await screen.findByRole('img', { name: 'Picture' });
    expect(remoteImage.mock.calls.map(([url]) => url).sort()).toEqual([
      'https://example.com/set-1x.png',
      'https://example.com/source.png',
      'https://img.shields.io/badge/img-2-blue.svg',
      'https://img.shields.io/badge/md-1-blue.svg',
    ]);
    for (const name of ['Md', 'Img', 'Srcset', 'Picture', 'Again']) expect(screen.getByRole('img', { name }).getAttribute('src')).toMatch(/^blob:/);
    // An http picture is never asked for: it keeps its alt text, and says why.
    const plain = doc().querySelector<HTMLElement>('.md-image[data-md-alt="Plain"]') as HTMLElement;
    expect(plain.querySelector('img')).toBeNull();
    expect(plain.title).toBe('Only https images load.');
    expect(shown.readBytes).toHaveBeenCalledTimes(1);
    expect(loadButton()).toBeNull();
    expect(screen.queryByText('Remote images are not loaded.')).toBeNull();
  });

  it('keeps a failed image\'s alt text, with the reason as its title, and the others load', async () => {
    remoteImage.mockImplementation(async (url) => (url.includes('img-2')
      ? { ok: false, reason: 'The address is not an image.' }
      : { ok: true, data: PNG, type: 'image/svg+xml' }));
    render(<Viewer {...props(EVERY_WAY)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await screen.findByRole('img', { name: 'Md' });
    const failed = doc().querySelector<HTMLElement>('.md-image[data-md-alt="Img"]') as HTMLElement;
    await waitFor(() => expect(failed.title).toBe('The address is not an image.'));
    expect(failed.querySelector('img')).toBeNull();
    expect(failed.textContent).toContain('Img');
    expect(screen.getByRole('img', { name: 'Picture' })).toBeInTheDocument();
    // An SVG keeps its type, so it draws, and only ever as an <img>.
    expect(blobs.filter((blob) => blob.type === 'image/svg+xml').length).toBeGreaterThan(0);
    expect(doc().querySelector('svg')).toBeNull();
  });

  it('keeps an image the fetch refused, or that will not decode, as its alt text', async () => {
    remoteImage.mockRejectedValueOnce(new Error('IPC failed'));
    render(<Viewer {...props('![First](https://example.com/a.png) ![Second](https://example.com/b.png)')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    const second = await screen.findByRole('img', { name: 'Second' });
    fireEvent.error(second);
    const slots = [...doc().querySelectorAll<HTMLElement>('.md-image')];
    await waitFor(() => expect(slots.map((slot) => slot.title)).toEqual(['The image could not be loaded.', 'The image could not be shown.']));
  });

  it('asks for at most 50 remote images in one document, and says so on the rest', async () => {
    const many = Array.from({ length: 60 }, (_, i) => `![Badge ${i}](https://img.shields.io/badge/${i}-x-blue.svg)`).join(' ');
    render(<Viewer {...props(many)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await waitFor(() => expect(doc().querySelectorAll('img')).toHaveLength(50));
    expect(remoteImage).toHaveBeenCalledTimes(50);
    expect(doc().querySelector<HTMLElement>('.md-image[data-md-alt="Badge 59"]')?.title).toBe('This document has too many remote images.');
  });

  it('revokes each blob: URL when the document changes and when the tab closes', async () => {
    const view = render(<Viewer {...props('![A](https://example.com/a.png)')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await screen.findByRole('img', { name: 'A' });
    view.rerender(<Viewer {...props('![B](https://example.com/b.png)', { file: { kind: 'text', text: '![B](https://example.com/b.png)' } })} />);
    await screen.findByRole('img', { name: 'B' });
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith(blobs[0]?.url));
    view.unmount();
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith(blobs[1]?.url));
  });

  it('is keyboard reachable and labelled, and hands the keyboard to the document once pressed', async () => {
    render(<Viewer {...props('![A](https://example.com/a.png)')} />);
    const button = await screen.findByRole('button', { name: 'Load remote images' });
    expect(button.tagName).toBe('BUTTON');
    expect(button).not.toHaveAttribute('tabindex', '-1');
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    await screen.findByRole('img', { name: 'A' });
    expect(document.activeElement).toBe(doc());
  });
});

describe('the remembered choice', () => {
  it('holds across a reload of the file on focus', async () => {
    const view = render(<Viewer {...props('![A](https://example.com/a.png)')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await screen.findByRole('img', { name: 'A' });
    // The file changed on disk and was read again: a new file for the same tab.
    view.rerender(<Viewer {...props('![A](https://example.com/a.png)\n\n![C](https://example.com/c.png)', { file: { kind: 'text', text: '![A](https://example.com/a.png)\n\n![C](https://example.com/c.png)' } })} />);
    await screen.findByRole('img', { name: 'C' });
    expect(loadButton()).toBeNull();
  });

  it('holds when the tab goes to its source and back, which draws the viewer anew', async () => {
    const first = render(<Viewer {...props('![A](https://example.com/a.png)')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await screen.findByRole('img', { name: 'A' });
    first.unmount();
    remoteImage.mockClear();
    render(<Viewer {...props('![A](https://example.com/a.png)')} />);
    await screen.findByRole('img', { name: 'A' });
    expect(loadButton()).toBeNull();
    expect(remoteImage).toHaveBeenCalledWith('https://example.com/a.png');
  });

  it('is that file\'s only: another file still asks', async () => {
    const first = render(<Viewer {...props('![A](https://example.com/a.png)')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await screen.findByRole('img', { name: 'A' });
    first.unmount();
    remoteImage.mockClear();
    render(<Viewer {...props('![A](https://example.com/a.png)', { path: 'docs/other.md', fileKey: 'file:checkout:docs/other.md' })} />);
    expect(await screen.findByRole('button', { name: 'Load remote images' })).toBeInTheDocument();
    expect(remoteImage).not.toHaveBeenCalled();
  });

  it('is gone in a fresh start of the app', async () => {
    const first = render(<Viewer {...props('![A](https://example.com/a.png)')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await screen.findByRole('img', { name: 'A' });
    first.unmount();
    remoteImage.mockClear();
    await act(async () => { await freshApp(); });
    render(<Viewer {...props('![A](https://example.com/a.png)')} />);
    expect(await screen.findByRole('button', { name: 'Load remote images' })).toBeInTheDocument();
    expect(remoteImage).not.toHaveBeenCalled();
  });
});
