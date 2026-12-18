/**
 * The frames inside a relay WebSocket (ADR-0088). Every binary message is one
 * frame, and its first byte says whose it is: DATA is end-to-end ciphertext the
 * relay forwards without reading, CONTROL is plaintext JSON between the relay
 * and the computer about the room itself.
 */
import {
  type JsonObject, type WireResult, Fields, RELAY_LIMITS, WireEncodeError, accept, firstDuplicate, fromBase64url,
  isBase64urlOf, isBoolean, isKey, isTrue, isUnixSeconds, listOf, refuse, toBase64url,
} from './codec';

export const FRAME_TAG = { data: 0x01, control: 0x02 } as const;

/** Who put a frame on the socket being read. */
export type RelaySender = 'computer' | 'phone' | 'relay';

export type ControlMessage =
  /** The computer's whole allow list, sent on every connect: the room keeps exactly these phones. */
  | { type: 'allowlist'; phones: string[] }
  | { type: 'allow'; phone: string }
  /** Removes the phone and closes its sockets with `revoked`. */
  | { type: 'revoke'; phone: string }
  /** Lets one phone not yet allowed connect with this pairing id until `expires`. One at a time. */
  | { type: 'pairing.open'; pairing: string; expires: number }
  | { type: 'pairing.close'; pairing: string }
  /** To the computer once it is in: the room's allow list and which phones are connected. */
  | { type: 'ready'; allowed: string[]; online: string[] }
  /** A peer connected or left: a phone, to the computer; the computer, to a phone. */
  | { type: 'presence'; peer: string; online: boolean }
  /** A DATA frame the computer addressed to a phone that is not connected was dropped. */
  | { type: 'undeliverable'; peer: string }
  | { type: 'error'; code: string; detail?: string };

export type ControlType = ControlMessage['type'];

/**
 * `peer` is the other end's relay key: a phone addresses its computer (the
 * room), the computer addresses one phone. The relay rewrites it when it
 * forwards, so the computer reads which phone sent a frame and a phone reads
 * the room.
 */
export type RelayFrame =
  | { kind: 'data'; peer: string; payload: Uint8Array }
  | { kind: 'control'; message: ControlMessage };

/** Which control frames each side may send. A phone sends none. */
const SENDERS: Record<ControlType, RelaySender> = {
  allowlist: 'computer',
  allow: 'computer',
  revoke: 'computer',
  'pairing.open': 'computer',
  'pairing.close': 'computer',
  ready: 'relay',
  presence: 'relay',
  undeliverable: 'relay',
  error: 'relay',
};

const isPairingId = (value: unknown): value is string => isBase64urlOf(value, 16);
const isKeyList = listOf(isKey);
const isErrorCode = isTrue((code) => /^[a-z][a-z-]{0,63}$/.test(code));
const isDetail = isTrue((detail) => detail.length <= 200);

export function decodeRelayFrame(bytes: Uint8Array, sender: RelaySender): WireResult<RelayFrame> {
  return decodeFrame(bytes, sender);
}

function decodeFrame(bytes: Uint8Array, sender: RelaySender | undefined): WireResult<RelayFrame> {
  if (bytes.length === 0) return refuse('empty', 'no bytes');
  if (bytes[0] === FRAME_TAG.data) return decodeData(bytes);
  if (bytes[0] === FRAME_TAG.control) return decodeControl(bytes.subarray(1), sender);
  return refuse('unknown-type', `frame tag ${bytes[0]}`);
}

function decodeData(bytes: Uint8Array): WireResult<RelayFrame> {
  if (bytes.length < 33) return refuse('malformed', 'no 32-byte peer');
  if (bytes.length === 33) return refuse('empty', 'no payload');
  if (bytes.length > RELAY_LIMITS.maxFrameBytes) return refuse('too-large', `${bytes.length - 33} payload bytes`);
  return accept({ kind: 'data', peer: toBase64url(bytes.subarray(1, 33)), payload: bytes.subarray(33) });
}

