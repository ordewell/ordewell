import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createWorktreeIsolation, listSessions, saveSession, type IsolationRun } from '@ordewell/core';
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

  it('refuses for a run still at work on another host once this one\'s tree has stopped, whatever it holds yet', async () => {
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
