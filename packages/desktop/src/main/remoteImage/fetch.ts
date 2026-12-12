import { lookup as dnsLookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { Duplex } from 'node:stream';
import type { RemoteImageResult } from '../../shared/bridge';
import { isPublicAddress } from './address';

/**
 * A remote image of a Markdown preview, fetched by main once the user asked
 * for the document's remote images (ADR-0064, Previews; what-ordewell-sends.md).
 * The renderer's policy keeps the network shut (csp.ts), so this is the only
 * way such an image is ever loaded, and it answers with an image's bytes or a
 * short reason, never anything else the server said.
 *
 * Only https, only to public addresses: the name is resolved once, every
 * address it gives is checked, and the connection is pinned to those
 * addresses and checked again once it is open, so a DNS answer that changes
 * in between cannot reach loopback, where the daemon and the ssh tunnels
 * listen, or a private network. Each redirect is checked the same way. No
 * cookie, credential or referrer is sent, as this request shares nothing
 * with the app's session.
 *
 * A reason never says whether a host was refused or does not exist, so a
 * page cannot use this to map which names and addresses answer.
 */

export const REMOTE_IMAGE_REASONS = {
  notHttps: 'Only https images load.',
  failed: 'The image could not be loaded.',
  notImage: 'The address is not an image.',
  tooLarge: 'The image is larger than 10 MB.',
  timeout: 'The image took too long to load.',
} as const;

export const REMOTE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
/** How many fetches run at once, for all windows; the rest wait their turn. */
const CONCURRENCY = 4;
/** How many may wait: more is no document a person reads, and is refused. */
const MAX_WAITING = 400;
const MAX_URL_LENGTH = 8192;

/** The types an <img> draws. An SVG is drawn only by an <img>, where it runs no script. */
const IMAGE_TYPES = new Set([
  'image/apng', 'image/avif', 'image/bmp', 'image/gif', 'image/jpeg', 'image/png',
  'image/svg+xml', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon',
]);

/** What a request carries: no cookie, authorization, referrer, version or anything of this machine. */
export const REMOTE_IMAGE_HEADERS: Readonly<Record<string, string>> = {
  'User-Agent': 'Ordewell',
  Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*;q=0.8',
};

export interface Resolved { address: string; family: 4 | 6 }

/** One request: the URL, and the checked addresses its connection must use. */
export interface Hop { url: URL; addresses: Resolved[]; signal: AbortSignal }

export interface HopResponse {
  status: number;
  contentType?: string;
  contentLength?: number;
  location?: string;
  body: AsyncIterable<Uint8Array>;
  close(): void;
}

export type Transport = (hop: Hop) => Promise<HopResponse>;

export interface RemoteImageOptions {
  /** Every address a name has; the system's resolver unless a test gives its own. */
  resolve?: (hostname: string) => Promise<Resolved[]>;
  transport?: Transport;
  timeoutMs?: number;
}

class Refused extends Error {
  constructor(readonly reason: string) { super(reason); }
}

async function systemResolve(hostname: string): Promise<Resolved[]> {
  const found = await dnsLookup(hostname, { all: true, verbatim: true });
  return found.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
}

/** An https URL with no credentials in it, or undefined. */
function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined;
  return url;
}

/** The host as an address or a name: a URL keeps an IPv6 literal in brackets. */
function bareHost(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1');
}

/** Every address of the URL's host, each one public, or Refused. */
async function publicAddresses(url: URL, resolve: (hostname: string) => Promise<Resolved[]>): Promise<Resolved[]> {
  const host = bareHost(url);
  const family = isIP(host);
  if (family !== 0) {
    if (!isPublicAddress(host)) throw new Refused(REMOTE_IMAGE_REASONS.failed);
    return [{ address: host, family: family === 6 ? 6 : 4 }];
  }
  const name = host.toLowerCase().replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) throw new Refused(REMOTE_IMAGE_REASONS.failed);
  let found: Resolved[];
  try { found = await resolve(name); } catch { throw new Refused(REMOTE_IMAGE_REASONS.failed); }
  // One private answer refuses them all: the connection could pick any of them.
  if (found.length === 0 || !found.every((entry) => isPublicAddress(entry.address))) throw new Refused(REMOTE_IMAGE_REASONS.failed);
  return found;
}

function typeOf(contentType: string | undefined): string | undefined {
  const type = contentType?.split(';')[0]?.trim().toLowerCase();
  return type !== undefined && IMAGE_TYPES.has(type) ? type : undefined;
}

async function readCapped(response: HopResponse): Promise<Uint8Array<ArrayBuffer>> {
  if (response.contentLength !== undefined && response.contentLength > REMOTE_IMAGE_MAX_BYTES) throw new Refused(REMOTE_IMAGE_REASONS.tooLarge);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > REMOTE_IMAGE_MAX_BYTES) throw new Refused(REMOTE_IMAGE_REASONS.tooLarge);
    chunks.push(chunk);
  }
  const data = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { data.set(chunk, at); at += chunk.byteLength; }
  return data;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

