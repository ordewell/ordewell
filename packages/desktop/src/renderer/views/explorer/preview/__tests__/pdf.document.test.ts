import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { isWebLink, openPdf, type PdfDocument } from '../pdf/document';

/**
 * The PDF viewer's one door to pdf.js (pdf/document.ts), against the real
 * library on real files: the e2e fixture, and PDFs written here byte by byte
 * as the fixture generator writes its own. Drawing needs a canvas and is the
 * e2e spec's; this file holds what a file opens as, or why it does not.
 */

// The app's build of pdf.js is for current Chromium, and calls what Node 22 lacks (Promise.try); its
// legacy build is the same version and API with those filled in, so the tests run that one instead.
vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }));

beforeAll(async () => {
  // Node has no Worker: pdf.js runs its worker's handler in this thread when the module is preloaded here.
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
});

const FIXTURE = path.resolve(__dirname, '../../../../../../e2e/preview-fixtures/report.pdf');

/** A PDF of these objects, object 1 its catalog, with its cross-reference table worked out. */
function pdfOf(objects: string[], trailer = ''): Uint8Array<ArrayBuffer> {
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer}>>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, 'latin1'));
}

const ONE_PAGE = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Annots [4 0 R 5 0 R 6 0 R] >>',
  '<< /Type /Annot /Subtype /Link /Rect [10 20 110 40] /A << /S /URI /URI (https://example.com/a) >> >>',
  '<< /Type /Annot /Subtype /Link /Rect [10 50 110 70] /A << /S /URI /URI (mailto:someone@example.com) >> >>',
  '<< /Type /Annot /Subtype /Link /Rect [120 20 190 40] /Dest [3 0 R /Fit] >>',
];

const read = async (data: Uint8Array<ArrayBuffer>): Promise<PdfDocument> => openPdf(data).promise;
const failure = async (data: Uint8Array<ArrayBuffer>): Promise<string> => {
  try {
    await read(data);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('It opened.');
};

describe('openPdf', () => {
  it('opens the two-page fixture, each page US Letter at 96 dpi', async () => {
    const doc = await read(new Uint8Array(fs.readFileSync(FIXTURE)));
    expect(doc.pages).toBe(2);
    const second = await doc.page(2);
    // 612 by 792 points, at 96 CSS pixels to 72 points.
    expect([second.width, second.height]).toEqual([816, 1056]);
    await doc.destroy();
  });

  it('says a password-protected PDF is one, rather than failing', async () => {
    // A standard security handler whose /U matches no password, the empty one included.
    const hex = 'ab'.repeat(32);
    const locked = pdfOf(
      [...ONE_PAGE.slice(0, 3).map((o) => o.replace(' /Annots [4 0 R 5 0 R 6 0 R]', '')),
        `<< /Filter /Standard /V 1 /R 2 /O <${hex}> /U <${hex}> /P -4 >>`],
      '/Encrypt 4 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>] ',
    );
    expect(await failure(locked)).toBe('This PDF is protected by a password. Open it in another app to read it.');
  });

  it('says a corrupt file is not a readable PDF', async () => {
    expect(await failure(new Uint8Array(Buffer.from('this is not a pdf at all\n', 'latin1')))).toBe('This file is not a readable PDF.');
  });

  it('says an empty file is empty', async () => {
    expect(await failure(new Uint8Array(new ArrayBuffer(0)))).toBe('This PDF is empty.');
  });

  it('answers a page\'s links at its own size: the web ones and those to a page, never mailto', async () => {
    const doc = await read(pdfOf(ONE_PAGE));
    const page = await doc.page(1);
    // 200 by 100 points is 266.67 by 133.33 px; a rect is measured from the top left.
    expect(await page.links()).toEqual([
      { url: 'https://example.com/a', left: expect.closeTo(13.33, 2), top: expect.closeTo(80, 2), width: expect.closeTo(133.33, 2), height: expect.closeTo(26.67, 2) },
      { page: 1, left: expect.closeTo(160, 2), top: expect.closeTo(80, 2), width: expect.closeTo(93.33, 2), height: expect.closeTo(26.67, 2) },
    ]);
    await doc.destroy();
  });
});

describe('isWebLink', () => {
  it('takes http and https only', () => {
    expect(['https://a.example/x', 'http://a.example', 'HTTPS://A.EXAMPLE/'].map(isWebLink)).toEqual([true, true, true]);
    expect(['mailto:a@b.c', 'file:///etc/passwd', 'javascript:alert(1)', 'app://renderer/x', 'not a url', ''].map(isWebLink)).toEqual([false, false, false, false, false, false]);
  });
});
