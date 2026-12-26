import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  RELAY_AUTH_HEADER, RELAY_PATHS, checkRelayAuthTime, decodePushMessage, decodePushNotice, decodeRelayAuth, fromBase64url, generateEd25519, generateX25519, openPush,
  relayAuthSigningString, toBase64url, type E2eStore, type PushMessage, type PushNotice,
} from '@ordewell/core';

const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const CREDENTIAL = 'pc1_YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3';

export interface Sent {
  message: Extract<PushMessage, { type: 'push.send' }>;
  /** All the endpoint can read of the request: its headers and its body. */
  text: string;
}

/** The push endpoint as ADR-0088 has it answer a computer: a send that is not signed as it says is refused. */
export class TestPush {
  url = '';
  readonly sent: Sent[] = [];
  /** Every request, taken or refused. */
  asked = 0;
  /** What the next sends are answered, `Retry-After` and the relay's word for a refusal; 202 where it is empty. 0 answers nothing. */
  answers: [status: number, retryAfter?: string, word?: string][] = [];

  private constructor(private readonly server: Server) {}

  static async start(): Promise<TestPush> {
    const server = createServer();
    const push = new TestPush(server);
    server.on('request', (request, response) => {
      void (async () => {
        push.asked += 1;
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks);
        const header = String(request.headers[RELAY_AUTH_HEADER.toLowerCase()]);
        const refusal = judge(header, String(request.headers.host), `${request.method} ${request.url}`, body);
        const [status, retryAfter, word] = refusal ? [refusal] : push.answers.shift() ?? [202, undefined];
        if (status === 0) return;
        const message = decodePushMessage(body.toString('utf8'));
        if (!refusal && message.ok && message.value.type === 'push.send') push.sent.push({ message: message.value, text: `${JSON.stringify(request.headers)}\n${body.toString('utf8')}` });
        response.writeHead(status, { ...(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }), ...(word === undefined ? {} : { 'Ordewell-Relay-Refusal': word }), ...(status === 307 ? { Location: '/elsewhere' } : {}) }).end();
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    push.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return push;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => { this.server.close(() => resolve()); this.server.closeAllConnections(); });
  }
}

function judge(header: string, host: string, asked: string, body: Buffer): number | undefined {
  if (asked !== `POST ${RELAY_PATHS.pushSend}`) return 404;
  const auth = decodeRelayAuth(header);
  if (!auth.ok || auth.value.action !== 'push.send') return 400;
  const { key, sig } = auth.value;
  if (!checkRelayAuthTime(auth.value, Math.floor(Date.now() / 1000)).ok) return 401;
  if (body.length > 4096) return 413;
  const pub = createPublicKey({ key: Buffer.concat([SPKI, fromBase64url(key) as Uint8Array]), format: 'der', type: 'spki' });
  const signed = verify(null, Buffer.from(relayAuthSigningString(auth.value, host)), pub, fromBase64url(sig) as Uint8Array);
  return signed && auth.value.body === createHash('sha256').update(body).digest('base64url') ? undefined : 401;
}

/** A phone this computer is paired with, which holds the keys its notices open with. */
export class NoticePhone {
  private readonly noise = generateX25519();
  readonly relay = generateEd25519();
  readonly id = toBase64url(randomBytes(16));
  credential: string;

  constructor(private readonly store: E2eStore, name: string, { asks = true }: { asks?: boolean } = {}) {
    const { id } = this;
    this.credential = `${CREDENTIAL}${name}`;
    store.addPhone({ id, name, noise: toBase64url(this.noise.publicKey), relay: toBase64url(this.relay.publicKey), pairedAt: '2026-01-01T00:00:00.000Z' });
    if (asks) store.setPush(id, this.credential);
  }

  open(ciphertext: string): PushNotice {
    const { relay, noise } = this.store.identity();
    const notice = decodePushNotice(openPush({
      room: fromBase64url(relay.public) as Uint8Array, phoneRelay: this.relay.publicKey, phoneNoise: this.noise.privateKey,
      computerNoise: fromBase64url(noise.public) as Uint8Array, message: fromBase64url(ciphertext) as Uint8Array,
    }).toString('utf8'));
    if (!notice.ok) throw new Error(notice.error);
    return notice.value;
  }
}
