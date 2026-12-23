import { describe, expect, it } from 'vitest';
import { CHANNEL_LIMITS, MAX_ATTACHMENT_UPLOAD_BODY_BYTES, MAX_FRAME_BODY, decodeChannelMessage, encodeChannelMessage, type WireResult } from '../../..';
import { bytesOf, messageOf, plain, vectors } from './vectors';

const ok = <T>(result: WireResult<T>): T => {
  if (!result.ok) throw new Error(`refused: ${result.error} (${result.detail})`);
  return result.value;
};

describe('channel messages (channel.json messages)', () => {
  it('are version 1', () => {
    expect(vectors.version).toBe(1);
  });

  it.each(vectors.messages.valid.map((v) => [v.name, v] as const))('%s: decodes and round-trips', (_name, v) => {
    const bytes = bytesOf(v);
    const message = ok(decodeChannelMessage(bytes, v.sender));
    expect(plain(message)).toEqual(plain(v.decoded));
    const again = encodeChannelMessage(messageOf(v.decoded));
    expect(plain(ok(decodeChannelMessage(again, v.sender)))).toEqual(plain(v.decoded));
    // A message with no JSON has one encoding.
    if (v.text === undefined) expect(Buffer.from(again).equals(Buffer.from(bytes))).toBe(true);
  });

  it.each(vectors.messages.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    const result = decodeChannelMessage(bytesOf(v), v.sender);
    expect(result.ok ? 'accepted' : result.error).toBe(v.error);
  });

  it('fit one Noise frame each', () => {
    expect(CHANNEL_LIMITS.maxMessageBytes).toBe(MAX_FRAME_BODY);
  });

  it('carry the largest body the daemon takes', () => {
    expect(CHANNEL_LIMITS.maxBodyBytes).toBeGreaterThanOrEqual(MAX_ATTACHMENT_UPLOAD_BODY_BYTES);
  });

  it('will not encode a message it would refuse', () => {
    expect(() => encodeChannelMessage({ kind: 'call', id: 1, method: 'GET', path: '/api/../x' })).toThrow(/bad-field/);
    expect(() => encodeChannelMessage({ kind: 'end', id: 1, data: new Uint8Array(CHANNEL_LIMITS.maxPieceBytes + 1) })).toThrow(/too-large/);
    expect(() => encodeChannelMessage({ kind: 'stream', id: 2 ** 32, path: '/ws/session/s' })).toThrow(/bad-field/);
    expect(() => encodeChannelMessage({ kind: 'credit', id: 1, bytes: 2 ** 32 })).toThrow(/bad-field/);
  });

  it('takes a path up to its limit and no further', () => {
    const path = (length: number) => `/api/${'a'.repeat(length - 5)}`;
    const call = (length: number) => bytesOf({ hex: '0300000001', text: JSON.stringify({ method: 'GET', path: path(length) }) });
    expect(decodeChannelMessage(call(16384), 'phone').ok).toBe(true);
    expect(decodeChannelMessage(call(16385), 'phone')).toMatchObject({ ok: false, error: 'bad-field' });
  });
});
