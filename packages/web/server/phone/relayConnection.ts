import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import {
  RELAY_AUTH_HEADER, RELAY_CLOSE, RELAY_LIMITS, RELAY_PATHS, decodeRelayFrame, encodeRelayAuth, encodeRelayFrame, fromBase64url,
  relayAuthSigningString, relayHostOf, signEd25519, toBase64url, type KeyPair, type RelayAuth, type RelayFrame,
} from '@ordewell/core';
import { Allowance } from './allowance';
import type { LinkWord } from './linkLease';

/** What the relay says a refusal is for. */
export const REFUSAL_HEADER = 'ordewell-relay-refusal';
/** The ones for a day used up: this computer's or its address's, everyone's, and the free plan's. */
const DAY_IS_OVER = ['day-limit', 'day-full', 'limit-reached'];

const FIRST_RETRY_MS = 500;
const LAST_RETRY_MS = 30_000;
/** What the relay asks of one it finds too eager. */
const RATE_LIMITED_MS = 60_000;
/** The longest `Retry-After` taken at its word, which is the longest the relay sends: no answer keeps a computer away for a day. */
const LONGEST_ASKED_MS = 3_600_000;
/** A wait the relay asked for is made up to this much longer, and never shorter: it asked many computers at once. */
const ASKED_SPREAD = 0.25;
/** A connection that lasted this long was a good one: the next failure starts the waits again. */
const SETTLED_MS = 30_000;
const PING_MS = 30_000;
const HANDSHAKE_MS = 10_000;
/**
 * What the relay may send that is no live phone's: its own words, pings, and
 * the rest of what phones had on the way when their sessions ended. Reading it
 * costs this computer a little each time, so a relay that sends no end of it is
 * hung up on. Far past what eight phones leave behind.
 */
const UNASKED = { burst: 8_192, perSecond: 512 };
/**
 * The most pieces one of its messages may come in. `ws` tells of a message only
 * once it is whole, so the pieces are in no allowance. The relay sends a message
 * whole, and a proxy that cuts the largest into 4 KiB makes 17 of it.
 */
const MAX_PIECES = 64;
/** For a close frame to go out before the socket is cut. */
const GOODBYE_MS = 500;

export interface RelayEvents {
  opened(): void;
  /** True for a frame that was a phone's with a live session. */
  frame(frame: RelayFrame): boolean;
  closed(): void;
  /** The connection's state changed, for a surface to show. */
  word(word: LinkWord): void;
}

/**
 * The computer's one socket to the relay (ADR-0088): dialled out, proved with
 * the relay key, kept alive with WebSocket pings, and dialled again whenever it
 * is lost, sooner at first and then every half a minute, or when the relay
 * asked for longer, as late as it asked. What arrives is the
 * relay's word, so a frame that is none of the protocol's ends the connection,
 * and so does a flood of frames no phone sent.
 */
export class RelayConnection {
  private socket: WebSocket | undefined;
  private retry: NodeJS.Timeout | undefined;
  private failures = 0;
  /** When a wait the relay asked for is over. */
  private askedUntil: number | undefined;
  private over = false;
  private open = false;
  /** A ping whose pong says the relay has all that was sent before it. */
  private awaited: { mark: Buffer; then: () => void } | undefined;

  constructor(private readonly relay: string, private readonly key: KeyPair, private readonly events: RelayEvents) {}

  /** Dials, or first waits until `asked`, the rest of a wait the relay asked an earlier connection for. */
  start(asked?: number): void {
    if (this.over || this.socket || this.retry) return;
    this.askedUntil = asked;
    if (!this.waitOn()) this.dial();
  }

