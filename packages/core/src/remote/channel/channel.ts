/**
 * One end of a phone's channel (ADR-0090): the calls and streams open on it,
 * their order, credit and limits. It is handed each decrypted message and
 * asked for the next to send, and holds no socket, timer or key, so the
 * computer and the phone run the same rules and the vectors play either side.
 *
 * The peer is untrusted. Whatever a peer that follows the rules could not have
 * sent ends the channel, which the other side then opens afresh.
 */
import type { HttpMethod } from '../../daemonRoutes';
import { type WireError, WireEncodeError, utf8Length } from '../relay/codec';
import {
  type ChannelCloseCode, type ChannelMessage, type ChannelSender, CHANNEL_LIMITS, CHANNEL_VERSION, decodeChannelMessage, encodeChannelMessage,
} from './messages';

/** How a peer broke the protocol: a message that does not decode, or one that does at the wrong time. */
export type ChannelViolation =
  | WireError
  /** Not in this state: a body with no call waiting for it, a second answer, an id that skips one. */
  | 'out-of-turn'
  | 'unknown-exchange'
  | 'over-credit'
  | 'too-many'
  /** A body longer or shorter than its call announced. */
  | 'bad-length';

export interface CallRequest {
  method: HttpMethod;
  path: string;
  body?: Uint8Array;
}

export type ChannelEvent =
  /** Both sides spoke, and each can drive the other. `contract` and `since` are the peer's. */
  | { type: 'open'; contract: number; since: number }
  /** To the computer: a whole request. `body` is empty for one that carried none. */
  | { type: 'call'; id: number; method: HttpMethod; path: string; body: Uint8Array }
  | { type: 'stream'; id: number; path: string }
  /** To the phone: a whole response, or one whole frame of a stream. */
  | { type: 'answer'; id: number; status: number; body: Uint8Array }
  | { type: 'frame'; id: number; data: Uint8Array }
  /** The exchange ended with no answer. A stream always ends with one of these or with the channel. */
  | { type: 'close'; id: number; code: string; detail?: string; socket?: number }
  | { type: 'pong' }
  /**
   * The channel ended, and every exchange with it. `outdated` says whose
   * software must be updated when the contracts do not fit.
   */
  | { type: 'end'; by: 'us' | 'them'; code: string; detail?: string; outdated?: 'us' | 'them' };

/** Why this side would not open an exchange: the computer would have ended the channel for it. */
export class ChannelRefusal extends Error {
  constructor(readonly code: 'not-open' | 'busy' | 'too-large' | 'bad-field', detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'ChannelRefusal';
  }
}

export interface ChannelOptions {
  party: ChannelSender;
  /** This side's daemon contract (`DAEMON_CONTRACT`), and the oldest of the other's it can work with. */
  contract: number;
  since: number;
}

interface Outgoing {
  bytes: Uint8Array;
  at: number;
}

interface Exchange {
  id: number;
  /** The call as it was asked, or undefined for a stream. */
  request?: { method: HttpMethod; path: string };
  /** Bytes of the request body not yet read (the computer) or not yet sent (the phone). */
  unsent: number;
  /** The computer answered, or the phone read the answer's status. */
  status?: number;
  outgoing: Outgoing[];
  /** Bytes of `outgoing` not yet sent. */
  waiting: number;
  /** What this side may still send, and what the peer may. */
  credit: number;
  allowed: number;
  /** Read since the last grant. */
  owed: number;
  /** The pieces read of a body or frame not yet whole: the first `gatheredBytes` of `gathered`. */
  gathered: Uint8Array;
  gatheredBytes: number;
  /** The word that ends a stream, once its last frame has gone. */
  last?: ChannelMessage;
}

const EMPTY = new Uint8Array(0);

export class PhoneChannel {
  private phase: 'greeting' | 'open' | 'ended' = 'greeting';
  private readonly exchanges = new Map<number, Exchange>();
  private lastId = 0;
  /** What goes ahead of any body or frame, in order. */
  private control: Uint8Array[] = [];
  private pongDue = false;
  /** The exchange whose piece went last: the next piece is another's, if one waits. */
  private servedId = 0;