async function fetchChecked(first: URL, signal: AbortSignal, resolve: (hostname: string) => Promise<Resolved[]>, transport: Transport): Promise<RemoteImageResult> {
  let url = first;
  for (let redirects = 0; ; redirects += 1) {
    const addresses = await publicAddresses(url, resolve);
    if (signal.aborted) throw new Refused(REMOTE_IMAGE_REASONS.timeout);
    const response = await transport({ url, addresses, signal });
    try {
      if (REDIRECTS.has(response.status) && response.location !== undefined) {
        if (redirects >= MAX_REDIRECTS) throw new Refused(REMOTE_IMAGE_REASONS.failed);
        let next: URL | undefined;
        try { next = httpsUrl(new URL(response.location, url).href); } catch { next = undefined; }
        if (next === undefined) throw new Refused(REMOTE_IMAGE_REASONS.failed);
        url = next;
        continue;
      }
      if (response.status !== 200) throw new Refused(REMOTE_IMAGE_REASONS.failed);
      const type = typeOf(response.contentType);
      if (type === undefined) throw new Refused(REMOTE_IMAGE_REASONS.notImage);
      return { ok: true, data: await readCapped(response), type };
    } finally {
      response.close();
    }
  }
}

/**
 * The fetch the IPC handler calls with whatever the page sent: an https URL
 * gets an image's bytes or a short reason; anything else gets the reason
 * without a request.
 */
export function createRemoteImageFetcher(options: RemoteImageOptions = {}): (url: unknown) => Promise<RemoteImageResult> {
  const resolve = options.resolve ?? systemResolve;
  const transport = options.transport ?? httpsTransport();
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  let running = 0;
  const waiting: Array<() => void> = [];

  const turn = async (): Promise<void> => {
    if (running < CONCURRENCY) { running += 1; return; }
    await new Promise<void>((resolveTurn) => { waiting.push(resolveTurn); });
  };
  const done = (): void => {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  };

  return async (raw: unknown): Promise<RemoteImageResult> => {
    const url = httpsUrl(raw);
    if (url === undefined) return { ok: false, reason: REMOTE_IMAGE_REASONS.notHttps };
    if (waiting.length >= MAX_WAITING) return { ok: false, reason: REMOTE_IMAGE_REASONS.failed };
    await turn();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Refused(REMOTE_IMAGE_REASONS.timeout)); }, timeoutMs);
    });
    try {
      return await Promise.race([fetchChecked(url, controller.signal, resolve, transport), deadline]);
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, reason: REMOTE_IMAGE_REASONS.timeout };
      return { ok: false, reason: error instanceof Refused ? error.reason : REMOTE_IMAGE_REASONS.failed };
    } finally {
      clearTimeout(timer);
      controller.abort();
      done();
    }
  };
}

/** A lookup that answers only the addresses already checked, so the connection cannot resolve the name again. */
function pinnedLookup(addresses: Resolved[]): LookupFunction {
  return (_hostname, options, callback) => {
    const first = addresses[0];
    if (options.all) (callback as (error: null, all: Resolved[]) => void)(null, addresses);
    else if (first) callback(null, first.address, first.family);
    else callback(Object.assign(new Error('no address'), { code: 'ENOTFOUND' }), '', 0);
  };
}

/**
 * The request itself, with Node's https and none of Chromium's network: no
 * cookie jar, cache, proxy or session of the app's. `connect` is tls.connect;
 * a test hands its own to see what goes over the wire.
 */
export function httpsTransport(connect: (options: Record<string, unknown>) => Duplex = tlsConnect as unknown as (options: Record<string, unknown>) => Duplex): Transport {
  return (hop) => new Promise<HopResponse>((resolveResponse, reject) => {
    const host = bareHost(hop.url);
    const allowed = new Set(hop.addresses.map((entry) => entry.address));
    const req = request({
      protocol: 'https:',
      hostname: host,
      port: hop.url.port === '' ? 443 : Number(hop.url.port),
      // With no agent, Node knows no default port, and would name 443 in the Host header.
      defaultPort: 443,
      path: `${hop.url.pathname}${hop.url.search}`,
      method: 'GET',
      headers: REMOTE_IMAGE_HEADERS,
      lookup: pinnedLookup(hop.addresses),
      ...(isIP(host) === 0 ? { servername: host } : {}),
      createConnection: connect as never,
      signal: hop.signal,
    });
    req.on('socket', (socket) => {
      socket.once('connect', () => {
        // The address the connection really uses, before a byte of the request is sent.
        const remote = (socket as { remoteAddress?: string }).remoteAddress ?? '';
        if (!allowed.has(remote)) req.destroy(new Refused(REMOTE_IMAGE_REASONS.failed));
      });
    });
    req.once('error', reject);
    req.once('response', (res) => {
      const length = Number(res.headers['content-length']);
      resolveResponse({
        status: res.statusCode ?? 0,
        ...(res.headers['content-type'] !== undefined ? { contentType: res.headers['content-type'] } : {}),
        ...(Number.isFinite(length) && res.headers['content-length'] !== undefined ? { contentLength: length } : {}),
        ...(res.headers.location !== undefined ? { location: res.headers.location } : {}),
        body: res,
        close: () => { res.destroy(); req.destroy(); },
      });
    });
    req.end();
  });
}
