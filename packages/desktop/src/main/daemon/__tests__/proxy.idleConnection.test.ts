import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonProxy, type LostCallRecord } from '../proxy';

/*
 * What put "read ECONNRESET" on screen: Node keeps a connection open after a
 * call, and the daemon ends one that was idle for its limit. A daemon too busy
 * to read the next call before that limit passes ends the connection first,
 * with the call on it unread.
 */

/** A daemon in a process of its own, which can be made busy. It counts the calls it read, by method. */
const SERVER = `
const http = require('node:http');
const read = {};
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => { read[req.method] = (read[req.method] || 0) + 1; res.end(JSON.stringify(read)); });
});
server.keepAliveTimeout = 2000;
server.keepAliveTimeoutBuffer = 0;
// Busy outside a timer, as with work that a call or a file brought: the timers it overran are then the first thing it does.
process.on('message', () => setImmediate(() => { process.send('busy'); const until = Date.now() + 2600; while (Date.now() < until); }));
server.listen(0, '127.0.0.1', () => process.send(server.address().port));
`;

const children: ChildProcess[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
});

const told = (child: ChildProcess): Promise<unknown> => new Promise((resolve) => child.once('message', resolve));

async function daemon(): Promise<{ port: number; makeBusy(): Promise<void> }> {
  const file = join(mkdtempSync(join(tmpdir(), 'ordewell-idle-')), 'daemon.cjs');
  writeFileSync(file, SERVER);
  const child = fork(file, { execArgv: [] });
  children.push(child);
  const port = await told(child) as number;
  return { port, makeBusy: async () => { const busy = told(child); child.send('work'); await busy; } };
}

describe('a call to a daemon too busy to read it before its idle connection runs out', () => {
  it('was reset unread: Node alone gives ECONNRESET', async () => {
    const { port, makeBusy } = await daemon();
    const call = (method: string): Promise<unknown> => new Promise((resolve, reject) => {
      http.request({ host: '127.0.0.1', port, method, path: '/' }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject).end();
    });
    await call('GET');
    await makeBusy();
    await expect(call('POST')).rejects.toMatchObject({ code: expect.stringMatching(/^(ECONNRESET|EPIPE)$/) });
  });

  it('goes through once when it changes something', async () => {
    const { port, makeBusy } = await daemon();
    const proxy = new DaemonProxy({ port: () => port, token: () => 't', log: () => {} });
    await proxy.call({ method: 'GET', path: '/api/server' });
    await makeBusy();
    expect(await proxy.call({ method: 'POST', path: '/api/plans/s/converse/message', body: '{}', turn: true })).toEqual({ ok: true, status: 200, data: { GET: 1, POST: 1 } });
  });

  it('is asked again when it only reads, and nobody is told but the log', async () => {
    const { port, makeBusy } = await daemon();
    const log = vi.fn<(lost: LostCallRecord) => void>();
    const onUnreachable = vi.fn();
    const proxy = new DaemonProxy({ port: () => port, token: () => 't', log, onUnreachable });
    await proxy.call({ method: 'GET', path: '/api/server' });
    await makeBusy();
    expect(await proxy.call({ method: 'GET', path: '/api/sessions?workspace=%2Fsecret' })).toEqual({ ok: true, status: 200, data: { GET: 2 } });
    expect(onUnreachable).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([[expect.objectContaining({ method: 'GET', path: '/api/sessions', reused: true, repeated: true })]]);
  });
});

describe('a call the daemon read and then dropped', () => {
  async function dropping(): Promise<{ port: number; read: string[] }> {
    const read: string[] = [];
    const server = http.createServer((req) => {
      read.push(`${req.method} ${req.url}`);
      (req.socket as Socket).resetAndDestroy();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as AddressInfo).port, read };
  }

  it('is never made again when it changes something, and says that it may be done', async () => {
    const { port, read } = await dropping();
    const log = vi.fn<(lost: LostCallRecord) => void>();
    const proxy = new DaemonProxy({ port: () => port, token: () => 't', log });
    expect(await proxy.call({ method: 'POST', path: '/api/plans/s/isolation/merge', body: '{}' })).toEqual({
      ok: false, lost: 'unanswered',
      error: 'The connection to Ordewell\'s background service broke before it answered, so this may or may not have been done. Check before you do it again.',
    });
    expect(read).toEqual(['POST /api/plans/s/isolation/merge']);
    expect(log.mock.calls[0]?.[0].error).toMatch(/ECONNRESET|hang up/);
  });

  it('is made twice at most when it may be, and says that nothing was changed', async () => {
    const { port, read } = await dropping();
    const proxy = new DaemonProxy({ port: () => port, token: () => 't', log: () => {} });
    expect(await proxy.call({ method: 'POST', path: '/api/sessions/s/load', repeatable: true })).toEqual({
      ok: false, error: 'The connection to Ordewell\'s background service broke before it answered. Nothing was changed: try again in a moment.',
    });
    expect(read).toHaveLength(2);
  });
});
