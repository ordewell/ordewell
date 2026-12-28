import { once } from 'node:events';
import { createServer } from 'node:http';
import protobuf from 'protobufjs';
import { afterEach, beforeEach, vi } from 'vitest';
import { closeSessions } from '../../services/__tests__/sessionTestKit';

const schema = protobuf.parse(`syntax="proto3";
  message Export { repeated Group groups=1; }
  message Group { repeated Scope scopes=2; }
  message Scope { repeated Span spans=2; }
  message Attr { string key=1; Value value=2; }
  message Value { oneof value { string s=1; int64 i=3; } }
  message Link { bytes trace=1; bytes span=2; }
  message Status { int32 code=3; }
  message Span {
    bytes trace=1; bytes span=2; bytes parent=4; string name=5;
    fixed64 start=7; fixed64 end=8; repeated Attr attributes=9; repeated Link links=13; Status status=15;
  }
`).root.lookupType('Export');

interface Link { trace: Buffer; span: Buffer }
interface Span extends Link {
  name: string; parent: Buffer; start: number; end: number; links: Link[]; status: { code: number };
  attributes: { key: string; value: { s?: string; i?: number } }[];
}
export const attrs = (s: Span) => Object.fromEntries(s.attributes.map(({ key, value }) => [key, value.s ?? value.i]));
export const link = ({ trace, span }: Link) => ({ trace, span });
export function decode(body: Buffer): Span[] {
  const { groups } = schema.toObject(schema.decode(body), { longs: Number, arrays: true }) as { groups: { scopes: { spans: Span[] }[] }[] };
  return groups.flatMap(g => g.scopes.flatMap(s => s.spans));
}
export const spans: Span[] = [];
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
export const config = { otlp: '' };
beforeEach(async () => {
  requests.length = spans.length = bodies.length = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  config.otlp = JSON.stringify({ traces: { port: address.port } });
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