  /** When the wait the relay asked for is over, while it is in one. */
  get restsUntil(): number | undefined {
    return this.askedUntil;
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** Bytes handed to the socket and not yet sent. */
  get backlog(): number {
    return this.socket?.bufferedAmount ?? 0;
  }

  send(frame: RelayFrame, sent?: () => void): void {
    if (this.open) this.socket?.send(encodeRelayFrame(frame), () => sent?.());
  }

  /** Calls `then` once the relay has taken in all that was sent. Never, if the connection is lost before. */
  whenTaken(then: () => void): void {
    if (!this.open) return;
    this.awaited = { mark: randomBytes(8), then };
    this.socket?.ping(this.awaited.mark);
  }

  /**
   * Drops a connection that cannot be trusted to be alive, as after the computer
   * slept, and dials again at once, or when the wait the relay asked for is over.
   */
  redial(): void {
    if (this.over) return;
    // Set again: a timer may not have counted the time asleep.
    if (!this.socket && this.waitOn()) return;
    this.failures = 0;
    clearTimeout(this.retry);
    this.retry = undefined;
    const old = this.socket;
    this.lost(undefined);
    old?.terminate();
    clearTimeout(this.retry);
    this.retry = undefined;
    this.dial();
  }

  /** Dials now in place of the wait it is in, if it is in one: a person is waiting for it. */
  tryNow(): void {
    if (this.over || !this.retry) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.dial();
  }

  /** Closes for good. Resolves once the relay has what was sent, or a moment later. */
  stop(): Promise<void> {
    this.over = true;
    clearTimeout(this.retry);
    const { socket } = this;
    this.socket = undefined;
    this.open = false;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      socket?.terminate();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const late = setTimeout(() => { socket.terminate(); resolve(); }, GOODBYE_MS);
      socket.once('close', () => { clearTimeout(late); resolve(); });
      socket.close(RELAY_CLOSE.goingAway);
    });
  }

  /** Waits out what is left of the wait the relay asked for. False when nothing is. */
  private waitOn(): boolean {
    const now = Date.now();
    // Capped, and counted from here on, for a clock that was set back.
    const left = Math.min((this.askedUntil ?? now) - now, LONGEST_ASKED_MS * (1 + ASKED_SPREAD));
    if (left <= 0) return false;
    this.askedUntil = now + left;
    this.dialIn(left);
    return true;
  }

  private dial(): void {
    this.askedUntil = undefined;
    this.awaited = undefined;
    // `@types/ws` does not know `maxFragments` yet.
    const options: WebSocket.ClientOptions & { maxFragments: number } = {
      headers: { [RELAY_AUTH_HEADER]: connectHeader(this.relay, this.key) },
      perMessageDeflate: false, followRedirects: false, handshakeTimeout: HANDSHAKE_MS, maxPayload: RELAY_LIMITS.maxFrameBytes, maxFragments: MAX_PIECES,
    };
    const socket = new WebSocket(`${this.relay}${RELAY_PATHS.connect}`, options);
    this.socket = socket;
    const current = (): boolean => this.socket === socket;
    let problem = 'The relay could not be reached.';
    let wait: number | undefined;
    let openedAt = 0;
    let answered = true;
    let ping: NodeJS.Timeout | undefined;
    const unasked = new Allowance(UNASKED.burst, UNASKED.perSecond);
    const end = (after: number | undefined): void => {
      if (openedAt && Date.now() - openedAt >= SETTLED_MS) this.failures = 0;
      this.lost(problem, after);
    };
    const hangUp = (why: string, code: number, after?: number): void => {
      problem = why;
      socket.close(code);
      // Unread from here: a relay that ignores the close could otherwise go on taking this computer's time.
      socket.pause();
      setTimeout(() => socket.terminate(), GOODBYE_MS).unref();
      end(after);
    };
    const flooded = (): void => hangUp('The relay sent far more than any phone would. Trying again in a minute.', RELAY_CLOSE.rateLimited, RATE_LIMITED_MS);
    const count = (): void => {
      if (current() && !unasked.take()) flooded();
    };

    socket.on('open', () => {
      if (!current()) return socket.terminate();
      this.open = true;
      openedAt = Date.now();
      problem = 'The connection to the relay was lost.';
      ping = setInterval(() => {
        if (!answered) return socket.terminate();
        answered = false;
        socket.ping();
      }, PING_MS);
      ping.unref();
      this.events.word({ link: 'connected' });
      this.events.opened();
    });
    socket.on('ping', count);
    socket.on('pong', (data: Buffer) => {
      const { awaited } = this;
      if (current() && awaited?.mark.equals(data)) {
        this.awaited = undefined;
        return awaited.then();
      }
      if (answered) count();
      answered = true;
    });
    socket.on('message', (data: Buffer, isBinary) => {
      if (!current()) return;
      const frame = isBinary ? decodeRelayFrame(data, 'relay') : undefined;
      if (!frame?.ok) return hangUp('The relay sent something that is not part of the protocol.', RELAY_CLOSE.badFrame);
      if (!this.events.frame(frame.value)) count();
    });
    socket.on('unexpected-response', (request, response) => {
      const asked = askedWait(response.headers['retry-after']);
      problem = DAY_IS_OVER.includes(String(response.headers[REFUSAL_HEADER]))
        ? "The relay's daily limit is reached, so no phone can connect until 00:00 UTC."
        : refusal(response.statusCode ?? 0, asked);
      wait = asked ?? (response.statusCode === 429 ? RATE_LIMITED_MS : undefined);
      response.resume();
      request.destroy();
      if (current()) this.lost(problem, wait);
    });
    // What it was is the network's word or the relay's, never shown or logged; the close that follows is what is acted on.
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (current() && error.code === 'WS_ERR_TOO_MANY_BUFFERED_PARTS') flooded();
    });
    socket.on('close', (code) => {
      clearInterval(ping);
      if (!current()) return;
      if (code === RELAY_CLOSE.replaced) problem = 'Another connection took this computer\'s place at the relay.';
      if (code === RELAY_CLOSE.rateLimited) wait = RATE_LIMITED_MS;
      end(wait);
    });
  }

  /** `asked` is how long the relay wants to be left alone. */
  private lost(problem: string | undefined, asked = 0): void {
    this.socket = undefined;
    if (this.open) {
      this.open = false;
      this.events.closed();
    }
    if (this.over) return;
    this.events.word({ link: 'connecting', ...(problem ? { problem } : {}) });
    const backoff = Math.min(FIRST_RETRY_MS * 2 ** Math.min(this.failures, 10), LAST_RETRY_MS);
    this.failures += 1;
    // Spread, so the computers a relay dropped or refused together do not return together.
    const random = Math.random();
    const wait = Math.max(asked * (1 + ASKED_SPREAD * random), backoff * (0.75 + random / 2));
    this.askedUntil = asked > 0 ? Date.now() + wait : undefined;
    this.dialIn(wait);
  }

  private dialIn(ms: number): void {
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.dial();
    }, ms);
    this.retry.unref();
  }
}

