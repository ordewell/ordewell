import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { WebSocket } from 'ws';
import { createEmptyPlan, LeaseHost, loadSession, saveSession, sessionDataDir, SettingsService } from '@ordewell/core';
import { FakeWorktreeIsolation } from '@ordewell/core/testing';
import { OrchestratorPool } from '../orchestratorPool';

/*
 * The daemon's half of deleting unused sessions: the sweep decides which
 * (core's sessionDeletion.test.ts), the pool deletes them as a delete by hand
 * does, never one anybody has open, and says how many went.
 */

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

let root: string;
let settings: string;
let clock: string;
const pools: OrchestratorPool[] = [];
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-delete-')));
  settings = join(root, 'settings.json');
  clock = join(root, 'session-deletion-clock.json');
  writeFileSync(settings, JSON.stringify({ sessionDeletionDays: 90, sessionDeletionSince: daysAgo(100).toISOString() }));
  seen();
  vi.stubEnv('ORDEWELL_SETTINGS_PATH', settings);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const pool of pools.splice(0)) pool.destroyAll();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** The days this computer's clock was seen to pass, which a jump of it does not add to. */
function seen(): void {
  writeFileSync(clock, JSON.stringify({ start: daysAgo(100).getTime(), seen: Date.now(), unseen: [] }));
}

function saved(id: string, days: number): void {
  const when = daysAgo(days);
  vi.useFakeTimers({ toFake: ['Date'], now: when });
  saveSession({ ...createEmptyPlan(), generatedAt: when.toISOString() }, `Goal ${id}`, root, id);
  vi.useRealTimers();
  // The save saw the clock set back; these tests need one that never was.
  if (existsSync(clock)) seen();
}

function pool(deps: ConstructorParameters<typeof OrchestratorPool>[0] = {}): OrchestratorPool {
  const made = new OrchestratorPool({ accountLimitCollectors: () => [], leftovers: { isolation: new FakeWorktreeIsolation(), delayMs: 0 }, ...deps });
  pools.push(made);
  return made;
}

function socket() {
  const frames: Array<Record<string, unknown>> = [];
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (text: string) => frames.push(JSON.parse(text) as Record<string, unknown>) };
  return {
    ws: ws as unknown as WebSocket,
    frames,
    swept: () => vi.waitFor(() => {
      const frame = frames.find((f) => f.type === 'leftovers_swept');
      expect(frame).toBeDefined();
      return frame!;
    }),
  };
}