  constructor(private readonly options: ChannelOptions) {
    if (options.party === 'phone') {
      this.queue({ kind: 'hello', versions: [CHANNEL_VERSION], contract: options.contract, since: options.since });
    }
  }

  /** Whether the channel is over: once `take` has nothing more, its Noise session is to be closed. */
  get ended(): boolean {
    return this.phase === 'ended';
  }

  /** Bytes of bodies and frames handed over and not yet taken: what a peer that grants no credit leaves here. */
  get waitingBytes(): number {
    let sum = 0;
    for (const { waiting } of this.exchanges.values()) sum += waiting;
    return sum;
  }

  // ---- sending ---------------------------------------------------------------

  /**
   * The next message to send, or undefined while there is none. Take one only
   * when the socket has room: what waits here is still counted, reordered
   * fairly and dropped with its exchange, and what a socket buffers is not.
   */
  take(): Uint8Array | undefined {
    const first = this.control.shift();
    if (first) return first;
    if (this.phase === 'ended') return undefined;
    if (this.pongDue) {
      this.pongDue = false;
      return encodeChannelMessage({ kind: 'pong' });
    }
    return this.nextCredit() ?? this.nextPiece();
  }

  private nextCredit(): Uint8Array | undefined {
    for (const exchange of this.exchanges.values()) {
      if (exchange.owed < CHANNEL_LIMITS.windowBytes / 2) continue;
      const bytes = exchange.owed;
      // Allowed only as it is written, so a link that has no room to send slows its peer.
      exchange.allowed += bytes;
      exchange.owed = 0;
      return encodeChannelMessage({ kind: 'credit', id: exchange.id, bytes });
    }
    return undefined;
  }

  private nextPiece(): Uint8Array | undefined {
    const ready = [...this.exchanges.values()].filter(({ outgoing: [next], credit, last }) => (next ? credit > 0 || next.bytes.length === 0 : last));
    const exchange = ready.find(({ id }) => id > this.servedId) ?? ready[0];
    if (!exchange) return undefined;
    this.servedId = exchange.id;
    const { id, outgoing } = exchange;
    const next = outgoing[0];
    if (!next) {
      this.exchanges.delete(id);
      return encodeChannelMessage(exchange.last as ChannelMessage);
    }
    const { maxPieceBytes, maxAnswerPieceBytes } = CHANNEL_LIMITS;
    const most = this.options.party === 'computer' ? maxAnswerPieceBytes : maxPieceBytes;
    const data = next.bytes.subarray(next.at, next.at + Math.min(exchange.credit, most));
    next.at += data.length;
    exchange.waiting -= data.length;
    exchange.credit -= data.length;
    const whole = next.at === next.bytes.length;
    if (whole) outgoing.shift();
    if (this.options.party === 'phone') exchange.unsent -= data.length;
    else if (whole && exchange.request) this.exchanges.delete(id);
    return encodeChannelMessage({ kind: whole ? 'end' : 'more', id, data });
  }

  // ---- the phone's side ------------------------------------------------------

  /** Asks the daemon for one route. Its `answer` or `close` event carries the id this returns. */
  call({ method, path, body = EMPTY }: CallRequest): number {
    this.mayOpen(body.length);
    const id = this.open({ kind: 'call', id: this.lastId + 1, method, path, ...(body.length > 0 ? { body: body.length } : {}) });
    const exchange = this.add(id, { method, path });
    if (body.length > 0) {
      exchange.unsent = body.length;
      enqueue(exchange, body);
    }
    return id;
  }

  /** Follows one of the daemon's sockets: a `frame` event for each frame, until its `close`. */
  stream(path: string): number {
    this.mayOpen(0);
    const id = this.open({ kind: 'stream', id: this.lastId + 1, path });
    this.add(id);
    return id;
  }

  /** Asks whether the computer still answers. The caller holds the clock. */
  ping(): void {
    if (this.phase === 'open') this.queue({ kind: 'ping' });
  }

