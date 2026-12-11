// The browser-safe entry: the composer checks a file the way the daemon will, before it is sent.
import {
  AttachmentError, ATTACHMENT_TYPES, inspectAttachment, isAttachmentMime,
  MAX_ATTACHMENT_ORIGINAL_BYTES, MAX_IMAGE_LONG_SIDE, type AttachmentMime,
} from '@ordewell/core/plan-utils';
import type { ComposerFile } from '../shared/protocol';

/**
 * Draws `image` at most `longSide` px on its long side and encodes it as
 * `mime` at `quality` (0 to 1, for a lossy type). The composer's own runs in
 * the page's canvas; a test that has none passes its own.
 */
export type ImageResize = (image: Blob, longSide: number, mime: AttachmentMime, quality: number) => Promise<Blob>;

/** A file the composer will not attach, with why, in words for the person who picked it. */
export class FileRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileRefused';
  }
}

const MB = 1024 * 1024;

/**
 * How an image over its caps is drawn again, in order, until one fits: at
 * the long-side cap in its own type, then as WebP (which keeps transparency)
 * at lower qualities and sizes. A screenshot fits at the first; a camera
 * photo at the second or third.
 */
const SHRINK_STEPS: readonly { longSide: number; mime?: AttachmentMime; quality: number }[] = [
  { longSide: MAX_IMAGE_LONG_SIDE, quality: 0.92 },
  { longSide: MAX_IMAGE_LONG_SIDE, mime: 'image/webp', quality: 0.85 },
  { longSide: 1600, mime: 'image/webp', quality: 0.8 },
  { longSide: 1200, mime: 'image/webp', quality: 0.75 },
];

/**
 * A pasted or dropped file as it is sent: an image shrunk to its caps (at most
 * `MAX_IMAGE_LONG_SIDE` px on its long side and `MAX_IMAGE_BYTES`), a PDF as
 * it is, either at most `MAX_ATTACHMENT_ORIGINAL_BYTES` as picked. Throws
 * `FileRefused` for one the daemon would refuse.
 */
export async function prepareFile(file: File, resize: ImageResize = canvasResize): Promise<ComposerFile> {
  const { name } = file;
  const mime = file.type;
  if (!isAttachmentMime(mime)) throw new FileRefused(`${name} is not a PNG, JPEG or WebP image or a PDF.`);
  if (file.size > MAX_ATTACHMENT_ORIGINAL_BYTES) {
    throw new FileRefused(`${name} is over ${MAX_ATTACHMENT_ORIGINAL_BYTES / MB} MB.`);
  }
  const bytes = await readBytes(file);
  if (fits(bytes, mime) || ATTACHMENT_TYPES[mime].kind === 'pdf') {
    checked(name, bytes, mime);
    return { name, mime, data: toBase64(bytes) };
  }
  for (const step of SHRINK_STEPS) {
    const as = step.mime ?? mime;
    let drawn: Uint8Array;
    try {
      drawn = await readBytes(await resize(file, step.longSide, as, step.quality));
    } catch {
      throw new FileRefused(`${name} could not be read as an image.`);
    }
    if (fits(drawn, as)) return { name: as === mime ? name : renamed(name, as), mime: as, data: toBase64(drawn) };
  }
  throw new FileRefused(`${name} could not be made small enough to send.`);
}

/** Whether the daemon takes `bytes` as they are. */
function fits(bytes: Uint8Array, mime: AttachmentMime): boolean {
  try {
    inspectAttachment(bytes, mime);
    return true;
  } catch {
    return false;
  }
}

/** The daemon's own check, its refusal said for the person who picked the file. */
function checked(name: string, bytes: Uint8Array, mime: AttachmentMime): void {
  try {
    inspectAttachment(bytes, mime);
  } catch (err) {
    if (err instanceof AttachmentError && err.code === 'attachment_mismatch') throw new FileRefused(`${name} is not the ${mime} its name says.`);
    throw new FileRefused(`${name} cannot be attached: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** `shot.png` drawn again as WebP is `shot.webp`: the name says what is sent. */
function renamed(name: string, mime: AttachmentMime): string {
  const ext = ATTACHMENT_TYPES[mime].ext;
  const dot = name.lastIndexOf('.');
  return `${dot > 0 ? name.slice(0, dot) : name}.${ext}`;
}

function readBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/** Standard base64 with its padding, as the upload route reads it; in chunks, since one spread of a large file overflows the stack. */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Drawn by the page's own decoder, which turns a photo the way its EXIF says. */
const canvasResize: ImageResize = async (image, longSide, mime, quality) => {
  const bitmap = await createImageBitmap(image);
  const scale = Math.min(1, longSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas to draw on');
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The image could not be encoded'))), mime, quality);
  });
};
