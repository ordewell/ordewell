import http from 'node:http';
import WebSocket from 'ws';
import {
  CHANNEL_LIMITS, DAEMON_CONTRACT, OLDEST_PHONE_CONTRACT, PhoneChannel, bearerHeaderValue, isConnectionRefused, machineHeaders, tokenSubprotocols,
  type ChannelCloseCode, type ChannelEvent, type ErrorBody, type NoiseSession, type PairedPhone,
} from '@ordewell/core';
import { bodyCap } from '../nodeAdapter';
import { METERED_HEADER } from '../ws/metered';
import { decidePhoneRequest, decidePhoneSocket, type IsProject } from '../security/phoneGate';
import { sessionOfCall, sessionOfStream, type Door, type Doors } from './doors';
import { Allowance } from './allowance';
import { Turns } from './turns';

/** Calls and streams a phone may open at once and over time: far past what an app's screens ask for. */
const OPENS = { burst: 256, perSecond: 64 };
/**
 * Calls the daemon is still working on for one phone, those the phone gave up
 * on included: giving one up frees its place in the channel and stops nothing.
 */
const MAX_UNDERWAY = 128;
/** Their request bodies, together. */
const MAX_UNDERWAY_BYTES = 2 * CHANNEL_LIMITS.maxBodyBytes;
/**
 * Answers and frames held for one phone until it reads them, those still coming
 * from the daemon included. The channel limits each alone, and a phone may have
 * 64 of them open.
 */
const MAX_UNREAD_BYTES = 2 * CHANNEL_LIMITS.maxAnswerBytes;
/**
 * Reads the daemon does at once for one phone: each may make a whole file into
 * an answer before the phone's room for it is known. Only one while another
 * whole answer would not fit. What is no read never waits, so a phone can
 * always stop a run or answer an approval.
 */
const READS_AT_ONCE = 4;

/**
 * How long a greeting waits for the phone's first transport frame, which alone
 * proves it was no replay, and how long an open channel may be silent: its
 * phone pings every 20 seconds. Between the two, a phone that sent the REKEY it
 * begins with and has nothing to say yet is there for as long as its socket.
 */
const PROOF_MS = 15_000;
const SILENCE_MS = 90_000;

type Call = Extract<ChannelEvent, { type: 'call' }>;
type Stream = Extract<ChannelEvent, { type: 'stream' }>;

/**
 * One paired phone's live connection: its Noise session, the channel in it
 * (ADR-0090), and what the daemon is doing for it. Each call and stream is
 * judged here by the phone's rules, whichever daemon answers it, since another
 * daemon that holds the session sees one more local client; then it goes to
 * that daemon's own server with the token, as any client's does.
 */
export class PhoneSession {
  private readonly channel = new PhoneChannel({ party: 'computer', contract: DAEMON_CONTRACT, since: OLDEST_PHONE_CONTRACT });
  private readonly opens = new Allowance(OPENS.burst, OPENS.perSecond);
  /** The calls the phone still waits for. */
  private readonly waited = new Set<number>();
  private readonly streams = new Map<number, WebSocket | undefined>();
  private readonly reads = new Turns(() => (this.roomFor(CHANNEL_LIMITS.maxAnswerBytes) ? READS_AT_ONCE : 1));
  private underway = 0;
  private underwayBytes = 0;
  /** Answer bytes read from the daemon and not yet the channel's. */
  private arriving = 0;
  private over = false;
  private greeted = false;
  private heardAt = Date.now();

  constructor(
    readonly phone: PairedPhone,
    private readonly session: NoiseSession,
    private readonly doors: Doors,
    private readonly isProject: IsProject,
    /** There may be something to send. */
    private readonly ready: () => void,
  ) {}

  /** Reads one DATA payload. False when it did not decrypt, which ends the session. */
  receive(frame: Uint8Array): boolean {
    let message: Uint8Array | undefined;
    try {
      message = this.session.receive(frame);
    } catch {
      return false;
    }
    this.heardAt = Date.now();
    if (message) for (const event of this.channel.receive(message)) this.act(event);
    return true;
  }

  /** The next payloads to send, or undefined while there are none. Ask only while the socket has room. */
  take(): Uint8Array[] | undefined {
    if (this.over) return undefined;
    const message = this.channel.take();
    return message && this.session.send(message);
  }

  /** The channel ended and its last word is taken: nothing more will come of this session. */
  get spent(): boolean {
    return this.over || this.channel.ended;
  }

  /** Its phone sent a frame only it could: the greeting was no replay. */
  get proved(): boolean {
    return this.session.peerConfirmed;
  }