/** The wait a refusal asks for, in the whole seconds the relay gives it in. A date, or anything else, is none. */
export function askedWait(header: string | null | undefined): number | undefined {
  return header && /^\d+$/.test(header) ? Math.min(Number(header) * 1000, LONGEST_ASKED_MS) : undefined;
}

/** A wait as a person reads it: `a minute`, `60 minutes`. */
export function minutesWords(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  return minutes <= 1 ? 'a minute' : `${minutes} minutes`;
}

/** Why the relay would not let this computer in, by the statuses ADR-0088 gives it. */
function refusal(status: number, asked: number | undefined): string {
  if (status === 401) return 'The relay refused this computer\'s signature: check that its clock is right.';
  if (status === 429) return `The relay asked this computer to wait ${minutesWords(asked ?? RATE_LIMITED_MS)} before it connects again.`;
  if (status === 503 && asked) return `The relay is resting and asked this computer to wait ${minutesWords(asked)}.`;
  return `The relay refused the connection (${status}).`;
}

function connectHeader(relay: string, key: KeyPair): string {
  const auth: Omit<RelayAuth, 'sig'> = {
    action: 'connect', role: 'computer', room: key.public, key: key.public, ts: Math.floor(Date.now() / 1000), nonce: toBase64url(randomBytes(16)),
  };
  const seed = fromBase64url(key.private) as Uint8Array;
  return encodeRelayAuth({ ...auth, sig: toBase64url(signEd25519(seed, Buffer.from(relayAuthSigningString(auth, relayHostOf(relay))))) });
}
