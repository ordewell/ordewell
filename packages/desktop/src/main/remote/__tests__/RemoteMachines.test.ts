import { describe, expect, it, vi } from 'vitest';
import type { RemoteConnectResult, RemoteDaemon, RemoteInstallOffer, RemoteInstallResult } from '@ordewell/core/daemon-client';
import type { DaemonStatus } from '../../../shared/bridge';
import type { HolderProxy } from '../../daemon/holders';
import { RemoteMachines, type RemoteMachinesDeps } from '../RemoteMachines';

interface FakeConnection extends RemoteDaemon {
  drop(reason: string): void;
  closedByUs: boolean;
}

function connection(target: string, os: 'posix' | 'windows' = 'posix'): FakeConnection {
  let settle: (reason: string | undefined) => void = () => {};
  const closed = new Promise<string | undefined>((resolve) => { settle = resolve; });
  const conn: FakeConnection = {
    target, localPort: 50123, remotePort: 3742, token: 'tok', os, home: os === 'windows' ? 'C:\\Users\\me' : '/home/me',
    identity: { pid: 9, version: '0.15.11', contract: 5 },
    closed,
    closedByUs: false,
    close: () => { conn.closedByUs = true; settle(undefined); },
    drop: (reason) => settle(reason),
  };
  return conn;
}

function setup(results: Array<RemoteConnectResult | (() => RemoteConnectResult | Promise<RemoteConnectResult>)> = [], restarts: Array<RemoteConnectResult | Promise<RemoteConnectResult>> = [], installs: RemoteInstallResult[] = []) {
  const made: FakeConnection[] = [];
  const proxies: Array<{ port: number; hostPort: number; token: string }> = [];
  const deps: RemoteMachinesDeps = {
    connect: vi.fn(async (target: string, onStep: (step: 'ssh' | 'forward' | 'contract') => void) => {
      onStep('ssh');
      const next = results.shift();
      if (next) return typeof next === 'function' ? next() : next;
      const conn = connection(target);
      made.push(conn);
      return { ok: true, connection: conn } as const;
    }),
    restart: vi.fn(async (target: string) => {
      const next = restarts.shift();
      if (next) return next;
      const conn = connection(target);
      made.push(conn);
      return { ok: true, connection: conn } as const;
    }),
    install: vi.fn(async (target: string, offer: RemoteInstallOffer, onOutput: (line: string) => void) => {
      onOutput('npm install -g ordewell');
      const next = installs.shift();
      if (next) return next;
      const conn = connection(target, offer.os);
      made.push(conn);
      return { ok: true, action: offer.action, version: '0.15.11', connection: conn } as const;
    }),
    listFolder: vi.fn(async (_target: string, path: string) => ({ ok: true as const, path, folders: [], repos: [] })),
    proxyOf: (conn) => {
      proxies.push({ port: conn.localPort, hostPort: conn.remotePort, token: conn.token });
      return { call: async () => ({ ok: true, status: 200, data: { from: conn.target } }), stream: () => () => {} } satisfies HolderProxy;
    },
  };
  const machines = new RemoteMachines(deps);
  const statuses: Array<{ target: string; status: DaemonStatus }> = [];
  machines.onStatus((target, status) => statuses.push({ target, status }));
  return { machines, deps, made, proxies, statuses };
}

