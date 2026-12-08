import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { machineHeaders, thisMachine } from '@ordewell/core/daemon-client';
import { DaemonProxy } from '../proxy';

const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

describe('DaemonProxy names this machine (ADR-0084 M9)', () => {
  it('on every call and every session socket', async () => {
    const heard: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => { heard.push(req.headers); res.end('{}'); });
    const sockets = new WebSocketServer({ server, handleProtocols: (protocols) => [...protocols][0] ?? false });
    sockets.on('connection', (_ws, req) => { heard.push(req.headers); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const proxy = new DaemonProxy({ port: () => (server.address() as AddressInfo).port, token: () => 't' });

    await proxy.call({ method: 'GET', path: '/api/sessions' });
    const stop = proxy.stream('/ws/session/s1', () => {});
    closers.push(() => { stop(); for (const client of sockets.clients) client.terminate(); sockets.close(); server.close(); });

    await vi.waitFor(() => expect(heard).toHaveLength(2));
    for (const headers of heard) expect(headers).toMatchObject(machineHeaders(thisMachine()));
  });
});
