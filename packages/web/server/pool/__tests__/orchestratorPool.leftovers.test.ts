import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { WebSocket } from 'ws';
import { LeaseHost, loadSession, leaseFile, saveSession, sessionDataDir, SessionHeldError, type IsolationRun, type LegacyPlanState } from '@ordewell/core';
import { FakeWorktreeIsolation } from '@ordewell/core/testing';
import { OrchestratorPool } from '../orchestratorPool';

/*
 * The first socket on a workspace starts one sweep of what earlier runs left
 * there each time it is opened, after the daemon has answered it, and every socket on the workspace
 * hears what it freed and what is left for the user.
 */

const roots: string[] = [];
const pools: OrchestratorPool[] = [];
afterEach(() => {
  for (const pool of pools.splice(0)) pool.destroyAll();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A workspace with two saved sessions, each with a settled run of its own. */
function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ordewell-leftovers-pool-'));
  mkdirSync(join(root, '.git'));
  roots.push(root);
  for (const id of ['s1', 's2']) {
    const run: IsolationRun = { id: `run-${id}`, session: id, workspaceRoot: root, repos: [], shared: [], sharedRepos: [], tasks: {} };
    const plan: LegacyPlanState = { status: 'completed', tasks: [], runners: ['codex'], generatedAt: '', lastUpdated: '', isolation: { run, resolvers: {} } };
    saveSession(plan, `Goal ${id}`, root, id);
  }
  return root;
}

function socket() {
  const frames: Array<Record<string, unknown>> = [];
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (payload: string) => frames.push(JSON.parse(payload) as Record<string, unknown>) };
  return {
    ws: ws as unknown as WebSocket,
    swept: () => frames.filter((f) => f.type === 'leftovers_swept'),
    listChanged: () => frames.filter((f) => f.type === 'sessions_changed'),
  };
}

describe('the leftovers sweep at a workspace\'s first socket', () => {
  it('frees each run nobody holds whose work the user\'s branch has, and says what went', async () => {
    const root = workspace();
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = false;
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [], leftovers: { isolation, delayMs: 0 } });
    pools.push(pool);
    const listening = socket();

    pool.subscribe('s1', listening.ws, root);

    await vi.waitFor(() => expect(listening.swept()).toEqual([{ type: 'leftovers_swept', workspace: root, freed: { bytes: 0, runs: 2 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: 0, unreadable: 0 }]));
    expect(loadSession('s1', root)!.plan.isolation).toBeUndefined();
    expect(loadSession('s2', root)!.plan.mergedRun).toBe('run-s2');
  });

  it('holds each session while its run goes, so another window opens it before or after, and lets it go again', async () => {
    const root = workspace();
    const other = new LeaseHost({ id: 'other-window' }).lease(() => undefined);
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = false;
    const refused: unknown[] = [];
    const discard = isolation.discard.bind(isolation);
    isolation.discard = (run, opts) => {
      try { other.claim(run.session!, root); } catch (err) { refused.push(err); }
      return discard(run, opts);
    };
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [], leaseHost: new LeaseHost({ id: 'this-daemon' }), leftovers: { isolation, delayMs: 60_000 } });
    pools.push(pool);

    expect((await pool.leftovers(root).run()).freed.runs).toBe(2);

    expect(refused).toEqual([expect.any(SessionHeldError), expect.any(SessionHeldError)]);
    other.claim('s1', root);
    other.release();
  });

  it.each([
    ['not a run whose holder may only have slept', 3 * 60 * 60_000, 1],
    ['a run whose holder is long gone, though another program has its pid', 8 * 24 * 60 * 60_000, 2],
  ])('frees %s', async (_what, ago, runs) => {
    const root = workspace();
    const beat = new Date(Date.now() - ago).toISOString();
    mkdirSync(sessionDataDir('s1', root), { recursive: true });
    writeFileSync(leaseFile('s1', root), JSON.stringify({ hostId: 'gone', pid: process.ppid, since: beat, heartbeatAt: beat, runnerGroups: [] }));
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = false;
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [], leftovers: { isolation, delayMs: 60_000 } });
    pools.push(pool);

    expect((await pool.leftovers(root).run()).freed.runs).toBe(runs);
  });

  it('counts what waits for the user, and sweeps a workspace once however many sockets open on it', async () => {
    const root = workspace();
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = true;
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [], leftovers: { isolation, delayMs: 0 } });
    pools.push(pool);
    const first = socket();
    const second = socket();

    pool.subscribe('s1', first.ws, root);
    await vi.waitFor(() => expect(first.swept()).toHaveLength(1));
    pool.subscribe('s2', second.ws, root);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(first.swept()).toEqual([{ type: 'leftovers_swept', workspace: root, freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: 2, unreadable: 0 }]);
    expect(second.swept()).toEqual([]);
    expect(isolation.calls.filter((c) => c.op === 'discard')).toEqual([]);
  });

  it('sweeps a workspace again when it is opened again, once its last socket has gone', async () => {
    const root = workspace();
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = true;
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [], leftovers: { isolation, delayMs: 0, forgetMs: 0 } });
    pools.push(pool);
    const first = socket();
    pool.subscribe('s1', first.ws, root);
    await vi.waitFor(() => expect(first.swept()).toHaveLength(1));

    pool.unsubscribe('s1', first.ws);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reopened = socket();
    pool.subscribe('s1', reopened.ws, root);

    await vi.waitFor(() => expect(reopened.swept()).toEqual([{ type: 'leftovers_swept', workspace: root, freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: 2, unreadable: 0 }]));
  });

  it('takes a window moving to another session, its old socket gone before the new one came, as the same open', async () => {
    const root = workspace();
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = true;
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [], leftovers: { isolation, delayMs: 0, forgetMs: 60_000 } });
    pools.push(pool);
    const first = socket();
    pool.subscribe('s1', first.ws, root);
    await vi.waitFor(() => expect(first.swept()).toHaveLength(1));

    pool.unsubscribe('s1', first.ws);
    const moved = socket();
    pool.subscribe('s2', moved.ws, root);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(moved.swept()).toEqual([]);
  });

  it('trims the logs of a session unopened for 60 days in the same pass, and has every list read again', async () => {
    const root = workspace();
    const old: LegacyPlanState = { status: 'completed', tasks: [], runners: ['codex'], generatedAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(), lastUpdated: '' };
    // Saved then too: a save stamps `updatedAt` from the clock, and the sweep counts a save as use.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.parse(old.generatedAt));
      saveSession(old, 'Old goal', root, 's3');
    } finally {
      vi.useRealTimers();
    }
    const log = join(sessionDataDir('s3', root), 'tasks', 'task-1', '1.jsonl');
    mkdirSync(join(log, '..'), { recursive: true });
    writeFileSync(log, 'x'.repeat(2048));
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = true;
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [], leftovers: { isolation, delayMs: 0 } });
    pools.push(pool);
    const listening = socket();

    pool.subscribe('s1', listening.ws, root);

    await vi.waitFor(() => expect(listening.swept()).toEqual([{ type: 'leftovers_swept', workspace: root, freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 2048, sessions: 1, days: 60 }, unmerged: 2, unreadable: 0 }]));
    expect(listening.listChanged()).toEqual([{ type: 'sessions_changed', workspace: root, change: 'trimmed' }]);
    expect(existsSync(log)).toBe(false);
    expect(loadSession('s3', root)!.meta.trimmedAt).toBeDefined();
  });
});