  private mayOpen(bodyBytes: number): void {
    if (this.options.party !== 'phone' || this.phase !== 'open') throw new ChannelRefusal('not-open', 'the channel is not open');
    if (bodyBytes > CHANNEL_LIMITS.maxBodyBytes) throw new ChannelRefusal('too-large', `a body of ${bodyBytes} bytes`);
    if (this.exchanges.size >= CHANNEL_LIMITS.maxOpen) throw new ChannelRefusal('busy', `${this.exchanges.size} exchanges are open`);
    if (this.bodiesUnderway() + bodyBytes > CHANNEL_LIMITS.maxBodyBytes) throw new ChannelRefusal('busy', 'other bodies are still being sent');
  }

  private open(message: ChannelMessage & { id: number }): number {
    try {
      this.queue(message);
    } catch (err) {
      if (err instanceof WireEncodeError) throw new ChannelRefusal('bad-field', err.message);
      throw err;
    }
    this.lastId = message.id;
    return message.id;
  }

  // ---- the computer's side ---------------------------------------------------

  /** The daemon's response to a call, whole. Dropped when the phone no longer waits for it. */
  answer(id: number, status: number, body: Uint8Array): void {
    const exchange = this.exchanges.get(id);
    if (!exchange?.request || exchange.unsent > 0 || exchange.status !== undefined) return;
    if (body.length > CHANNEL_LIMITS.maxAnswerBytes) return this.close(id, 'too-large');
    this.queue({ kind: 'answer', id, status });
    exchange.status = status;
    enqueue(exchange, body);
  }

  /**
   * One frame of the daemon's socket, sent whole and in order. False when the
   * stream is over, this frame having ended it (`behind`) or not: the caller
   * then closes the daemon's socket. A frame is never dropped from a stream
   * that goes on.
   */
  frame(id: number, data: Uint8Array): boolean {
    const exchange = this.exchanges.get(id);
    if (!exchange || exchange.request || exchange.last) return false;
    const tooLarge = data.length > CHANNEL_LIMITS.maxAnswerBytes;
    const [oldest] = exchange.outgoing;
    // Not of the frame on its way: a snapshot over the limit goes whole, and what follows it at once is no sign of a slow phone.
    const behind = exchange.waiting - (oldest ? oldest.bytes.length - oldest.at : 0);
    if (tooLarge || behind >= CHANNEL_LIMITS.maxBacklogBytes) {
      this.close(id, tooLarge ? 'too-large' : 'behind');
      return false;
    }
    enqueue(exchange, data);
    return true;
  }

  // ---- either side -----------------------------------------------------------

  /**
   * Ends one exchange now, dropping what of it waits to be sent. `ended`, the
   * daemon's own close of a stream's socket, goes after the frames before it.
   */
  close(id: number, code: ChannelCloseCode, { detail, socket }: { detail?: string; socket?: number } = {}): void {
    const exchange = this.exchanges.get(id);
    if (!exchange) return;
    const message: ChannelMessage = {
      kind: 'close', id, code, ...(detail === undefined ? {} : { detail: fitted(detail) }), ...(socket === undefined ? {} : { socket }),
    };
    if (code === 'ended' && !exchange.request) {
      exchange.last ??= message;
      return;
    }
    this.queue(message);
    this.exchanges.delete(id);
  }

  /** Ends the channel, telling the peer why. */
  end(code: ChannelCloseCode, detail?: string): void {
    if (this.phase !== 'ended') this.finish([{ kind: 'close', id: 0, code, ...(detail === undefined ? {} : { detail: fitted(detail) }) }]);
  }

