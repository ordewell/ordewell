import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RELAY_LIMITS,
  checkPendingPairing,
  checkRelayAuthTime,
  decodeComputerIdentity,
  decodePairedPhones,
  decodePairingUri,
  decodePendingPairing,
  decodePushMessage,
  decodePushNotice,
  decodeRelayAuth,
  decodeRelayFrame,
  encodeComputerIdentity,
  encodePairedPhones,
  encodePairingUri,
  encodePendingPairing,
  encodePushMessage,
  encodePushNotice,
  encodeRelayAuth,
  encodeRelayFrame,
  relayAuthSigningString,
  type RelayFrame,
  type RelaySender,
  type WireResult,
} from '../../..';
import { firstDuplicateKey } from '../codec';

// The same file the relay and the iOS app test against (protocol/README.md).
const VECTORS = join(__dirname, '../../../../../../protocol/vectors/wire.json');

interface Fill { byte: string; count: number }
interface Named { name: string }
interface Refused extends Named { error: string }
interface AuthValid extends Named { header: string; host: string; now: number; signingString: string; decoded: Record<string, unknown>; signer: string; requestBody?: string }
interface FrameVector extends Named { sender: RelaySender; hex: string; fill?: Fill }
interface FrameValid extends FrameVector { decoded: { kind: 'data'; peer: string; payload: string; payloadFill?: Fill } | { kind: 'control'; message: Record<string, unknown> } }
interface JsonValid extends Named { json: string; decoded: unknown }
interface JsonRefused extends Refused { json: string }
interface Vectors {
  version: number;
  auth: { valid: AuthValid[]; invalid: (Refused & { header: string })[]; stale: (Refused & { header: string; now: number })[] };
  frames: { valid: FrameValid[]; invalid: (FrameVector & Refused)[] };
  pairingUri: { valid: (Named & { uri: string; now: number; decoded: unknown })[]; invalid: (Refused & { uri: string; now: number })[] };
  computerIdentity: { valid: JsonValid[]; invalid: JsonRefused[] };
  pairedPhones: { valid: JsonValid[]; invalid: JsonRefused[] };
  pendingPairing: { valid: JsonValid[]; invalid: JsonRefused[]; stale: (JsonRefused & { now: number })[] };
  push: { valid: JsonValid[]; invalid: JsonRefused[] };
  pushNotice: { valid: JsonValid[]; invalid: JsonRefused[] };
}

const vectors = JSON.parse(readFileSync(VECTORS, 'utf8')) as Vectors;

const bytesOf = (hex: string, fill?: Fill): Uint8Array => {
  const head = Buffer.from(hex, 'hex');
  return fill ? Buffer.concat([head, Buffer.alloc(fill.count, Number.parseInt(fill.byte, 16))]) : head;
};

