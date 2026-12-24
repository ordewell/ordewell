import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import http from 'http';
import net from 'net';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import type { AddressInfo } from 'net';

let home = '';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => home };
});

import {
  DAEMON_CONTRACT,
  DEFAULT_DAEMON_PORT,
  daemonPidFilePath,
  legacyDaemonPidFilePath,
  daemonLogPath,
  readPidFile,
  resolveDaemonPort,
  isConnectionRefused,
  isDaemonRunning,
  probeDaemon,
  probeForwardedDaemon,
  stopDaemonAt,
  claimDaemon,
  daemonClaimedBy,
  releaseDaemonClaim,
} from '../daemonProcess';
import { daemonTokenPath, mintDaemonToken } from '../daemonToken';

/** A port nothing listens on: bound once to learn it, then released. */
async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface FakeServer { port: number; seen: http.IncomingHttpHeaders[]; close: () => Promise<void> }

async function serve(answer: (req: http.IncomingMessage) => { status: number; body: string }): Promise<FakeServer> {
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    const { status, body } = answer(req);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

const REFUSAL = JSON.stringify({ error: 'Unauthenticated: this request did not present the daemon\'s bearer token.' });

describe('daemon files', () => {
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-daemon-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it('keeps the default port\'s legacy PID file name and names every other after its port', () => {
    expect(daemonPidFilePath(DEFAULT_DAEMON_PORT)).toBe(path.join(home, '.ordewell', 'server.pid'));
    expect(daemonPidFilePath(4100)).toBe(path.join(home, '.ordewell', 'server-4100.pid'));
    expect(legacyDaemonPidFilePath(4100)).toBe(path.join(home, '.config', 'ordewell', 'server-4100.pid'));
    expect(daemonLogPath()).toBe(path.join(home, '.ordewell', 'server.log'));
  });

  it('reads a PID only when the file names a positive integer', () => {
    const file = path.join(home, 'pid');
    expect(readPidFile(file)).toBeUndefined();
    fs.writeFileSync(file, '1234\n');
    expect(readPidFile(file)).toBe(1234);
    fs.writeFileSync(file, 'garbage');
    expect(readPidFile(file)).toBeUndefined();
    fs.writeFileSync(file, '-3');
    expect(readPidFile(file)).toBeUndefined();
  });
});

// A TUI that rejoins a daemon an earlier one left is not its parent: the claim
// is how the daemon, and a third TUI, know someone is at it (ADR-0084).
describe('a daemon claim', () => {
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-daemon-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it('names the process that claimed the daemon on a port, until it is released', () => {
    expect(daemonClaimedBy(4100)).toBeUndefined();

    claimDaemon(4100, 5150);

    expect(daemonClaimedBy(4100)).toBe(5150);
    expect(daemonClaimedBy(4101)).toBeUndefined();
    releaseDaemonClaim(4100);
    expect(daemonClaimedBy(4100)).toBeUndefined();
    releaseDaemonClaim(4100);
  });

  it('is refused while another live process holds it, and taken over once that one is gone', () => {
    const live = process.pid;
    const gone = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim());
    expect(claimDaemon(4102, live)).toBe(true);

    expect(claimDaemon(4102, gone)).toBe(false);
    expect(daemonClaimedBy(4102)).toBe(live);
    expect(claimDaemon(4102, live)).toBe(true);

    releaseDaemonClaim(4102);
    expect(claimDaemon(4102, gone)).toBe(true);
    expect(claimDaemon(4102, live)).toBe(true);
    expect(daemonClaimedBy(4102)).toBe(live);
    releaseDaemonClaim(4102);
  });
});

describe('resolveDaemonPort', () => {
  it.each<[string | number | undefined, NodeJS.ProcessEnv, number]>([
    [undefined, {}, DEFAULT_DAEMON_PORT],
    [undefined, { ORDEWELL_PORT: '9001' }, 9001],
    ['4242', { ORDEWELL_PORT: '9001' }, 4242],
    [4243, {}, 4243],
    ['nope', {}, DEFAULT_DAEMON_PORT],
    [undefined, { ORDEWELL_PORT: 'nope' }, DEFAULT_DAEMON_PORT],
    ['0', { ORDEWELL_PORT: '-1' }, DEFAULT_DAEMON_PORT],
  ])('resolves %s with %o to %d', (explicit, env, expected) => {
    expect(resolveDaemonPort(explicit, env)).toBe(expected);
  });
});