  /** Reads one decrypted message and says what it means. Never throws for what a peer sent. */
  receive(bytes: Uint8Array): ChannelEvent[] {
    if (this.phase === 'ended') return [];
    const { party } = this.options;
    const decoded = decodeChannelMessage(bytes, party === 'phone' ? 'computer' : 'phone');
    if (!decoded.ok) return this.violated(decoded.error);
    const message = decoded.value;
    if (message.kind === 'close' && message.id === 0) {
      this.finish([]);
      const { code, detail } = message;
      return [{ type: 'end', by: 'them', code, ...(detail === undefined ? {} : { detail }) }];
    }
    const greeting = message.kind === 'hello' || message.kind === 'welcome';
    if (greeting !== (this.phase === 'greeting')) return this.violated('out-of-turn');
    switch (message.kind) {
      case 'hello':
      case 'welcome':
        return this.greeted(message);
      case 'ping':
        // One pong answers every ping before it, so pings cannot pile up answers.
        this.pongDue = true;
        return [];
      case 'pong':
        return [{ type: 'pong' }];
      case 'call':
      case 'stream':
        return this.opened(message);
      default: {
        if (message.id > this.lastId) return this.violated('unknown-exchange');
        const exchange = this.exchanges.get(message.id);
        // One this side already closed: the peer had not heard when it sent this.
        return exchange ? this.about(exchange, message) : [];
      }
    }
  }

  private greeted(message: Extract<ChannelMessage, { kind: 'hello' | 'welcome' }>): ChannelEvent[] {
    const { contract, since } = this.options;
    const speaks = message.kind === 'hello' ? message.versions.includes(CHANNEL_VERSION) : message.version === CHANNEL_VERSION;
    if (!speaks) {
      if (message.kind === 'welcome') return this.violated('unsupported-version');
      return this.finish([{ kind: 'close', id: 0, code: 'version' }], { type: 'end', by: 'us', code: 'version' });
    }
    const welcome: ChannelMessage[] = message.kind === 'hello' ? [{ kind: 'welcome', version: CHANNEL_VERSION, contract, since }] : [];
    const outdated = message.contract < since ? 'them' : contract < message.since ? 'us' : undefined;
    if (outdated) {
      // The welcome still goes: from it the phone can say which side to update.
      return this.finish([...welcome, { kind: 'close', id: 0, code: 'contract' }], { type: 'end', by: 'us', code: 'contract', outdated });
    }
    this.phase = 'open';
    welcome.forEach((reply) => this.queue(reply));
    return [{ type: 'open', contract: message.contract, since: message.since }];
  }

  private opened(message: Extract<ChannelMessage, { kind: 'call' | 'stream' }>): ChannelEvent[] {
    const { id, path } = message;
    if (id <= this.lastId) return this.violated('duplicate');
    if (id !== this.lastId + 1) return this.violated('out-of-turn');
    if (this.exchanges.size >= CHANNEL_LIMITS.maxOpen) return this.violated('too-many');
    this.lastId = id;
    if (message.kind === 'stream') {
      this.add(id);
      return [{ type: 'stream', id, path }];
    }
    const { method, body = 0 } = message;
    if (this.bodiesUnderway() + body > CHANNEL_LIMITS.maxBodyBytes) return this.violated('too-large');
    this.add(id, { method, path }).unsent = body;
    return body > 0 ? [] : [{ type: 'call', id, method, path, body: EMPTY }];
  }

  private about(exchange: Exchange, message: Extract<ChannelMessage, { kind: 'answer' | 'more' | 'end' | 'credit' | 'close' }>): ChannelEvent[] {
    switch (message.kind) {
      case 'close': {
        this.exchanges.delete(exchange.id);
        const { id, code, detail, socket } = message;
        return [{ type: 'close', id, code, ...(detail === undefined ? {} : { detail }), ...(socket === undefined ? {} : { socket }) }];
      }
      case 'credit':
        exchange.credit += message.bytes;
        // Only bytes that were sent are ever granted again.
        return exchange.credit > CHANNEL_LIMITS.windowBytes ? this.violated('over-credit') : [];
      case 'answer':
        if (!exchange.request || exchange.unsent > 0 || exchange.status !== undefined) return this.violated('out-of-turn');
        exchange.status = message.status;
        return [];
      default:
        return this.piece(exchange, message.data, message.kind === 'end');
    }
  }