describe('the daemon deleting unused sessions', () => {
  it('deletes a session unused for longer than the chosen days, and says so', async () => {
    saved('old', 200);
    saved('new', 0);
    const window = socket();
    pool().subscribe('new', window.ws, root);

    expect(await window.swept()).toMatchObject({ deleted: { sessions: 1, days: 90 }, trimmed: { sessions: 0 } });
    expect(window.frames).toContainEqual({ type: 'sessions_changed', workspace: root, change: 'deleted' });
    expect(window.frames).not.toContainEqual(expect.objectContaining({ change: 'trimmed' }));
    expect(loadSession('old', root)).toBeNull();
    expect(existsSync(sessionDataDir('old', root))).toBe(false);
    expect(loadSession('new', root)).not.toBeNull();
  });

  it('says nothing of deleting when nothing was', async () => {
    saved('new', 0);
    const window = socket();
    pool().subscribe('new', window.ws, root);
    expect(await window.swept()).not.toHaveProperty('deleted');
    expect(window.frames).not.toContainEqual(expect.objectContaining({ type: 'sessions_changed' }));
  });

  it('keeps a session open here, and one a window only follows', async () => {
    for (const id of ['old', 'open', 'followed']) saved(id, 200);
    const daemon = pool();
    daemon.adoptSavedSession('open', root);
    const window = socket();
    daemon.subscribe('followed', window.ws, root);

    expect(await window.swept()).toMatchObject({ deleted: { sessions: 1, days: 90 } });
    expect(loadSession('old', root)).toBeNull();
    expect(loadSession('open', root)).not.toBeNull();
    expect(daemon.holds('open', root)).toBe(true);
    expect(loadSession('followed', root)).not.toBeNull();
  });

  it('keeps a session open here, and one a window only follows, when the project is reached through a symlink', async () => {
    for (const id of ['old', 'open', 'followed']) saved(id, 200);
    const link = join(root, 'link');
    symlinkSync(root, link, 'junction');
    // The sweep a window starts by itself comes later than this one.
    const daemon = pool({ leftovers: { isolation: new FakeWorktreeIsolation(), delayMs: 60_000 } });
    daemon.adoptSavedSession('open', root);
    // Opening it saved it with today's date, which alone would keep it.
    saved('open', 200);
    daemon.subscribe('followed', socket().ws, root);

    expect((await daemon.leftovers(link).run()).deleted).toEqual({ sessions: 1, days: 90 });
    expect(loadSession('old', root)).toBeNull();
    expect(daemon.holds('open', root)).toBe(true);
    expect(loadSession('open', root)).not.toBeNull();
    expect(loadSession('followed', root)).not.toBeNull();
  });

  it('keeps a session whose program was asleep, its lease not refreshed, but not one whose program is gone', async () => {
    const leftBy = (id: string, pid: number): void => {
      saved(id, 200);
      mkdirSync(sessionDataDir(id, root), { recursive: true });
      const beat = new Date(Date.now() - 10 * 60_000).toISOString();
      writeFileSync(join(sessionDataDir(id, root), 'lease.json'), JSON.stringify({ hostId: `host-${id}`, pid, since: beat, heartbeatAt: beat, runnerGroups: [] }));
    };
    leftBy('asleep', process.ppid);
    leftBy('gone', spawnSync(process.execPath, ['-e', '']).pid);

    expect((await pool().leftovers(root).run()).deleted).toEqual({ sessions: 1, days: 90 });
    expect(loadSession('gone', root)).toBeNull();
    expect(loadSession('asleep', root)).not.toBeNull();
    expect(JSON.parse(readFileSync(join(sessionDataDir('asleep', root), 'lease.json'), 'utf8'))).toMatchObject({ hostId: 'host-asleep' });
  });

  it('keeps a session made while the clock was behind, the project opened again with it set right', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: daysAgo(365) });
    saveSession(createEmptyPlan(), 'Goal today', root, 'today');
    vi.useRealTimers();
    expect((await pool().leftovers(root).run()).deleted).toBeUndefined();
    expect(loadSession('today', root)).not.toBeNull();
  });

  it('keeps a session open in another window, whose host is told nothing', async () => {
    saved('old', 200);
    saved('elsewhere', 200);
    const lost = vi.fn();
    const other = new LeaseHost({ id: 'other-window' });
    const lease = other.lease(lost);
    lease.claim('elsewhere', root);
    const window = socket();
    pool({ leaseHost: new LeaseHost({ id: 'this-daemon' }) }).subscribe('new', window.ws, root);

    expect(await window.swept()).toMatchObject({ deleted: { sessions: 1, days: 90 } });
    expect(loadSession('elsewhere', root)).not.toBeNull();
    expect(lease.hold('elsewhere', root)).toBeNull();
    expect(lost).not.toHaveBeenCalled();
    lease.release();
  });

  /** The sweep's own delete of `victim`, with `during` run once it has begun and before its files go. */
  async function deletedWhile(daemon: OrchestratorPool, during: () => void): Promise<unknown> {
    const reclaim = vi.spyOn(daemon, 'reclaim').mockImplementation(async () => { during(); });
    const { deleted } = await daemon.leftovers(root).run();
    expect(reclaim).toHaveBeenCalledTimes(1);
    return deleted;
  }

  it('keeps a session opened here while the sweep was deleting it, and leaves it open', async () => {
    saved('victim', 200);
    const daemon = pool();
    expect(await deletedWhile(daemon, () => { daemon.adoptSavedSession('victim', root); })).toBeUndefined();
    expect(daemon.holds('victim', root)).toBe(true);
    expect(loadSession('victim', root)).not.toBeNull();
  });

  it('keeps a session a window came to while the sweep was deleting it', async () => {
    saved('victim', 200);
    const daemon = pool();
    expect(await deletedWhile(daemon, () => { daemon.subscribe('victim', socket().ws, root); })).toBeUndefined();
    expect(loadSession('victim', root)).not.toBeNull();
  });

  it('lets no other window open a session while it deletes it, and lets go of one it keeps', async () => {
    saved('victim', 200);
    const other = new LeaseHost({ id: 'other-window' }).lease(() => undefined);
    const daemon = pool({ leaseHost: new LeaseHost({ id: 'this-daemon' }) });
    const window = socket();
    await deletedWhile(daemon, () => {
      expect(() => other.claim('victim', root)).toThrow('open in another Ordewell host');
      daemon.subscribe('victim', window.ws, root);
    });
    expect(loadSession('victim', root)).not.toBeNull();
    other.claim('victim', root);
    other.release();
  });

  it('keeps a session whose lease another window took over while the sweep was deleting it', async () => {
    saved('victim', 200);
    const file = join(sessionDataDir('victim', root), 'lease.json');
    const daemon = pool({ leaseHost: new LeaseHost({ id: 'this-daemon' }) });
    const deleted = await deletedWhile(daemon, () => {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')) as object, hostId: 'other-window' }));
    });
    expect(deleted).toBeUndefined();
    expect(loadSession('victim', root)).not.toBeNull();
  });

  it('goes on to the next session when one could not be deleted', async () => {
    saved('refused', 150);
    saved('old', 200);
    const daemon = pool();
    vi.spyOn(daemon, 'reclaim').mockRejectedValueOnce(new Error('The engine did not answer.'));
    expect((await daemon.leftovers(root).run()).deleted).toEqual({ sessions: 1, days: 90 });
    expect(loadSession('refused', root)).not.toBeNull();
    expect(loadSession('old', root)).toBeNull();
  });

  // A folder's mode stops a removal only on POSIX, and never root's.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('counts no session whose file could not be removed', async () => {
    saved('old', 200);
    const daemon = pool();
    const sessions = join(sessionDataDir('old', root), '..');
    try {
      expect(await deletedWhile(daemon, () => chmodSync(sessions, 0o555))).toBeUndefined();
    } finally {
      chmodSync(sessions, 0o755);
    }
    expect(loadSession('old', root)).not.toBeNull();
  });
});

