import { createPublicKey, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  RELAY_AUTH_HEADER, RELAY_CLOSE, checkRelayAuthTime, decodeRelayAuth, decodeRelayFrame, encodeRelayFrame, fromBase64url, relayAuthSigningString,
  type ControlMessage, type RelayAuth, type RelayFrame,
} from '@ordewell/core';

const SPKI = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * A relay that a test can make lie. It keeps the room rules of relay/src/room.ts
 * a computer depends on, in one process; `dishonest` drops the ones that keep a
 * phone out, and the test may put any frame on the computer's socket itself.
 * The real relay is what phoneLink.relay.test.ts runs.
 */
export class TestRelay {
  url = '';
  /** Every connection the computer opened, by its signed header. */
  readonly computers: RelayAuth[] = [];
  /** What the computer told the room, in order. */
  readonly told: ControlMessage[] = [];
  /** Every DATA payload that passed, by who sent it. */
  readonly passed: Array<{ from: 'computer' | 'phone'; peer: string; payload: Uint8Array }> = [];
  /** Lets every phone in and never throws one out. */
  dishonest = false;
  /** Answers every connect with this status instead of letting it in. */
  refuseWith: number | undefined;
  /** What it says the refusal is for. */
  refuseReason: string | undefined;
  /** The `Retry-After` such an answer carries. */
  retryAfter: string | undefined;
  /** Every upgrade asked of it, let in or not. */
  asked = 0;
  /** The sealed invites it holds, by address. Undefined for a relay from before typed codes, which knows no such path. */
  codes: Map<string, string> | undefined;
  /** Answers every request about a typed code with this status, and this reason and `Retry-After` if it gives them. */
  refuseCodeWith: [status: number, reason?: string, retryAfter?: string] | undefined;
  computer: WebSocket | undefined;
  readonly phones = new Map<string, WebSocket>();
  private allowed = new Set<string>();
  private pairing: string | undefined;
  private room = '';

  private constructor(private readonly server: Server) {}

