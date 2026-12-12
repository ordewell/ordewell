import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Hono } from 'hono';
import WebSocket from 'ws';
import { DAEMON_SUBPROTOCOL, DISCONNECTED_CLOSE_CODE, machineHeaders, saveSession, type LegacyPlanState, type MachineIdentity, type PresenceFrame, type SessionListResponse } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { sessionsRoute } from '../../routes/sessions';
import { createWsHandler } from '../stream';

/*
 * Who is connected (ADR-0084 M9): the machine doing the work hears which other
 * machines hold a socket on a session, and can close one.
 */
const STUDIO: MachineIdentity = { id: 'studio-id', name: 'studio' };
const LAPTOP: MachineIdentity = { id: 'laptop-id', name: 'laptop' };
const TABLET: MachineIdentity = { id: 'tablet-id', name: 'tablet' };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

interface Client {
  frames: { type: string }[];
  /** The names the latest frame listed for `sessionId`; undefined before any. */
  connected(sessionId?: string): string[] | undefined;
  closed: Promise<{ code: number; reason: string }>;
  leave(): Promise<void>;
}

async function daemon() {
  const pool = new OrchestratorPool({ accountLimitCollectors: () => [], machine: STUDIO });
  const app = new Hono().route('/api/sessions', sessionsRoute(pool));
  const server = http.createServer();
  server.on('upgrade', createWsHandler(pool));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const sockets: WebSocket[] = [];
  cleanups.push(async () => {
    for (const socket of sockets) socket.close();
    pool.destroyAll();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const connect = async (machine: MachineIdentity | undefined, sessionId = 's1'): Promise<Client> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/session/${sessionId}`, [DAEMON_SUBPROTOCOL], { headers: machine ? machineHeaders(machine) : {} });
    sockets.push(socket);
    const frames: { type: string }[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as { type: string }));
    const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
    await vi.waitFor(() => expect(frames.map((f) => f.type)).toContain('account_limits'));
    return {
      frames,
      connected: (id = sessionId) => (frames.filter((f) => f.type === 'presence') as PresenceFrame[]).filter((f) => f.sessionId === id).at(-1)?.machines.map((m) => m.name),
      closed,
      leave: async () => { socket.close(); await closed; },
    };
  };
  const disconnect = (machine: string, sessionId = 's1') => app.request(`/api/sessions/${sessionId}/presence/disconnect`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ machine }),
  });
  return { pool, app, join: connect, disconnect };
}

describe('presence on a session', () => {
  it('tells the machine doing the work when another joins, and when it leaves', async () => {
    const { join } = await daemon();
    const here = await join(STUDIO);

    const laptop = await join(LAPTOP);
    await vi.waitFor(() => expect(here.connected()).toEqual(['laptop']));
    await laptop.leave();

    await vi.waitFor(() => expect(here.connected()).toEqual([]));
  });

  it('tells a window that opens afterwards who is already there, on this session or another', async () => {
    const { join } = await daemon();
    await join(LAPTOP, 's2');

    const here = await join(STUDIO, 's1');

    await vi.waitFor(() => expect(here.connected('s2')).toEqual(['laptop']));
  });

  it('never names the machine doing the work, however many of its windows are open', async () => {
    const { join } = await daemon();
    const here = await join(STUDIO);
    const second = await join(STUDIO);
    const laptop = await join(LAPTOP);

    await vi.waitFor(() => expect([here.connected(), second.connected()]).toEqual([['laptop'], ['laptop']]));
    expect(laptop.connected()).toBeUndefined();
  });

  it('counts a machine once for its several sockets, and keeps it until the last closes', async () => {
    const { join, pool } = await daemon();
    const here = await join(STUDIO);
    const first = await join(LAPTOP);
    const second = await join(LAPTOP);
    await vi.waitFor(() => expect(here.connected()).toEqual(['laptop']));
    const told = here.frames.filter((f) => f.type === 'presence').length;

    await first.leave();
    await vi.waitFor(() => expect(pool.connectedTo('s1').map((m) => m.name)).toEqual(['laptop']));
    expect(here.frames.filter((f) => f.type === 'presence')).toHaveLength(told);
    await second.leave();

    await vi.waitFor(() => expect(here.connected()).toEqual([]));
  });

  it('says nothing of a client that names no machine', async () => {
    const { join, pool } = await daemon();

    await join(undefined);

    expect(pool.connectedTo('s1')).toEqual([]);
  });
});

describe('the sessions list', () => {
  it('names who else is on a session, to the machine doing the work alone', async () => {
    const { join: connect, app } = await daemon();
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-presence-')));
    cleanups.push(() => removeDir(workspace));
    const now = '2026-12-07T10:00:00.000Z';
    const plan: LegacyPlanState = { tasks: [], runners: ['claude-code'], status: 'draft', generatedAt: now, lastUpdated: now };
    saveSession(plan, 'the goal', workspace, 's1');
    await connect(LAPTOP);
    const list = async (caller: MachineIdentity) => {
      const answered = await app.request(`/api/sessions?workspace=${encodeURIComponent(workspace)}`, { headers: machineHeaders(caller) });
      return (await answered.json() as SessionListResponse).map((row) => row.connected?.map((m) => m.name));
    };

    expect(await list(STUDIO)).toEqual([['laptop']]);
    expect(await list(LAPTOP)).toEqual([undefined]);
  });
});

describe('Disconnect', () => {
  it('closes every socket of that machine, saying so, and leaves the others', async () => {
    const { join, disconnect } = await daemon();
    const here = await join(STUDIO);
    const onS1 = await join(LAPTOP);
    const onS2 = await join(LAPTOP, 's2');
    await join(TABLET);

    const answered = await disconnect(LAPTOP.id);

    expect(await answered.json()).toEqual({ disconnected: 2 });
    for (const socket of [onS1, onS2]) {
      expect(await socket.closed).toEqual({ code: DISCONNECTED_CLOSE_CODE, reason: 'Disconnected on studio' });
    }
    await vi.waitFor(() => expect(here.connected()).toEqual(['tablet']));
  });

  it('never closes the machine doing the work', async () => {
    const { join, disconnect } = await daemon();
    await join(STUDIO);

    expect(await (await disconnect(STUDIO.id)).json()).toEqual({ disconnected: 0 });
  });

  it('refuses a request that names no machine', async () => {
    const { disconnect } = await daemon();

    expect((await disconnect('')).status).toBe(400);
  });
});
