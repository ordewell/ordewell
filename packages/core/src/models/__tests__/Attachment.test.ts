import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { AttachmentError, inspectAttachment, type AttachmentErrorCode } from '../Attachment';

/** Real files from real encoders (sips, cwebp); their sizes are what those tools report. */
function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'attachments', name)));
}

/** `bytes` followed by zeros, to `length` in all: a header readers still read. */
function padded(bytes: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(length);
  out.set(bytes);
  return out;
}

/** The code `act` was refused with; it must throw an `AttachmentError`. */
function refusal(act: () => unknown): AttachmentErrorCode {
  try {
    act();
  } catch (err) {
    expect(err).toBeInstanceOf(AttachmentError);
    return (err as AttachmentError).code;
  }
  throw new Error('expected a refusal');
}

describe('inspectAttachment', () => {
  it('reads an image its own size from its header', () => {
    expect(inspectAttachment(fixture('3x2.png'), 'image/png')).toEqual({ kind: 'image', mime: 'image/png', width: 3, height: 2 });
  });

  it.each([
    ['3x2.jpg', 'image/jpeg'],
    ['3x2-lossy.webp', 'image/webp'],
    ['3x2-lossless.webp', 'image/webp'],
    ['3x2-alpha.webp', 'image/webp'],
  ])('reads the size of %s', (name, mime) => {
    expect(inspectAttachment(fixture(name), mime)).toEqual({ kind: 'image', mime, width: 3, height: 2 });
  });

  it('takes a PDF as a PDF, with no size', () => {
    expect(inspectAttachment(fixture('one-page.pdf'), 'application/pdf')).toEqual({ kind: 'pdf', mime: 'application/pdf' });
  });

  it.each([
    ['a byte-order mark', [0xef, 0xbb, 0xbf]],
    ['whitespace', [0x0d, 0x0a, 0x20, 0x09, 0x0c, 0x00]],
  ])('takes a PDF whose header follows %s', (_, before) => {
    const pdf = fixture('one-page.pdf');
    const bytes = new Uint8Array(before.length + pdf.length);
    bytes.set(before);
    bytes.set(pdf, before.length);
    expect(inspectAttachment(bytes, 'application/pdf')).toEqual({ kind: 'pdf', mime: 'application/pdf' });
  });

  it.each([
    ['an HTML page that mentions a PDF header', '<!doctype html><html><body>see %PDF-1.7 spec</body></html>'],
    ['text before the header', 'hello\n%PDF-1.7\n%%EOF\n'],
    ['a header with no version', '%PDF-\n%%EOF\n'],
  ])('refuses %s, sent as a PDF', (_, text) => {
    expect(refusal(() => inspectAttachment(new TextEncoder().encode(text), 'application/pdf'))).toBe('attachment_mismatch');
  });

  it.each(['image/gif', 'image/svg+xml', 'text/plain', 'application/octet-stream', '', 'toString', '__proto__'])('refuses the type %j', (mime) => {
    expect(refusal(() => inspectAttachment(fixture('3x2.png'), mime))).toBe('attachment_type');
  });

  it.each([
    ['3x2.png', 'image/jpeg'],
    ['3x2.jpg', 'image/png'],
    ['3x2.png', 'image/webp'],
    ['one-page.pdf', 'image/png'],
    ['3x2.png', 'application/pdf'],
    ['3x2-lossy.webp', 'image/jpeg'],
  ])('refuses %s sent as %s', (name, mime) => {
    expect(refusal(() => inspectAttachment(fixture(name), mime))).toBe('attachment_mismatch');
  });

  it('takes an image 2000 px on its long side', () => {
    expect(inspectAttachment(fixture('2000x1.png'), 'image/png')).toMatchObject({ width: 2000, height: 1 });
  });

  it.each([
    ['2001x1.png', 'image/png'],
    ['1x2001.jpg', 'image/jpeg'],
    ['1x2001.webp', 'image/webp'],
  ])('refuses %s, over 2000 px on its long side', (name, mime) => {
    expect(refusal(() => inspectAttachment(fixture(name), mime))).toBe('attachment_dimensions');
  });

  // 5 MiB and 20 MiB, the daemon's own unit (its 10 MiB body cap).
  it('takes an image of 5 MiB and refuses one a byte over', () => {
    expect(inspectAttachment(padded(fixture('3x2.png'), 5_242_880), 'image/png')).toMatchObject({ width: 3, height: 2 });
    expect(refusal(() => inspectAttachment(padded(fixture('3x2.png'), 5_242_881), 'image/png'))).toBe('attachment_too_large');
  });

  it('takes a PDF of 20 MiB, never shrunk, and refuses one a byte over', () => {
    expect(inspectAttachment(padded(fixture('one-page.pdf'), 20_971_520), 'application/pdf')).toEqual({ kind: 'pdf', mime: 'application/pdf' });
    expect(refusal(() => inspectAttachment(padded(fixture('one-page.pdf'), 20_971_521), 'application/pdf'))).toBe('attachment_too_large');
  });

  it('refuses nothing at all', () => {
    expect(refusal(() => inspectAttachment(new Uint8Array(0), 'image/png'))).toBe('attachment_unreadable');
  });

  it.each([
    ['a PNG cut after its signature', fixture('3x2.png').subarray(0, 8), 'image/png'],
    ['a JPEG cut before its frame', fixture('3x2.jpg').subarray(0, 20), 'image/jpeg'],
    ['a WebP cut inside its header', fixture('3x2-lossy.webp').subarray(0, 16), 'image/webp'],
  ])('refuses %s, whose size it cannot read', (_, bytes, mime) => {
    expect(refusal(() => inspectAttachment(bytes, mime))).toBe('attachment_unreadable');
  });

  it('refuses an image whose header states no pixels', () => {
    const png = fixture('3x2.png').slice();
    png.set([0, 0, 0, 0], 16);
    expect(refusal(() => inspectAttachment(png, 'image/png'))).toBe('attachment_unreadable');
  });
});
