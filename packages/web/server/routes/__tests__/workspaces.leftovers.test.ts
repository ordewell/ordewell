import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { WebSocket } from 'ws';
import { loadSession, saveSession, type IsolationRun, type LegacyPlanState, type Task } from '@ordewell/core';
import { FakeWorktreeIsolation } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { workspacesRoute } from '../workspaces';

/*
 * What waits for the user after a sweep, and their Merge, Discard and Remove
 * of it: each one answers, and tells every socket on the workspace to read the
 * leftovers again.
 */

const roots: string[] = [];
const pools: OrchestratorPool[] = [];
afterEach(() => {
  for (const pool of pools.splice(0)) pool.destroyAll();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A delegated task that landed work not yet in the user's branch, and its one check, which failed. */
const DELEGATED = [
  { id: 't1', order: 1, title: 'Delegated', description: '', type: 'delegated', status: 'completed', dependencies: [], subtasks: [], assignedRunner: 'codex' },
  { id: 't2', order: 2, title: 'Check it', description: '', type: 'script', readOnly: true, script: 'npm test', status: 'failed', dependencies: ['t1'], subtasks: [], assignedRunner: 'codex' },
] as unknown as Task[];

function setUp(opts: { delegated?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ordewell-leftovers-route-'));
  mkdirSync(join(root, '.git'));
  roots.push(root);
  const record = opts.delegated
    ? { taskId: 't1', order: 1, title: 'Delegated', branch: 'ordewell/run-s1/t1', status: 'merged', repos: {} }
    : { taskId: 't1', order: 1, title: 'Stopped', branch: 'ordewell/run-s1/t1', status: 'kept', repos: {} };
  const run: IsolationRun = {
    id: 'run-s1', session: 's1', workspaceRoot: root, repos: [], shared: [], sharedRepos: [],
    tasks: { t1: record },
  } as unknown as IsolationRun;
  const plan: LegacyPlanState = { status: 'completed', tasks: opts.delegated ? DELEGATED : [], runners: ['codex'], generatedAt: '', lastUpdated: '', isolation: { run, resolvers: {} } };
  saveSession(plan, 'An earlier goal', root, 's1');
  const isolation = new FakeWorktreeIsolation();
  isolation.unmergedWork = new Set(['t1']);
  isolation.runUnmerged = true;
  // Swept only when a test says so: these ask the routes alone.
  const pool = new OrchestratorPool({ accountLimitCollectors: () => [], leftovers: { isolation, delayMs: 60_000 } });
  pools.push(pool);
  const app = new Hono();
  app.route('/api/workspaces', workspacesRoute(pool));
  const frames: Array<Record<string, unknown>> = [];
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (payload: string) => frames.push(JSON.parse(payload) as Record<string, unknown>) };
  pool.subscribe('s1', ws as unknown as WebSocket, root);
  const q = `?workspace=${encodeURIComponent(root)}`;
  return { root, isolation, app, q, swept: () => frames.filter((f) => f.type === 'leftovers_swept') };
}

describe('the workspace leftovers routes', () => {
  it('lists a run holding unmerged work, with its session, goal and the tasks that did not land', async () => {
    const { app, q } = setUp();

    const res = await app.request(`/api/workspaces/leftovers${q}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unmerged: [{ sessionId: 's1', goal: 'An earlier goal', runId: 'run-s1', tasks: ['Stopped'], landed: [], checks: [] }], unreadable: [] });
  });

  it('asks before a Merge past a delegated task\'s check that failed, as Merge all does, and merges once the user says so', async () => {
    const { app, q, isolation } = setUp({ delegated: true });
    isolation.mergeResult = { outcome: 'merged' };

    const listed = await app.request(`/api/workspaces/leftovers${q}`);
    expect((await listed.json() as { unmerged: Array<{ landed: string[]; checks: string[] }> }).unmerged).toMatchObject([{ landed: ['Delegated'], checks: ['#2 "Check it"'] }]);

    const held = await app.request(`/api/workspaces/leftovers/s1/merge${q}`, { method: 'POST' });
    expect(held.status).toBe(409);
    expect(await held.json()).toEqual({ error: 'This merges work no check has passed: #2 "Check it" has not.', code: 'merge_past_check' });
    expect(isolation.calls.some((c) => c.op === 'mergeIntoCheckedOut')).toBe(false);

    const res = await app.request(`/api/workspaces/leftovers/s1/merge${q}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pastChecks: true }) });
    expect(res.status).toBe(200);
    expect(isolation.calls.some((c) => c.op === 'mergeIntoCheckedOut')).toBe(true);
  });

  it('discards a listed run, and tells the workspace what is left', async () => {
    const { root, app, q, isolation, swept } = setUp();

    const res = await app.request(`/api/workspaces/leftovers/s1/discard${q}`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ preserved: [] });
    expect(isolation.calls.filter((c) => c.op === 'discard')).toEqual([{ op: 'discard', integration: 'delete' }]);
    expect(loadSession('s1', root)!.plan.isolation).toBeUndefined();
    expect(swept()).toEqual([{ type: 'leftovers_swept', workspace: root, freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: 0, unreadable: 0 }]);
  });

  it('merges a listed run as Merge all does, and says it stayed while work is still unmerged', async () => {
    const { root, app, q, isolation, swept } = setUp();
    isolation.mergeResult = { outcome: 'merged' };

    const res = await app.request(`/api/workspaces/leftovers/s1/merge${q}`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: { outcome: 'merged' }, freed: false });
    expect(isolation.calls.some((c) => c.op === 'mergeIntoCheckedOut')).toBe(true);
    expect(loadSession('s1', root)!.plan.isolation?.run.id).toBe('run-s1');
    expect(swept()).toEqual([{ type: 'leftovers_swept', workspace: root, freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: 1, unreadable: 0 }]);
  });

  it('refuses a Discard of a session open here, and discards nothing', async () => {
    const { app, q, isolation } = setUp();
    const pool = pools[0]!;
    Object.assign(pool, { holds: () => true });

    const res = await app.request(`/api/workspaces/leftovers/s1/discard${q}`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect((await res.json() as { error: string }).error).toMatch(/open/);
    expect(isolation.calls.filter((c) => c.op === 'discard')).toEqual([]);
  });

  it('removes only a folder it lists as unreadable', async () => {
    const { root, app, q, isolation, swept } = setUp();
    const broken = join(root, '.ordewell', 'worktrees', 'run-s1', 't1');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'work.txt'), 'x');
    const body = (path: string) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path }) });

    const refused = await app.request(`/api/workspaces/leftovers/remove${q}`, body(broken));
    expect(refused.status).toBe(409);
    expect(existsSync(join(broken, 'work.txt'))).toBe(true);

    isolation.unreadable = [broken];
    const res = await app.request(`/api/workspaces/leftovers/remove${q}`, body(broken));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(existsSync(broken)).toBe(false);
    expect(swept()).toHaveLength(1);
  });
});