describe('isConnectionRefused', () => {
  it('trusts only a refusal, never a reset', () => {
    expect(isConnectionRefused(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isConnectionRefused('connect ECONNREFUSED 127.0.0.1:1')).toBe(true);
    expect(isConnectionRefused(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(false);
    expect(isConnectionRefused(null)).toBe(false);
  });
});

describe('probeDaemon', () => {
  let server: FakeServer | undefined;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-daemon-')); });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('is unreachable when nothing listens', async () => {
    expect(await probeDaemon(await freePort())).toEqual({ kind: 'unreachable' });
    expect(await isDaemonRunning(await freePort())).toBe(false);
  });

  it('names the daemon, its version and contract, presenting the token file and no Origin', async () => {
    server = await serve(() => ({ status: 200, body: JSON.stringify({ pid: 42, port: 1, version: '1.2.3', contract: 7 }) }));
    const { token } = mintDaemonToken(server.port);
    expect(await probeDaemon(server.port)).toEqual({ kind: 'daemon', identity: { pid: 42, version: '1.2.3', contract: 7 } });
    expect(server.seen[0].authorization).toBe(`Bearer ${token}`);
    expect(server.seen[0].origin).toBeUndefined();
    expect(server.seen[0].host).toBe(`127.0.0.1:${server.port}`);
  });

  it('says whether work is under way there, and nothing of it when the word is not a boolean', async () => {
    let live: unknown = true;
    server = await serve(() => ({ status: 200, body: JSON.stringify({ pid: 42, port: 1, version: '1.2.3', contract: 7, live }) }));
    expect(await probeDaemon(server.port)).toEqual({ kind: 'daemon', identity: { pid: 42, version: '1.2.3', contract: 7, live: true } });
    live = false;
    expect(await probeDaemon(server.port)).toMatchObject({ identity: { live: false } });
    live = 'no';
    expect(await probeDaemon(server.port)).toEqual({ kind: 'daemon', identity: { pid: 42, version: '1.2.3', contract: 7 } });
  });

  it('says whether a run is live there, apart from a planner turn', async () => {
    server = await serve(() => ({ status: 200, body: JSON.stringify({ pid: 42, port: 1, live: true, runLive: false }) }));
    expect(await probeDaemon(server.port)).toEqual({ kind: 'daemon', identity: { pid: 42, live: true, runLive: false } });
  });

  it('leaves out the version and contract a daemon older than them never sends', async () => {
    server = await serve(() => ({ status: 200, body: JSON.stringify({ pid: 42, port: 1 }) }));
    expect(await probeDaemon(server.port)).toEqual({ kind: 'daemon', identity: { pid: 42 } });
  });

  it('tells a daemon that refuses the token from one that was never shown one', async () => {
    server = await serve(() => ({ status: 401, body: REFUSAL }));
    expect(await probeDaemon(server.port)).toEqual({ kind: 'unauthorized', tokenPresented: false });
    mintDaemonToken(server.port);
    expect(await probeDaemon(server.port)).toEqual({ kind: 'unauthorized', tokenPresented: true });
    expect(await isDaemonRunning(server.port)).toBe(true);
  });

  it('rechecks with the new token when startup replaces it while the handshake is in flight', async () => {
    let fresh = '';
    server = await serve((req) => {
      if (!fresh) {
        fresh = mintDaemonToken(server!.port).token;
        return { status: 401, body: REFUSAL };
      }
      return req.headers.authorization === `Bearer ${fresh}`
        ? { status: 200, body: JSON.stringify({ pid: 42, contract: 7 }) }
        : { status: 401, body: REFUSAL };
    });
    mintDaemonToken(server.port);
    expect(await probeDaemon(server.port)).toEqual({ kind: 'daemon', identity: { pid: 42, contract: 7 } });
    expect(server.seen).toHaveLength(2);
    expect(server.seen[1].authorization).toBe(`Bearer ${fresh}`);
  });

  it('does not repeat a rejected handshake when the token has not changed', async () => {
    server = await serve(() => ({ status: 401, body: REFUSAL }));
    mintDaemonToken(server.port);
    expect(await probeDaemon(server.port)).toEqual({ kind: 'unauthorized', tokenPresented: true });
    expect(server.seen).toHaveLength(1);
  });

  it('bounds a handshake retry even if the token keeps changing', async () => {
    server = await serve(() => {
      mintDaemonToken(server!.port);
      return { status: 401, body: REFUSAL };
    });
    mintDaemonToken(server.port);
    expect(await probeDaemon(server.port)).toEqual({ kind: 'unauthorized', tokenPresented: true });
    expect(server.seen).toHaveLength(2);
  });

  it('does not retry another server\'s rejection when the token changes', async () => {
    server = await serve(() => {
      mintDaemonToken(server!.port);
      return { status: 401, body: 'a different server' };
    });
    mintDaemonToken(server.port);
    expect(await probeDaemon(server.port)).toEqual({ kind: 'unverifiable' });
    expect(server.seen).toHaveLength(1);
  });

  it.each<[string, number, string]>([
    ['a stranger\'s 401', 401, 'go away'],
    ['a 404 from a daemon older than the route', 404, '{}'],
    ['a body that is not JSON', 200, '<html>'],
    ['a body with no PID', 200, JSON.stringify({ port: 1 })],
  ])('is unverifiable on %s', async (_label, status, body) => {
    server = await serve(() => ({ status, body }));
    expect(await probeDaemon(server.port)).toEqual({ kind: 'unverifiable' });
  });
});

describe('probeForwardedDaemon', () => {
  let server: FakeServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('presents the token it is given and names the remote port in Host, as admission there wants', async () => {
    server = await serve(() => ({ status: 200, body: JSON.stringify({ pid: 7, version: '0.15.11', contract: 5 }) }));
    expect(await probeForwardedDaemon(server.port, 3742, 'remote-token')).toEqual({
      kind: 'daemon', identity: { pid: 7, version: '0.15.11', contract: 5 },
    });
    expect(server.seen[0].authorization).toBe('Bearer remote-token');
    expect(server.seen[0].host).toBe('127.0.0.1:3742');
    expect(server.seen[0].origin).toBeUndefined();
  });

  it('tells a refused token and an empty forward apart', async () => {
    server = await serve(() => ({ status: 401, body: REFUSAL }));
    expect(await probeForwardedDaemon(server.port, 3742, 'stale')).toEqual({ kind: 'unauthorized', tokenPresented: true });
    expect(await probeForwardedDaemon(await freePort(), 3742, 'x')).toEqual({ kind: 'unreachable' });
  });

  // ssh accepts on this end, then drops the connection when nothing listens on the far one.
  it('reads a connection the forward drops as nothing there', async () => {
    const dropping = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => dropping.listen(0, '127.0.0.1', resolve));
    try {
      expect(await probeForwardedDaemon((dropping.address() as AddressInfo).port, 3742, 'x')).toEqual({ kind: 'unreachable' });
    } finally {
      dropping.close();
    }
  });
});

