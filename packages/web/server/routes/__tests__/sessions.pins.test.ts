import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, readFileSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Hono } from 'hono';
import WebSocket from 'ws';
import {
  createEmptyPlan, DAEMON_SUBPROTOCOL, machineHeaders, saveSession,
  type MachineIdentity, type MigratePinsResponse, type SessionListResponse, type SessionOpenedResponse, type SessionPinsResponse, type SessionsChangedFrame,
} from '@ordewell/core';
import { removeDir, setEnv } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { createWsHandler } from '../../ws/stream';
import { sessionsRoute } from '../sessions';

/*
 * The workspace's one pin list (and when each session was last opened), as
 * every surface reaches it: through the daemon's routes, each change said on
 * every socket of the workspace so the other surfaces read it again.
 */

const cleanups: (() => Promise<void> | void)[] = [];
let workspace: string;
let other: string;
beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-pins-route-')));
  other = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-pins-route-other-')));
  const restore = setEnv({ ORDEWELL_SETTINGS_PATH: join(workspace, 'settings.json') });
  cleanups.push(() => removeDir(workspace), () => removeDir(other), restore);
});
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const HERE: MachineIdentity = { id: 'machine-here', name: 'Here' };
const LAPTOP: MachineIdentity = { id: 'machine-laptop', name: 'Laptop' };

interface Surface {
  frames: { type: string }[];
  changes(): SessionsChangedFrame[];
  call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
}

