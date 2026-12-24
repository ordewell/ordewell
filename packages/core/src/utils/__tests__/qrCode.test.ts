import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import decodeQR from 'qr/decode.js';
import { describe, expect, it } from 'vitest';
import { decodePairingUri } from '../../remote';
import { qrCode } from '../qrCode';

/** protocol/vectors/wire.json: the codes the iPhone app's parser is held to as well. */
const { pairingUri } = JSON.parse(readFileSync(resolve(__dirname, '../../../../../protocol/vectors/wire.json'), 'utf8')) as {
  pairingUri: { valid: Array<{ name: string; uri: string; now: number; decoded: unknown }> };
};

/** The code as a camera would see it: `pixels` to a module, with the four light modules a scanner is owed around it. */
function scan(modules: readonly (readonly boolean[])[], pixels = 4, margin = 4): string {
  const side = (modules.length + 2 * margin) * pixels;
  const data = new Uint8Array(side * side * 4).fill(255);
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const dark = modules[Math.floor(y / pixels) - margin]?.[Math.floor(x / pixels) - margin];
      if (dark) data.fill(0, (y * side + x) * 4, (y * side + x) * 4 + 3);
    }
  }
  return decodeQR({ width: side, height: side, data }, { timeLimit: 5_000 });
}

describe('qrCode', () => {
  it.each(pairingUri.valid)('draws a pairing code a scanner reads back unchanged: $name', ({ uri, now, decoded }) => {
    const read = scan(qrCode(uri));

    expect(read).toBe(uri);
    expect(decodePairingUri(read, now)).toEqual({ ok: true, value: decoded });
  });

  it('is square and has no margin of its own', () => {
    const modules = qrCode('ordewell://pair?v=1');

    expect(modules.every((row) => row.length === modules.length)).toBe(true);
    // The finder pattern starts in the very corner.
    expect(modules[0]!.slice(0, 8)).toEqual([true, true, true, true, true, true, true, false]);
  });

  it('keeps an everyday pairing code narrow enough for an 80 column terminal', () => {
    const uri = `ordewell://pair?v=1&relay=${encodeURIComponent('wss://ordewell-relay.someones-name.workers.dev')}&room=${'r'.repeat(43)}&noise=${'n'.repeat(43)}`
      + `&id=${'i'.repeat(22)}&secret=${'s'.repeat(43)}&exp=1797500300&name=${encodeURIComponent("Ada's MacBook Pro")}`;
    expect(qrCode(uri).length + 4).toBeLessThanOrEqual(80);
  });
});
