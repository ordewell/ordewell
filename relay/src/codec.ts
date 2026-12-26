/**
 * The relay's reading of the wire format (ADR-0088): the connect header and
 * the frames inside a WebSocket. A port of core's codec
 * (packages/core/src/remote/relay), which this folder cannot import, kept to
 * what the relay needs. test/codec.test.ts runs protocol/vectors/wire.json
 * through it, the same file core's tests read, so the two cannot drift.
 *
 * And the two requests about a typed code, held to protocol/vectors/code.json,
 * and the three about push, held to wire.json too.
 *
 * Pure: no I/O and no crypto. The signature check is auth.ts.
 */

/** Why an input was refused. The vectors name one per refusal. */
export type WireError =
  | 'malformed'
  | 'empty'
  | 'unsupported-version'
  | 'missing-field'
  | 'bad-field'
  | 'bad-key'
  | 'unknown-type'
  | 'not-allowed-from-sender'
  | 'too-large'
  | 'duplicate'
  | 'too-many-phones'
  | 'stale';

export type WireResult<T> = { ok: true; value: T } | { ok: false; error: WireError; detail: string };

const accept = <T>(value: T): WireResult<T> => ({ ok: true, value });
const refuse = <T = never>(error: WireError, detail: string): WireResult<T> => ({ ok: false, error, detail });

export const LIMITS = {
  /** One Noise message, the most a DATA frame carries. */
  maxPayloadBytes: 65535,
  /** Tag, peer key and the largest payload. The relay closes with 1009 past it. */
  maxFrameBytes: 1 + 32 + 65535,
  maxControlBytes: 4096,
  maxPhones: 8,
  /** How far a signed timestamp may be from the relay's clock, either way. */
  authWindowSeconds: 60,
  /** The header is a few hundred bytes; a longer one is refused unread. */
  maxHeaderBytes: 1024,
  /** An invite sealed under a typed code: 1,024 bytes and a tag. */
  sealedInviteBytes: 1024 + 16,
  /** The largest request about a typed code is some 1,500. */
  maxCodeBodyBytes: 2048,
  maxPushBodyBytes: 4096,
  maxPushCiphertextBytes: 2048,
} as const;

/** WebSocket close codes. 4000-4999 are the application's (RFC 6455, 7.4.2). */
export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  tooBig: 1009,
  badFrame: 4000,
  /** A newer connection for the same key took the place. */
  replaced: 4001,
  /** The computer revoked this phone. */
  revoked: 4003,
  rateLimited: 4008,
  /** The pairing this phone connected under ended before the computer allowed it. */
  pairingEnded: 4010,
} as const;

// ---- base64url -------------------------------------------------------------

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Strict unpadded base64url: refuses padding, other alphabets and a last
 * character with stray low bits, so a byte string has one spelling and a key
 * compares equal as text.
 */
export function fromBase64url(text: string): Uint8Array | undefined {
  if (!B64URL.test(text) || text.length % 4 === 1) return undefined;
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const char of text) {
    value = ((value << 6) | ALPHABET.indexOf(char)) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >> bits) & 0xff;
    }
  }
  if (value & ((1 << bits) - 1)) return undefined;
  return out;
}

export function toBase64url(bytes: Uint8Array): string {
  let text = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      text += ALPHABET[(value >> bits) & 63];
    }
  }
  if (bits > 0) text += ALPHABET[(value << (6 - bits)) & 63];
  return text;
}

const isBase64urlOf = (text: unknown, length: number): text is string =>
  typeof text === 'string' && fromBase64url(text)?.length === length;

/** A 32-byte key: an Ed25519 relay key. */
export const isKey = (text: unknown): text is string => isBase64urlOf(text, 32);

// ---- the connect header ----------------------------------------------------

export const AUTH_HEADER = 'Ordewell-Relay-Auth';
export const AUTH_CONTEXT = 'ordewell-relay-auth/1';

export type Role = 'computer' | 'phone';

const ACTIONS = ['connect', 'push.register', 'push.send', 'push.unregister'] as const;
export type Action = (typeof ACTIONS)[number];

