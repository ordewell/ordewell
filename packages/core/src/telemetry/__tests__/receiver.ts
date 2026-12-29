import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, beforeEach, vi } from 'vitest';
import { closeSessions } from '../../services/__tests__/sessionTestKit';

// Decode only OTLP's varint, fixed64 and length-delimited fields.
function fields(data: Buffer) {
  let at = 0;
  function integer() {
    let n = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = data.readUInt8(at++);
      n += (byte & 127) * scale;
      if (byte < 128) return n;
    }
  }
  const bytes = new Map<number, Buffer[]>();
  const numbers = new Map<number, number>();
  while (at < data.length) {
    const key = integer();
    const tag = key >> 3;
    switch (key & 7) {
      case 0: numbers.set(tag, integer()); break;
      case 1: numbers.set(tag, Number(data.readBigUInt64LE(at))); at += 8; break;
      case 2: {
        const size = integer();
        const list = bytes.get(tag) ?? [];
        list.push(data.subarray(at, at + size));
        bytes.set(tag, list);
        at += size;
        break;
      }
      default: throw new Error('Unexpected wire type');
    }
  }
  return { all: (tag: number) => bytes.get(tag) ?? [], first: (tag: number) => bytes.get(tag)?.[0], numbers };
}

interface Link { trace: Buffer; span: Buffer }
export const link = ({ trace, span }: Link) => ({ trace, span });
function ids(f: ReturnType<typeof fields>) {
  return { trace: f.first(1)!, span: f.first(2)! };
}
export function decode(body: Buffer) {
  return fields(body).all(1).flatMap(group => fields(group).all(2)).flatMap(scope => fields(scope).all(2)).map(data => {
    const f = fields(data);
    const status = f.first(15);
    return {
      ...ids(f), parent: f.first(4), name: f.first(5)!.toString(),
      start: f.numbers.get(7)!, end: f.numbers.get(8)!,
      links: f.all(13).map(b => ids(fields(b))),
      status: status && { code: fields(status).numbers.get(3) },
      attributes: Object.fromEntries(f.all(9).map(b => {
        const attr = fields(b);
        const value = fields(attr.first(2)!);
        return [attr.first(1)!.toString(), value.first(1)?.toString() ?? value.numbers.get(3)];
      })),
    };
  });
}
export const spans: ReturnType<typeof decode> = [];
export const attrs = (s: typeof spans[number]) => s.attributes;
export const bodies: Buffer[] = [];
export const requests: string[] = [];
export const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  bodies.push(body);
  spans.push(...decode(body));
  requests.push(req.method + ' ' + req.url + ' ' + req.headers['content-type']);
  if (req.url === '/hang') return;
  if (req.url === '/redirect') res.writeHead(307, { Location: '/wrong' });
  res.end();
});
export const config = { traces: { enabled: true, port: 0, path: '/v1/traces' } };
beforeEach(async () => {
  requests.length = spans.length = bodies.length = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  config.traces.port = address.port;
});
afterEach(async () => {
  await closeSessions();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (!server.listening) return;
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
});
