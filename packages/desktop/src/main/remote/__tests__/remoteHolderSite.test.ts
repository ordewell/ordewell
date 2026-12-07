import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionLeaseRecord, Ssh, SshRun } from '@ordewell/core/daemon-client';
import { WebSocketServer } from 'ws';
import { HolderConnections } from '../../daemon/holders';
import { REMOTE_RECHECK_MS, remoteHolderSite } from '../remoteHolderSite';

const TARGET = 'me@devbox';
const WORKSPACE = '/srv/app';
/** The TUI daemon's port on the remote; the fake forward reaches a local server whatever it is. */
const HOLDER_PORT = 49213;
const WINDOW = 1;

interface Seen { path: string; host?: string; token?: string; machine?: string }

/** A TUI's daemon as another machine finds it through a forward: it answers who it is, its routes and its socket. */
async function tuiDaemon(identity: () => object) {
  const seen: Seen[] = [];
  const note = (req: http.IncomingMessage, token: string | undefined): void => {
    seen.push({ path: req.url ?? '', host: req.headers.host, token, machine: req.headers['x-ordewell-machine'] as string | undefined });
  };
  const server = http.createServer((req, res) => {
    note(req, req.headers.authorization?.replace(/^Bearer /, ''));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/server' ? identity() : { from: 'the TUI daemon' }));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (_socket, req) => note(req, String(req.headers['sec-websocket-protocol'])));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: async (): Promise<void> => {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

function lease(fields: Partial<SessionLeaseRecord> = {}): SessionLeaseRecord {
  const now = new Date().toISOString();
  return {
    hostId: 'h', pid: 48200, host: { kind: 'daemon', port: HOLDER_PORT, ownerPid: 48120 },
    since: '2026-12-07T10:00:00.000Z', heartbeatAt: now, runnerGroups: [], ...fields,
  };
}

/** The ssh seam: it answers the holder script from `remote`, and counts the forwards it is asked for. */
function fakeSsh(remote: { record: SessionLeaseRecord | null; token?: string; down?: boolean }) {
  const forwards: Array<{ target: string; remotePort: number; closed: boolean }> = [];
  const scripts: string[] = [];
  const ssh: Ssh = {
    run: async (_target, script): Promise<SshRun> => {
      scripts.push(script);
      if (remote.down) return { code: 255, stdout: '', stderr: 'ssh: connect to host devbox port 22: Operation timed out' };
      const lines = remote.record === null
        ? ['ordewell-remote none']
        : [
          ...JSON.stringify(remote.record, null, 2).split('\n').map((line) => `ordewell-remote lease ${line}`),
          `ordewell-remote now ${Math.floor(Date.now() / 1000)}`,
          'ordewell-remote alive',
          `ordewell-remote token ${remote.token ?? ''}`,
        ];
      return { code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
    },
    forward: (target, _localPort, remotePort) => {
      let end: (run: SshRun) => void = () => {};
      const exited = new Promise<SshRun>((resolve) => { end = resolve; });
      const record = { target, remotePort, closed: false };
      forwards.push(record);
      return { exited, close: () => { record.closed = true; end({ code: 0, stdout: '', stderr: '' }); } };
    },
  };
  return { ssh, forwards, scripts };
}

describe('joining a session held on another machine', () => {
  let daemon: Awaited<ReturnType<typeof tuiDaemon>>;
  let identity: { pid: number; version: string; contract: number };

  beforeEach(async () => {
    identity = { pid: 48200, version: '0.16.0', contract: 6 };
    daemon = await tuiDaemon(() => identity);
  });
  afterEach(async () => { await daemon.close(); });

  function setup(remote: Parameters<typeof fakeSsh>[0] = { record: lease(), token: 'tui-token' }, connected = () => true) {
    const fake = fakeSsh(remote);
    const site = remoteHolderSite(TARGET, { ssh: fake.ssh, isConnected: connected, freePort: async () => daemon.port });
    const never = (): never => { throw new Error('this machine was asked'); };
    const holders = new HolderConnections({ contract: 6, ownPort: never, readHolder: never, readToken: never, probe: never, connect: never });
    return { ...fake, site, holders, remote, join: () => holders.join(WINDOW, WORKSPACE, 's1', site) };
  }

  it("joins the TUI's daemon through a forward to its port there, with the token read there", async () => {
    const { holders, forwards, join } = setup();

    expect(await join()).toEqual({
      ok: true,
      holder: { port: HOLDER_PORT, pid: 48200, ownerPid: 48120, version: '0.16.0', contract: 6, since: '2026-12-07T10:00:00.000Z' },
    });
    expect(forwards).toEqual([{ target: TARGET, remotePort: HOLDER_PORT, closed: false }]);

    const answer = await holders.route(WINDOW, 's1')?.call({ method: 'GET', path: '/api/sessions/s1' });

    expect(answer).toMatchObject({ ok: true, data: { from: 'the TUI daemon' } });
    // `Host` names the holder's own port, and the request says which machine asks, for presence there (ADR-0084 M9).
    expect(daemon.seen.at(-1)).toMatchObject({ path: '/api/sessions/s1', host: `127.0.0.1:${HOLDER_PORT}`, token: 'tui-token' });
    expect(daemon.seen.at(-1)?.machine).toBeTruthy();
    holders.leave(WINDOW, 's1');
    expect(forwards[0].closed).toBe(true);
  });

  it('shows the TUI daemon the socket of this machine, so it says who controls it', async () => {
    const { holders, join } = setup();
    await join();
    const close = holders.route(WINDOW, 's1')!.stream('/ws/session/s1', () => {});
    await vi.waitFor(() => expect(daemon.seen.at(-1)).toMatchObject({ path: '/ws/session/s1', host: `127.0.0.1:${HOLDER_PORT}` }));
    expect(daemon.seen.at(-1)?.token).toContain('tui-token');
    expect(daemon.seen.at(-1)?.machine).toBeTruthy();
    close();
    holders.closeAll();
  });

  it('refuses a TUI daemon of another contract, naming both, keeps no forward and does not ask it again', async () => {
    identity = { pid: 48200, version: '0.15.8', contract: 5 };
    const { holders, forwards, join } = setup();
    const refusal = {
      ok: false,
      reason: 'mismatch',
      message: "The TUI's daemon is 0.15.8 (contract 5); this app speaks contract 6, so it can't join.",
      recheckMs: REMOTE_RECHECK_MS,
    };

    expect(await join()).toEqual(refusal);
    expect(await join()).toEqual(refusal);

    expect(forwards).toEqual([{ target: TARGET, remotePort: HOLDER_PORT, closed: true }]);
    expect(holders.route(WINDOW, 's1')).toBeUndefined();
  });

  it('says the holder is gone once its lease is, and leaving ends the forward', async () => {
    const { holders, forwards, remote, join } = setup();
    await join();
    remote.record = null;

    expect(await join()).toMatchObject({ ok: false, reason: 'free' });
    holders.leave(WINDOW, 's1');

    expect(forwards).toEqual([{ target: TARGET, remotePort: HOLDER_PORT, closed: true }]);
    expect(holders.route(WINDOW, 's1')).toBeUndefined();
  });

  it('counts a machine it cannot ask as unreachable, never as a holder gone', async () => {
    const { remote, join } = setup();
    await join();
    remote.down = true;

    expect(await join()).toMatchObject({ ok: false, reason: 'unreachable', message: expect.stringContaining(TARGET) });
  });

  it('runs no ssh for a machine this app is not connected to', async () => {
    const { scripts, join } = setup(undefined, () => false);

    expect(await join()).toMatchObject({ ok: false, reason: 'unreachable', message: `Not connected to ${TARGET}.` });
    expect(scripts).toEqual([]);
  });

  it("treats a session the machine's shared daemon holds as that window's own", async () => {
    const { forwards, join } = setup({ record: lease({ host: { kind: 'daemon', port: 3742 } }), token: 'shared' });

    expect(await join()).toMatchObject({ ok: false, reason: 'own' });
    expect(forwards).toEqual([]);
  });

  it('opens a new forward when the one it had has dropped', async () => {
    const { holders, forwards, ssh, join } = setup();
    const exits: Array<() => void> = [];
    const forward = ssh.forward;
    ssh.forward = (...args) => {
      const opened = forward(...args);
      exits.push(() => opened.close());
      return opened;
    };
    await join();
    exits[0]();
    await new Promise((resolve) => setImmediate(resolve));

    expect(await join()).toMatchObject({ ok: true });

    expect(forwards.map((f) => f.closed)).toEqual([true, false]);
    expect(await holders.route(WINDOW, 's1')?.call({ method: 'GET', path: '/api/sessions/s1' })).toMatchObject({ ok: true });
    holders.closeAll();
    expect(forwards.map((f) => f.closed)).toEqual([true, true]);
  });

  it('keeps nothing open for a window that left while it was joining', async () => {
    const { holders, forwards, join } = setup();

    const joining = join();
    holders.leaveAll(WINDOW);

    expect(await joining).toMatchObject({ ok: false });
    expect(forwards.every((f) => f.closed)).toBe(true);
    expect(holders.route(WINDOW, 's1')).toBeUndefined();
  });

  it('keeps one forward for the windows that join at once', async () => {
    const { holders, forwards, site, join } = setup();

    await Promise.all([join(), holders.join(2, WORKSPACE, 's1', site)]);

    expect(forwards.filter((f) => !f.closed)).toHaveLength(1);
    holders.leave(WINDOW, 's1');
    expect(forwards.filter((f) => !f.closed)).toHaveLength(1);
    holders.leave(2, 's1');
    expect(forwards.filter((f) => !f.closed)).toHaveLength(0);
  });
});
