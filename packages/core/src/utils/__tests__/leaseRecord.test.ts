import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LeaseHost } from '../../services/sessionLease';
import { readLiveHolder } from '../../daemon-client';
import { listLiveHolders } from '../leaseRecord';

const SESSION = 'session-held';

// What a client that is no host reads of a session's holder (ADR-0063): the
// desktop app's main process, deciding whether there is a daemon to join.
describe('readLiveHolder', () => {
  let workspace: string;
  const hosts: LeaseHost[] = [];

  beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-holder-')); });
  afterEach(() => {
    for (const host of hosts.splice(0)) host.releaseAll();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function holdBy(options: ConstructorParameters<typeof LeaseHost>[0]): LeaseHost {
    const host = new LeaseHost({ runnerGroups: () => [], ...options });
    hosts.push(host);
    host.lease(() => undefined).claim(SESSION, workspace);
    return host;
  }

  it('names the daemon that holds the session, as the holder wrote it', () => {
    holdBy({ pid: process.pid, kind: () => ({ kind: 'daemon', port: 49213, ownerPid: 48120 }) });

    const holder = readLiveHolder(SESSION, workspace);

    expect(holder?.host).toEqual({ kind: 'daemon', port: 49213, ownerPid: 48120 });
    expect(holder?.pid).toBe(process.pid);
  });

  it('is null when no host holds the session', () => {
    expect(readLiveHolder(SESSION, workspace)).toBeNull();
  });

  it('is null once the holder has stopped refreshing its lease', () => {
    const start = Date.parse('2026-11-04T10:00:00.000Z');
    holdBy({ pid: process.pid, now: () => start, kind: () => ({ kind: 'daemon', port: 49213 }) });

    expect(readLiveHolder(SESSION, workspace, { now: () => start + 61_000 })).toBeNull();
  });

  it('is null when the holder\'s process is gone', () => {
    holdBy({ pid: 999_999_991, kind: () => ({ kind: 'daemon', port: 49213 }) });

    expect(readLiveHolder(SESSION, workspace, { alive: () => false })).toBeNull();
  });
});

// A later TUI in a folder finds the daemon an earlier one left by the leases
// it holds there (ADR-0084 M7).
describe('listLiveHolders', () => {
  let workspace: string;
  const hosts: LeaseHost[] = [];

  beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-holders-')); });
  afterEach(() => {
    for (const host of hosts.splice(0)) host.releaseAll();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function hold(sessionId: string, options: ConstructorParameters<typeof LeaseHost>[0]): void {
    const host = new LeaseHost({ runnerGroups: () => [], ...options });
    hosts.push(host);
    host.lease(() => undefined).claim(sessionId, workspace);
  }

  it('names every session of the folder that a live host holds, under the id it was claimed by', () => {
    hold('session-a', { pid: process.pid, kind: () => ({ kind: 'daemon', port: 49213, ownerPid: 48120 }) });
    // Not portable as a file name, so its directory is encoded.
    hold('odd id/b', { pid: process.pid, kind: () => ({ kind: 'vscode' }) });

    const held = listLiveHolders(workspace);

    expect(held.map((h) => [h.sessionId, h.record.host?.kind]).sort()).toEqual([['odd id/b', 'vscode'], ['session-a', 'daemon']]);
  });

  it('leaves out a holder whose process is gone', () => {
    hold('session-a', { pid: 999_999_991, kind: () => ({ kind: 'daemon', port: 49213 }) });

    expect(listLiveHolders(workspace, { alive: () => false })).toEqual([]);
  });

  it('is empty for a folder that never held a session', () => {
    expect(listLiveHolders(workspace)).toEqual([]);
  });
});
