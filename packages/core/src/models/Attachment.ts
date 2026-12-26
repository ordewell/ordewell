/**
 * A file a person attaches to a message: an image or a PDF, kept once per
 * session by its content (`<session data dir>/attachments/<sha256>.<ext>`).
 *
 * Pure, and bytes only: no file system and no Node buffer, so a renderer can
 * check a file before it sends it, with the same caps the daemon holds it to.
 */

export type AttachmentKind = 'image' | 'pdf';

export type AttachmentMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf';

export interface Attachment {
  /** This upload's own id: two uploads of the same bytes are two attachments, kept as one file. */
  id: string;
  /** The SHA-256 of the stored bytes, lowercase hex: the file's name in the session's attachments. */
  sha256: string;
  /** The name the person gave it, for display only: never a path. */
  name: string;
  mime: AttachmentMime;
  /** The stored size, after any shrinking. */
  bytes: number;
  /** An image's size in pixels, as its header states it; absent for a PDF. */
  width?: number;
  height?: number;
  kind: AttachmentKind;
}

/** The line a runner's message opens the paths of its files with, and so what tells a task's log a message was sent files. */
export const ATTACHED_FILES_HEADING = 'Attached files, on disk for you to read:';

/** How many attachments one message may carry. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** The largest file a person may pick, before any shrinking. */
export const MAX_ATTACHMENT_ORIGINAL_BYTES = 20 * 1024 * 1024;
/** An image is shrunk until its long side is at most this many pixels... */
export const MAX_IMAGE_LONG_SIDE = 2000;
/** ...and it is at most this many bytes. A PDF is never shrunk: its cap is the original one. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/**
 * The largest body `POST /api/sessions/:id/attachments` is read at: a PDF at
 * its cap in base64, with 64 KiB more for its name and the JSON around it.
 * Every other route is held to the daemon's smaller cap.
 */
export const MAX_ATTACHMENT_UPLOAD_BODY_BYTES = Math.ceil(MAX_ATTACHMENT_ORIGINAL_BYTES / 3) * 4 + 64 * 1024;

/** The types an attachment may be, each with its kind and the extension its stored file takes. */
export const ATTACHMENT_TYPES: Readonly<Record<AttachmentMime, { kind: AttachmentKind; ext: string }>> = {
  'image/png': { kind: 'image', ext: 'png' },
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'image/webp': { kind: 'image', ext: 'webp' },
  'application/pdf': { kind: 'pdf', ext: 'pdf' },
};

/**
 * Why an attachment was refused, as a code a client switches on.
 *
 * - `attachment_type`: a MIME type outside `ATTACHMENT_TYPES`.
 * - `attachment_mismatch`: the bytes are not the type they were sent as.
 * - `attachment_too_large`: over the byte cap for its kind.
 * - `attachment_dimensions`: an image whose long side is over `MAX_IMAGE_LONG_SIDE`.
 * - `attachment_unreadable`: empty, not base64, an image whose header states no size, or a reference to one that is no reference.
 * - `attachment_missing`: a message names a file its session does not hold (removed, or never uploaded there), or one read back is not in a message, or not as it was kept.
 * - `attachment_no_preview`: there is no small version of it; the whole is there to read.
 * - `attachment_count`: a message names more than `MAX_ATTACHMENTS_PER_MESSAGE`.
 */
export type AttachmentErrorCode =
  | 'attachment_type'
  | 'attachment_mismatch'
  | 'attachment_too_large'
  | 'attachment_dimensions'
  | 'attachment_unreadable'
  | 'attachment_missing'
  | 'attachment_no_preview'
  | 'attachment_count';

export class AttachmentError extends Error {
  constructor(readonly code: AttachmentErrorCode, message: string) {
    super(message);
    this.name = 'AttachmentError';
  }
}

/** Refuse a message that names more files than one may carry: `attachment_count`. */
export function checkAttachmentCount(count: number): void {
  if (count > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new AttachmentError('attachment_count', `A message may carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments; this one names ${count}.`);
  }
}

/**
 * How many of `messages`, oldest first, one message may take beside the
 * `files` it already carries: as many as keep it within the cap on a
 * message's files. Messages merged into one (a hold, a queue, a Send now) are
 * cut here, never past the cap; the rest wait for the next.
 */
export function messagesThatFit(messages: readonly { attachments?: readonly unknown[] }[], files = 0): number {
  let n = 0;
  for (const message of messages) {
    files += message.attachments?.length ?? 0;
    if (files > MAX_ATTACHMENTS_PER_MESSAGE) break;
    n++;
  }
  return n;
}

/** What the bytes of an accepted attachment say of it. */
export interface AttachmentInspection {
  kind: AttachmentKind;
  mime: AttachmentMime;
  width?: number;
  height?: number;
}

/**
 * Check `bytes` against the `mime` they were sent as and the caps for their
 * kind, and read an image's size. Throws `AttachmentError` for anything refused.
 */