describe('RemoteMachines', () => {
  it('connects once per machine and shares it between windows', async () => {
    const { machines, deps, proxies } = setup();
    expect(await machines.connect('devbox')).toEqual({ ok: true, target: 'devbox', home: '/home/me' });
    expect(await machines.connect('devbox')).toEqual({ ok: true, target: 'devbox', home: '/home/me' });
    expect(deps.connect).toHaveBeenCalledTimes(1);
    expect(proxies).toEqual([{ port: 50123, hostPort: 3742, token: 'tok' }]);
    expect(machines.status('devbox')).toEqual({ state: 'connected', port: 3742, owned: false, host: 'devbox', daemon: { version: '0.15.11', contract: 5 } });
  });

  it('hands back the problem as words and a command, and keeps nothing', async () => {
    const { machines } = setup([{ ok: false, step: 'ssh', problem: { kind: 'prompt', message: 'ssh needs a password.', command: 'ssh devbox' } }]);
    expect(await machines.connect('devbox')).toEqual({ ok: false, message: 'ssh needs a password.', command: 'ssh devbox' });
    expect(machines.status('devbox')).toMatchObject({ state: 'failed', host: 'devbox', message: 'ssh needs a password.' });
  });

  it('sends a window\'s calls through its machine\'s forward, and answers plainly while it is down', async () => {
    const { machines } = setup();
    const before = await machines.proxy('devbox').call({ method: 'GET', path: '/api/sessions' });
    expect(before).toEqual({ ok: false, error: 'Not connected to devbox.' });
    await machines.connect('devbox');
    expect(await machines.proxy('devbox').call({ method: 'GET', path: '/api/sessions' })).toMatchObject({ ok: true, data: { from: 'devbox' } });
  });

  it('says when the connection drops, and Retry connects again', async () => {
    const { machines, made, statuses } = setup();
    await machines.connect('devbox');
    made[0].drop('Connection to devbox closed by remote host.');
    await vi.waitFor(() => expect(machines.status('devbox').state).toBe('failed'));
    expect(machines.status('devbox')).toMatchObject({ message: 'Lost the connection to devbox: Connection to devbox closed by remote host.' });
    expect(await machines.retry('devbox')).toEqual({ ok: true });
    expect(machines.status('devbox').state).toBe('connected');
    expect(statuses.map((entry) => entry.status.state)).toEqual(['connecting', 'connected', 'failed', 'connecting', 'connected']);
  });

  it('closes a machine no window uses any more, and leaves its daemon running', async () => {
    const { machines, made } = setup();
    await machines.connect('devbox');
    await machines.connect('laptop');
    machines.inUse(['devbox', 'laptop']);
    machines.inUse(['laptop']);
    expect(made[0].closedByUs).toBe(true);
    expect(made[1].closedByUs).toBe(false);
    expect(machines.status('devbox')).toMatchObject({ state: 'failed' });
  });

  it('keeps a connection the picker made until a window uses it or the picker lets it go', async () => {
    const { machines, made } = setup();
    await machines.connect('devbox');
    machines.inUse([]);
    expect(made[0].closedByUs).toBe(false);
    machines.release('devbox');
    expect(made[0].closedByUs).toBe(true);
  });

  it('closes everything on quit', async () => {
    const { machines, made } = setup();
    await machines.connect('devbox');
    machines.closeAll();
    expect(made[0].closedByUs).toBe(true);
  });

  it('lists a folder only on a machine it is connected to', async () => {
    const { machines } = setup();
    expect(await machines.listFolder('devbox', '~')).toEqual({ ok: false, message: 'Not connected to devbox.' });
    await machines.connect('devbox');
    expect(await machines.listFolder('devbox', '~')).toEqual({ ok: true, path: '~', folders: [], repos: [] });
  });

  const OLD_DAEMON: RemoteConnectResult = { ok: false, step: 'contract', problem: { kind: 'mismatch', message: 'The daemon on devbox still runs 0.14.0.', command: 'ordewell stop --server', restartable: true } };

  it('restarts the daemon of a machine whose old one a restart would put right, and connects to the new one', async () => {
    const { machines, deps } = setup([OLD_DAEMON]);
    await machines.connect('devbox');
    expect(machines.status('devbox')).toMatchObject({ state: 'failed', restartable: true });
    expect(await machines.restart('devbox')).toEqual({ ok: true });
    expect(deps.restart).toHaveBeenCalledWith('devbox');
    expect(machines.status('devbox').state).toBe('connected');
    expect(await machines.proxy('devbox').call({ method: 'GET', path: '/api/sessions' })).toMatchObject({ ok: true });
  });

  it('keeps Restart on offer, with why, when the restart was refused', async () => {
    const busy: RemoteConnectResult = { ok: false, step: 'contract', problem: { kind: 'daemon-failed', message: 'Work is under way on devbox.', restartable: true } };
    const { machines } = setup([OLD_DAEMON], [busy]);
    await machines.connect('devbox');
    expect(await machines.restart('devbox')).toEqual({ ok: false, message: 'Work is under way on devbox.' });
    expect(machines.status('devbox')).toMatchObject({ state: 'failed', restartable: true, message: 'Work is under way on devbox.' });
  });

  it('restarts no daemon that is connected, or that a restart would not help', async () => {
    const { machines, deps } = setup([{ ok: false, step: 'ssh', problem: { kind: 'unreachable', message: 'devbox did not answer.' } }]);
    await machines.connect('devbox');
    expect(machines.status('devbox')).not.toHaveProperty('restartable');
    expect((await machines.restart('devbox')).ok).toBe(false);
    await machines.connect('devbox');
    expect((await machines.restart('devbox')).ok).toBe(false);
    expect((await machines.restart('never-connected')).ok).toBe(false);
    expect(deps.restart).not.toHaveBeenCalled();
  });
});

