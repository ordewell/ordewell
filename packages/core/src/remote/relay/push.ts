/**
 * Push (ADR-0088): the JSON bodies of the official push endpoint, and the
 * notice a computer seals to a phone with Noise K. The endpoint sees a
 * credential and ciphertext; Apple sees ciphertext; only the phone reads the
 * notice.
 */
import {
  type WireResult, Fields, RELAY_LIMITS, encoded, fromBase64url, isBase64urlOf, isTrue, isUnixSeconds, oneOf, parseObject, refuse,
  utf8Length, versioned,
} from './codec';

/** The push endpoint is on the official relay, whichever relay carries the sessions. */
export const OFFICIAL_PUSH_URL = 'https://relay.ordewell.ai';

export type PushMessage =
  /** Phone to endpoint: its APNs device token, in hex. */
  | { type: 'push.register'; token: string; environment: 'production' | 'sandbox' }
  /** Endpoint to phone: what a computer needs to push to it. Opaque. */
  | { type: 'push.credential'; credential: string }
  /** Computer to endpoint: a sealed notice for the phone holding this credential. */
  | { type: 'push.send'; credential: string; ciphertext: string; collapse?: string }
  | { type: 'push.unregister'; credential: string };

export const PUSH_KINDS = ['needs-you', 'failed', 'blocked', 'finished'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** What a computer seals to a phone. The phone drops one whose id it has seen or whose ts is a week old. */
export interface PushNotice {
  v: 1;
  /** 16 random bytes. */
  id: string;
  ts: number;
  kind: PushKind;
  title: string;
  body: string;
  /** The session to open on tap. */
  session?: string;
}

/** A notice is padded with spaces to a multiple of this before it is sealed, so its size says little. */
export const PUSH_NOTICE_BUCKET = 256;

export const isPushCredential = isTrue((text) => /^[A-Za-z0-9_-]{16,256}$/.test(text));
const isApnsToken = isTrue((text) => /^([0-9a-f]{2}){32,100}$/.test(text));
const isCollapse = isTrue((text) => /^[A-Za-z0-9_-]{1,64}$/.test(text));
const isCiphertext = isTrue((text) => (fromBase64url(text)?.length ?? 0) > 0);
const isTitle = isTrue((text) => text.length > 0 && utf8Length(text) <= RELAY_LIMITS.maxTitleBytes);
const isBody = isTrue((text) => text.length > 0 && utf8Length(text) <= RELAY_LIMITS.maxBodyBytes);
const isSession = isTrue((text) => /^[\x21-\x7e]+$/.test(text) && text.length <= RELAY_LIMITS.maxSessionBytes);

export function decodePushMessage(json: string): WireResult<PushMessage> {
  const parsed = parseObject(json);
  if (!parsed.ok) return parsed;
  const { type } = parsed.value;
  const f = new Fields(parsed.value);
  switch (type) {
    case undefined:
      return refuse('missing-field', 'no type');
    case 'push.register': {
      const token = f.get('token', isApnsToken);
      const environment = f.get('environment', oneOf('production', 'sandbox'));
      return f.result(() => ({ type, token, environment }));
    }
    case 'push.credential':
    case 'push.unregister': {
      const credential = f.get('credential', isPushCredential);
      return f.result(() => ({ type, credential }));
    }
    case 'push.send': {
      const credential = f.get('credential', isPushCredential);
      const ciphertext = f.get('ciphertext', isCiphertext);
      const collapse = f.optional('collapse', isCollapse);
      if (ciphertext && (fromBase64url(ciphertext)?.length ?? 0) > RELAY_LIMITS.maxPushCiphertextBytes) {
        return refuse('too-large', `ciphertext over ${RELAY_LIMITS.maxPushCiphertextBytes} bytes`);
      }
      return f.result(() => ({ type, credential, ciphertext, ...(collapse === undefined ? {} : { collapse }) }));
    }
    default:
      return refuse('unknown-type', `push type ${String(type)}`);
  }
}

export function encodePushMessage(message: PushMessage): string {
  const json = JSON.stringify(message);
  return encoded(json, decodePushMessage(json));
}

export function decodePushNotice(json: string): WireResult<PushNotice> {
  // Within its own limits each field fits, but JSON escapes (a control
  // character is six bytes) can take the whole past what seals into a push.
  // The bucket divides the limit, so padding never crosses it.
  const size = utf8Length(json);
  if (size > RELAY_LIMITS.maxPushNoticeBytes) return refuse('too-large', `${size} bytes, over ${RELAY_LIMITS.maxPushNoticeBytes}`);
  const read = versioned(json);
  if (!read.ok) return read;
  const f = read.value;
  const id = f.get('id', (value): value is string => isBase64urlOf(value, 16));
  const ts = f.get('ts', isUnixSeconds);
  const kind = f.get('kind', oneOf(...PUSH_KINDS));
  const title = f.get('title', isTitle);
  const body = f.get('body', isBody);
  const session = f.optional('session', isSession);
  return f.result(() => ({ v: 1, id, ts, kind, title, body, ...(session === undefined ? {} : { session }) }));
}

/** The notice's plaintext, padded to {@link PUSH_NOTICE_BUCKET}; JSON allows the trailing spaces. */
export function encodePushNotice(notice: PushNotice): string {
  const json = JSON.stringify(notice);
  const length = utf8Length(json);
  const padded = json + ' '.repeat((PUSH_NOTICE_BUCKET - (length % PUSH_NOTICE_BUCKET)) % PUSH_NOTICE_BUCKET);
  return encoded(padded, decodePushNotice(padded));
}
