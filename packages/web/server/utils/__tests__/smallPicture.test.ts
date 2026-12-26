import { deflateSync } from 'node:zlib';
import { decode, encode } from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { smallPicture, SMALL_SIDE } from '../smallPicture';

type Pixel = readonly [number, number, number, number?];
const RED: Pixel = [255, 0, 0], GREEN: Pixel = [0, 255, 0], BLUE: Pixel = [0, 0, 255], WHITE: Pixel = [255, 255, 255];

/** Red, green, blue and white, a quarter each, from the top left. */
const quarters = (width: number, height: number) => (x: number, y: number): Pixel => (y < height / 2 ? (x < width / 2 ? RED : GREEN) : x < width / 2 ? BLUE : WHITE);

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, data, Buffer.alloc(4)]);
}

/** A PNG by hand, each row by `filter`. `rows`: its bytes before the filter. */
function png(width: number, height: number, { depth, colour, rows, filter = 0, extra = [] }: { depth: number; colour: number; rows: (y: number) => Uint8Array; filter?: number; extra?: Buffer[] }, idat?: Uint8Array): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = colour;
  const step = Math.max(1, Math.ceil(({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colour]! * depth) / 8));
  let above = new Uint8Array(rows(0).length);
  const lines = Array.from({ length: height }, (_, y) => {
    const row = rows(y);
    const line = Buffer.alloc(row.length + 1);
    line[0] = filter;
    for (let i = 0; i < row.length; i++) {
      const left = i >= step ? row[i - step] : 0, up = above[i], corner = i >= step ? above[i - step] : 0;
      const p = left + up - corner, a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner);
      line[i + 1] = row[i] - [0, left, up, (left + up) >> 1, a <= b && a <= c ? left : b <= c ? up : corner][filter];
    }
    above = Uint8Array.from(row);
    return line;
  });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), ...extra, chunk('IDAT', idat ?? deflateSync(Buffer.concat(lines))), chunk('IEND', Buffer.alloc(0))]);
}

const rgba = (width: number, height: number, at: (x: number, y: number) => Pixel, filter = 0) => png(width, height, {
  depth: 8, colour: 6, filter,
  rows: (y) => Uint8Array.from(Array.from({ length: width }, (_, x) => { const [r, g, b, a = 255] = at(x, y); return [r, g, b, a]; }).flat()),
});

function jpeg(width: number, height: number, at: (x: number, y: number) => Pixel): Buffer {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(at(x, y).slice(0, 3) as number[], (y * width + x) * 4);
  return encode({ width, height, data }, 95).data;
}

/** `jpeg` with an EXIF block that says it was taken turned. */
function turned(bytes: Buffer, orientation: number): Buffer {
  const tiff = Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([bytes.subarray(0, 2), head, body, bytes.subarray(2)]);
}

/** What the small picture shows at the middle of each quarter, each channel as all or nothing. */
function seen(small: ReturnType<typeof smallPicture>): string[] {
  const { width, height, data } = decode(small!.bytes, { useTArray: true });
  return [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([x, y]) => {
    const at = (Math.floor(y * height) * width + Math.floor(x * width)) * 4;
    return [...data.subarray(at, at + 3)].map((v) => (v > 200 ? '1' : v < 55 ? '0' : '?')).join('');
  });
}
const AS_TAKEN = ['100', '010', '001', '111'];