  /** Ends a phone that never proved itself, or has gone silent without the relay saying it left. */
  expire(now: number): void {
    const silent = now - this.heardAt;
    if (!this.session.peerConfirmed && silent > PROOF_MS) this.close();
    else if (this.greeted && silent > SILENCE_MS) this.end();
  }

  /** Tells the phone the computer is going, once what is waiting is taken. */
  end(): void {
    this.channel.end('going-away');
    this.letGo();
  }

  /** Ends everything now: the keys are gone, and nothing more is read, sent or done for this phone. */
  close(): void {
    this.over = true;
    this.session.close();
    this.letGo();
  }

  private letGo(): void {
    this.waited.clear();
    const sockets = [...this.streams.values()];
    this.streams.clear();
    for (const socket of sockets) socket?.close();
  }

  private act(event: ChannelEvent): void {
    switch (event.type) {
      case 'open':
        this.greeted = true;
        return;
      case 'call':
        this.waited.add(event.id);
        void this.call(event).catch(() => this.drop(event.id, 'failed')).finally(() => this.ready());
        return;
      case 'stream':
        this.streams.set(event.id, undefined);
        void this.follow(event).catch(() => this.leave(event.id, 'failed')).finally(() => this.ready());
        return;
      case 'close': {
        this.waited.delete(event.id);
        const socket = this.streams.get(event.id);
        this.streams.delete(event.id);
        socket?.close();
        return;
      }
      case 'end':
        this.letGo();
        return;
      default:
        // An answer, a frame or a pong: only the phone's end reads those.
        return;
    }
  }

  // ---- calls -----------------------------------------------------------------

  private async call(call: Call): Promise<void> {
    const { id, method, path, body } = call;
    const busy = this.underway >= MAX_UNDERWAY || this.underwayBytes + body.length > MAX_UNDERWAY_BYTES;
    if (!this.opens.take() || busy) return this.refuse(id, 429, 'Too many requests at once: wait a moment and try again.');
    // As the daemon refuses it, but before it is parsed here: hung up on, a daemon on another port could be heard to say nothing.
    const cap = bodyCap(method, path);
    if (body.length > cap.max) return this.refuse(id, 413, cap.message, cap.code);
    const target = new URL(path, 'http://daemon');
    const json = body.length > 0 ? jsonObjectIn(body) : undefined;
    const decision = decidePhoneRequest({ method, path: target.pathname, workspaces: target.searchParams.getAll('workspace'), body: json }, this.isProject);
    if (!decision.allow) return this.refuse(id, decision.status, decision.reason);
    // What cannot be read here cannot be judged here, and another daemon that reads it judges nothing.
    if (body.length > 0 && !json) return this.refuse(id, 400, 'The request body must be a JSON object.');

    this.underway += 1;
    this.underwayBytes += body.length;
    try {
      // A start is this daemon's alone: any other would take the phone for a local client, and not refuse a second start.
      const own = decision.ownDaemonOnly === true;
      const serve = (): Promise<void> => this.serve(call, own ? undefined : sessionOfCall(method, target, json), own);
      await (method === 'GET' ? this.reads.run(serve) : serve());
    } finally {
      this.underway -= 1;
      this.underwayBytes -= body.length;
    }
  }

  /** Has the daemon that holds `session` do what was asked, and hands the phone its answer. */
  private async serve({ id, method, path, body }: Call, session: ReturnType<typeof sessionOfCall>, own: boolean): Promise<void> {
    try {
      // The phone left, was removed or gave this up while it waited its turn.
      if (!this.waited.has(id)) return;
      const door = await this.doors.for(session);
      // Or while its daemon was looked for: nothing was asked yet, so nothing is.
      if (!this.waited.has(id)) return;
      if (!door) return this.drop(id, 'unavailable');
      // Past the connection in memory nothing marks it as a phone's.
      if (own && !door.connect) return this.refuse(id, 403, 'Refused: a session cannot be started from a phone here.');
      const answer = await this.ask(door, id, method, path, body);
      if (typeof answer === 'string') return this.drop(id, answer);
      if (this.waited.delete(id)) this.channel.answer(id, answer.status, answer.body);
    } catch (err) {
      this.drop(id, isConnectionRefused(err) ? 'unavailable' : 'failed');
    }
  }

  private roomFor(bytes: number): boolean {
    return this.channel.waitingBytes + this.arriving + bytes <= MAX_UNREAD_BYTES;
  }

