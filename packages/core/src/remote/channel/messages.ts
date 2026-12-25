/**
 * The messages a phone and a computer exchange inside a Noise session
 * (ADR-0090): one byte of kind, a 32-bit exchange id, then a body. Each fits
 * one Noise frame, so no call or stream holds the channel for longer than one.
 *
 * Pure, and held with the iOS app's port to protocol/vectors/channel.json.
 * What the phone sends is untrusted, so the decoder is strict: a message
 * either side could not have meant ends the channel.
 */
import type { HttpMethod } from '../../daemonRoutes';
import {
  type JsonObject, type WireResult, Fields, WireEncodeError, accept, isTrue, listOf, oneOf, parseObject, refuse, utf8Length,
} from '../relay/codec';

export const CHANNEL_VERSION = 1;

const HEADER_BYTES = 5;

export const CHANNEL_LIMITS = {
  /** What one Noise frame carries (`MAX_FRAME_BODY`): a message never spans two. */
  maxMessageBytes: 65518,
  maxPieceBytes: 65518 - HEADER_BYTES,
  /**
   * The most the computer puts in one piece, though a phone reads any up to
   * `maxPieceBytes`. A relay may compress what it hands the phone, which makes
   * ciphertext longer, and iOS ends the connection for a message whose
   * compressed length is over the largest frame. By zlib's own bound for its
   * smallest tables (an eighth and a 64th more) this stays under it.
   */
  maxAnswerPieceBytes: 56 * 1024,
  /** Bytes of one exchange a side may send before the other grants more. */
  windowBytes: 256 * 1024,
  /** Calls and streams a phone may have open at once. */
  maxOpen: 64,
  /** Request bodies still arriving, together. Over the daemon's largest, an attachment upload's. */
  maxBodyBytes: 32 * 1024 * 1024,
  /** One answer's body, or one frame of a stream. */
  maxAnswerBytes: 64 * 1024 * 1024,
  /** Stream frames waiting behind the one on its way; one more closes the stream as `behind`. */
  maxBacklogBytes: 1024 * 1024,
  maxPathBytes: 16384,
  maxDetailBytes: 512,
  maxVersions: 16,
} as const;

/** Which end wrote a message. */
export type ChannelSender = 'computer' | 'phone';

/**
 * Why an exchange, or with id 0 the channel, ended. A reader treats a code it
 * does not know as `failed`, so one can be added.
 */
export type ChannelCloseCode =
  /** The phone no longer wants it. What the daemon already took is not undone. */
  | 'cancelled'
  /** The daemon closed the stream's socket; `socket` is its close code. */
  | 'ended'
  /** Not something a phone may open. */
  | 'refused'
  /** The phone read a stream too slowly: it opens it again, from a snapshot. */
  | 'behind'
  | 'too-large'
  /** The daemon that holds the session was not reached: a call was not made, and the phone says so. */
  | 'unavailable'
  | 'failed'
  // The channel's own, with id 0.
  /** The peer broke the protocol; `detail` is the `ChannelViolation`. */
  | 'protocol'
  /** No channel version in common. */
  | 'version'
  /** One side's daemon contract is too old for the other. */
  | 'contract'
  /** The daemon is stopping, or another took the relay link. */
  | 'going-away';

export type ChannelMessage =
  | { kind: 'hello'; versions: number[]; contract: number; since: number }
  | { kind: 'welcome'; version: number; contract: number; since: number }
  /** `body` is the request body's length, when one follows. */
  | { kind: 'call'; id: number; method: HttpMethod; path: string; body?: number }
  | { kind: 'stream'; id: number; path: string }
  | { kind: 'answer'; id: number; status: number }
  /** A piece of a body or of a stream's frame; `end` is its last. */
  | { kind: 'more' | 'end'; id: number; data: Uint8Array }
  | { kind: 'credit'; id: number; bytes: number }
  | { kind: 'close'; id: number; code: string; detail?: string; socket?: number }
  | { kind: 'ping' }
  | { kind: 'pong' };

type Kind = ChannelMessage['kind'];

