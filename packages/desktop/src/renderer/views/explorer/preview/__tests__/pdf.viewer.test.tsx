import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileBytes } from '../../../../files/api';
import type { PdfDocument, PdfLink, PdfLoad, PdfPage } from '../pdf/document';
import PdfViewer from '../viewers/pdf';

/**
 * The PDF viewer (viewers/pdf.tsx) over a stand-in for pdf.js (pdf/document.ts,
 * whose own test opens real files): which pages it draws and at what scale,
 * its controls and keys, its links, and what it frees. jsdom lays nothing
 * out, so the scroller's size is set here and a page's place follows from the
 * page sizes alone, as the viewer works it out.
 */

interface Drawn { page: number; scale: number; ratio: number }

interface Fake {
  load: PdfLoad;
  drawn: Drawn[];
  texts: Array<{ page: number; scale: number }>;
  released: number[];
  destroyed: boolean;
}

const fakes: Fake[] = [];
const opened: Array<Uint8Array<ArrayBuffer>> = [];

/** A document of pages `sizes` (CSS px at 100%), with `links` on its pages by number. */
function fakeDocument(sizes: Array<[number, number]>, links: Record<number, PdfLink[]> = {}): Fake {
  const fake: Fake = {
    drawn: [], texts: [], released: [], destroyed: false,
    load: { promise: Promise.resolve().then(() => doc), destroy: async () => { fake.destroyed = true; } },
  };
  const page = (n: number): PdfPage => ({
    width: sizes[n - 1][0],
    height: sizes[n - 1][1],
    render: (_canvas, scale, ratio) => { fake.drawn.push({ page: n, scale, ratio }); return { promise: Promise.resolve(), cancel: () => {} }; },
    text: (_container, scale) => { fake.texts.push({ page: n, scale }); return { promise: Promise.resolve(), cancel: () => {} }; },
    links: async () => links[n] ?? [],
    release: () => { fake.released.push(n); },
  });
  const doc: PdfDocument = { pages: sizes.length, page: async (n) => page(n), destroy: async () => { fake.destroyed = true; } };
  return fake;
}

/** An open that fails as pdf/document.ts words it. */
function failing(error: Error): Fake {
  const promise = Promise.reject(error);
  promise.catch(() => {});
  const fake: Fake = { drawn: [], texts: [], released: [], destroyed: false, load: { promise, destroy: async () => { fake.destroyed = true; } } };
  return fake;
}

let next: Array<() => Fake> = [];
vi.mock('../pdf/document', () => ({
  openPdf: (data: Uint8Array<ArrayBuffer>): PdfLoad => {
    opened.push(data);
    const make = next.shift();
    if (!make) throw new Error('No document was set up for this open.');
    const fake = make();
    fakes.push(fake);
    return fake.load;
  },
}));

// The scroller's box: 840 wide and 600 high, so fit width is (840 - 2 * 16) / 816 of a Letter page.
const VIEW = { width: 840, height: 600 };
beforeEach(() => {
  fakes.length = 0;
  opened.length = 0;
  next = [];
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('pv-pdf-scroll') ? VIEW.width : 0; });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('pv-pdf-scroll') ? VIEW.height : 0; });
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
});
afterEach(() => { vi.restoreAllMocks(); });

const LETTER: [number, number] = [816, 1056];
const FIT = (840 - 32) / 816;
const bytes = (text = '%PDF-1.4'): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(text));

function mount(fake: () => Fake, options: { readBytes?: (path: string) => Promise<FileBytes>; data?: Uint8Array<ArrayBuffer> } = {}) {
  next.push(fake);
  const onError = vi.fn();
  const readBytes = vi.fn(options.readBytes ?? (async (): Promise<FileBytes> => ({ kind: 'bytes', data: bytes(), contentType: 'application/pdf', size: 8 })));
  const view = render(
    <PdfViewer
      path="docs/report.pdf"
      file={{ kind: 'bytes', data: options.data ?? bytes(), contentType: 'application/pdf' }}
      readBytes={readBytes}
      onError={onError}
      fallback={null}
    />,
  );
  return { ...view, onError, readBytes, fake: () => fakes[fakes.length - 1] };
}

const scroller = (): HTMLElement => document.querySelector<HTMLElement>('.pv-pdf-scroll') as HTMLElement;