describe('stopDaemonAt', () => {
  let server: FakeServer | undefined;
  let child: ChildProcess | undefined;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-daemon-')); });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    child?.kill('SIGKILL');
    child = undefined;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function writePid(port: number, pid: string, file = daemonPidFilePath(port)): string {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pid);
    return file;
  }

  it('reports a missing PID file', async () => {
    expect(await stopDaemonAt(await freePort())).toEqual({ kind: 'no-pid-file' });
  });

  it('removes an unreadable PID file and the token beside it', async () => {
    const port = await freePort();
    const file = writePid(port, 'garbage');
    mintDaemonToken(port);
    expect(await stopDaemonAt(port)).toEqual({ kind: 'unreadable-pid-file' });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(daemonTokenPath(port))).toBe(false);
  });

  it('clears a stale PID file, falling back to the legacy location', async () => {
    const port = await freePort();
    const file = writePid(port, '99999', legacyDaemonPidFilePath(port));
    expect(await stopDaemonAt(port)).toEqual({ kind: 'stale' });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('signals nothing when the port\'s owner cannot name itself', async () => {
    server = await serve(() => ({ status: 401, body: REFUSAL }));
    writePid(server.port, '12345');
    expect(await stopDaemonAt(server.port)).toEqual({ kind: 'unverifiable', filePid: 12345 });
  });

  it('signals the PID the daemon reports, not the one the file names', async () => {
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const pid = child.pid ?? 0;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child?.once('exit', (code, signal) => resolve({ code, signal })));
    server = await serve(() => ({ status: 200, body: JSON.stringify({ pid, port: 1 }) }));
    const file = writePid(server.port, '777');
    expect(await stopDaemonAt(server.port)).toEqual({ kind: 'stopped', pid, filePid: 777 });
    // Windows has no signals: process.kill ends the process with TerminateProcess,
    // which libuv gives exit code 1, and a parent that sent nothing sees no signal.
    expect(await exited).toEqual(process.platform === 'win32' ? { code: 1, signal: null } : { code: null, signal: 'SIGTERM' });
    expect(fs.existsSync(file)).toBe(false);
  });

  // On Windows the signal is TerminateProcess, so the daemon's own shutdown,
  // which clears its token, never runs (#382 F3).
  it('removes the token once the daemon it stopped has exited', async () => {
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const pid = child.pid ?? 0;
    server = await serve(() => ({ status: 200, body: JSON.stringify({ pid, port: 1 }) }));
    writePid(server.port, String(pid));
    mintDaemonToken(server.port);
    expect(await stopDaemonAt(server.port)).toEqual({ kind: 'stopped', pid, filePid: pid });
    expect(fs.existsSync(daemonTokenPath(server.port))).toBe(false);
  });

  describe('when the daemon may not be signalled (EPERM: elevated, or another account)', () => {
    function refuseSignalTo(pid: number): void {
      const realKill = process.kill.bind(process);
      vi.spyOn(process, 'kill').mockImplementation((target: number, signal?: string | number) => {
        if (target === pid && signal === 'SIGTERM') throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
        return realKill(target, signal);
      });
    }
    afterEach(() => { vi.restoreAllMocks(); });

    it('asks the daemon to shut itself down, with its token, and clears the token once it is gone', async () => {
      child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      const pid = child.pid ?? 0;
      refuseSignalTo(pid);
      const asked: Array<{ method?: string; url?: string; authorization?: string }> = [];
      server = await serve((req) => {
        asked.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
        if (req.method === 'POST' && req.url === '/api/server/shutdown') {
          // The daemon ends itself, which the caller's signal could not.
          setTimeout(() => child?.kill('SIGKILL'), 50);
          return { status: 200, body: JSON.stringify({ ok: true }) };
        }
        return { status: 200, body: JSON.stringify({ pid, port: 1 }) };
      });
      writePid(server.port, String(pid));
      const { token } = mintDaemonToken(server.port);

      expect(await stopDaemonAt(server.port)).toEqual({ kind: 'stopped', pid, filePid: pid });
      expect(asked).toContainEqual({ method: 'POST', url: '/api/server/shutdown', authorization: `Bearer ${token}` });
      expect(fs.existsSync(daemonPidFilePath(server.port))).toBe(false);
      expect(fs.existsSync(daemonTokenPath(server.port))).toBe(false);
    });

    it('reports it cannot stop a daemon that serves no shutdown, and leaves its files', async () => {
      child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      const pid = child.pid ?? 0;
      refuseSignalTo(pid);
      server = await serve((req) => req.method === 'POST'
        ? { status: 404, body: '404 Not Found' }
        : { status: 200, body: JSON.stringify({ pid, port: 1 }) });
      const file = writePid(server.port, String(pid));
      mintDaemonToken(server.port);

      expect(await stopDaemonAt(server.port)).toEqual({ kind: 'not-permitted', pid, filePid: pid });
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.existsSync(daemonTokenPath(server.port))).toBe(true);
    });
  });
});

describe('the daemon contract', () => {
  // A 0.15.4 daemon answers contract 4 and serves no `plans.start`, which `ordewell mcp`'s start_plan needs:
  // an upgraded CLI must not attach to it (ADR-0063 H3). A contract-5 one serves no planner queue (ADR-0084), a contract-6 one no pins,
  // a contract-7 one holds one planner for every session (ADR-0085), a contract-8 one ignores the `sessionId`
  // a runner toggle names and switches the runner for every session (ADR-0086), and a contract-9 one drops the
  // `inheritedPlanner` that `AI_PROVIDER=… ordewell plan` sends, planning with the saved default instead. A
  // contract-10 one serves no Resume run (ADR-0081), and a contract-11 one no phones (ADR-0088).
  it('is past the daemons that lack plans.start, the planner queue, the shared pin list, the planner per session, the runner list per session, the inherited planner, Resume run and the phones', () => {
    expect(DAEMON_CONTRACT).toBe(13);
  });
});