/** Each kind's byte, who may send it, and whether it is about the channel (id 0) or an exchange. */
const KINDS: Record<Kind, { tag: number; from: ChannelSender | 'both'; about: 'channel' | 'exchange' | 'either' }> = {
  hello: { tag: 0x01, from: 'phone', about: 'channel' },
  welcome: { tag: 0x02, from: 'computer', about: 'channel' },
  call: { tag: 0x03, from: 'phone', about: 'exchange' },
  stream: { tag: 0x04, from: 'phone', about: 'exchange' },
  answer: { tag: 0x05, from: 'computer', about: 'exchange' },
  more: { tag: 0x06, from: 'both', about: 'exchange' },
  end: { tag: 0x07, from: 'both', about: 'exchange' },
  credit: { tag: 0x08, from: 'both', about: 'exchange' },
  close: { tag: 0x09, from: 'both', about: 'either' },
  ping: { tag: 0x0a, from: 'phone', about: 'channel' },
  pong: { tag: 0x0b, from: 'computer', about: 'channel' },
};

const KIND_OF = new Map((Object.keys(KINDS) as Kind[]).map((kind) => [KINDS[kind].tag, kind]));

const isMethod = oneOf<HttpMethod>('GET', 'POST', 'PUT', 'PATCH', 'DELETE');
const isCloseCode = isTrue((code) => /^[a-z][a-z-]{0,63}$/.test(code));
const isDetail = isTrue((detail) => utf8Length(detail) <= CHANNEL_LIMITS.maxDetailBytes);

