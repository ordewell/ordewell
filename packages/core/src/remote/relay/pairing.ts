/**
 * The pairing QR code (ADR-0088): a URI the computer shows and the phone's
 * camera opens, with everything the phone needs to pair and nothing the relay
 * learns. It never passes through the relay but sealed under a code a person
 * types (`remote/noise/typedCode.ts`).
 */
import {
  type WireResult, RELAY_LIMITS, accept, encoded, isBase64urlOf, isDisplayName, isKey, refuse,
} from './codec';

export const PAIRING_URI_PREFIX = 'ordewell://pair?';
export const OFFICIAL_RELAY_URL = 'wss://relay.ordewell.ai';

export interface PairingInvite {
  /** The relay's WebSocket base URL; the connect endpoint is under it. */
  relay: string;
  /** The computer's Ed25519 relay public key, which names its room. */
  room: string;
  /** The computer's X25519 Noise static public key. */
  noise: string;
  /** 16 random bytes naming this pending pairing. The relay sees it. */
  pairing: string;
  /** 32 random bytes, the Noise psk. Only the QR code carries it, or an invite sealed under a typed code. */
  secret: string;
  /** Unix seconds; the invite is refused from this second on. */
  expires: number;
  /** The computer's name, so the phone can ask which one it is about to pair with. */
  name?: string;
}

/** The parameters in the order the computer writes them. */
const PARAMS = ['v', 'relay', 'room', 'noise', 'id', 'secret', 'exp', 'name'] as const;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Labels of a-z, 0-9 and hyphens; an IPv4 address is four of them, which the URL parser has already checked. */
const RELAY_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
/** Segments of RFC 3986's pchar less `%` and `@`, none of them empty. */
const RELAY_PATH = /^(?:\/[A-Za-z0-9\-._~!$&'()*+,;=:]+)*$/;

export function decodePairingUri(uri: string, nowSeconds: number): WireResult<PairingInvite> {
  if (!uri.startsWith(PAIRING_URI_PREFIX)) return refuse('malformed', 'not an ordewell://pair URI');
  const params = new Map<string, string>();
  let last = -1;
  for (const part of uri.slice(PAIRING_URI_PREFIX.length).split('&')) {
    const at = part.indexOf('=');
    const name = at > 0 ? part.slice(0, at) : '';
    const index = (PARAMS as readonly string[]).indexOf(name);
    // In the computer's order, so a repeat or a reordering is refused too: one invite has one URI.
    if (index <= last) return refuse('malformed', `unknown, repeated or reordered parameter ${JSON.stringify(name)}`);
    last = index;
    const raw = part.slice(at + 1);
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return refuse('malformed', `${name} is not percent-encoded`);
    }
    if (encodeURIComponent(value) !== raw) return refuse('malformed', `${name} is not percent-encoded as encodeURIComponent writes it`);
    params.set(name, value);
  }
  const absent = PARAMS.find((name) => name !== 'name' && !params.has(name));
  if (absent === 'v') return refuse('missing-field', 'no v');
  if (params.get('v') !== '1') return refuse('unsupported-version', `version ${params.get('v')}`);
  if (absent) return refuse('missing-field', `no ${absent}`);
  const get = (name: (typeof PARAMS)[number]) => params.get(name) as string;

  const relayProblem = relayUrlProblem(get('relay'));
  if (relayProblem) return refuse('bad-relay-url', relayProblem);
  if (!isKey(get('room'))) return refuse('bad-key', 'room is not a 32-byte key');
  if (!isKey(get('noise'))) return refuse('bad-key', 'noise is not a 32-byte key');
  if (!isBase64urlOf(get('id'), 16)) return refuse('bad-field', 'id is not 16 bytes');
  if (!isBase64urlOf(get('secret'), 32)) return refuse('bad-field', 'secret is not 32 bytes');
  if (!/^(0|[1-9][0-9]*)$/.test(get('exp')) || !Number.isSafeInteger(Number(get('exp')))) return refuse('bad-field', 'exp is not unix seconds');
  const expires = Number(get('exp'));
  const name = params.get('name');
  if (name !== undefined && !isDisplayName(name)) return refuse('bad-field', 'name is not a display name');
  if (nowSeconds >= expires) return refuse('expired', `expired ${nowSeconds - expires} s ago`);
  // The computer makes an invite valid for the TTL. More than that past the
  // phone's clock, allowing for skew, is an invite no computer of ours made.
  if (expires - nowSeconds > RELAY_LIMITS.pairingTtlSeconds + RELAY_LIMITS.authWindowSeconds) {
    return refuse('expiry-too-far', `expires ${expires - nowSeconds} s from now`);
  }
  return accept({
    relay: get('relay'), room: get('room'), noise: get('noise'), pairing: get('id'), secret: get('secret'), expires,
    ...(name === undefined ? {} : { name }),
  });
}

/** The URI to put in the QR code. */
export function encodePairingUri(invite: PairingInvite): string {
  const uri = `${PAIRING_URI_PREFIX}v=1&relay=${encodeURIComponent(invite.relay)}&room=${invite.room}&noise=${invite.noise}`
    + `&id=${invite.pairing}&secret=${invite.secret}&exp=${invite.expires}`
    + (invite.name === undefined ? '' : `&name=${encodeURIComponent(invite.name)}`);
  return encoded(uri, decodePairingUri(uri, invite.expires - 1));
}

/**
 * Why `url` is not a relay base URL, or undefined when it is one: `wss://`
 * (plain `ws://` to loopback only, for development), a host and an optional
 * path, with no credentials, query, fragment or trailing slash, written as
 * the URL parser writes it, so one relay has one spelling. The iPhone app has
 * no such parser and takes only the hosts and paths it can tell are canonical
 * (`PairingInvite.relayURLProblem`), so those are the ones: a code with any
 * other is one no phone can use.
 */
export function relayUrlProblem(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'not a URL';
  }
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return 'not a WebSocket URL';
  if (parsed.protocol === 'ws:' && !LOOPBACK.has(parsed.hostname)) return 'plain ws:// is for a relay on this computer only';
  if (parsed.username || parsed.password || parsed.search || parsed.hash || url.endsWith('/')) return 'has credentials, a query, a fragment or a trailing slash';
  const path = parsed.pathname === '/' ? '' : parsed.pathname;
  if (`${parsed.protocol}//${parsed.host}${path}` !== url) return 'not written canonically';
  if (parsed.hostname !== '[::1]' && (!RELAY_HOST.test(parsed.hostname) || /(?:^|\.)0x[^.]*$/.test(parsed.hostname))) {
    return 'its host is not a name of letters, digits and hyphens or an IPv4 address';
  }
  if (parsed.port === '0') return 'port 0 is no port to connect to';
  if (!RELAY_PATH.test(path)) return 'its path has an empty part, an escape or a character an iPhone does not take';
  return undefined;
}

/** The authority a client signs for this relay (`relayAuthSigningString`'s host). */
export function relayHostOf(relayUrl: string): string {
  return new URL(relayUrl).host;
}