describe('the time the daemon keeps for it', () => {
  const kept = () => JSON.parse(readFileSync(clock, 'utf8')) as { start: number; seen: number };

  it('starts when the user turns it on, and shows every session the saved number', () => {
    rmSync(clock);
    rmSync(settings);
    saved('s1', 1);
    const daemon = pool();
    daemon.adoptSavedSession('s1', root);
    expect(daemon.updateRunSettings({ autorun: true }).run.sessionDeletionDays).toBe(0);
    expect(existsSync(clock)).toBe(false);

    expect(daemon.updateRunSettings({ sessionDeletionDays: 120 }).run.sessionDeletionDays).toBe(120);
    expect(Date.now() - kept().start).toBeLessThan(60_000);
    expect(daemon.getSettings('s1', root).run.sessionDeletionDays).toBe(120);
  });

  it('goes on while a window stays open, and only while it is on', () => {
    vi.useFakeTimers();
    const before = kept().seen;
    const daemon = pool();
    const window = socket();
    daemon.subscribe('s1', window.ws, root);
    vi.advanceTimersByTime(3 * DAY);
    expect(kept().seen).toBeGreaterThan(before + 2 * DAY);

    new SettingsService().updateRunSettings({ sessionDeletionDays: 0 });
    const off = kept().seen;
    vi.advanceTimersByTime(3 * DAY);
    expect(kept().seen).toBe(off);

    daemon.unsubscribe('s1', window.ws);
    new SettingsService().updateRunSettings({ sessionDeletionDays: 90 });
    vi.advanceTimersByTime(3 * DAY);
    expect(kept().seen).toBe(off);
  });

  it('keeps the daemon going when the time cannot be written down', () => {
    rmSync(clock);
    const daemon = pool();
    vi.spyOn(SettingsService.prototype, 'sessionDeletion').mockImplementation(() => { throw new Error('no'); });
    expect(() => daemon.updateRunSettings({ sessionDeletionDays: 120 })).not.toThrow();
  });
});
