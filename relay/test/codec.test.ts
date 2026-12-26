import { describe, expect, it } from 'vitest';
import vectors from '../../protocol/vectors/wire.json';
import {
  checkAuthTime,
  decodeAuth,
  decodeFrame,
  decodePushRequest,
  encodeFrame,
  fromBase64url,
  signingString,
  toBase64url,
  type RelayFrame,
  type Sender,
} from '../src/codec';

// The same file core's codec tests and the iOS app read (protocol/README.md):
// if the two codecs drift, one of these fails.

interface Fill { byte: string; count: number }
interface AuthValid { name: string; header: string; host: string; now: number; signingString: string; decoded: Record<string, unknown> }
interface AuthInvalid { name: string; header: string; error: string }
interface AuthStale extends AuthInvalid { now: number }
interface FrameVector { name: string; sender: Sender; hex: string; fill?: Fill }
interface FrameValid extends FrameVector {
  decoded: { kind: 'data'; peer: string; payload: string; payloadFill?: Fill } | { kind: 'control'; message: Record<string, unknown> };
}
interface FrameInvalid extends FrameVector { error: string }

const wire = vectors as unknown as {
  version: number;
  auth: { valid: AuthValid[]; invalid: AuthInvalid[]; stale: AuthStale[] };
  frames: { valid: FrameValid[]; invalid: FrameInvalid[] };
  push: { valid: { name: string; json: string; decoded: { type: string } }[]; invalid: { name: string; json: string; error: string }[] };
};

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const bytesOf = (text: string, fill?: Fill): Uint8Array => {
  const head = text.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [];
  const tail = fill ? new Array<number>(fill.count).fill(Number.parseInt(fill.byte, 16)) : [];
  return Uint8Array.from([...head, ...tail]);
};

function plain(frame: RelayFrame): unknown {
  return frame.kind === 'data' ? { kind: 'data', peer: frame.peer, payload: hex(frame.payload) } : frame;
}

function expected(decoded: FrameValid['decoded']): unknown {
  if (decoded.kind === 'control' || !decoded.payloadFill) return decoded;
  const { payloadFill, ...rest } = decoded;
  return { ...rest, payload: hex(bytesOf(decoded.payload, payloadFill)) };
}

describe('the shared wire vectors', () => {
  it('are version 1', () => {
    expect(wire.version).toBe(1);
  });
});

describe('the connect header', () => {
  it.each(wire.auth.valid.map((v) => [v.name, v] as const))('%s: decodes and signs the documented string', (_name, v) => {
    const decoded = decodeAuth(v.header);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.value).toEqual(v.decoded);
    expect(signingString(decoded.value, v.host)).toBe(v.signingString);
    expect(checkAuthTime(decoded.value, v.now).ok).toBe(true);
  });

  it.each(wire.auth.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    const decoded = decodeAuth(v.header);
    expect(decoded.ok ? 'accepted' : decoded.error).toBe(v.error);
  });

  it.each(wire.auth.stale.map((v) => [v.name, v] as const))('refuses %s as stale', (_name, v) => {
    const decoded = decodeAuth(v.header);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    const checked = checkAuthTime(decoded.value, v.now);
    expect(checked.ok ? 'accepted' : checked.error).toBe(v.error);
  });
});

describe('frames', () => {
  it.each(wire.frames.valid.map((v) => [v.name, v] as const))('%s: decodes and encodes back', (_name, v) => {
    const bytes = bytesOf(v.hex, v.fill);
    const frame = decodeFrame(bytes, v.sender);
    expect(frame.ok).toBe(true);
    if (!frame.ok) return;
    expect(plain(frame.value)).toEqual(expected(v.decoded));
    const again = encodeFrame(frame.value);
    const reread = decodeFrame(again, v.sender);
    expect(reread.ok && plain(reread.value)).toEqual(expected(v.decoded));
    // Data frames have one encoding; control frames carry JSON whose key order is the writer's.
    if (frame.value.kind === 'data') expect(hex(again)).toBe(hex(bytes));
  });

  it.each(wire.frames.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    const frame = decodeFrame(bytesOf(v.hex, v.fill), v.sender);
    expect(frame.ok ? 'accepted' : frame.error).toBe(v.error);
  });
});

describe('the push requests', () => {
  // The credential is what the relay answers with, and never reads.
  const read = wire.push.valid.filter(({ decoded }) => decoded.type !== 'push.credential');

  it.each(read.map((v) => [v.name, v] as const))('%s: decodes', (_name, v) => {
    expect(decodePushRequest(v.json)).toEqual({ ok: true, value: v.decoded });
  });

  it.each(wire.push.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    expect(decodePushRequest(v.json)).toMatchObject({ ok: false, error: v.error });
  });
});

describe('base64url', () => {
  it('round-trips a key and refuses a spelling with padding', () => {
    const key = wire.auth.valid[0].decoded.key as string;
    const bytes = fromBase64url(key);
    expect(bytes?.length).toBe(32);
    expect(toBase64url(bytes as Uint8Array)).toBe(key);
    expect(fromBase64url(`${key}=`)).toBeUndefined();
  });
});