  private piece(exchange: Exchange, data: Uint8Array, whole: boolean): ChannelEvent[] {
    const { id, request, status } = exchange;
    const fromPhone = this.options.party === 'computer';
    if (fromPhone ? exchange.unsent === 0 : request && status === undefined) return this.violated('out-of-turn');
    if (data.length > exchange.allowed) return this.violated('over-credit');
    exchange.allowed -= data.length;
    exchange.owed += data.length;
    if (fromPhone) {
      exchange.unsent -= data.length;
      if (exchange.unsent < 0 || whole !== (exchange.unsent === 0)) return this.violated('bad-length');
    } else if (exchange.gatheredBytes + data.length > CHANNEL_LIMITS.maxAnswerBytes) {
      this.close(id, 'too-large');
      return [{ type: 'close', id, code: 'too-large' }];
    }
    if (!whole) {
      gather(exchange, data);
      return [];
    }
    const bytes = gathered(exchange, data);
    if (!request) return [{ type: 'frame', id, data: bytes }];
    // The body is over, so its sender needs no more credit.
    exchange.owed = 0;
    if (status === undefined) return [{ type: 'call', id, ...request, body: bytes }];
    this.exchanges.delete(id);
    return [{ type: 'answer', id, status, body: bytes }];
  }

  private add(id: number, request?: Exchange['request']): Exchange {
    const { windowBytes } = CHANNEL_LIMITS;
    const exchange: Exchange = {
      id, request, unsent: 0, outgoing: [], waiting: 0, credit: windowBytes, allowed: windowBytes, owed: 0, gathered: EMPTY, gatheredBytes: 0,
    };
    this.exchanges.set(id, exchange);
    return exchange;
  }

  /** The announced bodies not yet whole, each at its full length: what the computer may come to hold. */
  private bodiesUnderway(): number {
    let sum = 0;
    for (const { unsent, gatheredBytes, outgoing } of this.exchanges.values()) {
      if (unsent > 0) sum += this.options.party === 'phone' ? outgoing[0].bytes.length : unsent + gatheredBytes;
    }
    return sum;
  }

  private violated(violation: ChannelViolation): ChannelEvent[] {
    return this.finish(
      [{ kind: 'close', id: 0, code: 'protocol', detail: violation }],
      { type: 'end', by: 'us', code: 'protocol', detail: violation },
    );
  }

  private finish(words: ChannelMessage[], ...events: ChannelEvent[]): ChannelEvent[] {
    this.phase = 'ended';
    this.exchanges.clear();
    this.control = words.map(encodeChannelMessage);
    return events;
  }

  private queue(message: ChannelMessage): void {
    this.control.push(encodeChannelMessage(message));
  }
}

function enqueue(exchange: Exchange, bytes: Uint8Array): void {
  exchange.outgoing.push({ bytes, at: 0 });
  exchange.waiting += bytes.length;
}

/** Copies a piece in, so pieces of one byte cost what they carry and not an object each. */
function gather(exchange: Exchange, data: Uint8Array): void {
  const { gathered: held, gatheredBytes } = exchange;
  const length = gatheredBytes + data.length;
  if (length > held.length) {
    exchange.gathered = new Uint8Array(Math.max(length, held.length * 2));
    exchange.gathered.set(held.subarray(0, gatheredBytes));
  }
  exchange.gathered.set(data, gatheredBytes);
  exchange.gatheredBytes = length;
}

/** The body or frame whose last piece is `data`, and starts the next. */
function gathered(exchange: Exchange, data: Uint8Array): Uint8Array {
  if (exchange.gatheredBytes === 0) return data;
  gather(exchange, data);
  const bytes = exchange.gathered.subarray(0, exchange.gatheredBytes);
  exchange.gathered = EMPTY;
  exchange.gatheredBytes = 0;
  return bytes;
}

/** `detail` cut between characters to what a close may carry. */
function fitted(detail: string): string {
  if (utf8Length(detail) <= CHANNEL_LIMITS.maxDetailBytes) return detail;
  let kept = '';
  let bytes = 0;
  for (const char of detail) {
    bytes += utf8Length(char);
    if (bytes > CHANNEL_LIMITS.maxDetailBytes) break;
    kept += char;
  }
  return kept;
}
