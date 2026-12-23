import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createWorktreeIsolation, listSessions, saveChildSession, saveSession, type IsolationRun } from '@ordewell/core';
import { fakeConfig } from '@ordewell/core/testing';
import { sessionsRoute } from '../sessions';
import type { OrchestratorPool } from '../../pool/orchestratorPool';

/**
 * Deleting a session takes its own run with it: the worktrees and branches
 * its record names have nothing else to name them once its file has gone.
 * Work the user's branch lacks is never given up unasked.
 */

const env = () => { const e = { ...process.env }; for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete e[k]; return e; };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const ownBranches = (cwd: string) => git(cwd, 'branch', '--list', 'ordewell*', '--format=%(refname:short)').split('\n').filter(Boolean);

let ws: string;
beforeEach(() => {
  ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-delete-run-')));
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'config', 'user.name', 'T');
  git(ws, 'config', 'user.email', 't@example.com');
  git(ws, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(ws, 'README.md'), 'hello\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'initial');
});
afterEach(() => { rmSync(ws, { recursive: true, force: true }); });

/** Session `root`, saved with a run whose one task committed work in its worktree and was stopped, the worktree kept. */
async function sessionWithKeptWork(): Promise<{ run: IsolationRun; worktree: string; branch: string }> {
  const iso = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
  const run = await iso.startRun(ws);
  run.session = 'root';
  const task = { id: 't1', order: 1, title: 'Stopped', description: '', type: 'ai', status: 'failed', dependencies: [], subtasks: [], assignedRunner: 'claude-code' } as const;
  const { cwd } = await iso.prepare(task as never, run);
  writeFileSync(join(cwd, 'kept.txt'), 'kept work\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'Kept work');
  await iso.release(run, task.id, { keep: true });
  saveSession({
    tasks: [task], generatedAt: '2026-12-11T00:00:00.000Z', lastUpdated: '2026-12-11T00:00:00.000Z', status: 'failed', runners: ['claude-code'], conversationHistory: [],
    isolation: { run, resolvers: {} },
  } as never, 'goal', ws, 'root');
  return { run, worktree: cwd, branch: run.tasks[task.id].branch };
}

function app(overrides: Partial<OrchestratorPool> = {}) {
  const pool = {
    holds: vi.fn().mockReturnValue(true),
    heldElsewhere: vi.fn().mockReturnValue(false),
    userRunIsLive: vi.fn().mockReturnValue(false),
    runLiveElsewhere: vi.fn().mockReturnValue(null),
    markDeleted: vi.fn().mockReturnValue(null),
    stopTree: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    reclaim: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as OrchestratorPool;
  const hono = new Hono();
  hono.route('/api/sessions', sessionsRoute(pool));
  return { hono, pool };
}

const del = (hono: Hono, query = '') => hono.request(`/api/sessions/root?workspace=${encodeURIComponent(ws)}${query}`, { method: 'DELETE' });

describe('DELETE /api/sessions/:id and the session\'s own run', () => {
  it('refuses while the run holds work the user\'s branch lacks, closing nothing and removing nothing', async () => {
    const { worktree, branch } = await sessionWithKeptWork();
    const { hono, pool } = app();

    const body = (await (await del(hono)).json()) as { ok: boolean; message?: string };

    expect(body.ok).toBe(false);
    expect(body.message).toContain('discardUnmerged');
    expect(pool.close).not.toHaveBeenCalled();
    expect(listSessions(ws).map((s) => s.id)).toEqual(['root']);
    expect(existsSync(worktree)).toBe(true);
    expect(ownBranches(ws)).toContain(branch);
  });

  it('discards the run with discardUnmerged, naming the branch the work that never landed was kept on', async () => {
    const { run, worktree } = await sessionWithKeptWork();
    const { hono, pool } = app();

    const body = (await (await del(hono, '&discardUnmerged=true')).json()) as { ok: boolean; message?: string };

    expect(body).toEqual({ ok: true, message: `Work that never landed was kept on ordewell-preserved/${run.id}/1-stopped.` });
    expect(pool.close).toHaveBeenCalledTimes(1);
    expect(listSessions(ws)).toEqual([]);
    expect(existsSync(worktree)).toBe(false);
    expect(ownBranches(ws)).toEqual([`ordewell-preserved/${run.id}/1-stopped`]);
  });

  it('takes discardUnmerged from a JSON body too', async () => {
    const { worktree } = await sessionWithKeptWork();
    const { hono } = app();

    const res = await hono.request(`/api/sessions/root?workspace=${encodeURIComponent(ws)}`, {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ discardUnmerged: true }),
    });

    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    expect(existsSync(worktree)).toBe(false);
  });

  it('removes a run whose work the user merged, with no flag, leaving no worktree or branch of it', async () => {
    const { worktree, branch } = await sessionWithKeptWork();
    git(ws, 'merge', '-q', '--squash', branch);
    git(ws, 'commit', '-q', '-m', 'Squashed');
    const { hono } = app();

    const body = await (await del(hono)).json();

    expect(body).toEqual({ ok: true });
    expect(listSessions(ws)).toEqual([]);
    expect(existsSync(worktree)).toBe(false);
    expect(ownBranches(ws)).toEqual([]);
  });

  // A running session nearly always holds unmerged work: a delete refused for it must not have stopped it first.
  it('refuses before it stops the session\'s tree, so a session at work is left running', async () => {
    const { worktree } = await sessionWithKeptWork();
    const { hono, pool } = app();

    const body = (await (await del(hono)).json()) as { ok: boolean; message?: string };

    expect(body.ok).toBe(false);
    expect(body.message).toContain('discardUnmerged');
    expect(pool.stopTree).not.toHaveBeenCalled();
    expect(pool.close).not.toHaveBeenCalled();
    expect(existsSync(worktree)).toBe(true);
  });

  it('asks again once the tree has stopped: work a stopping attempt brought back refuses the delete', async () => {
    const { worktree, branch } = await sessionWithKeptWork();
    git(ws, 'merge', '-q', '--squash', branch);
    git(ws, 'commit', '-q', '-m', 'Squashed');
    const { hono, pool } = app({
      stopTree: vi.fn(async () => {
        writeFileSync(join(worktree, 'late.txt'), 'brought back as it stopped\n');
        git(worktree, 'add', '-A');
        git(worktree, 'commit', '-q', '-m', 'Late work');
      }),
    } as Partial<OrchestratorPool>);

    const body = (await (await del(hono)).json()) as { ok: boolean; message?: string };

    expect(body.ok).toBe(false);
    expect(body.message).toContain('discardUnmerged');
    expect(pool.stopTree).toHaveBeenCalledTimes(1);
    expect(pool.close).not.toHaveBeenCalled();
    expect(listSessions(ws).map((s) => s.id)).toEqual(['root']);
    expect(existsSync(join(worktree, 'late.txt'))).toBe(true);
  });

  // Once the session's file has gone, nothing names the run: no sweep, no Merge, no list would find its work.
  it('refuses for a live run holding work the user\'s branch lacks, leaving the run and the session', async () => {
    const { worktree, branch } = await sessionWithKeptWork();
    const { hono, pool } = app({ holds: vi.fn().mockReturnValue(false), userRunIsLive: vi.fn().mockReturnValue(true) } as Partial<OrchestratorPool>);

    const body = (await (await del(hono)).json()) as { ok: boolean; message?: string };

    expect(body.ok).toBe(false);
    expect(body.message).toContain('discardUnmerged');
    expect(pool.close).not.toHaveBeenCalled();
    expect(listSessions(ws).map((s) => s.id)).toEqual(['root']);
    expect(existsSync(worktree)).toBe(true);
    expect(ownBranches(ws)).toContain(branch);
  });

  it('refuses for a run still at work once this host\'s tree has stopped, whatever it holds yet', async () => {
    const { worktree, branch } = await sessionWithKeptWork();
    git(ws, 'merge', '-q', '--squash', branch);
    git(ws, 'commit', '-q', '-m', 'Squashed');
    const { hono, pool } = app({ holds: vi.fn().mockReturnValue(false), userRunIsLive: vi.fn().mockReturnValue(true) } as Partial<OrchestratorPool>);

    const body = (await (await del(hono)).json()) as { ok: boolean; message?: string };

    expect(body.ok).toBe(false);
    expect(body.message).toContain('still at work');
    expect(body.message).toContain('discardUnmerged');
    expect(pool.close).not.toHaveBeenCalled();
    expect(listSessions(ws).map((s) => s.id)).toEqual(['root']);
    expect(existsSync(worktree)).toBe(true);
  });

  it('refuses for a run another live host has at work even with discardUnmerged, stopping and removing nothing', async () => {
    const { worktree, branch } = await sessionWithKeptWork();
    const holder = { hostId: 'host-a', pid: 4242, host: { kind: 'vscode' }, since: '', heartbeatAt: '', runnerGroups: [], runLive: true };
    const { hono, pool } = app({ runLiveElsewhere: vi.fn().mockReturnValue(holder) } as Partial<OrchestratorPool>);

    const body = await (await del(hono, '&discardUnmerged=true')).json();

    expect(body).toEqual({ ok: false, message: 'The session was kept: its run is still at work in a VS Code window (extension host pid 4242); stop it there first.' });
    expect(pool.stopTree).not.toHaveBeenCalled();
    expect(pool.close).not.toHaveBeenCalled();
    expect(listSessions(ws).map((s) => s.id)).toEqual(['root']);
    expect(existsSync(worktree)).toBe(true);
    expect(ownBranches(ws)).toContain(branch);
  });

  it('leaves a live run as it was with discardUnmerged, and deletes the session as before', async () => {
    const { worktree, branch } = await sessionWithKeptWork();
    const { hono, pool } = app({ userRunIsLive: vi.fn().mockReturnValue(true) } as Partial<OrchestratorPool>);

    const body = await (await del(hono, '&discardUnmerged=true')).json();

    expect(body).toEqual({ ok: true });
    expect(pool.userRunIsLive).toHaveBeenCalledWith('root', ws, expect.objectContaining({ isolation: expect.anything() }));
    expect(listSessions(ws)).toEqual([]);
    expect(existsSync(worktree)).toBe(true);
    expect(ownBranches(ws)).toContain(branch);
  });

  it('leaves a run another session made alone: a copy of its plan names that session', async () => {
    const { run, worktree } = await sessionWithKeptWork();
    git(ws, 'merge', '-q', '--squash', run.tasks.t1.branch);
    git(ws, 'commit', '-q', '-m', 'Squashed');
    saveSession({
      tasks: [], generatedAt: '2026-12-11T00:00:00.000Z', lastUpdated: '2026-12-11T00:00:00.000Z', status: 'failed', runners: ['claude-code'], conversationHistory: [],
      isolation: { run, resolvers: {} },
    } as never, 'copy', ws, 'copy');
    const { hono } = app();

    const res = await hono.request(`/api/sessions/copy?workspace=${encodeURIComponent(ws)}`, { method: 'DELETE' });

    expect(await res.json()).toEqual({ ok: true });
    expect(existsSync(worktree)).toBe(true);
  });
});