export interface Auth {
  action: Action;
  role: Role;
  /** The room: the computer's relay public key. Only `connect` names one. */
  room?: string;
  /** The signer's relay public key. A computer's is its room. */
  key: string;
  /** Unix seconds when it was signed. */
  ts: number;
  /** 16 random bytes, fresh for each request. */
  nonce: string;
  /** Set by a phone that connects to pair, before it is allowed. */
  pairing?: string;
  /** SHA-256 of the request body, for the push requests. */
  body?: string;
  sig: string;
}

const ORDER = ['v', 'action', 'role', 'room', 'key', 'ts', 'nonce', 'pairing', 'body', 'sig'] as const;
const REQUIRED = ['action', 'role', 'key', 'ts', 'nonce', 'sig'] as const;
const SEPARATOR = '; ';
const DECIMAL = /^(0|[1-9][0-9]*)$/;

const PUSH_ROLE: Record<Exclude<Action, 'connect'>, Role> = {
  'push.register': 'phone',
  'push.send': 'computer',
  'push.unregister': 'phone',
};

export function decodeAuth(header: string): WireResult<Auth> {
  const fields = new Map<string, string>();
  let last = -1;
  for (const part of header.split(SEPARATOR)) {
    const match = /^([a-z]+)=([^;\s]+)$/.exec(part);
    const rank = match ? ORDER.indexOf(match[1] as (typeof ORDER)[number]) : -1;
    if (!match || rank <= last) return refuse('malformed', `not a field in order: ${JSON.stringify(part.slice(0, 32))}`);
    last = rank;
    fields.set(match[1], match[2]);
  }
  if (fields.get('v') === undefined) return refuse('malformed', 'no v first');
  if (fields.get('v') !== '1') return refuse('unsupported-version', `version ${fields.get('v')}`);
  const absent = REQUIRED.find((name) => !fields.has(name));
  if (absent) return refuse('missing-field', `no ${absent}`);
  return checkFields(fields);
}

function checkFields(fields: Map<string, string>): WireResult<Auth> {
  const action = fields.get('action') as Action;
  const role = fields.get('role') as Role;
  const { room, key, ts, nonce, pairing, body, sig } = Object.fromEntries(fields) as Record<string, string | undefined>;
  if (!ACTIONS.includes(action)) return refuse('bad-field', `unknown action ${action}`);
  if (role !== 'computer' && role !== 'phone') return refuse('bad-field', `unknown role ${role}`);
  if (!isKey(key)) return refuse('bad-key', 'key is not a 32-byte key');
  if (room !== undefined && !isKey(room)) return refuse('bad-key', 'room is not a 32-byte key');
  if (!DECIMAL.test(ts ?? '') || !Number.isSafeInteger(Number(ts))) return refuse('bad-field', 'ts is not unix seconds');
  if (!isBase64urlOf(nonce, 16)) return refuse('bad-field', 'nonce is not 16 bytes');
  if (pairing !== undefined && !isBase64urlOf(pairing, 16)) return refuse('bad-field', 'pairing is not 16 bytes');
  if (body !== undefined && !isBase64urlOf(body, 32)) return refuse('bad-field', 'body is not a SHA-256');
  if (!isBase64urlOf(sig, 64)) return refuse('bad-field', 'sig is not 64 bytes');

  if (action === 'connect') {
    if (room === undefined) return refuse('missing-field', 'connect names no room');
    if (body !== undefined) return refuse('bad-field', 'connect has no body');
    if (role === 'computer' && key !== room) return refuse('bad-field', 'a computer connects to its own room only');
    if (role === 'computer' && pairing !== undefined) return refuse('bad-field', 'a computer does not pair');
    if (role === 'phone' && key === room) return refuse('bad-field', 'a phone key is not a room');
  } else {
    if (room !== undefined || pairing !== undefined) return refuse('bad-field', `${action} names no room or pairing`);
    if (body === undefined) return refuse('missing-field', `${action} signs its body`);
    if (role !== PUSH_ROLE[action]) return refuse('bad-field', `${action} comes from a ${PUSH_ROLE[action]}`);
  }
  return accept({
    action, role, ...(room === undefined ? {} : { room }), key, ts: Number(ts), nonce,
    ...(pairing === undefined ? {} : { pairing }), ...(body === undefined ? {} : { body }), sig,
  } as Auth);
}

