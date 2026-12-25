import { createDecipheriv } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodePairingUri, fromBase64url, groupTypedCode, makeTypedCode, sealUnderCode, type PairingInvite } from '../../..';

// The same file the relay and the iOS app test against (protocol/README.md).
interface Sealed { name: string; code: string; uri: string; expires: number; address: string; key: string; sealed: string }
const vectors = JSON.parse(readFileSync(join(__dirname, '../../../../../../protocol/vectors/code.json'), 'utf8')) as { sealed: Sealed[] };

function inviteOf({ uri, expires }: Sealed): PairingInvite {
  const invite = decodePairingUri(uri, expires - 1);
  if (!invite.ok) throw new Error(invite.detail);
  return invite.value;
}

describe('a pairing code to type (ADR-0088)', () => {
  it.each(vectors.sealed.map((v) => [v.name, v] as const))('%s: seals the invite and finds its address as the vector has them', async (_name, v) => {
    expect(await sealUnderCode(v.code, inviteOf(v))).toEqual({ address: v.address, sealed: v.sealed });
  });

  it('says nothing by its length: any invite is 1,024 bytes and a tag', async () => {
    const [v] = vectors.sealed;
    const invite = inviteOf(v);
    const { address, sealed } = (await sealUnderCode(v.code, { ...invite, name: 'é'.repeat(32) }))!;
    const bytes = Buffer.from(fromBase64url(sealed)!);
    expect(bytes).toHaveLength(1040);
    const open = createDecipheriv('aes-256-gcm', Buffer.from(v.key, 'hex'), Buffer.alloc(12));
    open.setAAD(Buffer.from(address, 'base64url'));
    open.setAuthTag(bytes.subarray(1024));
    const text = Buffer.concat([open.update(bytes.subarray(0, 1024)), open.final()]).toString();
    expect(decodePairingUri(text.trimEnd(), v.expires - 1)).toMatchObject({ ok: true, value: { name: 'é'.repeat(32) } });
  });

  it('seals none that does not fit, as with a relay whose path is very long', async () => {
    const invite = inviteOf(vectors.sealed[0]);
    expect(await sealUnderCode(vectors.sealed[0].code, { ...invite, relay: `wss://relay.example/${'a'.repeat(1024)}` })).toBeUndefined();
  });

  it('is twelve characters, each of the 32 as likely as another, and never the same', () => {
    const codes = Array.from({ length: 4000 }, makeTypedCode);
    for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);
    expect(new Set(codes).size).toBe(4000);
    const seen = new Map<string, number>();
    for (const char of codes.join('')) seen.set(char, (seen.get(char) ?? 0) + 1);
    expect(seen.size).toBe(32);
    // 1,500 of each are expected, with a standard deviation of 38.
    for (const [char, count] of seen) expect(Math.abs(count - 1500), char).toBeLessThan(300);
  });

  it('is shown in three groups of four', () => {
    expect(groupTypedCode('K7QF9MXT3RDW')).toEqual(['K7QF', '9MXT', '3RDW']);
  });
});
