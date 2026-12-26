/**
 * What every part of the relay wire format (ADR-0088) shares: the result a
 * decoder returns, its refusal codes, the limits, and strict base64url.
 *
 * Pure: no I/O and no crypto, so the relay Worker and the iOS app can port it
 * line for line, and protocol/vectors/wire.json holds all three to one reading.
 */

/**
 * Why an input was refused. The codes are part of the contract: the vectors
 * name one per refusal, and the relay and the iOS app give the same one.
 */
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
  | 'stale'
  | 'expired'
  | 'expiry-too-far'
  | 'bad-relay-url';

export type WireResult<T> = { ok: true; value: T } | { ok: false; error: WireError; detail: string };

export const accept = <T>(value: T): WireResult<T> => ({ ok: true, value });
export const refuse = <T = never>(error: WireError, detail: string): WireResult<T> => ({ ok: false, error, detail });

/** Thrown by an encoder handed a value its own decoder would refuse. */
export class WireEncodeError extends Error {
  constructor(readonly error: WireError, detail: string) {
    super(`${error}: ${detail}`);
    this.name = 'WireEncodeError';
  }
}

export function encoded<T>(text: string, check: WireResult<T>): string {
  if (!check.ok) throw new WireEncodeError(check.error, check.detail);
  return text;
}

export const RELAY_LIMITS = {
  /** One Noise message, the most a DATA frame carries (Noise rev 34, section 3). */
  maxPayloadBytes: 65535,
  /** Tag, peer key and the largest payload. The relay closes with 1009 past it. */
  maxFrameBytes: 1 + 32 + 65535,
  maxControlBytes: 4096,
  maxPhones: 8,
  maxPushCiphertextBytes: 2048,
  /**
   * A padded push notice: Noise K adds a 32-byte ephemeral key and a 16-byte
   * tag, and 2048 - 48 rounded down to a multiple of 256 is 1792.
   */
  maxPushNoticeBytes: 1792,
  /** The body of a push request: the largest ciphertext in base64url, 2,731 characters, and what is beside it. */
  maxPushBodyBytes: 4096,
  /** How far a signed timestamp may be from the verifier's clock, either way. */
  authWindowSeconds: 60,
  pairingTtlSeconds: 300,
  // Text limits count UTF-8 bytes, which every implementation counts alike;
  // characters are UTF-16 units in JS and grapheme clusters in Swift.
  maxNameBytes: 64,
  maxTitleBytes: 120,
  maxBodyBytes: 400,
  maxSessionBytes: 128,
  maxWorkspaceBytes: 512,
} as const;

export const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

/** WebSocket close codes. 4000-4999 are the application's (RFC 6455, 7.4.2). */
export const RELAY_CLOSE = {
  normal: 1000,
  goingAway: 1001,
  tooBig: 1009,
  badFrame: 4000,
  /** A newer computer connection took the room. */
  replaced: 4001,
  /** The computer revoked this phone. */
  revoked: 4003,
  rateLimited: 4008,
  /** The pairing this phone connected under ended before the computer allowed it. */
  pairingEnded: 4010,
} as const;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Strict unpadded base64url: refuses padding, other alphabets and a last
 * character with stray low bits, so every byte string has one spelling and
 * a key compares equal as text.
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

/** True when `text` is base64url of exactly `length` bytes. */
export function isBase64urlOf(text: unknown, length: number): text is string {
  return typeof text === 'string' && fromBase64url(text)?.length === length;
}

/** A 32-byte public or private key: X25519 or Ed25519, which have the same size. */
export const isKey = (text: unknown): text is string => isBase64urlOf(text, 32);

export const isUnixSeconds = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Text of one line, with no control or direction characters. */
export const isLine = (maxBytes: number) => (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && utf8Length(value) <= maxBytes && ![...value].some((char) => isHiddenCodePoint(char.codePointAt(0) ?? 0));

/** A name a person gave a device. */
export const isDisplayName = isLine(RELAY_LIMITS.maxNameBytes);

/** C0 and C1 controls and the bidi marks and overrides that can disguise a name. */
function isHiddenCodePoint(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x200e || code === 0x200f
    || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

export type JsonObject = Record<string, unknown>;

export function parseObject(json: string): WireResult<JsonObject> {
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
export function firstDuplicateKey(json: string): string | undefined {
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

/**
 * Reads one field with a check. A field that is absent is `missing-field`
 * unless optional; a present one that fails is `bad-field`, or `bad-key` for
 * a key. Unknown fields are ignored so a newer writer's extra field does not
 * break an older reader.
 */
export class Fields {
  private failure: { error: WireError; detail: string } | undefined;

  constructor(private readonly object: JsonObject) {}

  get<T>(name: string, check: (value: unknown) => value is T, error: WireError = 'bad-field'): T {
    return this.read(name, check, error, false) as T;
  }

  optional<T>(name: string, check: (value: unknown) => value is T, error: WireError = 'bad-field'): T | undefined {
    return this.read(name, check, error, true);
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

/** Reads `v` first, so a later version is refused as such and not as bad fields. */
export function versioned(json: string): WireResult<Fields> {
  const parsed = parseObject(json);
  if (!parsed.ok) return parsed;
  if (parsed.value.v === undefined) return refuse('missing-field', 'no v');
  if (parsed.value.v !== 1) return refuse('unsupported-version', `version ${String(parsed.value.v)}`);
  return accept(new Fields(parsed.value));
}

/** A list check whose items all pass `item`. */
export const listOf = <T>(item: (value: unknown) => value is T) =>
  (value: unknown): value is T[] => Array.isArray(value) && value.every((entry) => item(entry));

export const oneOf = <T extends string>(...values: readonly T[]) =>
  (value: unknown): value is T => typeof value === 'string' && (values as readonly string[]).includes(value);

export const isTrue = (test: (value: string) => boolean) =>
  (value: unknown): value is string => typeof value === 'string' && test(value);

export const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

/** The first repeated item, if any. */
export function firstDuplicate(values: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return undefined;
}
