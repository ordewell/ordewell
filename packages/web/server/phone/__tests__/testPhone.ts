import { createDecipheriv, hkdfSync, pbkdf2Sync, randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import {
  PhoneChannel, RELAY_AUTH_HEADER, RELAY_PATHS, decodePairingUri, decodeRelayFrame, encodeRelayAuth, encodeRelayFrame, fromBase64url, generateEd25519,
  generateX25519, relayAuthSigningString, relayHostOf, signEd25519, startConnect, startPairing, toBase64url,
  type ChannelEvent, type ControlMessage, type HttpMethod, type NoiseSession, type PairingInvite,
} from '@ordewell/core';

const CONTRACT = 11;

export interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** One stream as the phone sees it. */
export class Followed {
  readonly frames: Array<Record<string, unknown> & { type: string }> = [];
  closed: { code: string; socket?: number; detail?: string } | undefined;

  constructor(readonly id: number) {}
}

/** The socket of one phone to its room, before any encryption. */
export class PhoneSocket {
  readonly control: ControlMessage[] = [];
  readonly data: Uint8Array[] = [];
  closed: number | undefined;
  onData: ((payload: Uint8Array) => void) | undefined;

  private constructor(readonly ws: WebSocket, private readonly room: string) {
    ws.on('message', (bytes: Buffer) => {
      const frame = decodeRelayFrame(bytes, 'relay');
      if (!frame.ok) throw new Error(`the relay sent the phone ${frame.error}`);
      if (frame.value.kind === 'control') this.control.push(frame.value.message);
      else if (this.onData) this.onData(frame.value.payload);
      else this.data.push(frame.value.payload);
    });
    ws.on('close', (code) => { this.closed = code; });
    ws.on('error', () => undefined);
  }

  /** Connects as the relay key's owner. Rejects with the status the relay refused it with. */
  static open(relay: string, room: string, keys: { relay: { publicKey: Uint8Array; privateKey: Uint8Array } }, pairing?: string): Promise<PhoneSocket> {
    const auth = {
      action: 'connect' as const, role: 'phone' as const, room, key: toBase64url(keys.relay.publicKey), ts: Math.floor(Date.now() / 1000),
      nonce: toBase64url(randomBytes(16)), ...(pairing === undefined ? {} : { pairing }),
    };
    const sig = toBase64url(signEd25519(keys.relay.privateKey, Buffer.from(relayAuthSigningString(auth, relayHostOf(relay)))));
    const ws = new WebSocket(`${relay}${RELAY_PATHS.connect}`, { headers: { [RELAY_AUTH_HEADER]: encodeRelayAuth({ ...auth, sig }) }, perMessageDeflate: false });
    const socket = new PhoneSocket(ws, room);
    return new Promise((resolve, reject) => {
      ws.once('open', () => resolve(socket));
      ws.once('unexpected-response', (request, response) => { request.destroy(); reject(new Error(`refused with ${response.statusCode}`)); });
      ws.once('error', reject);
    });
  }

  send(payload: Uint8Array): void {
    this.ws.send(encodeRelayFrame({ kind: 'data', peer: this.room, payload }));
  }

  /** The next DATA payload. */
  async next(): Promise<Uint8Array> {
    await until(() => this.data.length > 0, 'an answer from the computer');
    return this.data.shift() as Uint8Array;
  }

  close(): void {
    this.onData = undefined;
    this.ws.close();
  }
}

/** Waits for `ready`, for `ms` at most, looking often: what it waits for crosses several sockets. */
export async function until(ready: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * A phone as the iOS app is one: its two key pairs, the pairing code it
 * scanned, and one channel at a time over one relay socket.
 */
export class TestPhone {
  readonly noise = generateX25519();
  readonly relay = generateEd25519();
  invite!: PairingInvite;
  socket: PhoneSocket | undefined;
  session: NoiseSession | undefined;
  channel: PhoneChannel | undefined;
  ended: Extract<ChannelEvent, { type: 'end' }> | undefined;
  /** Every greeting it sent, for a test that replays one. */
  readonly greetings: Uint8Array[] = [];
  private pongs = 0;
  private opened = false;
  private readonly answers = new Map<number, (answer: Answer | { closed: string }) => void>();
  private readonly streams = new Map<number, Followed>();

  get key(): string {
    return toBase64url(this.relay.publicKey);
  }

  private side() {
    return {
      phoneNoise: this.noise.privateKey, phoneRelay: this.relay.publicKey,
      room: fromBase64url(this.invite.room) as Uint8Array, computerNoise: fromBase64url(this.invite.noise) as Uint8Array,
    };
  }

  scan(uri: string): PairingInvite {
    const invite = decodePairingUri(uri, Math.floor(Date.now() / 1000));
    if (!invite.ok) throw new Error(`the code was refused: ${invite.error}`);
    this.invite = invite.value;
    return invite.value;
  }

  /**
   * Takes the invite a typed code stands for from the relay: its URI. Written
   * from ADR-0088's steps and not from core's sealing, so the two check each other.
   */
  async type(relay: string, code: string): Promise<string> {
    const day = Math.floor((Date.now() / 1000 + 300) / 86_400);
    const slow = pbkdf2Sync(code, `ordewell-code/1 ${day}`, 2_097_152, 32, 'sha256');
    const both = Buffer.from(hkdfSync('sha256', slow, 'ordewell-code/1', '', 64));
    const address = both.subarray(0, 32);
    const response = await fetch(`${relay.replace(/^ws/, 'http')}/v1/code`, { method: 'POST', body: JSON.stringify({ type: 'code.take', address: address.toString('base64url') }) });
    if (!response.ok) throw new Error(`refused with ${response.status} ${response.headers.get('ordewell-relay-refusal')}`);
    const sealed = Buffer.from(((await response.json()) as { sealed: string }).sealed, 'base64url');
    const open = createDecipheriv('aes-256-gcm', both.subarray(32), Buffer.alloc(12));
    open.setAAD(address);
    open.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]).toString().trimEnd();
  }

  /** Scans the code and pairs: the two messages, then its name, which lists it. */
  async pair(uri: string, name = 'Test phone'): Promise<void> {
    const { relay, room, pairing } = this.scan(uri);
    // The relay admits it once the computer has announced the invite, a moment after the code was shown.
    this.socket = await retried(() => PhoneSocket.open(relay, room, this, pairing));
    const session = await this.greetForPairing();
    for (const frame of session.send(Buffer.from(JSON.stringify({ v: 1, name })))) this.socket.send(frame);
  }

  async greetForPairing(secret = this.invite.secret): Promise<NoiseSession> {
    const socket = this.socket as PhoneSocket;
    const started = startPairing({ ...this.side(), pairing: fromBase64url(this.invite.pairing) as Uint8Array, secret: fromBase64url(secret) as Uint8Array });
    this.greetings.push(started.message);
    socket.send(started.message);
    return started.finish(await socket.next());
  }

  /** Opens a socket if it has none, greets the computer and opens a channel. */
  async connect(versions = { contract: CONTRACT, since: CONTRACT }): Promise<void> {
    await this.open(await this.greet(), versions);
  }

  /** Opens a channel in `session`. */
  async open(session: NoiseSession, versions = { contract: CONTRACT, since: CONTRACT }): Promise<void> {
    const { socket } = this as { socket: PhoneSocket };
    const channel = new PhoneChannel({ party: 'phone', ...versions });
    this.channel = channel;
    this.ended = undefined;
    this.opened = false;
    socket.onData = (payload) => {
      let message: Uint8Array | undefined;
      try {
        message = session.receive(payload);
      } catch {
        // A frame that is not the computer's next: the session is over, as in the app.
        socket.onData = () => undefined;
        this.act({ type: 'end', by: 'us', code: 'lost' });
        return;
      }
      if (message) for (const event of channel.receive(message)) this.act(event);
      this.flush();
    };
    this.flush();
    await until(() => this.opened || this.ended !== undefined, 'the channel to open');
  }

  /** As ComputerLink.swift: a socket if it has none, the handshake, then a REKEY, which proves it before it has anything to say. */
  async greet(pairing?: string): Promise<NoiseSession> {
    if (!this.socket || this.socket.closed !== undefined) this.socket = await PhoneSocket.open(this.invite.relay, this.invite.room, this, pairing);
    const { socket } = this;
    socket.onData = undefined;
    socket.data.length = 0;
    const started = startConnect(this.side());
    this.greetings.push(started.message);
    socket.send(started.message);
    const session = started.finish(await socket.next());
    this.session = session;
    socket.send(session.rekey());
    return session;
  }

  /** iOS suspends the app: its socket goes, and every session with it. */
  sleep(): void {
    this.socket?.close();
    this.socket = undefined;
    this.session = undefined;
    this.channel = undefined;
  }

  async call(method: HttpMethod, path: string, body?: unknown): Promise<Answer> {
    const answer = await this.ask(method, path, body);
    if ('closed' in answer) throw new Error(`the call was closed: ${answer.closed}`);
    return answer;
  }

  /** As `call`, for one that may end with no answer. */
  ask(method: HttpMethod, path: string, body?: unknown): Promise<Answer | { closed: string }> {
    const channel = this.channel as PhoneChannel;
    const id = channel.call({ method, path, ...(body === undefined ? {} : { body: typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body)) }) });
    const answer = new Promise<Answer | { closed: string }>((resolve) => this.answers.set(id, resolve));
    this.flush();
    return answer;
  }

  /** One message as an app that checks nothing would send it. */
  sendRaw(message: Uint8Array): void {
    for (const frame of (this.session as NoiseSession).send(message)) this.socket?.send(frame);
  }

  follow(path: string): Followed {
    const id = (this.channel as PhoneChannel).stream(path);
    const followed = new Followed(id);
    this.streams.set(id, followed);
    this.flush();
    return followed;
  }

  /** Whether the computer answers a PING within `ms`. */
  async responds(ms = 10_000): Promise<boolean> {
    const before = this.pongs;
    this.channel?.ping();
    this.flush();
    try {
      await until(() => this.pongs > before, 'a pong', ms);
      return true;
    } catch {
      return false;
    }
  }

  flush(): void {
    for (let message = this.channel?.take(); message; message = this.channel?.take()) {
      for (const frame of (this.session as NoiseSession).send(message)) this.socket?.send(frame);
    }
  }

  private act(event: ChannelEvent): void {
    switch (event.type) {
      case 'open': this.opened = true; return;
      case 'pong': this.pongs += 1; return;
      case 'end':
        this.ended = event;
        for (const resolve of this.answers.values()) resolve({ closed: event.code });
        this.answers.clear();
        return;
      case 'answer':
        this.answers.get(event.id)?.({ status: event.status, body: JSON.parse(Buffer.from(event.body).toString('utf8')) as Record<string, unknown> });
        this.answers.delete(event.id);
        return;
      case 'frame':
        this.streams.get(event.id)?.frames.push(JSON.parse(Buffer.from(event.data).toString('utf8')) as Followed['frames'][number]);
        return;
      case 'close': {
        const { code, socket, detail } = event;
        this.answers.get(event.id)?.({ closed: code });
        this.answers.delete(event.id);
        const stream = this.streams.get(event.id);
        if (stream) stream.closed = { code, ...(socket === undefined ? {} : { socket }), ...(detail === undefined ? {} : { detail }) };
        return;
      }
      default: return;
    }
  }
}

async function retried<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await attempt();
    } catch (err) {
      if (tries >= 20) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
