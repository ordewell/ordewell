import { runInNewContext } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { decode, encode } from 'jpeg-js';
import { inspectAttachment, type AttachmentMime } from '@ordewell/core';

/*
 * The small version of a picture, so a chat full of screenshots costs a phone
 * kilobytes and not megabytes. Drawn by the daemon, which has no browser and
 * no canvas: a PNG is read here over node's own zlib, a JPEG by jpeg-js.
 */

/** Its long side in pixels: a preview's size in the chat, on a screen of three pixels a point. */
export const SMALL_SIDE = 360;
const QUALITY = 72;
/** No camera or editor writes more than a dozen; each costs a walk of the whole picture, and a file can hold thousands. */
const MOST_SCANS = 32;
/** Some five times what the largest photo an attachment may be takes: a file of a few KB can be made to take minutes. */
const LONGEST_MS = 1_000;

export interface SmallPicture {
  mime: AttachmentMime;
  width: number;
  height: number;
  bytes: Uint8Array;
}

/** A picture nothing here can draw small is its own small version up to this many bytes. */
const SMALL_ENOUGH = 64 * 1024;
/** How many are remembered, some 20 KB each: drawing one takes the daemon a tenth of a second or two. */
const REMEMBERED = 200;

/** Small versions by the hash of the whole, drawn once and kept in memory for as long as the daemon runs. */
export class SmallPictures {
  private readonly drawn = new Map<string, SmallPicture | undefined>();

  /** `whole` as it was just read, with `sha256` its hash: what is remembered is never an answer for a file that has changed. */
  of(sha256: string, whole: Uint8Array, mime: AttachmentMime): SmallPicture | undefined {
    if (mime === 'application/pdf') return undefined;
    const small = this.drawn.has(sha256) ? this.drawn.get(sha256) : smallPicture(whole, mime);
    // Put back last: what nobody asked for longest is what goes.
    this.drawn.delete(sha256);
    this.drawn.set(sha256, small);
    if (this.drawn.size > REMEMBERED) this.drawn.delete(this.drawn.keys().next().value!);
    if (small || whole.length > SMALL_ENOUGH) return small;
    const { width, height } = inspectAttachment(whole, mime);
    return { mime, width: width!, height: height!, bytes: whole };
  }
}

/** A picture as rows of red, green, blue and alpha. */
interface Pixels {
  width: number;
  height: number;
  data: Uint8Array;
}

/** None for one that is damaged or of a kind nothing here reads (WebP, an interlaced PNG): it is still there to open. */
export function smallPicture(bytes: Uint8Array, mime: AttachmentMime): SmallPicture | undefined {
  try {
    // Its sides and size are held to an attachment's caps before a pixel is made room for.
    inspectAttachment(bytes, mime);
    const whole = mime === 'image/png' ? readPng(bytes) : mime === 'image/jpeg' ? readJpeg(bytes) : undefined;
    if (!whole) return undefined;
    const small = upright(shrunk(whole), mime === 'image/jpeg' ? orientationOf(bytes) : 1);
    const { data } = encode({ width: small.width, height: small.height, data: small.data }, QUALITY);
    return { mime: 'image/jpeg', width: small.width, height: small.height, bytes: data };
  } catch {
    return undefined;
  }
}

/** Each pixel the mean of those it stands for, on white where one can see through. */
function shrunk({ width, height, data }: Pixels): Pixels {
  const scale = Math.min(1, SMALL_SIDE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const top = Math.floor((y * height) / h), bottom = Math.max(top + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const left = Math.floor((x * width) / w), right = Math.max(left + 1, Math.floor(((x + 1) * width) / w));
      let r = 0, g = 0, b = 0, a = 0;
      for (let row = top; row < bottom; row++) {
        for (let at = (row * width + left) * 4, end = (row * width + right) * 4; at < end; at += 4) {
          const alpha = data[at + 3]!;
          r += data[at]! * alpha;
          g += data[at + 1]! * alpha;
          b += data[at + 2]! * alpha;
          a += alpha;
        }
      }
      const count = (bottom - top) * (right - left), white = 255 * 255 * count - 255 * a, to = (y * w + x) * 4;
      out[to] = (r + white) / (255 * count);
      out[to + 1] = (g + white) / (255 * count);
      out[to + 2] = (b + white) / (255 * count);
      out[to + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

/** The picture turned as its EXIF orientation says, 1 to 8: 5 and above swap its sides. */
function upright(from: Pixels, orientation: number): Pixels {
  if (orientation < 2 || orientation > 8) return from;
  const { width, height } = from;
  const swaps = orientation >= 5;
  const w = swaps ? height : width, h = swaps ? width : height;
  const data = new Uint8Array(from.data.length);
  const right = width - 1, bottom = height - 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [sx, sy] = ([
        [right - x, y], [right - x, bottom - y], [x, bottom - y], [y, x], [y, bottom - x], [right - y, bottom - x], [right - y, x],
      ] as const)[orientation - 2]!;
      const at = (sy * width + sx) * 4;
      data.set(from.data.subarray(at, at + 4), (y * w + x) * 4);
    }
  }
  return { width: w, height: h, data };
}

function readJpeg(bytes: Uint8Array): Pixels | undefined {
  let scans = 0;
  for (let at = 0; (at = bytes.indexOf(0xff, at)) !== -1; at++) if (bytes[at + 1] === 0xda && ++scans > MOST_SCANS) return undefined;
  const read = (): Pixels => decode(bytes, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true, maxResolutionInMP: 5, maxMemoryUsageInMB: 128 });
  // Not to keep the file in, which runs nothing: a script's time limit is what stops work that never lets go of the thread.
  return runInNewContext('read()', { read }, { timeout: LONGEST_MS }) as Pixels;
}

/** A photo's EXIF orientation: the first directory's tag 0x0112, in the APP1 block that opens the file; 1, upright, for one that says none. */
function orientationOf(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda; at += 2 + view.getUint16(at + 2)) {
    // "Exif", two zeros, then a TIFF header.
    if (bytes[at + 1] !== 0xe1 || at + 18 > bytes.length || view.getUint32(at + 4) !== 0x45786966) continue;
    const tiff = at + 10;
    const little = view.getUint16(tiff) === 0x4949;
    const directory = tiff + view.getUint32(tiff + 4, little);
    if (directory + 2 > bytes.length) return 1;
    for (let i = 0, entry = directory + 2; i < view.getUint16(directory, little) && entry + 12 <= bytes.length; i++, entry += 12) {
      if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
    }
    return 1;
  }
  return 1;
}

