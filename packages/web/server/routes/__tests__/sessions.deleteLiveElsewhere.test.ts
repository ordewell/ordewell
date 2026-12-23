import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LeaseHost, listSessions, saveChildSession, saveSession, sessionDataDir, type LegacyPlanState } from '@ordewell/core';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { sessionsRoute } from '../sessions';
import { withReadyPlanner } from '../../__tests__/readyPlanner';

withReadyPlanner();

const SESSION = 'session-live-elsewhere';

/** A plan run in the user's own folder: no isolation run is saved for it. */
function sharedPlan(): LegacyPlanState {
  return {
    status: 'approved', runners: ['opencode'], generatedAt: '2026-12-22T10:00:00.000Z',
    tasks: [{
      id: 't1', order: 1, title: 'Wire it up', type: 'ai', status: 'pending',
      description: 'd', prompt: 'wire it up', dependencies: [], assignedRunner: 'opencode', subtasks: [],
    }],
  } as unknown as LegacyPlanState;
}

/**
 * Two Ordewell processes over one folder that is not isolated: `holder` runs
 * the session, `other` is asked to delete it. Deleted from under its run, the
 * run carries on and saves the session back, its logs gone (ADR-0049 L8).
 */
describe('DELETE /api/sessions/:id for a session another Ordewell process is running', () => {
  let ws: string;
  let holder: LeaseHost;
  let other: LeaseHost;
  let pool: OrchestratorPool;
  let app: Hono;
  let log: string;
  let live: boolean;
  /** Whether the holder's pid answers, and what time `other` has. */
  let holderAlive: boolean;
  let now: () => number;

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'ordewell-delete-elsewhere-'));
    live = true;
    holderAlive = true;
    now = Date.now;
    // A pid that is not this process's, so the injected probe is what answers for it.
    holder = new LeaseHost({ id: 'host-a', pid: process.pid + 1, kind: () => ({ kind: 'daemon', port: 3742 }), runnerGroups: () => [] });
    other = new LeaseHost({ id: 'host-b', kind: () => ({ kind: 'daemon', port: 49558 }), alive: () => holderAlive, groupAlive: () => false, now: () => now() });
    pool = new OrchestratorPool({ leaseHost: other, accountLimitCollectors: () => [] });
    app = new Hono().route('/api/sessions', sessionsRoute(pool));
    saveSession(sharedPlan(), 'Improve the codebase', ws, SESSION);
    mkdirSync(join(sessionDataDir(SESSION, ws), 'tasks'), { recursive: true });
    log = join(sessionDataDir(SESSION, ws), 'tasks', 'attempt.log');
    writeFileSync(log, 'what the run did\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    pool.destroyAll();
    holder.releaseAll();
    other.releaseAll();
    rmSync(ws, { recursive: true, force: true });
  });

  const run = () => holder.lease(() => undefined, () => live).claim(SESSION, ws);
  const del = async (query = '') => (await (await app.request(`/api/sessions/${SESSION}?workspace=${encodeURIComponent(ws)}${query}`, { method: 'DELETE' })).json()) as { ok: boolean; message?: string };
  const kept = () => existsSync(log) && listSessions(ws).some((s) => s.id === SESSION);

  it.each(['', '&discardUnmerged=true'])('refuses, naming the process, and removes nothing (query "%s")', async (query) => {
    run();

    expect(await del(query)).toEqual({
      ok: false,
      message: `The session was kept: its run is still at work in the Ordewell daemon on port 3742 (pid ${process.pid + 1}); stop it there first.`,
    });
    expect(kept()).toBe(true);
  });

  it('refuses before it stops the tree this process holds of a session another took over', async () => {
    pool.adoptSavedSession(SESSION, ws);
    const stopTree = vi.spyOn(pool, 'stopTree');
    rmSync(join(sessionDataDir(SESSION, ws), 'lease.json'));
    run();

    expect((await del()).message).toContain('still at work');
    expect(stopTree).not.toHaveBeenCalled();
    expect(kept()).toBe(true);
  });

  it.each(['stopTree', 'reclaim'] as const)('asks again before it removes anything: a run started there during %s refuses the delete', async (step) => {
    vi.spyOn(pool, step).mockImplementation(async () => { run(); });

    expect((await del()).message).toContain('still at work');
    expect(kept()).toBe(true);
  });

  it('refuses for a child plan at work: the root\'s lease speaks for its tree', async () => {
    saveChildSession(sharedPlan(), 'Build the parser', { baseDir: ws, rootSessionId: SESSION, sessionId: 'child' });
    run();

    expect((await del()).message).toContain('still at work');
    expect(existsSync(join(sessionDataDir('child', ws, SESSION), 'session.json'))).toBe(true);
  });

  it('deletes a session another process merely holds open', async () => {
    live = false;
    run();

    expect(await del()).toEqual({ ok: true });
    expect(kept()).toBe(false);
  });

  it('is closed by a process that held it idle, which neither runs it again nor saves it back', async () => {
    const daemon = new OrchestratorPool({ leaseHost: holder, accountLimitCollectors: () => [] });
    try {
      daemon.adoptSavedSession(SESSION, ws);
      const session = daemon.session(SESSION, ws);

      expect(await del()).toEqual({ ok: true });
      await session.execute({ command: 'force_start', task: 't1' }, { kind: 'user' }).catch(() => undefined);

      await vi.waitFor(() => expect(daemon.holds(SESSION, ws)).toBe(false));
      await session.gone;
      expect(kept()).toBe(false);
      expect(listSessions(ws)).toEqual([]);
      await vi.waitFor(() => expect(existsSync(sessionDataDir(SESSION, ws))).toBe(false));
    } finally {
      daemon.destroyAll();
    }
  });

  it('deletes once the run there has settled', async () => {
    run();
    live = false;
    holder.beat();

    expect(await del()).toEqual({ ok: true });
  });

  // Killed outright, a host leaves a lease that says its run is live for good.
  it.each([
    ['whose pid answers no more', () => { holderAlive = false; }],
    ['whose heartbeat went stale, its pid now another process\'s', () => { now = () => Date.now() + 61_000; }],
  ])('deletes past the lease of a host that died mid-run, %s', async (_how, die) => {
    run();
    die();

    expect(await del()).toEqual({ ok: true });
    expect(kept()).toBe(false);
  });
});