  static async start(): Promise<TestRelay> {
    const server = createServer();
    const relay = new TestRelay(server);
    server.on('request', (request, response) => { void relay.answer(request, response); });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (request, socket, head) => {
      // One it refuses may hang up with a reset, which is no fault of the test's.
      socket.on('error', () => undefined);
      relay.asked += 1;
      const auth = decodeRelayAuth(String(request.headers[RELAY_AUTH_HEADER.toLowerCase()]));
      const status = relay.refuseWith ?? (auth.ok ? relay.judge(auth.value, String(request.headers.host)) : 400);
      if (status !== 101 || !auth.ok) {
        const wait = relay.retryAfter === undefined ? '' : `Retry-After: ${relay.retryAfter}\r\n`;
        const reason = relay.refuseReason === undefined ? '' : `Ordewell-Relay-Refusal: ${relay.refuseReason}\r\n`;
        socket.end(`HTTP/1.1 ${status} Refused\r\n${wait}${reason}Connection: close\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => relay.enter(ws, auth.value));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    relay.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return relay;
  }

  private judge(auth: RelayAuth, host: string): number {
    const key = createPublicKey({ key: Buffer.concat([SPKI, fromBase64url(auth.key) as Uint8Array]), format: 'der', type: 'spki' });
    const signed = verify(null, Buffer.from(relayAuthSigningString(auth, host)), key, fromBase64url(auth.sig) as Uint8Array);
    if (!signed || !checkRelayAuthTime(auth, Math.floor(Date.now() / 1000)).ok) return 401;
    if (auth.role === 'computer' || this.dishonest) return 101;
    return this.allowed.has(auth.key) || (auth.pairing !== undefined && auth.pairing === this.pairing) ? 101 : 403;
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const refuse = (status: number, reason?: string, retryAfter?: string): void => {
      response.writeHead(status, { ...(reason ? { 'ordewell-relay-refusal': reason } : {}), ...(retryAfter ? { 'retry-after': retryAfter } : {}) }).end();
    };
    if (this.refuseCodeWith) return refuse(...this.refuseCodeWith);
    if (!this.codes || request.method !== 'POST' || request.url !== '/v1/code') return refuse(404, 'not-found');
    const { type, address, sealed } = JSON.parse(body) as { type: string; address: string; sealed: string };
    if (type === 'code.leave') {
      this.codes.set(address, sealed);
      return refuse(204);
    }
    const held = this.codes.get(address);
    if (held === undefined) return refuse(404, 'no-code');
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'code.sealed', sealed: held }));
  }

  private enter(ws: WebSocket, auth: RelayAuth): void {
    ws.on('error', () => undefined);
    if (auth.role === 'computer') {
      this.computers.push(auth);
      this.room = auth.key;
      this.computer?.close(RELAY_CLOSE.replaced);
      this.computer = ws;
      this.toComputer({ kind: 'control', message: { type: 'ready', allowed: [...this.allowed], online: [...this.phones.keys()] } });
      for (const phone of this.phones.values()) phone.send(presence(this.room, true));
      ws.on('message', (bytes: Buffer) => this.fromComputer(bytes));
      ws.on('close', () => {
        if (this.computer !== ws) return;
        this.computer = undefined;
        for (const phone of this.phones.values()) phone.send(presence(this.room, false));
      });
      return;
    }
    this.phones.get(auth.key)?.close(RELAY_CLOSE.replaced);
    this.phones.set(auth.key, ws);
    ws.send(presence(this.room, this.computer !== undefined));
    this.toComputer({ kind: 'control', message: { type: 'presence', peer: auth.key, online: true } });
    ws.on('message', (bytes: Buffer) => {
      const frame = decodeRelayFrame(bytes, 'phone');
      if (!frame.ok || frame.value.kind !== 'data') return ws.close(RELAY_CLOSE.badFrame);
      this.passed.push({ from: 'phone', peer: auth.key, payload: frame.value.payload });
      this.toComputer({ kind: 'data', peer: auth.key, payload: frame.value.payload });
    });
    ws.on('close', () => {
      if (this.phones.get(auth.key) !== ws) return;
      this.phones.delete(auth.key);
      this.toComputer({ kind: 'control', message: { type: 'presence', peer: auth.key, online: false } });
    });
  }

  private fromComputer(bytes: Buffer): void {
    const frame = decodeRelayFrame(bytes, 'computer');
    if (!frame.ok) throw new Error(`the computer sent ${frame.error}`);
    if (frame.value.kind === 'data') {
      const { peer, payload } = frame.value;
      this.passed.push({ from: 'computer', peer, payload });
      const phone = this.phones.get(peer);
      if (phone) phone.send(encodeRelayFrame({ kind: 'data', peer: this.room, payload }));
      else this.toComputer({ kind: 'control', message: { type: 'undeliverable', peer } });
      return;
    }
    const { message } = frame.value;
    this.told.push(message);
    if (message.type === 'allowlist') this.allowed = new Set(message.phones);
    else if (message.type === 'allow') this.allowed.add(message.phone);
    else if (message.type === 'revoke') {
      this.allowed.delete(message.phone);
      if (!this.dishonest) this.phones.get(message.phone)?.close(RELAY_CLOSE.revoked);
    } else if (message.type === 'pairing.open') this.pairing = message.pairing;
    else if (message.type === 'pairing.close') {
      this.pairing = undefined;
      if (this.dishonest) return;
      for (const [key, phone] of this.phones) if (!this.allowed.has(key)) phone.close(RELAY_CLOSE.pairingEnded);
    }
  }

  /** Loses what it stored, as a relay moved or wiped does, and every connection with it. */
  forget(): void {
    this.allowed.clear();
    this.pairing = undefined;
    for (const ws of [this.computer, ...this.phones.values()]) ws?.terminate();
  }

  /** Puts a frame, true or not, on the computer's socket. */
  toComputer(frame: RelayFrame | Uint8Array | string): void {
    this.computer?.send(typeof frame === 'string' || frame instanceof Uint8Array ? frame : encodeRelayFrame(frame));
  }

  async stop(): Promise<void> {
    for (const ws of [this.computer, ...this.phones.values()]) ws?.terminate();
    await new Promise<void>((resolve) => { this.server.close(() => resolve()); this.server.closeAllConnections(); });
  }
}

const presence = (peer: string, online: boolean): Uint8Array => encodeRelayFrame({ kind: 'control', message: { type: 'presence', peer, online } });
