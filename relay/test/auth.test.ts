import { describe, expect, it } from 'vitest';
import vectors from '../../protocol/vectors/wire.json';
import { verifySignature } from '../src/auth';
import { decodeAuth } from '../src/codec';

interface AuthValid { name: string; header: string; host: string; signer: string }
const valid = (vectors as unknown as { auth: { valid: AuthValid[] } }).auth.valid;

// The vectors were signed once, by node:crypto, so WebCrypto here is an independent check of both.
describe('verifySignature', () => {
  it.each(valid.map((v) => [v.name, v] as const))('accepts the signature in the vector: %s', async (_name, v) => {
    const auth = decodeAuth(v.header);
    expect(auth.ok && (await verifySignature(auth.value, v.host))).toBe(true);
  });

  it.each(valid.map((v) => [v.name, v] as const))('refuses it for another relay: %s', async (_name, v) => {
    const auth = decodeAuth(v.header);
    expect(auth.ok && (await verifySignature(auth.value, `other.${v.host}`))).toBe(false);
  });

  it('refuses a signature with one bit changed', async () => {
    const [v] = valid;
    const auth = decodeAuth(v.header);
    if (!auth.ok) throw new Error('vector did not decode');
    const flipped = `${auth.value.sig.startsWith('A') ? 'B' : 'A'}${auth.value.sig.slice(1)}`;
    expect(await verifySignature({ ...auth.value, sig: flipped }, v.host)).toBe(false);
  });

  it('refuses a key that is not on the curve instead of throwing', async () => {
    const [v] = valid;
    const auth = decodeAuth(v.header);
    if (!auth.ok) throw new Error('vector did not decode');
    // 32 bytes of 0xff is not a valid Ed25519 point encoding.
    const bad = Buffer.alloc(32, 0xff).toString('base64url');
    expect(await verifySignature({ ...auth.value, key: bad }, v.host)).toBe(false);
  });
});