/**
 * The exact bytes (as UTF-8) the client signs: `host` is the relay's
 * authority as the client dialled it, so a signature for one relay does not
 * open a room on another. An absent field is written `-`.
 */
export function signingString(auth: Omit<Auth, 'sig'>, host: string): string {
  return [
    AUTH_CONTEXT, host, auth.action, auth.role, auth.room ?? '-', auth.key, String(auth.ts), auth.nonce,
    auth.pairing ?? '-', auth.body ?? '-',
  ].join('\n');
}

/** Refuses a header signed more than the window away from `nowSeconds`, either way. */
export function checkAuthTime(auth: Auth, nowSeconds: number): WireResult<Auth> {
  const skew = Math.abs(nowSeconds - auth.ts);
  return skew > LIMITS.authWindowSeconds ? refuse('stale', `signed ${skew} s away from now`) : accept(auth);
}

// ---- frames ----------------------------------------------------------------

export const FRAME_TAG = { data: 0x01, control: 0x02 } as const;

/** Who put a frame on the socket being read. The relay's own are the ones it writes. */
export type Sender = 'computer' | 'phone' | 'relay';

export type ControlMessage =
  /** The computer's whole allow list, sent on every connect. */
  | { type: 'allowlist'; phones: string[] }
  | { type: 'allow'; phone: string }
  /** Removes the phone and closes its sockets with `revoked`. */
  | { type: 'revoke'; phone: string }
  | { type: 'pairing.open'; pairing: string; expires: number }
  | { type: 'pairing.close'; pairing: string }
  /** To the computer once it is in. */
  | { type: 'ready'; allowed: string[]; online: string[] }
  /** A phone came or went (to the computer); the computer did (to a phone). */
  | { type: 'presence'; peer: string; online: boolean }
  /** A DATA frame the computer addressed to a phone that is not connected was dropped. */
  | { type: 'undeliverable'; peer: string }
  | { type: 'error'; code: string; detail?: string };

type ControlType = ControlMessage['type'];

/**
 * `peer` is the other end's relay key: a phone addresses its computer (the
 * room), the computer addresses one phone. The relay rewrites it when it
 * forwards.
 */
export type RelayFrame =
  | { kind: 'data'; peer: string; payload: Uint8Array }
  | { kind: 'control'; message: ControlMessage };

/** Which control frames each side may send. A phone sends none. */
const SENDERS: Record<ControlType, Sender> = {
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

type JsonObject = Record<string, unknown>;

/**
 * Reads `bytes` as one frame. With a `sender`, a control frame that side may
 * not send is refused (`not-allowed-from-sender`); without one, any is read.
 */
export function decodeFrame(bytes: Uint8Array, sender?: Sender): WireResult<RelayFrame> {
  if (bytes.length === 0) return refuse('empty', 'no bytes');
  if (bytes[0] === FRAME_TAG.data) return decodeData(bytes);
  if (bytes[0] === FRAME_TAG.control) return decodeControl(bytes.subarray(1), sender);
  return refuse('unknown-type', `frame tag ${bytes[0]}`);
}

function decodeData(bytes: Uint8Array): WireResult<RelayFrame> {
  if (bytes.length < 33) return refuse('malformed', 'no 32-byte peer');
  if (bytes.length === 33) return refuse('empty', 'no payload');
  if (bytes.length > LIMITS.maxFrameBytes) return refuse('too-large', `${bytes.length - 33} payload bytes`);
  return accept({ kind: 'data', peer: toBase64url(bytes.subarray(1, 33)), payload: bytes.subarray(33) });
}

function decodeControl(body: Uint8Array, sender: Sender | undefined): WireResult<RelayFrame> {
  if (body.length > LIMITS.maxControlBytes) return refuse('too-large', `${body.length} control bytes`);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return refuse('malformed', 'not UTF-8');
  }
  const parsed = parseObject(text);
  if (!parsed.ok) return parsed;
  const { type } = parsed.value;
  if (type === undefined) return refuse('missing-field', 'no type');
  if (typeof type !== 'string' || !Object.hasOwn(SENDERS, type)) return refuse('unknown-type', `control type ${String(type)}`);
  const known = type as ControlType;
  if (sender !== undefined && SENDERS[known] !== sender) return refuse('not-allowed-from-sender', `${sender} may not send ${known}`);
  const message = readControl(known, parsed.value);
  return message.ok ? accept({ kind: 'control', message: message.value }) : message;
}

