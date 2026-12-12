import {
  getDocument,
  GlobalWorkerOptions,
  PasswordException,
  PixelsPerInch,
  TextLayer,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist';
import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

/**
 * The PDF viewer's one door to pdf.js (docs/adr/surfaces/0064, Previews): a
 * document opened from bytes the daemon read, and its pages drawn to a canvas
 * and a text layer. Everything pdf.js could fetch is left unset, so it reaches
 * neither the network nor the app's own files: no CMaps, no standard font
 * data, no WebAssembly, and its scripting stays off.
 */

// Served from the app's own origin, as Monaco's workers are (script-src 'self').
GlobalWorkerOptions.workerSrc = workerUrl;

/** A rectangle on a page in CSS pixels at 100%, from the page's top left. */
export interface PdfRect { left: number; top: number; width: number; height: number }

/** A link on a page: to the web (http and https only), or to a page of the same document. */
export type PdfLink = PdfRect & ({ url: string } | { page: number });

/** Something pdf.js is drawing, which a scroll or a zoom may no longer want. */
export interface PdfTask { promise: Promise<void>; cancel(): void }

export interface PdfPage {
  /** The page's size in CSS pixels at 100%. */
  width: number;
  height: number;
  /** Draws the page at `scale` into `canvas`, its backing store `ratio` times its CSS size so text is sharp. */
  render(canvas: HTMLCanvasElement, scale: number, ratio: number): PdfTask;
  /** Lays the page's text over it, transparent, so it can be selected and copied. */
  text(container: HTMLElement, scale: number): PdfTask;
  links(): Promise<PdfLink[]>;
  /** Frees what drawing the page kept; it can be drawn again. */
  release(): void;
}

export interface PdfDocument {
  pages: number;
  /** A page by its number, from 1. */
  page(n: number): Promise<PdfPage>;
  destroy(): Promise<void>;
}

/** A document opening: `destroy` stops it and frees its worker, whether or not it has opened. */
export interface PdfLoad { promise: Promise<PdfDocument>; destroy(): Promise<void> }

const CSS_UNITS = PixelsPerInch.PDF_TO_CSS_UNITS;

/** pdf.js 6 has no eval path left to turn off; the flag is still passed so an older copy could never take one. */
const OPTIONS: DocumentInitParameters & { isEvalSupported: false } = {
  isEvalSupported: false,
  enableXfa: false,
  useWasm: false,
  useWorkerFetch: false,
  // Fonts a PDF does not embed are drawn with the system's, as no font data is fetched.
  useSystemFonts: true,
  disableWorkerRendering: true,
  stopAtErrors: false,
  verbosity: 0,
};

/** Whether a link may leave the app: http and https only. */
export function isWebLink(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** What the viewer says when a file does not open, worded for the person, not pdf.js. */
function failure(error: unknown): Error {
  if (error instanceof PasswordException || (error instanceof Error && error.name === 'PasswordException')) {
    return new Error('This PDF is protected by a password. Open it in another app to read it.');
  }
  return new Error('This file is not a readable PDF.');
}

/**
 * Opens a PDF from its bytes. pdf.js moves the buffer to its worker, so the
 * bytes the tab read are this document's only copy, and `data` is empty after.
 */
export function openPdf(data: Uint8Array<ArrayBuffer>): PdfLoad {
  if (data.byteLength === 0) return { promise: Promise.reject(new Error('This PDF is empty.')), destroy: async () => {} };
  const task = getDocument({ ...OPTIONS, data });
  return {
    promise: task.promise.then(wrapDocument, (error: unknown) => { throw failure(error); }),
    destroy: () => task.destroy(),
  };
}

function wrapDocument(doc: PDFDocumentProxy): PdfDocument {
  return {
    pages: doc.numPages,
    page: async (n) => wrapPage(doc, await doc.getPage(n)),
    destroy: () => doc.loadingTask.destroy(),
  };
}

function wrapPage(doc: PDFDocumentProxy, page: PDFPageProxy): PdfPage {
  const base = page.getViewport({ scale: CSS_UNITS });
  return {
    width: base.width,
    height: base.height,
    render(canvas, scale, ratio) {
      const viewport = page.getViewport({ scale: scale * CSS_UNITS * ratio });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const task = page.render({ canvas, viewport });
      return { promise: task.promise, cancel: () => task.cancel() };
    },
    text(container, scale) {
      // The text layer sizes itself and its runs from these, as pdf.js's own viewer sets them on a page.
      container.style.setProperty('--scale-factor', String(scale * CSS_UNITS));
      container.style.setProperty('--user-unit', String(page.userUnit ?? 1));
      const layer = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport: page.getViewport({ scale: scale * CSS_UNITS }) });
      return { promise: layer.render().then(() => undefined), cancel: () => layer.cancel() };
    },
    links: () => linksOf(doc, page),
    release: () => { page.cleanup(); },
  };
}

interface LinkAnnotation { subtype?: unknown; rect?: unknown; url?: unknown; dest?: unknown }

async function linksOf(doc: PDFDocumentProxy, page: PDFPageProxy): Promise<PdfLink[]> {
  const viewport = page.getViewport({ scale: CSS_UNITS });
  const annotations = (await page.getAnnotations({ intent: 'display' })) as LinkAnnotation[];
  const links: PdfLink[] = [];
  for (const annotation of annotations) {
    if (annotation.subtype !== 'Link' || !Array.isArray(annotation.rect) || annotation.rect.length !== 4) continue;
    const [px1, py1, px2, py2] = annotation.rect as number[];
    const [x1, y1] = viewport.convertToViewportPoint(px1, py1);
    const [x2, y2] = viewport.convertToViewportPoint(px2, py2);
    const rect: PdfRect = { left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
    if (typeof annotation.url === 'string') {
      if (isWebLink(annotation.url)) links.push({ ...rect, url: annotation.url });
      continue;
    }
    const target = await pageOf(doc, annotation.dest);
    if (target !== undefined) links.push({ ...rect, page: target });
  }
  return links;
}

/** The page a destination names, from 1: a named one is looked up, an explicit one starts with its page. */
async function pageOf(doc: PDFDocumentProxy, dest: unknown): Promise<number | undefined> {
  try {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit)) return undefined;
    const [ref] = explicit as unknown[];
    if (Number.isInteger(ref)) return (ref as number) + 1;
    if (typeof ref === 'object' && ref !== null && 'num' in ref && 'gen' in ref) return (await doc.getPageIndex(ref as { num: number; gen: number })) + 1;
  } catch { /* a destination that names nothing is no link */ }
  return undefined;
}
