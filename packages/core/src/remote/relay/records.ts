/**
 * The files every daemon on a computer shares under `~/.ordewell/e2e/` (0700),
 * each 0600 (ADR-0088): the computer's identity, its paired phones and a pending
 * pairing. Only their shape is here; reading, writing and locking them is the
 * daemon's.
 */
import {
  type WireResult, Fields, RELAY_LIMITS, accept, encoded, firstDuplicate, isBase64urlOf, isDisplayName, isKey, isTrue, isUnixSeconds, refuse,
  versioned,
} from './codec';
import { isPushCredential } from './push';

export const E2E_DIR = 'e2e';
export const IDENTITY_FILE = 'identity.json';
export const DEVICES_FILE = 'devices.json';
export const PAIRING_DIR = 'pairing';

export interface KeyPair {
  public: string;
  /** An X25519 scalar or an Ed25519 seed, 32 bytes. */
  private: string;
}

/** `identity.json`: the computer's two key pairs, made once and shared by every daemon. */
export interface ComputerIdentity {
  v: 1;
  createdAt: string;
  /** X25519, the Noise static key phones encrypt to. */
  noise: KeyPair;
  /** Ed25519, which signs relay connects and names the room. */
  relay: KeyPair;
}

export interface PairedPhone {
  /** 16 random bytes, what Remove names. */
  id: string;
  name: string;
  /** The phone's X25519 Noise static key: a handshake from any other is refused. */
  noise: string;
  /** The phone's Ed25519 relay key, which the computer allows in its room. */
  relay: string;
  pairedAt: string;
  /** The phone's push credential, handed over end to end, once it has one. */
  push?: string;
}

/**
 * `devices.json`, re-read on every handshake and watched by the daemon holding
 * the relay link, so a Remove reaches every daemon and every live session at once.
 */
export interface PairedPhones {
  v: 1;
  phones: PairedPhone[];
}

/** `pairing/<id>.json`: deleted when a phone uses it or when it expires. */
export interface PendingPairing {
  v: 1;
  id: string;
  secret: string;
  expires: number;
}

const isIsoTime = isTrue((text) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(text) && !Number.isNaN(Date.parse(text)));
const isKeyPair = (value: unknown): value is KeyPair =>
  typeof value === 'object' && value !== null && isKey((value as KeyPair).public) && isKey((value as KeyPair).private);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const fileText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export function decodeComputerIdentity(json: string): WireResult<ComputerIdentity> {
  const read = versioned(json);
  if (!read.ok) return read;
  const f = read.value;
  const createdAt = f.get('createdAt', isIsoTime);
  const noise = f.get('noise', isKeyPair, 'bad-key');
  const relay = f.get('relay', isKeyPair, 'bad-key');
  return f.result(() => ({
    v: 1, createdAt, noise: { public: noise.public, private: noise.private }, relay: { public: relay.public, private: relay.private },
  }));
}

export function encodeComputerIdentity(identity: ComputerIdentity): string {
  const text = fileText(identity);
  return encoded(text, decodeComputerIdentity(text));
}

export function decodePairedPhones(json: string): WireResult<PairedPhones> {
  const read = versioned(json);
  if (!read.ok) return read;
  const f = read.value;
  const list = f.get('phones', Array.isArray);
  const phones: PairedPhone[] = [];
  for (const item of list ?? []) {
    if (!isObject(item)) return refuse('bad-field', 'a phone is not an object');
    const phone = decodePhone(item);
    if (!phone.ok) return phone;
    phones.push(phone.value);
  }
  for (const field of ['id', 'noise', 'relay'] as const) {
    if (firstDuplicate(phones.map((phone) => phone[field]))) return refuse('duplicate', `two phones share a ${field}`);
  }
  // The whole list goes to the relay as one allowlist frame, which a room caps.
  if (phones.length > RELAY_LIMITS.maxPhones) return refuse('too-many-phones', `${phones.length} phones`);
  return f.result(() => ({ v: 1, phones }));
}

function decodePhone(item: Record<string, unknown>): WireResult<PairedPhone> {
  const f = new Fields(item);
  const id = f.get('id', (value): value is string => isBase64urlOf(value, 16));
  const name = f.get('name', isDisplayName);
  const noise = f.key('noise');
  const relay = f.key('relay');
  const pairedAt = f.get('pairedAt', isIsoTime);
  const push = f.optional('push', isPushCredential);
  return f.result(() => ({ id, name, noise, relay, pairedAt, ...(push === undefined ? {} : { push }) }));
}

export function encodePairedPhones(phones: PairedPhones): string {
  const text = fileText(phones);
  return encoded(text, decodePairedPhones(text));
}

export function decodePendingPairing(json: string): WireResult<PendingPairing> {
  const read = versioned(json);
  if (!read.ok) return read;
  const f = read.value;
  const id = f.get('id', (value): value is string => isBase64urlOf(value, 16));
  const secret = f.get('secret', (value): value is string => isBase64urlOf(value, 32));
  const expires = f.get('expires', isUnixSeconds);
  return f.result(() => ({ v: 1, id, secret, expires }));
}

/**
 * Refuses a pairing the computer must not pair under at `nowSeconds`, by its
 * own clock: the relay may admit any phone, so the five minutes are kept here.
 * One that expires further ahead than a pairing lives was not made now; the
 * clock went back, and the computer refuses it too.
 */
export function checkPendingPairing(pairing: PendingPairing, nowSeconds: number): WireResult<PendingPairing> {
  if (nowSeconds >= pairing.expires) return refuse('expired', `expired ${nowSeconds - pairing.expires} s ago`);
  if (pairing.expires - nowSeconds > RELAY_LIMITS.pairingTtlSeconds) return refuse('expiry-too-far', `expires ${pairing.expires - nowSeconds} s from now`);
  return accept(pairing);
}

export function encodePendingPairing(pairing: PendingPairing): string {
  const text = fileText(pairing);
  return encoded(text, decodePendingPairing(text));
}