describe('RemoteMachines, installing Ordewell there', () => {
  const NOT_INSTALLED: RemoteConnectResult = {
    ok: false, step: 'ssh',
    problem: { kind: 'not-installed', message: 'Ordewell is not installed on devbox.', command: 'curl -fsSL https://ordewell.ai/install.sh | sh', install: { action: 'install', os: 'posix' } },
  };
  const OUTDATED: RemoteConnectResult = {
    ok: false, step: 'contract',
    problem: { kind: 'mismatch', message: 'devbox runs Ordewell 0.10.0.', command: 'ordewell update', install: { action: 'update', os: 'posix' } },
  };

  it('hands the offer on with the failed connect, beside the command to run by hand', async () => {
    const { machines } = setup([NOT_INSTALLED, OUTDATED]);
    expect(await machines.connect('devbox')).toEqual({
      ok: false, message: 'Ordewell is not installed on devbox.', command: 'curl -fsSL https://ordewell.ai/install.sh | sh', install: { action: 'install', os: 'posix' },
    });
    expect(await machines.connect('devbox')).toMatchObject({ ok: false, command: 'ordewell update', install: { action: 'update', os: 'posix' } });
  });

  it('runs the offered install, streams what it prints, and connects like any connect', async () => {
    const { machines, deps } = setup([NOT_INSTALLED]);
    await machines.connect('devbox');
    const lines: string[] = [];
    expect(await machines.install('devbox', (line) => lines.push(line))).toEqual({ ok: true, target: 'devbox', home: '/home/me' });
    expect(deps.install).toHaveBeenCalledWith('devbox', { action: 'install', os: 'posix' }, expect.any(Function));
    expect(lines).toEqual(['npm install -g ordewell']);
    expect(machines.status('devbox').state).toBe('connected');
    expect(await machines.proxy('devbox').call({ method: 'GET', path: '/api/sessions' })).toMatchObject({ ok: true });
  });

  it('says why it failed, with the command to run by hand, and offers nothing it was not asked for', async () => {
    const failed: RemoteInstallResult = {
      ok: false, action: 'update', step: 'install',
      problem: { kind: 'install-failed', message: 'Updating Ordewell on devbox failed (exit 1). Run this on devbox yourself, then connect again.', command: 'ordewell update' },
    };
    const { machines } = setup([OUTDATED], [], [failed]);
    await machines.connect('devbox');
    expect(await machines.install('devbox', () => {})).toEqual({
      ok: false, message: 'Updating Ordewell on devbox failed (exit 1). Run this on devbox yourself, then connect again.', command: 'ordewell update',
    });
    expect(machines.status('devbox')).toMatchObject({ state: 'failed', host: 'devbox' });
  });

  it('installs only what the last connect offered', async () => {
    const { machines, deps } = setup([{ ok: false, step: 'ssh', problem: { kind: 'unreachable', message: 'devbox did not answer.' } }]);
    expect((await machines.install('never-connected', () => {})).ok).toBe(false);
    await machines.connect('devbox');
    expect(await machines.install('devbox', () => {})).toEqual({ ok: false, message: 'Ordewell has nothing to install on devbox.' });
    await machines.connect('devbox');
    expect((await machines.install('devbox', () => {})).ok).toBe(false);
    expect(deps.install).not.toHaveBeenCalled();
  });

  it('offers it once: a second ask after it ran has nothing left to run', async () => {
    const { machines, deps } = setup([NOT_INSTALLED]);
    await machines.connect('devbox');
    await machines.install('devbox', () => {});
    expect((await machines.install('devbox', () => {})).ok).toBe(false);
    expect(deps.install).toHaveBeenCalledTimes(1);
  });
});

