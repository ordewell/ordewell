import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { claimDaemon, DAEMON_CONTRACT, LeaseHost, mintDaemonToken, releaseDaemonClaim, type LeaseHostKind } from '@ordewell/core';
import { daemonHasLiveRun, findLeftDaemon } from '../leftDaemon';

/** A process that has already ended, standing for a TUI that quit. */
const gonePid = (): number => Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim());

let workspace: string;
const servers: Server[] = [];
const hosts: LeaseHost[] = [];
const claimed: number[] = [];

beforeEach(() => { workspace = mkdtempSync(join(tmpdir(), 'ordewell-left-')); });
afterEach(async () => {
  for (const host of hosts.splice(0)) host.releaseAll();
  for (const port of claimed.splice(0)) releaseDaemonClaim(port);
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); })));
  rmSync(workspace, { recursive: true, force: true });
});

/** A daemon that answers `GET /api/server` as one would, in this process. */
async function daemon(info: Record<string, unknown> = {}): Promise<number> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ pid: process.pid, contract: DAEMON_CONTRACT, live: false, runLive: false, ...info }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  mintDaemonToken(port);
  return port;
}

function hold(sessionId: string, kind: LeaseHostKind, runLive = false, at = Date.now()): void {
  const host = new LeaseHost({ pid: process.pid, runnerGroups: () => [], kind: () => kind, now: () => at });
  hosts.push(host);
  host.lease(() => undefined, () => runLive).claim(sessionId, workspace);
}

// A later `ordewell tui` in the folder finds the daemon an earlier one left
// through the session lease (ADR-0084 M7).
describe('findLeftDaemon', () => {
  it('names the port and session of a daemon whose TUI is gone', async () => {
    const port = await daemon();
    hold('session-left', { kind: 'daemon', port, ownerPid: gonePid() });

    expect(await findLeftDaemon(workspace)).toEqual({ port, sessionId: 'session-left' });
  });

  it('prefers the session whose run is live, then the one taken up last', async () => {
    const port = await daemon();
    const ownerPid = gonePid();
    const now = Date.now();
    hold('session-older', { kind: 'daemon', port, ownerPid }, false, now - 20_000);
    hold('session-newer', { kind: 'daemon', port, ownerPid }, false, now);

    expect(await findLeftDaemon(workspace)).toEqual({ port, sessionId: 'session-newer' });

    hold('session-running', { kind: 'daemon', port, ownerPid }, true, now - 40_000);

    expect(await findLeftDaemon(workspace)).toEqual({ port, sessionId: 'session-running' });
  });

  it('leaves alone a daemon whose TUI still runs', async () => {
    const port = await daemon();
    hold('session-busy', { kind: 'daemon', port, ownerPid: process.pid });

    expect(await findLeftDaemon(workspace)).toBeNull();
  });

  it('leaves alone a daemon another TUI has since rejoined', async () => {
    const port = await daemon();
    hold('session-rejoined', { kind: 'daemon', port, ownerPid: gonePid() });
    claimDaemon(port, process.pid);
    claimed.push(port);

    expect(await findLeftDaemon(workspace)).toBeNull();
  });

  it.each([
    ['a VS Code window', (): LeaseHostKind => ({ kind: 'vscode' })],
    ['the shared daemon', (port: number): LeaseHostKind => ({ kind: 'daemon', port })],
    ['the desktop app\'s daemon', (port: number): LeaseHostKind => ({ kind: 'daemon', port, app: 'desktop' })],
  ])('never takes %s for a TUI\'s', async (_name, kind) => {
    const port = await daemon();
    hold('session-other', kind(port));

    expect(await findLeftDaemon(workspace)).toBeNull();
  });

  it('skips a daemon it cannot drive, or a port another process has since taken', async () => {
    const older = await daemon({ contract: DAEMON_CONTRACT - 1 });
    const stranger = await daemon({ pid: process.pid + 1 });
    hold('session-older', { kind: 'daemon', port: older, ownerPid: gonePid() });
    hold('session-stranger', { kind: 'daemon', port: stranger, ownerPid: gonePid() });

    expect(await findLeftDaemon(workspace)).toBeNull();
  });
});

describe('daemonHasLiveRun', () => {
  it('is the daemon\'s own word about its runs, a planner turn not counted', async () => {
    expect(await daemonHasLiveRun(await daemon({ live: true, runLive: true }))).toBe(true);
    expect(await daemonHasLiveRun(await daemon({ live: true, runLive: false }))).toBe(false);
  });

  it('is false when nothing listens, and true when what answers cannot say', async () => {
    const port = await daemon();
    await new Promise<void>((resolve) => { servers.pop()!.close(() => resolve()); });
    expect(await daemonHasLiveRun(port)).toBe(false);

    const mute = createServer((_req, res) => { res.writeHead(500); res.end(); });
    servers.push(mute);
    await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
    expect(await daemonHasLiveRun((mute.address() as AddressInfo).port)).toBe(true);
  });
});