function decodeControl(body: Uint8Array, sender: RelaySender | undefined): WireResult<RelayFrame> {
  if (body.length > RELAY_LIMITS.maxControlBytes) return refuse('too-large', `${body.length} control bytes`);
  let object: unknown;
  try {
    object = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return refuse('malformed', 'not UTF-8 JSON');
  }
  if (typeof object !== 'object' || object === null || Array.isArray(object)) return refuse('malformed', 'not a JSON object');
  const { type } = object as JsonObject;
  if (type === undefined) return refuse('missing-field', 'no type');
  if (typeof type !== 'string' || !Object.hasOwn(SENDERS, type)) return refuse('unknown-type', `control type ${String(type)}`);
  const known = type as ControlType;
  if (sender !== undefined && SENDERS[known] !== sender) return refuse('not-allowed-from-sender', `${sender} may not send ${known}`);
  const message = readControl(known, new Fields(object as JsonObject));
  return message.ok ? accept({ kind: 'control', message: message.value }) : message;
}

function readControl(type: ControlType, f: Fields): WireResult<ControlMessage> {
  switch (type) {
    case 'allowlist': {
      const phones = keyList(f, 'phones');
      return f.result(() => ({ type, phones }));
    }
    case 'allow':
    case 'revoke': {
      const phone = f.key('phone');
      return f.result(() => ({ type, phone }));
    }
    case 'pairing.open': {
      const pairing = f.get('pairing', isPairingId);
      const expires = f.get('expires', isUnixSeconds);
      return f.result(() => ({ type, pairing, expires }));
    }
    case 'pairing.close': {
      const pairing = f.get('pairing', isPairingId);
      return f.result(() => ({ type, pairing }));
    }
    case 'ready': {
      const allowed = keyList(f, 'allowed');
      const online = keyList(f, 'online');
      return f.result(() => ({ type, allowed, online }));
    }
    case 'presence': {
      const peer = f.key('peer');
      const online = f.get('online', isBoolean);
      return f.result(() => ({ type, peer, online }));
    }
    case 'undeliverable': {
      const peer = f.key('peer');
      return f.result(() => ({ type, peer }));
    }
    case 'error': {
      const code = f.get('code', isErrorCode);
      const detail = f.optional('detail', isDetail);
      return f.result(() => ({ type, code, ...(detail === undefined ? {} : { detail }) }));
    }
  }
}

/** A list of phone keys: no repeats, and no more than a room holds. */
function keyList(f: Fields, name: string): string[] {
  const keys = f.get(name, isKeyList, 'bad-key');
  if (!keys) return [];
  if (firstDuplicate(keys)) f.fail('duplicate', `${name} lists a phone twice`);
  if (keys.length > RELAY_LIMITS.maxPhones) f.fail('too-many-phones', `${name} lists ${keys.length} phones`);
  return keys;
}

/** The bytes of a frame. Throws {@link WireEncodeError} for one no side may send. */
export function encodeRelayFrame(frame: RelayFrame): Uint8Array {
  let bytes: Uint8Array;
  if (frame.kind === 'data') {
    const peer = fromBase64url(frame.peer);
    if (peer?.length !== 32) throw new WireEncodeError('bad-key', 'peer is not a 32-byte key');
    bytes = new Uint8Array(33 + frame.payload.length);
    bytes[0] = FRAME_TAG.data;
    bytes.set(peer, 1);
    bytes.set(frame.payload, 33);
  } else {
    const json = new TextEncoder().encode(JSON.stringify(frame.message));
    bytes = new Uint8Array(1 + json.length);
    bytes[0] = FRAME_TAG.control;
    bytes.set(json, 1);
  }
  const check = decodeFrame(bytes, undefined);
  if (!check.ok) throw new WireEncodeError(check.error, check.detail);
  return bytes;
}