describe('a connection that comes up after its machine was let go', () => {
  const later = () => {
    let resolve: (result: RemoteConnectResult) => void = () => {};
    const promise = new Promise<RemoteConnectResult>((done) => { resolve = done; });
    return { promise, resolve };
  };

  it('is closed at once, when the last window on it closed while it was connecting again', async () => {
    const first = connection('devbox');
    const slow = later();
    const { machines, statuses } = setup([{ ok: true, connection: first }, () => slow.promise]);
    await machines.connect('devbox');
    machines.inUse(['devbox']);
    first.drop('Connection closed.');
    await vi.waitFor(() => expect(machines.status('devbox').state).toBe('failed'));
    const retried = machines.retry('devbox');
    machines.inUse([]);
    const said = statuses.length;

    const second = connection('devbox');
    slow.resolve({ ok: true, connection: second });

    expect(await retried).toEqual({ ok: false, message: 'Disconnected from devbox.' });
    expect(second.closedByUs).toBe(true);
    expect(machines.isConnected('devbox')).toBe(false);
    expect(statuses).toHaveLength(said);
  });

  it('is closed at once when a restart was under way', async () => {
    const slow = later();
    const old: RemoteConnectResult = { ok: false, step: 'contract', problem: { kind: 'mismatch', message: 'An old daemon.', restartable: true } };
    const { machines } = setup([old], [slow.promise]);
    await machines.connect('devbox');
    const restarted = machines.restart('devbox');
    machines.closeAll();

    const conn = connection('devbox');
    slow.resolve({ ok: true, connection: conn });

    expect((await restarted).ok).toBe(false);
    expect(conn.closedByUs).toBe(true);
  });

  it('says nothing about the machine when it fails, so a newer connection keeps its own state', async () => {
    const slow = later();
    const { machines, statuses } = setup([() => slow.promise]);
    const first = machines.connect('devbox');
    machines.release('devbox');
    await machines.connect('devbox');

    slow.resolve({ ok: false, step: 'ssh', problem: { kind: 'unreachable', message: 'devbox did not answer.' } });
    await first;

    // A window is told what the listeners hear, not only what status() reads.
    expect(statuses.at(-1)?.status.state).toBe('connected');
  });
});

describe('a Windows machine', () => {
  it('is said to be a preview, and has its folders listed as Windows ones', async () => {
    const { machines, deps } = setup([{ ok: true, connection: connection('winbox', 'windows') }]);
    expect(await machines.connect('winbox')).toEqual({ ok: true, target: 'winbox', home: 'C:\\Users\\me' });
    expect(machines.status('winbox')).toMatchObject({ state: 'connected', host: 'winbox', preview: true });
    await machines.listFolder('winbox', 'C:\\code');
    expect(deps.listFolder).toHaveBeenCalledWith('winbox', 'C:\\code', 'windows');
  });

  it('names the default shell its sshd runs a terminal\'s command with, while connected', async () => {
    const gitBash = { ...connection('winbox', 'windows'), defaultShell: 'C:\\Program Files\\Git\\bin\\bash.exe' };
    const { machines } = setup([{ ok: true, connection: gitBash }]);
    expect(machines.defaultShell('winbox')).toBeUndefined();
    await machines.connect('winbox');
    expect(machines.defaultShell('winbox')).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    gitBash.drop('reset');
    await gitBash.closed;
    expect(machines.defaultShell('winbox')).toBeUndefined();
  });

  it('is no preview for a macOS or Linux one', async () => {
    const { machines, deps } = setup();
    await machines.connect('devbox');
    expect(machines.status('devbox')).not.toHaveProperty('preview');
    await machines.listFolder('devbox', '/srv');
    expect(deps.listFolder).toHaveBeenCalledWith('devbox', '/srv', 'posix');
  });
});