describe('the small version of a picture', () => {
  it('is a JPEG of the same shape, at most SMALL_SIDE long and a small part of the whole', () => {
    const noisy = rgba(2000, 1000, (x, y) => { const [r, g, b] = quarters(2000, 1000)(x, y); const n = (x * 7919 + y * 104729) % 16; return [Math.abs(r - n), Math.abs(g - n), Math.abs(b - n)]; });
    const small = smallPicture(noisy, 'image/png');
    expect(small).toMatchObject({ mime: 'image/jpeg', width: SMALL_SIDE, height: SMALL_SIDE / 2 });
    expect(small!.bytes.length).toBeLessThan(40_000);
    expect(small!.bytes.length).toBeLessThan(noisy.length / 5);
    expect(seen(small)).toEqual(AS_TAKEN);
  });

  it('is never larger than the picture', () => {
    expect(smallPicture(rgba(40, 20, quarters(40, 20)), 'image/png')).toMatchObject({ width: 40, height: 20 });
  });

  it('keeps a line of one pixel a pixel wide', () => {
    expect(smallPicture(rgba(2000, 1, () => RED), 'image/png')).toMatchObject({ width: SMALL_SIDE, height: 1 });
  });

  it.each([0, 1, 2, 3, 4])('reads a PNG whose rows went through filter %i', (filter) => {
    expect(seen(smallPicture(rgba(64, 64, quarters(64, 64), filter), 'image/png'))).toEqual(AS_TAKEN);
  });

  it('shows what one can see through on white', () => {
    expect(seen(smallPicture(rgba(64, 64, () => [0, 0, 0, 0]), 'image/png'))).toEqual(['111', '111', '111', '111']);
  });

  const at = quarters(64, 64);
  const index = (x: number, y: number) => [RED, GREEN, BLUE, WHITE].indexOf(at(x, y));
  const palette = chunk('PLTE', Uint8Array.from([RED, GREEN, BLUE, WHITE].flatMap((p) => p.slice(0, 3) as number[])));
  const row = (of: (x: number) => number[]) => Uint8Array.from(Array.from({ length: 64 }, (_, x) => of(x)).flat());
  it.each([
    ['RGB', png(64, 64, { depth: 8, colour: 2, rows: (y) => row((x) => at(x, y).slice(0, 3) as number[]) }), AS_TAKEN],
    ['RGB of 16 bits', png(64, 64, { depth: 16, colour: 2, rows: (y) => row((x) => (at(x, y).slice(0, 3) as number[]).flatMap((v) => [v, 7])) }), AS_TAKEN],
    ['a palette', png(64, 64, { depth: 8, colour: 3, extra: [palette], rows: (y) => row((x) => [index(x, y)]) }), AS_TAKEN],
    ['a palette of 2 bits', png(64, 64, { depth: 2, colour: 3, extra: [palette], rows: (y) => Uint8Array.from({ length: 16 }, (_, i) => index(i * 4, y) * 0b01010101) }), AS_TAKEN],
    ['a palette one can see through', png(64, 64, { depth: 8, colour: 3, extra: [palette, chunk('tRNS', Uint8Array.from([0]))], rows: (y) => row((x) => [index(x, y)]) }), ['111', '010', '001', '111']],
    ['grey', png(64, 64, { depth: 8, colour: 0, rows: (y) => row((x) => [y < 32 && x < 32 ? 0 : 255]) }), ['000', '111', '111', '111']],
    ['black and white', png(64, 64, { depth: 1, colour: 0, rows: (y) => Uint8Array.from({ length: 8 }, (_, i) => (y < 32 && i < 4 ? 0 : 255)) }), ['000', '111', '111', '111']],
    ['grey one can see through', png(64, 64, { depth: 8, colour: 4, rows: (y) => row((x) => [0, y < 32 && x < 32 ? 255 : 0]) }), ['000', '111', '111', '111']],
  ])('reads a PNG in %s', (_, bytes, shown) => {
    expect(seen(smallPicture(bytes, 'image/png'))).toEqual(shown);
  });

  // The EXIF standard's table: which way up the camera was, and so where each corner belongs.
  it.each([
    [1, ['100', '010', '001', '111'], [360, 180]],
    [2, ['010', '100', '111', '001'], [360, 180]],
    [3, ['111', '001', '010', '100'], [360, 180]],
    [4, ['001', '111', '100', '010'], [360, 180]],
    [5, ['100', '001', '010', '111'], [180, 360]],
    [6, ['001', '100', '111', '010'], [180, 360]],
    [7, ['111', '010', '001', '100'], [180, 360]],
    [8, ['010', '111', '100', '001'], [180, 360]],
  ])('turns a photo taken with orientation %i upright', (orientation, shown, [width, height]) => {
    const small = smallPicture(turned(jpeg(800, 400, quarters(800, 400)), orientation), 'image/jpeg');
    expect(small).toMatchObject({ width, height });
    expect(seen(small)).toEqual(shown);
  });

  it('is none for a WebP, which nothing here can draw', () => {
    const webp = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoDAAIAAgA0JaQAA3AA/vuUAAA=', 'base64');
    expect(smallPicture(webp, 'image/webp')).toBeUndefined();
  });

  it.each([
    ['cut short', rgba(64, 64, at).subarray(0, 80)],
    ['of more bytes than its size says', png(4, 4, { depth: 8, colour: 6, rows: () => new Uint8Array(16) }, deflateSync(Buffer.alloc(50_000_000)))],
    ['of fewer', png(400, 400, { depth: 8, colour: 6, rows: () => new Uint8Array(1600) }, deflateSync(Buffer.alloc(100)))],
    ['of a colour type there is not', png(4, 4, { depth: 8, colour: 5 as 6, rows: () => new Uint8Array(16) })],
    ['whose palette is missing', png(4, 4, { depth: 8, colour: 3, rows: () => new Uint8Array(4) })],
    ['larger than an attachment may be', png(60_000, 60_000, { depth: 8, colour: 6, rows: () => new Uint8Array(4) }, deflateSync(Buffer.alloc(100)))],
  ])('is none for a damaged PNG: one %s', (_, bytes) => {
    expect(smallPicture(bytes, 'image/png')).toBeUndefined();
  });

  it('is none for a JPEG cut short in its header, and one that would keep the daemon busy', () => {
    const photo = jpeg(64, 64, at);
    expect(smallPicture(photo.subarray(0, 40), 'image/jpeg')).toBeUndefined();
    const scan = photo.indexOf(Buffer.from([0xff, 0xda]));
    const scans = Buffer.concat([photo.subarray(0, scan), ...Array.from({ length: 2000 }, () => photo.subarray(scan, -2)), photo.subarray(-2)]);
    const began = performance.now();
    expect(smallPicture(scans, 'image/jpeg')).toBeUndefined();
    expect(performance.now() - began).toBeLessThan(500);
  });

  it('gives up on a small JPEG made to take minutes', () => {
    const segment = (marker: number, body: number[]) => Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body]);
    const none = Array<number>(15).fill(0);
    // Each scan names its one component 255 times over, and says of every block that there is nothing in it: a run of 2^14 is 15 bits.
    const eight = '011111110111111'.repeat(8).match(/.{8}/g)!.map((bits) => parseInt(bits, 2));
    const run = Array.from({ length: 130 }, () => eight).flat();
    const bytes = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      segment(0xdb, [0, ...Array<number>(64).fill(1)]),
      segment(0xc2, [8, 2000 >> 8, 2000 & 255, 2000 >> 8, 2000 & 255, 1, 1, 0x11, 0]),
      segment(0xc4, [0x00, 1, ...none, 0]),
      segment(0xc4, [0x10, 1, ...none, 0xe0]),
      ...Array.from({ length: 8 }, () => Buffer.concat([segment(0xda, [255, ...Array.from({ length: 255 }, () => [1, 0]).flat(), 1, 255, 0x10]), Buffer.from(run)])),
      Buffer.from([0xff, 0xd9]),
    ]);
    const began = performance.now();
    expect(smallPicture(bytes, 'image/jpeg')).toBeUndefined();
    expect(performance.now() - began).toBeLessThan(5_000);
  });
});
