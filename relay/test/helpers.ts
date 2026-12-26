import { env } from 'cloudflare:workers';
import { createExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import {
  AUTH_HEADER,
  decodeFrame,
  encodeFrame,
  signingString,
  toBase64url,
  type Auth,
  type ControlMessage,
  type RelayFrame,
} from '../src/codec';

export const HOST = 'relay.ordewell.ai';
export const URL_CONNECT = `https://${HOST}/v1/connect`;

/** A relay key pair made for the test: the public key as the wire spells it, and a signer. */
export interface Identity {
  key: string;
  sign: (text: string) => Promise<string>;
}

export async function identity(): Promise<Identity> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  return {
    key: toBase64url(raw),
    sign: async (text) => toBase64url(new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(text)))),
  };
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);

export const freshNonce = () => toBase64url(crypto.getRandomValues(new Uint8Array(16)));

export interface HeaderOptions {
  /** Who signs. */
  signer: Identity;
  role: 'computer' | 'phone';
  room: string;
  /** The key the header names; the signer's own unless a test says otherwise. */
  key?: string;
  ts?: number;
  nonce?: string;
  pairing?: string;
  host?: string;
  /** What the signature covers when a test signs for something other than the header's role. */
  signedRole?: 'computer' | 'phone';
  /** The client's address. One of its own for each request unless a test says otherwise. */
  from?: string;
  /** Bindings in place of the front Worker's own. */
  env?: Partial<Env>;
}

/**
 * Waits for the next minute when this one is nearly over. The local rate limits
 * count by the clock's minute, so a test that fills one must not cross into the next.
 */
export async function withinOneMinute(): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 5_000) await new Promise((resume) => setTimeout(resume, left + 50));
}

/** An address nobody else in the run is likely to have. */
export const freshAddress = () => `10.${crypto.getRandomValues(new Uint8Array(3)).join('.')}`;

/** A connect header, signed. */
export async function connectHeader(options: HeaderOptions): Promise<string> {
  const unsigned: Omit<Auth, 'sig'> = {
    action: 'connect',
    role: options.role,
    room: options.room,
    key: options.key ?? options.signer.key,
    ts: options.ts ?? nowSeconds(),
    nonce: options.nonce ?? freshNonce(),
    ...(options.pairing === undefined ? {} : { pairing: options.pairing }),
  };
  const signed = options.signedRole ? { ...unsigned, role: options.signedRole } : unsigned;
  const sig = await options.signer.sign(signingString(signed, options.host ?? HOST));
  return [
    'v=1', `action=${unsigned.action}`, `role=${unsigned.role}`, `room=${unsigned.room}`, `key=${unsigned.key}`, `ts=${unsigned.ts}`,
    `nonce=${unsigned.nonce}`, ...(unsigned.pairing ? [`pairing=${unsigned.pairing}`] : []), `sig=${sig}`,
  ].join('; ');
}

/** A request to the front Worker, as the relay sees it. */
export async function request(init: {
  header?: string; upgrade?: boolean; method?: string; path?: string; host?: string; from?: string; env?: Partial<Env>; body?: string;
  ctx?: ExecutionContext;
}): Promise<Response> {
  const headers = new Headers({ 'CF-Connecting-IP': init.from ?? freshAddress() });
  if (init.upgrade ?? true) headers.set('Upgrade', 'websocket');
  if (init.header !== undefined) headers.set(AUTH_HEADER, init.header);
  const url = `https://${init.host ?? HOST}${init.path ?? '/v1/connect'}`;
  return worker.fetch(new Request(url, { method: init.method ?? 'GET', headers, body: init.body }), { ...env, ...init.env }, init.ctx ?? createExecutionContext());
}

/** One end of a socket the relay accepted: what it was sent, and how it closed. */
export class Peer {
  readonly frames: RelayFrame[] = [];
  closed: { code: number; reason: string } | undefined;
  private waiting: (() => void)[] = [];

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('message', (event) => {
      const data = event.data as ArrayBuffer | string;
      if (typeof data === 'string') return;
      const frame = decodeFrame(new Uint8Array(data));
      if (frame.ok) this.frames.push(frame.value);
      this.wake();
    });
    ws.addEventListener('close', (event) => {
      this.closed = { code: event.code, reason: event.reason };
      this.wake();
    });
  }

  private wake() {
    for (const resume of this.waiting.splice(0)) resume();
  }

  /** Resolves when `ready` holds, after each message and the close. */
  private async until(ready: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!ready()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((resume) => {
        const timer = setTimeout(resume, 25);
        this.waiting.push(() => {
          clearTimeout(timer);
          resume();
        });
      });
    }
  }

  /** The next frame not yet taken, in order. */
  async next(what = 'a frame'): Promise<RelayFrame> {
    await this.until(() => this.frames.length > 0, what);
    return this.frames.shift() as RelayFrame;
  }

  async nextControl(): Promise<ControlMessage> {
    const frame = await this.next('a control frame');
    if (frame.kind !== 'control') throw new Error('expected a control frame, got data');
    return frame.message;
  }

  async nextData(): Promise<{ peer: string; payload: Uint8Array }> {
    const frame = await this.next('a data frame');
    if (frame.kind !== 'data') throw new Error(`expected a data frame, got ${JSON.stringify(frame.message)}`);
    return { peer: frame.peer, payload: frame.payload };
  }

  async waitClosed(): Promise<{ code: number; reason: string }> {
    await this.until(() => this.closed !== undefined, 'a close');
    return this.closed as { code: number; reason: string };
  }

  /** Lets the relay act on what was sent, then reports whether anything came back. */
  async quiet(ms = 150): Promise<boolean> {
    await new Promise((resume) => setTimeout(resume, ms));
    return this.frames.length === 0 && this.closed === undefined;
  }

  sendData(peer: string, payload: Uint8Array): void {
    this.ws.send(encodeFrame({ kind: 'data', peer, payload }));
  }

  sendControl(message: ControlMessage): void {
    this.ws.send(encodeFrame({ kind: 'control', message }));
  }
}

/** Opens a socket with a signed header; a refusal is returned as its response. */
export async function connect(options: HeaderOptions): Promise<{ peer: Peer } | { refused: Response }> {
  const response = await request({ header: await connectHeader(options), from: options.from, env: options.env });
  if (response.status !== 101 || !response.webSocket) return { refused: response };
  return { peer: new Peer(response.webSocket) };
}

/** Like {@link connect}, for a test that expects to be let in. */
export async function open(options: HeaderOptions): Promise<Peer> {
  const result = await connect(options);
  if ('refused' in result) throw new Error(`refused with ${result.refused.status}: ${await result.refused.text()}`);
  return result.peer;
}

export const pairingId = () => toBase64url(crypto.getRandomValues(new Uint8Array(16)));
