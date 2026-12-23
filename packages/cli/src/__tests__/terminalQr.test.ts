import decodeQR from 'qr/decode.js';
import { describe, expect, it } from 'vitest';
import { terminalQr, terminalQrColumns } from '../terminalQr';

const URI = 'ordewell://pair?v=1&relay=wss%3A%2F%2Frelay.example.com%2Fordewell&room=ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ'
  + '&noise=iDGGuAC0HVzwQpaV2ps8xPMo680YSm5IL6V4wQPwbHc&id=EBESExQVFhcYGRobHB0eHw&secret=MDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZHSElKS0xNTk8&exp=1797500300';

/** What a terminal whose own background is `background` shows, 4 pixels to a column and 8 to a line, read by a scanner. */
function scan(lines: string[], background: number, padding = 10): string {
  const cells = lines.map((line) => {
    const row: Array<{ upper: number; lower: number }> = [];
    let [upper, lower] = [background, background];
    // eslint-disable-next-line no-control-regex
    for (const [, fg, bg, reset] of line.matchAll(/\x1b\[38;5;(\d+);48;5;(\d+)m|(\x1b\[0m)|▀/g)) {
      if (fg) [upper, lower] = [fg, bg].map((colour) => ({ 16: 0, 231: 255 })[colour!] ?? 128) as [number, number];
      else if (reset) [upper, lower] = [background, background];
      else row.push({ upper, lower });
    }
    return row;
  });
  const width = (cells[0]!.length + 2 * padding) * 4;
  const height = (cells.length + 2 * padding) * 8;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const cell = cells[Math.floor(y / 8) - padding]?.[Math.floor(x / 4) - padding];
      const shade = cell ? (y % 8 < 4 ? cell.upper : cell.lower) : background;
      data.fill(shade, (y * width + x) * 4, (y * width + x) * 4 + 3);
      data[(y * width + x) * 4 + 3] = 255;
    }
  }
  return decodeQR({ width, height, data }, { timeLimit: 5_000 });
}

describe('terminalQr', () => {
  it.each([['dark', 0], ['light', 255]])('scans on a %s terminal', (_theme, background) => {
    expect(scan(terminalQr(URI, 120)!, background)).toBe(URI);
  });

  it('scans in the narrowest window it takes, and is not drawn in a narrower one', () => {
    const columns = terminalQrColumns(URI);
    expect(columns).toBeLessThanOrEqual(80);
    expect(scan(terminalQr(URI, columns)!, 0)).toBe(URI);
    expect(terminalQr(URI, columns - 1)).toBeUndefined();
  });
});