describe('the PDF viewer', () => {
  it('shows the page count, and draws the pages in view at fit width and the screen\'s pixel ratio', async () => {
    const { fake } = mount(() => fakeDocument([LETTER, LETTER, LETTER, LETTER, LETTER]));
    expect(await screen.findByRole('status', { name: 'Page 1 of 5' })).toHaveTextContent('1 of 5');
    // A page at fit width is 1056 * FIT = 1045 high: the first and the second, a page's buffer below, and no further.
    await waitFor(() => expect(fake().drawn.map((d) => d.page).sort()).toEqual([1, 2]));
    expect(fake().drawn[0]).toEqual({ page: 1, scale: FIT, ratio: 2 });
    expect(screen.getAllByRole('region', { name: /^Page \d of 5$/ })).toHaveLength(5);
  });
  it('zooms in and out a step at a time from fit width, and back to fit width, drawing at each scale', async () => {
    const { fake } = mount(() => fakeDocument([LETTER, LETTER]));
    const fit = await screen.findByRole('button', { name: 'Fit width' });
    expect(fit).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Zoom level')).toHaveTextContent('99%');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByLabelText('Zoom level')).toHaveTextContent('100%');
    expect(fit).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(fake().drawn.some((d) => d.page === 1 && d.scale === 1)).toBe(true));
    // The page's room is the page at that scale.
    expect(screen.getByRole('region', { name: 'Page 1 of 2' })).toHaveStyle({ width: '816px', height: '1056px' });
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(screen.getByLabelText('Zoom level')).toHaveTextContent('80%');
    await waitFor(() => expect(fake().drawn.some((d) => d.scale === 0.8)).toBe(true));
    fireEvent.click(fit);
    expect(screen.getByLabelText('Zoom level')).toHaveTextContent('99%');
    expect(fit).toHaveAttribute('aria-pressed', 'true');
  });

  it('stops zooming at 25% and 400%', async () => {
    mount(() => fakeDocument([LETTER]));
    const zoomIn = await screen.findByRole('button', { name: 'Zoom in' });
    for (let i = 0; i < 20; i++) if (!(zoomIn as HTMLButtonElement).disabled) fireEvent.click(zoomIn);
    expect(screen.getByLabelText('Zoom level')).toHaveTextContent('400%');
    expect(zoomIn).toBeDisabled();
    const zoomOut = screen.getByRole('button', { name: 'Zoom out' });
    for (let i = 0; i < 20; i++) if (!(zoomOut as HTMLButtonElement).disabled) fireEvent.click(zoomOut);
    expect(screen.getByLabelText('Zoom level')).toHaveTextContent('25%');
    expect(zoomOut).toBeDisabled();
  });

  it('draws a page at 400% on a 2x screen at no more pixels than pdf.js\'s own cap, less sharp rather than huge', async () => {
    const { fake } = mount(() => fakeDocument([LETTER]));
    const zoomIn = await screen.findByRole('button', { name: 'Zoom in' });
    for (let i = 0; i < 20; i++) if (!(zoomIn as HTMLButtonElement).disabled) fireEvent.click(zoomIn);
    await waitFor(() => expect(fake().drawn.some((d) => d.scale === 4)).toBe(true));
    const { ratio } = fake().drawn.find((d) => d.scale === 4) as Drawn;
    // At the screen's ratio of 2 it would be 6528 x 8448, 55 million pixels.
    expect(ratio).toBeLessThan(2);
    expect(Math.floor(816 * 4 * ratio) * Math.floor(1056 * 4 * ratio)).toBeLessThanOrEqual(2 ** 25);
    // The page's room is the same: only its sharpness gives.
    expect(screen.getByRole('region', { name: 'Page 1 of 1' })).toHaveStyle({ width: `${816 * 4}px`, height: `${1056 * 4}px` });
  });

  it('moves a page at a time with its buttons and PageDown and PageUp, and to the ends with Home and End', async () => {
    const { fake } = mount(() => fakeDocument([LETTER, LETTER, LETTER, LETTER, LETTER, LETTER]));
    const count = await screen.findByRole('status', { name: 'Page 1 of 6' });
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(count).toHaveTextContent('2 of 6');
    fireEvent.keyDown(scroller(), { key: 'PageDown' });
    expect(count).toHaveTextContent('3 of 6');
    fireEvent.keyDown(scroller(), { key: 'End' });
    expect(count).toHaveTextContent('6 of 6');
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    // The page jumped to is drawn, and the one before it.
    await waitFor(() => expect(fake().drawn.map((d) => d.page)).toEqual(expect.arrayContaining([5, 6])));
    fireEvent.keyDown(scroller(), { key: 'PageUp' });
    expect(count).toHaveTextContent('5 of 6');
    fireEvent.keyDown(scroller(), { key: 'Home' });
    expect(count).toHaveTextContent('1 of 6');
    // A chord is the frame's, not the viewer's.
    fireEvent.keyDown(scroller(), { key: 'End', ctrlKey: true });
    expect(count).toHaveTextContent('1 of 6');
  });

  it('draws the pages a scroll brings into view and frees those it leaves', async () => {
    const { fake } = mount(() => fakeDocument(Array.from({ length: 10 }, () => LETTER)));
    await waitFor(() => expect(fake().drawn.map((d) => d.page).sort()).toEqual([1, 2]));
    let top = 0;
    Object.defineProperty(scroller(), 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    // Page 6 starts at 16 + 5 * (1045 + 16): scrolled there, pages 5 to 7 are drawn, and 1 and 2 let go.
    const sixth = 16 + 5 * (1056 * FIT + 16);
    top = sixth - 16;
    fireEvent.scroll(scroller());
    expect(await screen.findByRole('status', { name: 'Page 6 of 10' })).toBeInTheDocument();
    await waitFor(() => expect(fake().drawn.map((d) => d.page)).toEqual(expect.arrayContaining([5, 6, 7])));
    await waitFor(() => expect(fake().released.sort()).toEqual([1, 2]));
    expect(fake().drawn.map((d) => d.page)).not.toContain(9);
  });

  it('lays each drawn page\'s text over it, at the page\'s scale', async () => {
    const { fake } = mount(() => fakeDocument([LETTER, LETTER]));
    await waitFor(() => expect(fake().texts).toEqual(expect.arrayContaining([{ page: 1, scale: FIT }, { page: 2, scale: FIT }])));
    expect(document.querySelectorAll('.pv-pdf-page.preview-foreign canvas')).toHaveLength(2);
  });

  it('says why a password-protected or corrupt PDF does not open, drawing nothing', async () => {
    for (const reason of ['This PDF is protected by a password. Open it in another app to read it.', 'This file is not a readable PDF.']) {
      const { onError, unmount } = mount(() => failing(new Error(reason)));
      await waitFor(() => expect(onError).toHaveBeenCalledWith(reason));
      expect(screen.queryByRole('region')).toBeNull();
      unmount();
    }
  });

  it('frees the document when the tab closes', async () => {
    const { fake, unmount } = mount(() => fakeDocument([LETTER]));
    await screen.findByRole('status', { name: 'Page 1 of 1' });
    expect(fake().destroyed).toBe(false);
    unmount();
    expect(fake().destroyed).toBe(true);
  });

  it('opens a web link through the shell and a link to a page by going there', async () => {
    const openExternal = vi.fn(async () => ({ ok: true }));
    (window as unknown as { ordewell: unknown }).ordewell = { shell: { openExternal } };
    mount(() => fakeDocument([LETTER, LETTER, LETTER], {
      1: [{ url: 'https://example.com/spec', left: 10, top: 20, width: 100, height: 12 }, { page: 3, left: 10, top: 40, width: 100, height: 12 }],
    }));
    const web = await screen.findByRole('link', { name: 'Open https://example.com/spec' });
    expect(web).toHaveStyle({ left: `${10 * FIT}px`, top: `${20 * FIT}px` });
    fireEvent.click(web);
    expect(openExternal).toHaveBeenCalledWith('https://example.com/spec');
    fireEvent.click(screen.getByRole('link', { name: 'Go to page 3' }));
    expect(screen.getByRole('status', { name: 'Page 3 of 3' })).toBeInTheDocument();
  });

  it('says so when the shell will not open a link', async () => {
    (window as unknown as { ordewell: unknown }).ordewell = { shell: { openExternal: async () => ({ ok: false, message: 'Only https pages open from here.' }) } };
    mount(() => fakeDocument([LETTER], { 1: [{ url: 'http://example.com/', left: 0, top: 0, width: 50, height: 50 }] }));
    fireEvent.click(await screen.findByRole('link', { name: 'Open http://example.com/' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only https pages open from here.');
  });

  it('reads the file again when the window comes back, and shows it anew only if it changed', async () => {
    let answer = bytes('%PDF-1.4 first');
    const { readBytes } = mount(() => fakeDocument([LETTER]), {
      data: bytes('%PDF-1.4 first'),
      readBytes: async () => ({ kind: 'bytes', data: answer, contentType: 'application/pdf', size: answer.length }),
    });
    await screen.findByRole('status', { name: 'Page 1 of 1' });
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(readBytes).toHaveBeenCalledTimes(1));
    expect(fakes).toHaveLength(1);
    answer = bytes('%PDF-1.4 second');
    next.push(() => fakeDocument([LETTER, LETTER]));
    // A focus while the first read is still hashing its bytes is ignored, so focus again until the viewer reads.
    await waitFor(() => {
      act(() => { window.dispatchEvent(new Event('focus')); });
      expect(readBytes).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByRole('status', { name: 'Page 1 of 2' })).toBeInTheDocument();
    expect(fakes).toHaveLength(2);
    expect(new TextDecoder().decode(opened[1])).toBe('%PDF-1.4 second');
    // The first document is freed once the second shows.
    expect(fakes[0].destroyed).toBe(true);
  });

  it('reads the file again for a second open of bytes already handed to pdf.js, never reusing them', async () => {
    const data = bytes('%PDF-1.4 once');
    const first = mount(() => fakeDocument([LETTER]), { data });
    await screen.findByRole('status', { name: 'Page 1 of 1' });
    first.unmount();
    const second = mount(() => fakeDocument([LETTER, LETTER]), { data, readBytes: async () => ({ kind: 'bytes', data: bytes('%PDF-1.4 again'), contentType: 'application/pdf', size: 14 }) });
    expect(await screen.findByRole('status', { name: 'Page 1 of 2' })).toBeInTheDocument();
    expect(second.readBytes).toHaveBeenCalledWith('docs/report.pdf');
    expect(new TextDecoder().decode(opened[1])).toBe('%PDF-1.4 again');
  });
});