/** What `POST /v1/code` takes: a sealed invite to keep, or the address of one to give. */
export type CodeRequest =
  | { type: 'code.leave'; address: string; sealed: string }
  | { type: 'code.take'; address: string };

export function decodeCodeRequest(json: string): WireResult<CodeRequest> {
  const parsed = parseObject(json);
  if (!parsed.ok) return parsed;
  const { type, address, sealed } = parsed.value;
  if (type === undefined) return refuse('missing-field', 'no type');
  if (type !== 'code.leave' && type !== 'code.take') return refuse('unknown-type', 'no request about a typed code');
  if (address === undefined) return refuse('missing-field', 'no address');
  if (!isBase64urlOf(address, 32)) return refuse('bad-field', 'address is not 32 bytes');
  if (type === 'code.take') return accept({ type, address });
  if (sealed === undefined) return refuse('missing-field', 'nothing sealed');
  if (!isBase64urlOf(sealed, LIMITS.sealedInviteBytes)) return refuse('bad-field', `sealed is not ${LIMITS.sealedInviteBytes} bytes`);
  return accept({ type, address, sealed });
}

/** What the three push routes take (ADR-0088, "Push"). */
export type PushRequest =
  /** A phone's: Apple's device token, in hex. */
  | { type: 'push.register'; token: string; environment: PushEnvironment }
  /** A computer's: a sealed notice for the phone that gave it this credential. */
  | { type: 'push.send'; credential: string; ciphertext: string; collapse?: string }
  | { type: 'push.unregister'; credential: string };

/** Which of Apple's two services a device token is for. */
export type PushEnvironment = 'production' | 'sandbox';

const matches = (pattern: RegExp) => (value: unknown): value is string => typeof value === 'string' && pattern.test(value);
const isDeviceToken = matches(/^([0-9a-f]{2}){32,100}$/);
const isCredential = matches(/^[A-Za-z0-9_-]{16,256}$/);
const isCollapse = matches(/^[A-Za-z0-9_-]{1,64}$/);
const isEnvironment = (value: unknown): value is PushEnvironment => value === 'production' || value === 'sandbox';
const isCiphertext = (value: unknown): value is string => typeof value === 'string' && (fromBase64url(value)?.length ?? 0) > 0;

export function decodePushRequest(json: string): WireResult<PushRequest> {
  const parsed = parseObject(json);
  if (!parsed.ok) return parsed;
  const { type } = parsed.value;
  const f = new Fields(parsed.value);
  switch (type) {
    case undefined:
      return refuse('missing-field', 'no type');
    case 'push.register': {
      const token = f.get('token', isDeviceToken);
      const environment = f.get('environment', isEnvironment);
      return f.result(() => ({ type, token, environment }));
    }
    case 'push.send': {
      const credential = f.get('credential', isCredential);
      const ciphertext = f.get('ciphertext', isCiphertext);
      const collapse = f.optional('collapse', isCollapse);
      if (ciphertext && (fromBase64url(ciphertext)?.length ?? 0) > LIMITS.maxPushCiphertextBytes) {
        return refuse('too-large', `ciphertext over ${LIMITS.maxPushCiphertextBytes} bytes`);
      }
      return f.result(() => ({ type, credential, ciphertext, ...(collapse === undefined ? {} : { collapse }) }));
    }
    case 'push.unregister': {
      const credential = f.get('credential', isCredential);
      return f.result(() => ({ type, credential }));
    }
    default:
      return refuse('unknown-type', 'no request about push');
  }
}