async function daemon() {
  const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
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

  /**
   * A surface with a session socket open on `ws`, as the desktop and the TUI
   * keep one, on the computer `machine` (none: a request that names no computer).
   */
  const surface = async (session: string, ws = workspace, machine: MachineIdentity | null = HERE): Promise<Surface> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/session/${session}?workspace=${encodeURIComponent(ws)}`, [DAEMON_SUBPROTOCOL]);
    sockets.push(socket);
    const frames: { type: string }[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as { type: string }));
    await vi.waitFor(() => expect(frames.map((f) => f.type)).toContain('connected'));
    return {
      frames,
      changes: () => frames.filter((f): f is SessionsChangedFrame => f.type === 'sessions_changed'),
      call: async <T>(method: string, path: string, body?: unknown) => {
        const response = await app.request(`/api/sessions${path}${path.includes('?') ? '&' : '?'}workspace=${encodeURIComponent(ws)}`, {
          method,
          headers: { 'Content-Type': 'application/json', ...(machine ? machineHeaders(machine) : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, body: (await response.json()) as T };
      },
    };
  };
  return { surface };
}

const pins = async (s: Surface) => (await s.call<SessionPinsResponse>('GET', '/pins')).body.pins;

describe('the pin routes', () => {
  it('pin, list and unpin, keeping the file in the workspace\'s state folder', async () => {
    const { surface } = await daemon();
    const desktop = await surface('session-x');

    expect(await pins(desktop)).toEqual([]);
    expect((await desktop.call<SessionPinsResponse>('PUT', '/session-a/pin')).body).toEqual({ pins: ['session-a'] });
    expect((await desktop.call<SessionPinsResponse>('PUT', '/session-b/pin')).body).toEqual({ pins: ['session-a', 'session-b'] });
    expect(JSON.parse(readFileSync(join(workspace, '.ordewell', 'pins.json'), 'utf8')).pins).toEqual(['session-a', 'session-b']);

    expect((await desktop.call<SessionPinsResponse>('DELETE', '/session-a/pin')).body).toEqual({ pins: ['session-b'] });
    expect(await pins(desktop)).toEqual(['session-b']);
  });

  it('keeps every pin: no cap lets the earliest go', async () => {
    const { surface } = await daemon();
    const desktop = await surface('session-x');
    const ids = Array.from({ length: 55 }, (_, i) => `session-${i}`);
    for (const id of ids) await desktop.call('PUT', `/${id}/pin`);
    expect(await pins(desktop)).toEqual(ids);
  });

  it('keeps both of two pins written at the same moment', async () => {
    const { surface } = await daemon();
    const [desktop, tui] = [await surface('session-x'), await surface('session-y')];

    const answers = await Promise.all([desktop.call('PUT', '/session-a/pin'), tui.call('PUT', '/session-b/pin')]);

    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect([...(await pins(desktop))].sort()).toEqual(['session-a', 'session-b']);
  });

  it('shows a pin written through one surface to another, whose socket says to read again', async () => {
    const { surface } = await daemon();
    const desktop = await surface('session-x');
    const tui = await surface('session-y');

    await desktop.call('PUT', '/session-a/pin');

    // The daemon also hears its own write from the file, a second word a surface reads again for nothing.
    await vi.waitFor(() => expect(tui.changes()).toContainEqual({ type: 'sessions_changed', workspace, change: 'pins' }));
    expect(await pins(tui)).toEqual(['session-a']);

    const heard = desktop.changes().length;
    await tui.call('DELETE', '/session-a/pin');
    // An unpin counts as an open too, which the daemon hears from the file after it told of the pins: the pins' word need not be the last.
    await vi.waitFor(() => expect(desktop.changes()).toContainEqual({ type: 'sessions_changed', workspace, change: 'opened' }));
    expect(desktop.changes().slice(heard)).toContainEqual({ type: 'sessions_changed', workspace, change: 'pins' });
    expect(await pins(desktop)).toEqual([]);
  });

  it('says nothing to a socket of another workspace, whose pins are its own', async () => {
    const { surface } = await daemon();
    const here = await surface('session-x');
    const elsewhere = await surface('session-z', other);

    await here.call('PUT', '/session-a/pin');

    await vi.waitFor(() => expect(here.changes()).toContainEqual({ type: 'sessions_changed', workspace, change: 'pins' }));
    expect(elsewhere.changes()).toEqual([]);
    expect(await pins(elsewhere)).toEqual([]);
  });

  it('refuses an id no session could have', async () => {
    const { surface } = await daemon();
    const desktop = await surface('session-x');
    expect((await desktop.call('PUT', `/${'x'.repeat(300)}/pin`)).status).toBe(400);
    expect(await pins(desktop)).toEqual([]);
    expect(desktop.changes()).toEqual([]);
  });
});

describe('taking in a surface\'s own pins', () => {
  it('adds them once: a second offer of the same source brings back none unpinned since', async () => {
    const { surface } = await daemon();
    const desktop = await surface('session-x');
    await desktop.call('PUT', '/session-here/pin');

    const first = await desktop.call<MigratePinsResponse>('POST', '/pins/migrate', { source: 'desktop:/repo', pins: ['session-a', 'session-b'] });
    expect(first.body).toEqual({ migrated: true, pins: ['session-here', 'session-a', 'session-b'] });
    await desktop.call('DELETE', '/session-a/pin');

    const again = await desktop.call<MigratePinsResponse>('POST', '/pins/migrate', { source: 'desktop:/repo', pins: ['session-a', 'session-b'] });
    expect(again.body).toEqual({ migrated: false, pins: ['session-here', 'session-b'] });
    await vi.waitFor(() => expect(desktop.changes().length).toBeGreaterThanOrEqual(3));
  });

  it('takes in each computer\'s pins for the same window key: two desktops on one remote workspace lose none', async () => {
    const { surface } = await daemon();
    const here = await surface('session-x');
    const laptop = await surface('session-y', workspace, LAPTOP);

    const first = await here.call<MigratePinsResponse>('POST', '/pins/migrate', { source: 'desktop:ssh://box/repo', pins: ['session-a'] });
    expect(first.body).toEqual({ migrated: true, pins: ['session-a'] });
    const second = await laptop.call<MigratePinsResponse>('POST', '/pins/migrate', { source: 'desktop:ssh://box/repo', pins: ['session-b'] });
    expect(second.body).toEqual({ migrated: true, pins: ['session-a', 'session-b'] });

    // Each computer's own second offer still adds nothing.
    await laptop.call('DELETE', '/session-b/pin');
    const again = await laptop.call<MigratePinsResponse>('POST', '/pins/migrate', { source: 'desktop:ssh://box/repo', pins: ['session-b'] });
    expect(again.body).toEqual({ migrated: false, pins: ['session-a'] });
  });

  it('refuses an offer that names no computer, since its source could be another computer\'s', async () => {
    const { surface } = await daemon();
    const anonymous = await surface('session-x', workspace, null);
    expect((await anonymous.call('POST', '/pins/migrate', { source: 'desktop:/repo', pins: ['session-a'] })).status).toBe(400);
    expect(await pins(anonymous)).toEqual([]);
  });

  it('refuses a body that is not a source and a list of ids', async () => {
    const { surface } = await daemon();
    const desktop = await surface('session-x');
    for (const body of [{}, { source: 'desktop:/repo' }, { source: '', pins: [] }, { source: 'desktop:/repo', pins: ['ok', 7] }]) {
      expect((await desktop.call('POST', '/pins/migrate', body)).status).toBe(400);
    }
    expect(await pins(desktop)).toEqual([]);
  });
});

describe('opening a session', () => {
  it('sets its lastOpenedAt, which the list carries and a save leaves alone, and says so on the sockets', async () => {
    const { surface } = await daemon();
    const desktop = await surface('session-x');
    const tui = await surface('session-y');
    const { id } = saveSession(createEmptyPlan(), 'a goal', workspace);
    const listed = async () => (await desktop.call<SessionListResponse>('GET', '')).body.find((meta) => meta.id === id)!;
    expect((await listed()).lastOpenedAt).toBeUndefined();

    const opened = await desktop.call<SessionOpenedResponse>('POST', `/${id}/open`);

    expect(opened.status).toBe(200);
    expect(Date.parse(opened.body.lastOpenedAt)).not.toBeNaN();
    expect((await listed()).lastOpenedAt).toBe(opened.body.lastOpenedAt);
    // Said by the route, and again by the daemon's watch of the file: no other change.
    await vi.waitFor(() => expect(tui.changes()).toContainEqual({ type: 'sessions_changed', workspace, change: 'opened' }));
    expect(tui.changes().every((frame) => frame.change === 'opened')).toBe(true);

    saveSession(createEmptyPlan(), 'a goal', workspace, id);
    expect((await listed()).lastOpenedAt).toBe(opened.body.lastOpenedAt);
  });

  it('is refused for a session the workspace does not have', async () => {
    const { surface } = await daemon();
    const desktop = await surface('session-x');
    expect((await desktop.call('POST', '/session-missing/open')).status).toBe(404);
    expect(desktop.changes()).toEqual([]);
  });
});
