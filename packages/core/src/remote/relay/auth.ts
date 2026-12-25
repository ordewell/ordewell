/**
 * How a computer or a phone proves which relay key it holds before the relay
 * lets it into a room, or takes a push request from it (ADR-0088).
 *
 * The client signs a versioned string with its Ed25519 relay key and sends the
 * fields and the signature in one request header. The relay verifies it with
 * WebCrypto before it touches the room's Durable Object, and the room refuses
 * a connect whose nonce it saw inside the window: a computer's socket carries
 * CONTROL, which is not end to end, so a replay would take the room. The
 * nonce store is the relay's; this module checks only the shape and the time.
 */
import {
  type WireResult, RELAY_LIMITS, accept, encoded, isBase64urlOf, isKey, refuse,
} from './codec';

export const RELAY_AUTH_HEADER = 'Ordewell-Relay-Auth';
/** The first line of every signed string: what it is and which version. */
export const RELAY_AUTH_CONTEXT = 'ordewell-relay-auth/1';

export const RELAY_PATHS = {
  connect: '/v1/connect',
  /** Where a sealed invite is left and taken (ADR-0088, "A typed code"). Not signed. */
  code: '/v1/code',
  pushRegister: '/v1/push/register',
  pushSend: '/v1/push/send',
  pushUnregister: '/v1/push/unregister',
} as const;

export const RELAY_ACTIONS = ['connect', 'push.register', 'push.send', 'push.unregister'] as const;
export type RelayAction = (typeof RELAY_ACTIONS)[number];
export type RelayRole = 'computer' | 'phone';

export interface RelayAuth {
  action: RelayAction;
  role: RelayRole;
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
  /** Ed25519 signature over {@link relayAuthSigningString}. */
  sig: string;
}

/** The header's fields, in the one order a header may list them. */
const ORDER = ['v', 'action', 'role', 'room', 'key', 'ts', 'nonce', 'pairing', 'body', 'sig'] as const;
const REQUIRED = ['action', 'role', 'key', 'ts', 'nonce', 'sig'] as const;
const SEPARATOR = '; ';
const DECIMAL = /^(0|[1-9][0-9]*)$/;

const PUSH_ROLE: Record<Exclude<RelayAction, 'connect'>, RelayRole> = {
  'push.register': 'phone',
  'push.send': 'computer',
  'push.unregister': 'phone',
};

export function decodeRelayAuth(header: string): WireResult<RelayAuth> {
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

function checkFields(fields: Map<string, string>): WireResult<RelayAuth> {
  const action = fields.get('action') as RelayAction;
  const role = fields.get('role') as RelayRole;
  const { room, key, ts, nonce, pairing, body, sig } = Object.fromEntries(fields) as Record<string, string | undefined>;
  if (!RELAY_ACTIONS.includes(action)) return refuse('bad-field', `unknown action ${action}`);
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
  } as RelayAuth);
}

export function encodeRelayAuth(auth: RelayAuth): string {
  const values: Record<string, string | number | undefined> = { v: 1, ...auth };
  const header = ORDER.filter((name) => values[name] !== undefined).map((name) => `${name}=${values[name]}`).join(SEPARATOR);
  return encoded(header, decodeRelayAuth(header));
}

/**
 * The exact bytes (as UTF-8) the client signs and the relay verifies. `host`
 * is the relay's authority as the client dialled it (`relay.ordewell.ai`, or
 * `host:port`), so a signature for one relay does not open a room on another.
 * An absent field is written `-`.
 */
export function relayAuthSigningString(auth: Omit<RelayAuth, 'sig'>, host: string): string {
  return [
    RELAY_AUTH_CONTEXT, host, auth.action, auth.role, auth.room ?? '-', auth.key, String(auth.ts), auth.nonce,
    auth.pairing ?? '-', auth.body ?? '-',
  ].join('\n');
}

/** Refuses a header signed more than the window away from `nowSeconds`, either way. */
export function checkRelayAuthTime(auth: RelayAuth, nowSeconds: number): WireResult<RelayAuth> {
  const skew = Math.abs(nowSeconds - auth.ts);
  return skew > RELAY_LIMITS.authWindowSeconds ? refuse('stale', `signed ${skew} s away from now`) : accept(auth);
}