const intBetween = (low: number, high: number) => (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= low && (value as number) <= high;

const isPositive = intBetween(1, Number.MAX_SAFE_INTEGER);
const isStatus = intBetween(200, 599);
const isSocketCode = intBetween(1000, 4999);
const isUint32 = intBetween(1, 0xffffffff);
const isPositiveList = listOf(isPositive);

// RFC 3986's pchar, and "/" and "?" in the query: what a client's encodeURIComponent and URLSearchParams write.
const TARGET = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*(?:\?(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*)?$/;
// A letter, a digit or one of `-._~` written as an escape, which encodeURIComponent never does.
const NEEDLESS_ESCAPE = /%(?:2[DE]|3[0-9]|4[1-9A-F]|5[0-9AF]|6[1-9A-F]|7[0-9AE])/i;

/**
 * A request target with one spelling, which the daemon reads as written. A URL
 * parser would turn `//host`, a dot segment or a backslash into another path
 * or host than the one a phone's access was judged by, and a router would read
 * `%73` as the `s` the judge did not see, so none is taken.
 */
export function isChannelPath(path: string, root: '/api/' | '/ws/'): boolean {
  if (path.length > CHANNEL_LIMITS.maxPathBytes || !path.startsWith(root) || !TARGET.test(path)) return false;
  const route = path.split('?', 1)[0];
  return !NEEDLESS_ESCAPE.test(route) && route.split('/').slice(1).every((segment) => !['', '.', '..'].includes(segment));
}

export function decodeChannelMessage(bytes: Uint8Array, sender: ChannelSender): WireResult<ChannelMessage> {
  if (bytes.length === 0) return refuse('empty', 'no bytes');
  if (bytes.length > CHANNEL_LIMITS.maxMessageBytes) return refuse('too-large', `${bytes.length} bytes`);
  const kind = KIND_OF.get(bytes[0]);
  if (kind === undefined) return refuse('unknown-type', `kind ${bytes[0]}`);
  if (bytes.length < HEADER_BYTES) return refuse('malformed', 'no exchange id');
  const { from, about } = KINDS[kind];
  if (from !== 'both' && from !== sender) return refuse('not-allowed-from-sender', `the ${sender} may not send ${kind}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const id = view.getUint32(1);
  if (about !== 'either' && (id === 0) !== (about === 'channel')) return refuse('bad-field', `${kind} with id ${id}`);
  const body = bytes.subarray(HEADER_BYTES);
  switch (kind) {
    case 'ping':
    case 'pong':
      return body.length === 0 ? accept({ kind }) : refuse('malformed', `${kind} with a body`);
    case 'more':
      return body.length > 0 ? accept({ kind, id, data: body }) : refuse('empty', 'an empty piece with more to follow');
    case 'end':
      return accept({ kind, id, data: body });
    case 'credit': {
      if (body.length !== 4) return refuse('malformed', `credit of ${body.length} bytes`);
      const bytesGranted = view.getUint32(HEADER_BYTES);
      return bytesGranted > 0 ? accept({ kind, id, bytes: bytesGranted }) : refuse('bad-field', 'credit of nothing');
    }
    default:
      return decodeJson(kind, id, body);
  }
}

function decodeJson(kind: 'hello' | 'welcome' | 'call' | 'stream' | 'answer' | 'close', id: number, body: Uint8Array): WireResult<ChannelMessage> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return refuse('malformed', 'not UTF-8');
  }
  const parsed = parseObject(text);
  if (!parsed.ok) return parsed;
  const f = new Fields(parsed.value);
  switch (kind) {
    case 'hello': {
      const versions = f.get('versions', isPositiveList);
      if (versions && (versions.length === 0 || versions.length > CHANNEL_LIMITS.maxVersions)) f.fail('bad-field', `${versions.length} versions`);
      const range = contractRange(f);
      return f.result(() => ({ kind, versions, ...range }));
    }
    case 'welcome': {
      const version = f.get('version', isPositive);
      const range = contractRange(f);
      return f.result(() => ({ kind, version, ...range }));
    }
    case 'call': {
      const method = f.get('method', isMethod);
      const path = f.get('path', isTrue((value) => isChannelPath(value, '/api/')));
      const length = f.optional('body', isPositive);
      if (length !== undefined && method === 'GET') f.fail('bad-field', 'a GET with a body');
      if (length !== undefined && length > CHANNEL_LIMITS.maxBodyBytes) f.fail('too-large', `a body of ${length} bytes`);
      return f.result(() => ({ kind, id, method, path, ...(length === undefined ? {} : { body: length }) }));
    }
    case 'stream': {
      const path = f.get('path', isTrue((value) => isChannelPath(value, '/ws/')));
      return f.result(() => ({ kind, id, path }));
    }
    case 'answer': {
      const status = f.get('status', isStatus);
      return f.result(() => ({ kind, id, status }));
    }
    case 'close': {
      const code = f.get('code', isCloseCode);
      const detail = f.optional('detail', isDetail);
      const socket = f.optional('socket', isSocketCode);
      return f.result(() => ({ kind, id, code, ...(detail === undefined ? {} : { detail }), ...(socket === undefined ? {} : { socket }) }));
    }
  }
}

function contractRange(f: Fields): { contract: number; since: number } {
  const contract = f.get('contract', isPositive);
  const since = f.get('since', isPositive);
  if (since > contract) f.fail('bad-field', 'since is past contract');
  return { contract, since };
}

/** The bytes of a message. Throws {@link WireEncodeError} for one its reader would refuse. */
export function encodeChannelMessage(message: ChannelMessage): Uint8Array {
  const { tag, from } = KINDS[message.kind];
  const id = 'id' in message ? message.id : 0;
  if (id !== 0 && !isUint32(id)) throw new WireEncodeError('bad-field', `id ${id}`);
  const body = bodyOf(message);
  const bytes = new Uint8Array(HEADER_BYTES + body.length);
  bytes[0] = tag;
  new DataView(bytes.buffer).setUint32(1, id);
  bytes.set(body, HEADER_BYTES);
  const check = decodeChannelMessage(bytes, from === 'both' ? 'phone' : from);
  if (!check.ok) throw new WireEncodeError(check.error, check.detail);
  return bytes;
}

function bodyOf(message: ChannelMessage): Uint8Array {
  switch (message.kind) {
    case 'ping':
    case 'pong':
      return new Uint8Array(0);
    case 'more':
    case 'end':
      return message.data;
    case 'credit': {
      if (!isUint32(message.bytes)) throw new WireEncodeError('bad-field', `credit of ${message.bytes} bytes`);
      const bytes = new Uint8Array(4);
      new DataView(bytes.buffer).setUint32(0, message.bytes);
      return bytes;
    }
    default: {
      const fields: JsonObject = { ...message };
      delete fields.kind;
      delete fields.id;
      return new TextEncoder().encode(JSON.stringify(fields));
    }
  }
}