function parseObject(json: string): WireResult<JsonObject> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return refuse('malformed', 'not JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return refuse('malformed', 'not a JSON object');
  const repeated = firstDuplicateKey(json);
  if (repeated !== undefined) return refuse('malformed', `key ${JSON.stringify(repeated)} twice in one object`);
  return accept(value as JsonObject);
}

/**
 * The first key an object in `json`, already known to parse, names twice.
 * JSON.parse keeps the last and other parsers the first, so the wire refuses
 * both. Keys compare unescaped: `"a"` and `"\u0061"` are the same key.
 */
function firstDuplicateKey(json: string): string | undefined {
  // One entry per open object (its keys so far) or array (undefined).
  const open: (Set<string> | undefined)[] = [];
  let keyNext = false;
  for (let at = 0; at < json.length; at++) {
    const char = json[at];
    if (char === '"') {
      let end = at + 1;
      while (json[end] !== '"') end += json[end] === '\\' ? 2 : 1;
      const keys = open[open.length - 1];
      if (keyNext && keys) {
        const key = JSON.parse(json.slice(at, end + 1)) as string;
        if (keys.has(key)) return key;
        keys.add(key);
      }
      keyNext = false;
      at = end;
    } else if (char === '{') {
      open.push(new Set());
      keyNext = true;
    } else if (char === '[') {
      open.push(undefined);
    } else if (char === '}' || char === ']') {
      open.pop();
    } else if (char === ',') {
      keyNext = open[open.length - 1] !== undefined;
    }
  }
  return undefined;
}

/** Reads fields of one object; the first failure wins. Unknown fields are ignored. */
class Fields {
  failure: { error: WireError; detail: string } | undefined;

  constructor(private readonly object: JsonObject) {}

  get<T>(name: string, check: (value: unknown) => value is T, error: WireError = 'bad-field'): T {
    return this.read(name, check, error, false) as T;
  }

  optional<T>(name: string, check: (value: unknown) => value is T): T | undefined {
    return this.read(name, check, 'bad-field', true);
  }

  key(name: string): string {
    return this.get(name, isKey, 'bad-key');
  }

  fail(error: WireError, detail: string): void {
    this.failure ??= { error, detail };
  }

  result<T>(build: () => T): WireResult<T> {
    return this.failure ? refuse(this.failure.error, this.failure.detail) : accept(build());
  }

  private read<T>(name: string, check: (value: unknown) => value is T, error: WireError, optional: boolean): T | undefined {
    if (this.failure) return undefined;
    const value = this.object[name];
    if (value === undefined) {
      if (!optional) this.fail('missing-field', `no ${name}`);
      return undefined;
    }
    if (!check(value)) {
      this.fail(error, `${name} is not valid`);
      return undefined;
    }
    return value;
  }
}

const isPairingId = (value: unknown): value is string => isBase64urlOf(value, 16);
const isKeyList = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => isKey(entry));
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isUnixSeconds = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isErrorCode = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z-]{0,63}$/.test(value);
const isDetail = (value: unknown): value is string => typeof value === 'string' && value.length <= 200;

function readControl(type: ControlType, object: JsonObject): WireResult<ControlMessage> {
  const f = new Fields(object);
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
  if (new Set(keys).size !== keys.length) f.fail('duplicate', `${name} lists a phone twice`);
  if (keys.length > LIMITS.maxPhones) f.fail('too-many-phones', `${name} lists ${keys.length} phones`);
  return keys;
}

/** The bytes of a frame. Throws for one the relay would refuse to read: a bug in the caller. */
export function encodeFrame(frame: RelayFrame): Uint8Array {
  let bytes: Uint8Array;
  if (frame.kind === 'data') {
    const peer = fromBase64url(frame.peer);
    if (peer?.length !== 32) throw new Error('bad-key: peer is not a 32-byte key');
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
  const check = decodeFrame(bytes);
  if (!check.ok) throw new Error(`${check.error}: ${check.detail}`);
  return bytes;
}