/** Samples a pixel by a PNG's colour type: grey, RGB, palette, grey with alpha, RGB with alpha. */
const SAMPLES: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function readPng(bytes: Uint8Array): Pixels | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16), height = view.getUint32(20);
  const depth = bytes[24]!, colour = bytes[25]!, interlaced = bytes[28] !== 0;
  const samples = SAMPLES[colour];
  if (interlaced || samples === undefined || ![1, 2, 4, 8, 16].includes(depth) || (depth < 8 && samples > 1)) return undefined;

  let palette: Uint8Array | undefined, clear: Uint8Array | undefined;
  const packed: Uint8Array[] = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') clear = data;
    else if (type === 'IDAT') packed.push(data);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  if (colour === 3 && !palette) return undefined;

  const step = Math.max(1, (samples * depth) >> 3);
  const line = Math.ceil((width * samples * depth) / 8);
  const size = (line + 1) * height;
  // Never more than the header promised, whatever is packed in it.
  const raw = inflateSync(Buffer.concat(packed), { maxOutputLength: size });
  if (raw.length !== size) return undefined;

  const data = new Uint8Array(width * height * 4);
  const largest = 2 ** Math.min(depth, 8) - 1;
  for (let y = 0; y < height; y++) {
    const start = y * (line + 1) + 1;
    if (!unfilter(raw, start, line, step, y > 0)) return undefined;
    /** A sample's first eight bits: a picture this small shows no more of sixteen. */
    const sample = (i: number): number => (depth >= 8
      ? raw[start + (depth === 16 ? i * 2 : i)]!
      : (raw[start + ((i * depth) >> 3)]! >> (8 - depth - ((i * depth) & 7))) & largest);
    for (let x = 0; x < width; x++) {
      const to = (y * width + x) * 4, from = x * samples;
      if (colour === 3) {
        const index = sample(from);
        data[to] = palette![index * 3] ?? 0;
        data[to + 1] = palette![index * 3 + 1] ?? 0;
        data[to + 2] = palette![index * 3 + 2] ?? 0;
        data[to + 3] = clear?.[index] ?? 255;
      } else if (samples < 3) {
        data[to] = data[to + 1] = data[to + 2] = (sample(from) * 255) / largest;
        data[to + 3] = samples === 2 ? sample(from + 1) : 255;
      } else {
        data[to] = sample(from);
        data[to + 1] = sample(from + 1);
        data[to + 2] = sample(from + 2);
        data[to + 3] = samples === 4 ? sample(from + 3) : 255;
      }
    }
  }
  return { width, height, data };
}

/** Undoes one row's filter in place, from the row above it and the pixel before (PNG, section 9). */
function unfilter(raw: Uint8Array, start: number, line: number, step: number, below: boolean): boolean {
  const filter = raw[start - 1]!;
  if (filter > 4) return false;
  if (filter === 0) return true;
  for (let i = 0; i < line; i++) {
    const at = start + i;
    const left = i >= step ? raw[at - step]! : 0;
    const up = below ? raw[at - line - 1]! : 0;
    if (filter === 1) raw[at]! += left;
    else if (filter === 2) raw[at]! += up;
    else if (filter === 3) raw[at]! += (left + up) >> 1;
    else {
      const corner = below && i >= step ? raw[at - line - 1 - step]! : 0;
      const p = left + up - corner;
      const a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner);
      raw[at]! += a <= b && a <= c ? left : b <= c ? up : corner;
    }
  }
  return true;
}
