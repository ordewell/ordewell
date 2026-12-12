import { describe, expect, it, vi } from 'vitest';
import { createRemoteImageFetcher, REMOTE_IMAGE_REASONS as REASONS, type Hop, type HopResponse, type Resolved } from '../remoteImage/fetch';

/**
 * The remote image fetch's policy (remoteImage/fetch.ts), with a resolver
 * and a transport of the test's own: no request leaves the machine. Each
 * case names what a hostile file could put in an image URL.
 */

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Reply { status?: number; type?: string; location?: string; length?: number; chunks?: Uint8Array[]; hang?: boolean }

/** A DNS of the test's: each name to its answer. */
function resolver(answers: Record<string, string[]>): (host: string) => Promise<Resolved[]> {
  return vi.fn(async (host: string) => {
    const found = answers[host];
    if (!found) throw new Error(`getaddrinfo ENOTFOUND ${host}`);
    return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }) as Resolved);
  });
}

/** A transport of the test's: each URL to its reply, and every hop it was asked for. */
function transport(replies: Record<string, Reply>): { hops: Hop[]; send: (hop: Hop) => Promise<HopResponse>; closed: number } {
  const state = { hops: [] as Hop[], closed: 0, send: async (hop: Hop): Promise<HopResponse> => {
    state.hops.push(hop);
    const reply = replies[hop.url.href];
    if (!reply) throw new Error('connect ECONNREFUSED');
    if (reply.hang) {
      return new Promise((_resolve, reject) => {
        hop.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    async function* body(): AsyncIterable<Uint8Array> {
      for (const chunk of reply?.chunks ?? [PNG]) {
        if (hop.signal.aborted) throw new Error('aborted');
        yield chunk;
      }
    }
    return {
      status: reply.status ?? 200,
      ...(reply.type !== undefined ? { contentType: reply.type } : { contentType: 'image/png' }),
      ...(reply.location !== undefined ? { location: reply.location } : {}),
      ...(reply.length !== undefined ? { contentLength: reply.length } : {}),
      body: body(),
      close: () => { state.closed += 1; },
    };
  } };
  return state;
}

const PUBLIC = { 'images.example': ['93.184.215.14'], 'cdn.example': ['2606:4700:4700::1111'] };

describe('the remote image fetch', () => {
  it('fetches an https image from a public address and returns its bytes and type, pinned to the address it checked', async () => {
    const wire = transport({ 'https://images.example/badge.png': { type: 'image/png; charset=binary' } });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
    await expect(fetch('https://images.example/badge.png')).resolves.toEqual({ ok: true, data: PNG, type: 'image/png' });
    expect(wire.hops).toHaveLength(1);
    expect(wire.hops[0]?.addresses).toEqual([{ address: '93.184.215.14', family: 4 }]);
  });

  it.each([
    ['http', 'http://images.example/a.png'],
    ['a page of the app', 'app://renderer/index.html'],
    ['a file', 'file:///etc/passwd'],
    ['a data: URL', 'data:image/png;base64,AAAA'],
    ['credentials in the URL', 'https://user:secret@images.example/a.png'],
    ['no URL at all', 'not a url'],
    ['something other than a string', { href: 'https://images.example/a.png' }],
    ['an endless URL', `https://images.example/${'a'.repeat(9000)}`],
  ])('refuses %s without resolving or connecting', async (_what, url) => {
    const resolve = resolver(PUBLIC);
    const wire = transport({});
    const fetch = createRemoteImageFetcher({ resolve, transport: wire.send });
    await expect(fetch(url)).resolves.toEqual({ ok: false, reason: REASONS.notHttps });
    expect(resolve).not.toHaveBeenCalled();
    expect(wire.hops).toEqual([]);
  });

  it.each([
    ['localhost', 'https://localhost/a.png'],
    ['a name under localhost', 'https://daemon.localhost/a.png'],
    ['127.0.0.1', 'https://127.0.0.1/a.png'],
    ['127.0.0.1 on the daemon\'s port', 'https://127.0.0.1:7433/api/sessions'],
    ['::1', 'https://[::1]/a.png'],
    ['10/8', 'https://10.1.2.3/a.png'],
    ['172.16/12', 'https://172.20.0.1/a.png'],
    ['192.168/16', 'https://192.168.0.10/a.png'],
    ['169.254/16, the cloud metadata address', 'https://169.254.169.254/latest/meta-data/'],
    ['100.64/10', 'https://100.100.100.100/a.png'],
    ['0.0.0.0', 'https://0.0.0.0/a.png'],
    ['fc00::/7', 'https://[fd00::1]/a.png'],
    ['fe80::/10', 'https://[fe80::1]/a.png'],
    ['an IPv4-mapped loopback', 'https://[::ffff:127.0.0.1]/a.png'],
    ['an IPv4-mapped private address', 'https://[::ffff:c0a8:1]/a.png'],
    ['a decimal loopback', 'https://2130706433/a.png'],
    ['an octal loopback', 'https://0177.0.0.1/a.png'],
    ['a hex loopback', 'https://0x7f000001/a.png'],
    ['a short loopback', 'https://127.1/a.png'],
    ['a dotted hex private address', 'https://0xa.0.0.1/a.png'],
  ])('refuses %s without connecting', async (_what, url) => {
    const wire = transport({});
    const fetch = createRemoteImageFetcher({ resolve: resolver({ localhost: ['127.0.0.1'], 'daemon.localhost': ['127.0.0.1'] }), transport: wire.send });
    await expect(fetch(url)).resolves.toEqual({ ok: false, reason: REASONS.failed });
    expect(wire.hops).toEqual([]);
  });

  it.each([
    ['loopback', ['127.0.0.1']],
    ['a private address', ['192.168.1.20']],
    ['IPv6 loopback', ['::1']],
    ['a unique local address', ['fd12::5']],
    ['a public and a private address', ['93.184.215.14', '10.0.0.5']],
    ['an IPv4-mapped loopback', ['::ffff:127.0.0.1']],
  ])('refuses a public-looking name that resolves to %s, without connecting', async (_what, answer) => {
    const wire = transport({ 'https://rebind.example/a.png': {} });
    const fetch = createRemoteImageFetcher({ resolve: resolver({ 'rebind.example': answer }), transport: wire.send });
    await expect(fetch('https://rebind.example/a.png')).resolves.toEqual({ ok: false, reason: REASONS.failed });
    expect(wire.hops).toEqual([]);
  });

  it('says the same for a refused address as for a name that does not exist, so a page cannot tell them apart', async () => {
    const fetch = createRemoteImageFetcher({ resolve: resolver({ 'inside.example': ['10.0.0.1'] }), transport: transport({}).send });
    const refused = await fetch('https://inside.example/a.png');
    const unknown = await fetch('https://nowhere.example/a.png');
    const literal = await fetch('https://10.0.0.1/a.png');
    expect(refused).toEqual(unknown);
    expect(literal).toEqual(unknown);
  });

  it('follows up to 3 redirects, checking each one\'s address, and takes the last one\'s image', async () => {
    const wire = transport({
      'https://images.example/1': { status: 301, location: '/2' },
      'https://images.example/2': { status: 302, location: 'https://cdn.example/3' },
      'https://cdn.example/3': { status: 307, location: 'https://images.example/final.png' },
      'https://images.example/final.png': {},
    });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
    await expect(fetch('https://images.example/1')).resolves.toEqual({ ok: true, data: PNG, type: 'image/png' });
    expect(wire.hops.map((hop) => hop.url.href)).toEqual(['https://images.example/1', 'https://images.example/2', 'https://cdn.example/3', 'https://images.example/final.png']);
    expect(wire.hops[2]?.addresses).toEqual([{ address: '2606:4700:4700::1111', family: 6 }]);
    expect(wire.closed).toBe(4);
  });

  it('refuses a fourth redirect', async () => {
    const wire = transport({
      'https://images.example/1': { status: 301, location: '/2' },
      'https://images.example/2': { status: 301, location: '/3' },
      'https://images.example/3': { status: 301, location: '/4' },
      'https://images.example/4': { status: 301, location: '/5' },
      'https://images.example/5': {},
    });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
    await expect(fetch('https://images.example/1')).resolves.toEqual({ ok: false, reason: REASONS.failed });
    expect(wire.hops).toHaveLength(4);
  });

  it.each([
    ['http', 'http://images.example/a.png'],
    ['loopback', 'https://127.0.0.1:7433/api/sessions'],
    ['::1', 'https://[::1]/a.png'],
    ['a private address', 'https://192.168.0.1/router.png'],
    ['link-local', 'https://169.254.169.254/latest/meta-data/'],
    ['localhost', 'https://localhost/a.png'],
    ['a name that resolves to a private address', 'https://rebind.example/a.png'],
    ['a decimal loopback', 'https://2130706433/a.png'],
    ['an IPv4-mapped loopback', 'https://[::ffff:7f00:1]/a.png'],
    ['a file', 'file:///etc/passwd'],
  ])('refuses a redirect to %s, without connecting to it', async (_what, location) => {
    const wire = transport({ 'https://images.example/a.png': { status: 302, location } });
    const fetch = createRemoteImageFetcher({ resolve: resolver({ ...PUBLIC, 'rebind.example': ['10.0.0.1'], localhost: ['127.0.0.1'] }), transport: wire.send });
    await expect(fetch('https://images.example/a.png')).resolves.toEqual({ ok: false, reason: REASONS.failed });
    expect(wire.hops.map((hop) => hop.url.href)).toEqual(['https://images.example/a.png']);
  });

  it.each([
    ['HTML', 'text/html'],
    ['JSON', 'application/json'],
    ['plain text', 'text/plain'],
    ['XML', 'application/xml'],
    ['octet-stream', 'application/octet-stream'],
    ['no type', ''],
    ['a type that only starts like an image', 'image/png-but-not'],
  ])('refuses %s, which is no image', async (_what, type) => {
    const wire = transport({ 'https://images.example/a.png': { type } });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
    await expect(fetch('https://images.example/a.png')).resolves.toEqual({ ok: false, reason: REASONS.notImage });
  });

  it.each(['image/svg+xml', 'image/gif', 'image/webp', 'image/jpeg', 'image/avif', 'IMAGE/PNG'])('takes %s', async (type) => {
    const wire = transport({ 'https://images.example/a': { type } });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
    await expect(fetch('https://images.example/a')).resolves.toMatchObject({ ok: true, type: type.toLowerCase() });
  });

  it('refuses an error status', async () => {
    const wire = transport({ 'https://images.example/a.png': { status: 404 } });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
    await expect(fetch('https://images.example/a.png')).resolves.toEqual({ ok: false, reason: REASONS.failed });
  });

  it('refuses a body over 10 MiB while it streams, without reading the rest', async () => {
    let read = 0;
    const send = async (): Promise<HopResponse> => ({
      status: 200, contentType: 'image/png', close: () => undefined,
      body: (async function* () { for (let i = 0; i < 100; i += 1) { read += 1; yield new Uint8Array(1024 * 1024); } })(),
    });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: send });
    await expect(fetch('https://images.example/huge.png')).resolves.toEqual({ ok: false, reason: REASONS.tooLarge });
    expect(read).toBe(11);
  });

  it('takes exactly 10 MiB', async () => {
    const wire = transport({ 'https://images.example/full.png': { chunks: [new Uint8Array(10 * 1024 * 1024)] } });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
    const result = await fetch('https://images.example/full.png');
    expect(result.ok && result.data.byteLength).toBe(10 * 1024 * 1024);
  });

  it('refuses a declared length over 10 MiB before reading the body', async () => {
    const wire = transport({ 'https://images.example/huge.png': { length: 10 * 1024 * 1024 + 1 } });
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
    await expect(fetch('https://images.example/huge.png')).resolves.toEqual({ ok: false, reason: REASONS.tooLarge });
  });

  it('gives up after its timeout, and aborts the request', async () => {
    vi.useFakeTimers();
    try {
      const wire = transport({ 'https://images.example/slow.png': { hang: true } });
      const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: wire.send });
      const pending = fetch('https://images.example/slow.png');
      await vi.advanceTimersByTimeAsync(9_999);
      expect(wire.hops[0]?.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ ok: false, reason: REASONS.timeout });
      expect(wire.hops[0]?.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs a few fetches at a time and the rest in turn, and one failure stops none of the others', async () => {
    let open = 0;
    let most = 0;
    const releases: Array<() => void> = [];
    const send = async (hop: Hop): Promise<HopResponse> => {
      open += 1;
      most = Math.max(most, open);
      await new Promise<void>((release) => { releases.push(release); });
      open -= 1;
      if (hop.url.pathname === '/3.png') throw new Error('connection reset');
      return { status: 200, contentType: 'image/png', body: (async function* () { yield PNG; })(), close: () => undefined };
    };
    const fetch = createRemoteImageFetcher({ resolve: resolver(PUBLIC), transport: send });
    const all = Promise.all(Array.from({ length: 10 }, (_, i) => fetch(`https://images.example/${i}.png`)));
    for (let tick = 0; tick < 50; tick += 1) {
      await new Promise((next) => { setTimeout(next, 0); });
      for (const release of releases.splice(0)) release();
    }
    const results = await all;
    expect(most).toBe(4);
    expect(results.filter((result) => result.ok)).toHaveLength(9);
    expect(results[3]).toEqual({ ok: false, reason: REASONS.failed });
  });
});