  /** The daemon's answer, or why the phone gets none. */
  private ask(door: Door, id: number, method: string, path: string, body: Uint8Array): Promise<{ status: number; body: Uint8Array } | 'too-large' | 'failed'> {
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${door.port}`, Accept: 'application/json', Authorization: bearerHeaderValue(door.token), ...machineHeaders(this.phone), [METERED_HEADER]: '1',
    };
    if (body.length > 0) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(body.length);
    }
    let chunks: Buffer[] = [];
    let size = 0;
    const release = (): void => {
      this.arriving -= size;
      size = 0;
      chunks = [];
    };
    return new Promise<Awaited<ReturnType<PhoneSession['ask']>>>((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1', port: door.port, method, path, headers,
        // With an agent of any kind node dials the port itself, past `createConnection`.
        ...(door.connect ? { createConnection: door.connect } : { agent: false }),
      }, (response) => {
        response.on('data', (chunk: Buffer) => {
          if (request.destroyed) return;
          // Read to its end and kept no longer: the daemon finishes what it took, for nobody.
          if (!this.waited.has(id)) return release();
          const fits = size + chunk.length <= CHANNEL_LIMITS.maxAnswerBytes;
          if (fits && this.roomFor(chunk.length)) {
            size += chunk.length;
            this.arriving += chunk.length;
            chunks.push(chunk);
            return;
          }
          // Not `unavailable`: the daemon did what was asked, and that code tells the phone it did not.
          resolve(fits ? 'failed' : 'too-large');
          request.destroy();
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 502, body: Buffer.concat(chunks) }));
        response.on('error', reject);
        response.on('close', () => reject(new Error('The daemon broke off its answer.')));
      });
      request.on('error', reject);
      request.end(body.length > 0 ? body : undefined);
    }).finally(release);
  }

  /** A refusal of the link's own, in the shape the daemon's are. */
  private refuse(id: number, status: number, error: string, code?: ErrorBody['code']): void {
    this.waited.delete(id);
    this.channel.answer(id, status, Buffer.from(JSON.stringify({ error, ...(code ? { code } : {}) } satisfies ErrorBody)));
  }

  private drop(id: number, code: ChannelCloseCode): void {
    if (this.waited.delete(id)) this.channel.close(id, code);
  }

  // ---- streams ---------------------------------------------------------------

  private async follow({ id, path }: Stream): Promise<void> {
    const target = new URL(path, 'http://daemon');
    if (!this.opens.take()) return this.leave(id, 'unavailable', 'Too many requests at once.');
    const decision = decidePhoneSocket(target.pathname, target.searchParams.getAll('workspace'), this.isProject);
    if (!decision.allow) return this.leave(id, 'refused', decision.reason);
    let door: Door | undefined;
    try {
      door = await this.doors.for(sessionOfStream(target));
    } catch {
      return this.leave(id, 'failed');
    }
    if (!this.streams.has(id)) return;
    if (!door) return this.leave(id, 'unavailable');

    const socket = new WebSocket(`ws://127.0.0.1:${door.port}${path}`, tokenSubprotocols(door.token), {
      headers: { ...machineHeaders(this.phone), [METERED_HEADER]: '1' }, perMessageDeflate: false, maxPayload: CHANNEL_LIMITS.maxAnswerBytes,
      ...(door.connect ? { createConnection: door.connect } : {}),
    });
    this.streams.set(id, socket);
    let failed: ChannelCloseCode = 'unavailable';
    socket.on('message', (data: Buffer) => {
      if (this.streams.get(id) !== socket) return;
      if (!this.roomFor(data.length)) this.channel.close(id, 'behind');
      // Behind, or too large: the channel has said so, and the daemon's socket goes too.
      if (!this.channel.frame(id, data)) {
        this.streams.delete(id);
        socket.close();
      }
      this.ready();
    });
    socket.on('unexpected-response', (request, response) => {
      failed = response.statusCode === 403 ? 'refused' : 'failed';
      response.resume();
      request.destroy();
      this.leave(id, failed);
      this.ready();
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') failed = 'too-large';
    });
    socket.on('close', (code, reason) => {
      if (this.streams.get(id) !== socket) return;
      // 1005 and 1006 are no code the daemon sent: the socket broke.
      if (failed === 'too-large' || code === 1005 || code === 1006) this.leave(id, failed);
      else {
        this.streams.delete(id);
        this.channel.close(id, 'ended', { socket: code, ...(reason.length > 0 ? { detail: reason.toString() } : {}) });
      }
      this.ready();
    });
  }

  private leave(id: number, code: ChannelCloseCode, detail?: string): void {
    if (this.streams.delete(id)) this.channel.close(id, code, detail === undefined ? {} : { detail });
  }
}

/** The body as the daemon will read it: `Request.json` drops a byte order mark, as TextDecoder does and Buffer does not. */
function jsonObjectIn(body: Uint8Array): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
