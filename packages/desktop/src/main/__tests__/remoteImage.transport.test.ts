import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { httpsTransport, type Hop } from '../remoteImage/fetch';

/**
 * The request remote images go out on (remoteImage/fetch.ts, httpsTransport),
 * as a server sees it. TLS is swapped for a plain socket to a server on this
 * machine, so the bytes Node writes can be read and nothing leaves; the
 * transport's own lookup still decides where that socket connects.
 */

let server: Server;
let port = 0;
let seen: IncomingHttpHeaders[] = [];

beforeEach(async () => {
  seen = [];
  server = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'Content-Type': 'image/png', 'Set-Cookie': 'id=1' });
    res.end(Buffer.from([1, 2, 3]));
  });
  await new Promise<void>((listening) => { server.listen(0, '127.0.0.1', listening); });
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise((closed) => { server.close(closed); });
});

/** A connect that keeps the transport's host and lookup and only swaps the port, and TLS, for the test server's. */
const throughLookup = (options: Record<string, unknown>) => connect({ host: options.host as string, port, lookup: options.lookup as never });

async function read(body: AsyncIterable<Uint8Array>): Promise<number[]> {
  const bytes: number[] = [];
  for await (const chunk of body) bytes.push(...chunk);
  return bytes;
}

describe('the https transport', () => {
  it('connects to the address it was pinned to, never resolving the name again, and sends no cookie, credential or referrer', async () => {
    const hop: Hop = { url: new URL('https://images.example/badge.png?style=flat'), addresses: [{ address: '127.0.0.1', family: 4 }], signal: new AbortController().signal };
    const response = await httpsTransport(throughLookup)(hop);
    expect(response.status).toBe(200);
    expect(response.contentType).toBe('image/png');
    expect(await read(response.body)).toEqual([1, 2, 3]);
    response.close();
    expect(seen).toHaveLength(1);
    const headers = seen[0] ?? {};
    expect(Object.keys(headers).sort()).toEqual(['accept', 'connection', 'host', 'user-agent']);
    expect(headers.host).toBe('images.example');
    expect(headers['user-agent']).toBe('Ordewell');
    expect(headers.cookie).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
    expect(headers.referer).toBeUndefined();
  });

  it('sends nothing when the socket reaches an address other than the one checked', async () => {
    const hop: Hop = { url: new URL('https://images.example/badge.png'), addresses: [{ address: '93.184.215.14', family: 4 }], signal: new AbortController().signal };
    // A socket that went somewhere else than the lookup said: here, this machine.
    const elsewhere = () => connect({ host: '127.0.0.1', port });
    await expect(httpsTransport(elsewhere)(hop)).rejects.toThrow();
    // Give a request that slipped through the time to arrive.
    await new Promise((settle) => { setTimeout(settle, 50); });
    expect(seen).toEqual([]);
  });
});
