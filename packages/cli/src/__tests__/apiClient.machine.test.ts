import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { WebSocketServer } from 'ws';
import { DAEMON_SUBPROTOCOL, DISCONNECTED_CLOSE_CODE, machineFromHeaders, thisMachine, type MachineIdentity } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { ApiClient } from '../apiClient';

/* Each client says which machine it is (ADR-0084 M9), and can close another's connection. */
let home = '';
let restoreHome: () => void;
const closers: Array<() => void> = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-cli-machine-'));
  restoreHome = setEnv(homeEnv(home));
});
afterEach(() => {
  closers.splice(0).forEach((close) => close());
  restoreHome();
  fs.rmSync(home, { recursive: true, force: true });
});

async function fakeDaemon() {
  const said: Array<MachineIdentity | undefined> = [];
  const asked: Array<{ method?: string; url?: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    said.push(machineFromHeaders(req.headers));
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      asked.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ disconnected: 1 }));
    });
  });
  const sockets = new WebSocketServer({ server, handleProtocols: () => DAEMON_SUBPROTOCOL });
  sockets.on('connection', (ws, req) => {
    said.push(machineFromHeaders(req.headers));
    ws.close(DISCONNECTED_CLOSE_CODE, 'Disconnected on studio');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => { sockets.close(); server.close(); });
  return { port: (server.address() as AddressInfo).port, said, asked };
}

describe('the machine a CLI client names', () => {
  it('is this one, on every request and every socket', async () => {
    const { port, said } = await fakeDaemon();
    const client = new ApiClient(port, home);

    await client.getSessions();
    await client.followSession('s1', () => {}).ended;

    const here = thisMachine();
    expect(said).toEqual([here, here]);
  });

  it('is told why its socket was closed', async () => {
    const { port } = await fakeDaemon();

    const end = await new ApiClient(port, home).followSession('s1', () => {}).ended;

    expect(end).toEqual({ code: DISCONNECTED_CLOSE_CODE, reason: 'Disconnected on studio' });
  });

  it('asks the daemon to disconnect another', async () => {
    const { port, asked } = await fakeDaemon();

    expect(await new ApiClient(port, '/work').disconnectMachine('s1', 'laptop-id')).toEqual({ disconnected: 1 });

    expect(asked).toEqual([{ method: 'POST', url: '/api/sessions/s1/presence/disconnect?workspace=%2Fwork', body: '{"machine":"laptop-id"}' }]);
  });
});