export function inspectAttachment(bytes: Uint8Array, mime: string): AttachmentInspection {
  if (!isAttachmentMime(mime)) {
    throw new AttachmentError('attachment_type', `An attachment must be a PNG, JPEG or WebP image or a PDF, not ${JSON.stringify(mime)}.`);
  }
  if (bytes.length === 0) throw new AttachmentError('attachment_unreadable', 'The attachment is empty.');
  if (sniffMime(bytes) !== mime) {
    throw new AttachmentError('attachment_mismatch', `The file's contents are not ${mime}.`);
  }
  const { kind } = ATTACHMENT_TYPES[mime];
  const cap = attachmentByteCap(mime);
  if (bytes.length > cap) {
    throw new AttachmentError('attachment_too_large', `${kind === 'pdf' ? 'A PDF' : 'An image'} must be at most ${cap} bytes; this one is ${bytes.length}.`);
  }
  if (mime === 'application/pdf') return { kind, mime };
  const size = IMAGE_SIZE[mime](bytes);
  if (!size || size.width === 0 || size.height === 0) {
    throw new AttachmentError('attachment_unreadable', `The image's header states no size it can be read at.`);
  }
  if (Math.max(size.width, size.height) > MAX_IMAGE_LONG_SIDE) {
    throw new AttachmentError(
      'attachment_dimensions',
      `An image must be at most ${MAX_IMAGE_LONG_SIDE} px on its long side; this one is ${size.width}×${size.height}.`,
    );
  }
  return { kind, mime, ...size };
}

/** The longest name an attachment keeps, in characters. */
export const MAX_ATTACHMENT_NAME_LENGTH = 255;

/**
 * The name an attachment is shown by: the last segment of what was sent,
 * whichever separator it used, on one line, and `attachment.<ext>` for none.
 * Never a path: the stored file is named by its hash.
 */
export function attachmentName(name: string, mime: AttachmentMime): string {
  const last = name.split(/[/\\]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const oneLine = last.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const kept = Array.from(oneLine).slice(0, MAX_ATTACHMENT_NAME_LENGTH).join('').trim();
  return kept || `attachment.${ATTACHMENT_TYPES[mime].ext}`;
}

/** The most bytes an attachment of `mime` may be stored at: an image after shrinking, a PDF as it is. */
export function attachmentByteCap(mime: AttachmentMime): number {
  return ATTACHMENT_TYPES[mime].kind === 'pdf' ? MAX_ATTACHMENT_ORIGINAL_BYTES : MAX_IMAGE_BYTES;
}

export function isAttachmentMime(mime: unknown): mime is AttachmentMime {
  return typeof mime === 'string' && Object.prototype.hasOwnProperty.call(ATTACHMENT_TYPES, mime);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Whether `value` is a hash an attachment may be kept by; anything else a transcript or a client says is one is refused. */
export function isAttachmentHash(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** How far into a PDF its header may start, after a byte-order mark and whitespace only. */
const PDF_HEADER_WITHIN = 1024;
/** PDF's own whitespace: NUL, tab, LF, FF, CR and space. */
const PDF_WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);

/** The type `bytes` are by their magic bytes, or none of ours. */
function sniffMime(bytes: Uint8Array): AttachmentMime | undefined {
  if (PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp';
  if (hasPdfHeader(bytes)) return 'application/pdf';
  return undefined;
}

/**
 * `%PDF-` and its version (`1.7`, `2.0`) at the start, or after only a UTF-8
 * byte-order mark and whitespace within the first kilobyte. Not anywhere in
 * it: a web page that names a PDF header is not a PDF.
 */
function hasPdfHeader(bytes: Uint8Array): boolean {
  let at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (at < PDF_HEADER_WITHIN && PDF_WHITESPACE.has(bytes[at])) at += 1;
  return /^%PDF-\d\.\d/.test(ascii(bytes, at, 8));
}

type ImageMime = Exclude<AttachmentMime, 'application/pdf'>;

const IMAGE_SIZE: Record<ImageMime,(bytes: Uint8Array) => PixelSize | undefined> = {
  'image/png': pngSize,
  'image/jpeg': jpegSize,
  'image/webp': webpSize,
};

interface PixelSize { width: number; height: number }

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** IHDR is always the first chunk: width and height, big-endian, at 16 and 20. */
function pngSize(bytes: Uint8Array): PixelSize | undefined {
  if (bytes.length < 24) return undefined;
  const v = view(bytes);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

/**
 * Walk the markers to the first start-of-frame, which holds the height and
 * then the width. C4 (Huffman tables), C8 (reserved) and CC (arithmetic
 * coding) share its range and are not frames. The size is the stored one: an
 * EXIF rotation swaps the sides, never the long one.
 */
function jpegSize(bytes: Uint8Array): PixelSize | undefined {
  const v = view(bytes);
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    // Markers that stand alone: TEM and the restart markers.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    // End of image, or the scan began: no frame came first.
    if (marker === 0xd9 || marker === 0xda) return undefined;
    const length = v.getUint16(at + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return undefined;
      return { width: v.getUint16(at + 7), height: v.getUint16(at + 5) };
    }
    at += 2 + length;
  }
  return undefined;
}

/**
 * A WebP's first chunk, at 12, says which of its three forms it is: lossy
 * (`VP8 `), lossless (`VP8L`) or extended (`VP8X`, with alpha or animation).
 */
function webpSize(bytes: Uint8Array): PixelSize | undefined {
  if (bytes.length < 30) return undefined;
  const v = view(bytes);
  const form = ascii(bytes, 12, 4);
  const data = 20;
  if (form === 'VP8 ') {
    // A key frame's start code, then 14-bit sides; the top two bits are scaling.
    if (bytes[data + 3] !== 0x9d || bytes[data + 4] !== 0x01 || bytes[data + 5] !== 0x2a) return undefined;
    return { width: v.getUint16(data + 6, true) & 0x3fff, height: v.getUint16(data + 8, true) & 0x3fff };
  }
  if (form === 'VP8L') {
    if (bytes[data] !== 0x2f) return undefined;
    const bits = v.getUint32(data + 1, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (form === 'VP8X') {
    return { width: uint24(bytes, data + 4) + 1, height: uint24(bytes, data + 7) + 1 };
  }
  return undefined;
}

function uint24(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
}

function ascii(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}