function ok<T>(result: WireResult<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.error} (${result.detail})`);
  return result.value;
}

function refusal<T>(result: WireResult<T>): string {
  return result.ok ? 'accepted' : result.error;
}

/** A frame as the vectors write it: bytes in hex, a peer key in base64url. */
function plain(frame: RelayFrame): unknown {
  return frame.kind === 'data'
    ? { kind: 'data', peer: frame.peer, payload: Buffer.from(frame.payload).toString('hex') }
    : frame;
}

function expected(decoded: FrameValid['decoded']): unknown {
  if (decoded.kind === 'control' || !decoded.payloadFill) return decoded;
  const { payloadFill, ...rest } = decoded;
  return { ...rest, payload: Buffer.from(bytesOf(decoded.payload, payloadFill)).toString('hex') };
}

describe('the wire vectors', () => {
  it('are version 1', () => {
    expect(vectors.version).toBe(1);
  });
});

describe('relay connect authentication', () => {
  it.each(vectors.auth.valid.map((v) => [v.name, v] as const))('%s: decodes, re-encodes exactly and signs the documented string', (_name, v) => {
    const auth = ok(decodeRelayAuth(v.header));
    expect(auth).toEqual(v.decoded);
    expect(encodeRelayAuth(auth)).toBe(v.header);
    expect(relayAuthSigningString(auth, v.host)).toBe(v.signingString);
    expect(ok(checkRelayAuthTime(auth, v.now))).toEqual(auth);
  });

  it.each(vectors.auth.valid.map((v) => [v.name, v] as const))('%s: carries an Ed25519 signature the signer made over that string', (_name, v) => {
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(v.signer, 'base64url')]);
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const sig = Buffer.from(String(v.decoded.sig), 'base64url');
    expect(verify(null, Buffer.from(v.signingString, 'utf8'), key, sig)).toBe(true);
    if (v.requestBody !== undefined) {
      expect(createHash('sha256').update(v.requestBody, 'utf8').digest('base64url')).toBe(v.decoded.body);
    }
  });

  it.each(vectors.auth.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    expect(refusal(decodeRelayAuth(v.header))).toBe(v.error);
  });

  it.each(vectors.auth.stale.map((v) => [v.name, v] as const))('refuses %s as stale', (_name, v) => {
    expect(refusal(checkRelayAuthTime(ok(decodeRelayAuth(v.header)), v.now))).toBe(v.error);
  });
});

describe('relay frames', () => {
  it.each(vectors.frames.valid.map((v) => [v.name, v] as const))('%s: decodes and round-trips', (_name, v) => {
    const bytes = bytesOf(v.hex, v.fill);
    const frame = ok(decodeRelayFrame(bytes, v.sender));
    expect(plain(frame)).toEqual(expected(v.decoded));
    const again = encodeRelayFrame(frame);
    expect(plain(ok(decodeRelayFrame(again, v.sender)))).toEqual(expected(v.decoded));
    // Data frames are binary and have one encoding; control frames carry JSON,
    // whose key order an implementation may choose (protocol/README.md).
    if (frame.kind === 'data') expect(Buffer.from(again).equals(Buffer.from(bytes))).toBe(true);
  });

  it.each(vectors.frames.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    expect(refusal(decodeRelayFrame(bytesOf(v.hex, v.fill), v.sender))).toBe(v.error);
  });

  it('will not encode a frame it would refuse to decode', () => {
    const peer = Buffer.alloc(32, 1).toString('base64url');
    expect(() => encodeRelayFrame({ kind: 'data', peer, payload: new Uint8Array(RELAY_LIMITS.maxPayloadBytes + 1) })).toThrow(/too-large/);
    expect(() => encodeRelayFrame({ kind: 'data', peer: 'short', payload: new Uint8Array(1) })).toThrow(/bad-key/);
  });
});

describe('the pairing QR payload', () => {
  it.each(vectors.pairingUri.valid.map((v) => [v.name, v] as const))('%s: decodes and re-encodes exactly', (_name, v) => {
    const invite = ok(decodePairingUri(v.uri, v.now));
    expect(invite).toEqual(v.decoded);
    expect(encodePairingUri(invite)).toBe(v.uri);
  });

  it.each(vectors.pairingUri.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    expect(refusal(decodePairingUri(v.uri, v.now))).toBe(v.error);
  });

  it('lives five minutes, so an invite made now is valid until then and not after', () => {
    const [first] = vectors.pairingUri.valid;
    const invite = ok(decodePairingUri(first.uri, first.now));
    const made = invite.expires - RELAY_LIMITS.pairingTtlSeconds;
    expect(decodePairingUri(first.uri, made).ok).toBe(true);
    expect(decodePairingUri(first.uri, invite.expires - 1).ok).toBe(true);
    expect(refusal(decodePairingUri(first.uri, invite.expires))).toBe('expired');
  });
});

const records = [
  ['the computer identity', vectors.computerIdentity, decodeComputerIdentity, encodeComputerIdentity],
  ['the paired phones', vectors.pairedPhones, decodePairedPhones, encodePairedPhones],
  ['a pending pairing', vectors.pendingPairing, decodePendingPairing, encodePendingPairing],
  ['a push endpoint body', vectors.push, decodePushMessage, encodePushMessage],
  ['a push notice', vectors.pushNotice, decodePushNotice, encodePushNotice],
] as const;

describe.each(records)('%s', (_what, group, decode, encode) => {
  const decodeAny = decode as (json: string) => WireResult<unknown>;
  const encodeAny = encode as (value: never) => string;

  it.each(group.valid.map((v) => [v.name, v] as const))('%s: decodes and round-trips', (_name, v) => {
    const value = ok(decodeAny(v.json));
    expect(value).toEqual(v.decoded);
    expect(ok(decodeAny(encodeAny(value as never)))).toEqual(v.decoded);
  });

  it.each(group.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    expect(refusal(decodeAny(v.json))).toBe(v.error);
  });
});

describe('a key twice in one object', () => {
  it('is found at any depth, its spelling unescaped', () => {
    expect(firstDuplicateKey('{"a":{"b":1,"b":2}}')).toBe('b');
    expect(firstDuplicateKey('{"a":[1,{"x":1}],"\\u0061":2}')).toBe('a');
  });

  it('is not seen in strings, arrays or sibling objects', () => {
    expect(firstDuplicateKey('{"a":"x\\",\\"a\\":1","b":[{"a":1},{"a":2}],"c":{},"d":["a","a"]}')).toBeUndefined();
    expect(firstDuplicateKey('{ "a" : 1 , "b" : { } , "e" : [ ] }')).toBeUndefined();
  });
});

describe('a pending pairing on the computer', () => {
  it.each(vectors.pendingPairing.stale.map((v) => [v.name, v] as const))('refuses %s by the computer\'s own clock', (_name, v) => {
    expect(refusal(checkPendingPairing(ok(decodePendingPairing(v.json)), v.now))).toBe(v.error);
  });

  it('is live from when it was made until the second it expires', () => {
    const pairing = ok(decodePendingPairing(vectors.pendingPairing.valid[0].json));
    expect(ok(checkPendingPairing(pairing, pairing.expires - RELAY_LIMITS.pairingTtlSeconds))).toEqual(pairing);
    expect(ok(checkPendingPairing(pairing, pairing.expires - 1))).toEqual(pairing);
    expect(refusal(checkPendingPairing(pairing, pairing.expires))).toBe('expired');
  });
});

describe('a push notice', () => {
  // Noise K adds an ephemeral key and an AEAD tag to the notice it seals.
  const sealed = (plaintext: string) => Buffer.byteLength(plaintext, 'utf8') + 32 + 16;

  it('seals within the push limit at the largest every field allows', () => {
    const notice = encodePushNotice({
      v: 1, id: '0NHS09TV1tfY2drb3N3e3w', ts: 1797500000, kind: 'needs-you', title: 'x'.repeat(120), body: '"'.repeat(400), session: 's'.repeat(128),
    });
    expect(Buffer.byteLength(notice, 'utf8')).toBeLessThanOrEqual(RELAY_LIMITS.maxPushNoticeBytes);
    expect(sealed(notice)).toBeLessThanOrEqual(RELAY_LIMITS.maxPushCiphertextBytes);
  });

  it('will not encode one that would seal past the push limit', () => {
    expect(() => encodePushNotice({
      v: 1, id: '0NHS09TV1tfY2drb3N3e3w', ts: 1797500000, kind: 'needs-you', title: '\u0000'.repeat(120), body: '\u0000'.repeat(400),
    })).toThrow(/too-large/);
  });
});