/**
 * A child plan's run is named only by a file under its root's, so the delete
 * takes it too, and owes its work the same question (ADR-0055 D11).
 */
describe('DELETE /api/sessions/:id and what its child plans hold', () => {
  /**
   * Session `root`, whose delegated task made nothing of its own yet, over a
   * child plan with one task landed on the child's integration branch and one
   * stopped with a commit in its worktree.
   */
  async function sessionWithChildWork(rootRun: 'saved' | 'gone' = 'saved') {
    const iso = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
    const task = (order: number, title: string, type = 'ai') => ({ id: `t${order}`, order, title, description: '', type, status: 'failed', dependencies: [], subtasks: [], assignedRunner: 'claude-code' });
    const plan = (tasks: unknown[], run?: IsolationRun) => ({
      tasks, generatedAt: '2026-12-11T00:00:00.000Z', lastUpdated: '2026-12-11T00:00:00.000Z', status: 'failed', runners: ['claude-code'], conversationHistory: [],
      ...(run ? { isolation: { run, resolvers: {} } } : {}),
    }) as never;
    const run = await iso.startRun(ws);
    run.session = 'root';
    const delegated = task(1, 'Delegated', 'delegated');
    const { cwd: codeRoot } = await iso.prepare(delegated as never, run);
    await iso.release(run, delegated.id, { keep: true });
    run.tasks[delegated.id].childSession = 'child';

    const childRun = await iso.startRun(codeRoot, ws);
    childRun.session = 'child';
    const landed = task(1, 'Landed leaf');
    const { cwd: landedCwd } = await iso.prepare(landed as never, childRun);
    writeFileSync(join(landedCwd, 'landed.txt'), 'landed on the child\n');
    await iso.integrate(landed as never, childRun, () => undefined, { subject: 'Add the leaf' });
    await iso.release(childRun, landed.id, { keep: false });
    const open = task(2, 'Open leaf');
    const { cwd: worktree } = await iso.prepare(open as never, childRun);
    writeFileSync(join(worktree, 'open.txt'), 'never landed\n');
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-q', '-m', 'Open work');
    await iso.release(childRun, open.id, { keep: true });

    saveSession(plan([delegated], rootRun === 'saved' ? run : undefined), 'goal', ws, 'root');
    saveChildSession(plan([landed, open], childRun), 'Build the parser', { baseDir: ws, rootSessionId: 'root', sessionId: 'child' });
    return { run, childRun, codeRoot, worktree, integration: childRun.repos[0].integrationBranch };
  }

  it.each(['saved', 'gone'] as const)('refuses before it stops the tree, naming the child plan and its task, the root\'s own run %s', async (rootRun) => {
    const { worktree, integration } = await sessionWithChildWork(rootRun);
    const { hono, pool } = app();

    const body = (await (await del(hono)).json()) as { ok: boolean; message?: string };

    expect(body.ok).toBe(false);
    expect(body.message).toContain('"Build the parser" ("Open leaf")');
    expect(body.message).toContain('--discard-unmerged');
    expect(pool.stopTree).not.toHaveBeenCalled();
    expect(pool.close).not.toHaveBeenCalled();
    expect(listSessions(ws).map((s) => s.id)).toEqual(['root']);
    expect(existsSync(worktree)).toBe(true);
    expect(ownBranches(ws)).toContain(integration);
  });

  it('names the root\'s own run and the child plan together when both hold work', async () => {
    const { codeRoot, worktree } = await sessionWithChildWork();
    writeFileSync(join(codeRoot, 'own.txt'), 'the delegated task\'s own\n');
    const { hono } = app();

    const body = (await (await del(hono)).json()) as { ok: boolean; message?: string };

    expect(body.ok).toBe(false);
    expect(body.message).toContain('its run and its child plan "Build the parser" ("Open leaf") hold work');
    expect(existsSync(worktree)).toBe(true);
  });

  it('discards both with discardUnmerged, naming every branch it kept', async () => {
    const { run, childRun, codeRoot, worktree } = await sessionWithChildWork();
    writeFileSync(join(codeRoot, 'own.txt'), 'the delegated task\'s own\n');
    const { hono } = app();

    const body = await (await del(hono, '&discardUnmerged=true')).json();

    const kept = [`ordewell-preserved/${childRun.id}/2-open-leaf`, `ordewell-preserved/${run.id}/1-delegated`];
    expect(body).toEqual({ ok: true, message: `Work that never landed was kept on ${kept.join(', ')}.` });
    expect(listSessions(ws)).toEqual([]);
    expect(existsSync(worktree)).toBe(false);
    expect(ownBranches(ws).sort()).toEqual([...kept].sort());
  });

  it('deletes with no flag once the user\'s branch has the child plan\'s work', async () => {
    const { childRun, integration, worktree } = await sessionWithChildWork();
    for (const branch of [integration, childRun.tasks.t2.branch]) git(ws, 'merge', '-q', '--no-ff', '-m', 'Take it in', branch);
    const { hono } = app();

    expect(await (await del(hono)).json()).toEqual({ ok: true });
    expect(existsSync(worktree)).toBe(false);
    expect(ownBranches(ws)).toEqual([]);
  });

  it('asks again once the tree has stopped: work a child\'s stopping attempt brought back refuses the delete', async () => {
    const { childRun, integration, worktree } = await sessionWithChildWork();
    for (const branch of [integration, childRun.tasks.t2.branch]) git(ws, 'merge', '-q', '--no-ff', '-m', 'Take it in', branch);
    const { hono, pool } = app({ stopTree: vi.fn(async () => { writeFileSync(join(worktree, 'late.txt'), 'brought back\n'); }) } as Partial<OrchestratorPool>);

    const body = (await (await del(hono)).json()) as { ok: boolean; message?: string };

    expect(body.ok).toBe(false);
    expect(body.message).toContain('"Build the parser" ("Open leaf")');
    expect(pool.close).not.toHaveBeenCalled();
    expect(existsSync(join(worktree, 'late.txt'))).toBe(true);
  });

  // The next delete no longer finds that worktree, so a branch not named here is named nowhere.
  it('names the branches already kept when the delete fails after them', async () => {
    const { childRun } = await sessionWithChildWork();
    const { hono } = app({ close: vi.fn(async () => { throw new Error('The session would not close.'); }) } as Partial<OrchestratorPool>);

    const body = await (await del(hono, '&discardUnmerged=true')).json();

    expect(body).toEqual({ ok: false, message: `The session would not close. Work that never landed was kept on ordewell-preserved/${childRun.id}/2-open-leaf.` });
    expect(listSessions(ws).map((s) => s.id)).toEqual(['root']);
  });
});
