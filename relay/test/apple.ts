/**
 * A stand-in for Apple's push service, which no test ever calls. It refuses
 * what Apple does, in Apple's words
 * (https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns),
 * and checks the relay's token as Apple would: signature, key, team and age.
 */
import { inject, vi } from 'vitest';
import { fromBase64url } from '../src/codec';

export interface Delivery {
  url: string;
  headers: Record<string, string>;
  body: string;
  /** The relay's token: what `authorization` holds after `bearer `. */
  jwt: string;
}

const HOSTS: Record<string, string> = { 'api.push.apple.com': 'PRODKEY001', 'api.sandbox.push.apple.com': 'SANDKEY001' };
const keys = JSON.parse(inject('appleKeys')) as Record<string, JsonWebKey>;
const text = (part: string) => new TextDecoder().decode(fromBase64url(part));

export class Apple {
  /** Everything it was sent, taken or not. */
  readonly asked: Delivery[] = [];
  /** What it says in place of 200 to a request with nothing wrong in it. */
  says: { status: number; reason?: string } = { status: 200 };
  /** Runs before it answers: what happens at the relay while it waits. */
  meanwhile: () => Promise<unknown> = async () => undefined;

  constructor() {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input as RequestInfo, init as RequestInit);
      // It never sends one, and whoever did in its place would be given the relay's token.
      if (request.redirect !== 'manual') throw new Error('would follow a redirect');
      const headers = Object.fromEntries(request.headers);
      const { authorization = '', ...rest } = headers;
      const delivery = { url: request.url, headers: rest, body: await request.text(), jwt: authorization.replace(/^bearer /, '') };
      this.asked.push(delivery);
      await this.meanwhile();
      if (init?.signal?.aborted) throw init.signal.reason;
      const wrong = await this.wrongWith(request, delivery);
      const { status, reason } = wrong ?? this.says;
      // Apple says nothing beside a 200.
      return new Response(status === 200 ? null : JSON.stringify({ reason, ...(status === 410 ? { timestamp: Date.now() } : {}) }), { status });
    });
  }

  get last(): Delivery {
    return this.asked[this.asked.length - 1];
  }

  private async wrongWith(request: Request, { headers, body, jwt }: Delivery): Promise<{ status: number; reason: string } | undefined> {
    const { protocol, host, pathname } = new URL(request.url);
    if (protocol !== 'https:' || !HOSTS[host]) throw new TypeError(`no such host: ${host}`);
    if (request.method !== 'POST') return { status: 405, reason: 'MethodNotAllowed' };
    if (!/^\/3\/device\/[0-9a-f]+$/.test(pathname)) return { status: 404, reason: 'BadPath' };
    if (!jwt) return { status: 403, reason: 'MissingProviderToken' };
    const [head, claims, sig] = jwt.split('.');
    const { alg, kid } = JSON.parse(text(head)) as { alg: string; kid: string };
    const { iss, iat } = JSON.parse(text(claims)) as { iss: string; iat: number };
    if (kid !== HOSTS[host]) return { status: 403, reason: 'BadEnvironmentKeyIdInToken' };
    const key = await crypto.subtle.importKey('jwk', keys[kid], { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const good = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromBase64url(sig) as Uint8Array, new TextEncoder().encode(`${head}.${claims}`));
    if (!good || alg !== 'ES256' || iss !== 'TEAM000001') return { status: 403, reason: 'InvalidProviderToken' };
    if (Math.abs(Date.now() / 1000 - iat) > 3600) return { status: 403, reason: 'ExpiredProviderToken' };
    if (headers['apns-topic'] !== 'ai.ordewell.app') return { status: 400, reason: 'BadTopic' };
    if (headers['apns-push-type'] !== 'alert') return { status: 400, reason: 'InvalidPushType' };
    if (new TextEncoder().encode(headers['apns-collapse-id'] ?? '').length > 64) return { status: 400, reason: 'BadCollapseId' };
    if (new TextEncoder().encode(body).length > 4096) return { status: 413, reason: 'PayloadTooLarge' };
    return undefined;
  }
}
