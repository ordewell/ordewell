import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createEmptyPlan, type Task } from '../../models/Task';
import { fakeConfig, removeDir } from '../../testing';
import { loadSession, saveSession } from '../../utils/sessionStore';
import { LeaseHost, SessionHeldError } from '../sessionLease';
import { LeftoverMergeHold, LeftoverRefusal, LeftoverSweep } from '../leftoverSweep';
import { ORDEWELL_FULL_MODE, ORDEWELL_MODES, ORDEWELL_READ_ONLY_MODE } from '../../plugins/builtin/ordewell.manifest';
import { hasGit, create, git, task, roots, repo, pair, branches, replaceGitFile } from './gitWorktreeIsolationKit';
import type { IsolationTaskRecord } from '../../interfaces/IWorktreeIsolation';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

const SESSION = 'session-1111111111111111';

/**
 * A saved session whose one task committed `kept.txt` in its worktree and was
 * stopped, the worktree kept: what an earlier run leaves behind.
 */
async function savedKeptRun(dir = repo(), id = SESSION) {
  const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
  const run = await iso.startRun(dir);
  run.session = id;
  const t = task(1, 'Stopped');
  const { cwd } = await iso.prepare(t, run);
  writeFileSync(join(cwd, 'kept.txt'), 'kept work\n'.repeat(100));
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'Kept work');
  await iso.release(run, t.id, { keep: true });
  const record = run.tasks[t.id];
  const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [{ ...t, status: 'failed' as const }], generatedAt: '2026-01-01T00:00:00.000Z', isolation: { run, resolvers: {} } };
  saveSession(plan, 'An earlier goal', dir, id);
  return { dir, iso, run, record, cwd };
}

function sessionFile(dir: string): string {
  const sessions = join(dir, '.ordewell', 'sessions');
  return join(sessions, readdirSync(sessions).find((f) => f.endsWith('.json'))!);
}

describe.skipIf(!hasGit)('LeftoverSweep', () => {
  it('frees a settled run whose kept work the user merged: its worktree, its branches and the saved record of it', async () => {
    const { dir, iso, run, record, cwd } = await savedKeptRun();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);
    const updatedAt = JSON.parse(readFileSync(sessionFile(dir), 'utf-8')).meta.updatedAt;

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false }).run();

    expect(result.freed.runs).toBe(1);
    expect(result.freed.bytes).toBeGreaterThan(1000);
    expect(result.unmerged).toEqual([]);
    expect(existsSync(cwd)).toBe(false);
    expect(branches(dir)).toEqual([]);
    const saved = loadSession(SESSION, dir)!;
    expect(saved.plan.isolation).toBeUndefined();
    expect(saved.plan.mergedRun).toBe(run.id);
    // Freeing a run is no change of the session's own: it keeps its place in the list.
    expect(saved.meta.updatedAt).toBe(updatedAt);
  });

  /** As a daemon holds a session while something of it is removed. */
  const holdBy = (host: LeaseHost, dir: string) => (id: string) => {
    const lease = host.lease(() => undefined);
    lease.claim(id, dir);
    return () => lease.release();
  };

  it('holds the session while its run is removed, so another window opens it before or after, never meanwhile', async () => {
    const { dir, iso, record } = await savedKeptRun();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);
    const window = new LeaseHost().lease(() => undefined);
    let meanwhile: unknown;
    const isolation = Object.assign(Object.create(iso) as typeof iso, {
      discard: async (...args: Parameters<typeof iso.discard>) => {
        try { window.claim(SESSION, dir); } catch (err) { meanwhile = err; }
        return iso.discard(...args);
      },
    });

    const result = await new LeftoverSweep({ workspace: dir, isolation, held: () => false, hold: holdBy(new LeaseHost(), dir) }).run();

    expect(meanwhile).toBeInstanceOf(SessionHeldError);
    expect(result.freed.runs).toBe(1);
    window.claim(SESSION, dir);
    window.release();
  });

  it('removes nothing of a session another window took since it was judged', async () => {
    const { dir, iso, record, cwd } = await savedKeptRun();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);
    const window = new LeaseHost().lease(() => undefined);
    window.claim(SESSION, dir);

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false, hold: holdBy(new LeaseHost(), dir) }).run();

    expect(result.freed.runs).toBe(0);
    expect(existsSync(cwd)).toBe(true);
    expect(branches(dir)).toContain(record.branch);
    window.release();
  });

  it('lists a run holding a commit the user never merged, and leaves all of it in place', async () => {
    const { dir, iso, run, record, cwd } = await savedKeptRun();
    const before = branches(dir);

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false }).run();

    expect(result.freed).toEqual({ bytes: 0, runs: 0 });
    expect(result.unmerged).toEqual([{ sessionId: SESSION, goal: 'An earlier goal', runId: run.id, tasks: ['Stopped'], landed: [], checks: [] }]);
    expect(existsSync(cwd)).toBe(true);
    expect(branches(dir)).toEqual(before);
    expect(branches(dir)).toContain(record.branch);
    expect(loadSession(SESSION, dir)!.plan.isolation?.run.id).toBe(run.id);
  });

  it('lists a worktree folder git can no longer read, and never removes it, its run merged or not', async () => {
    const { dir, iso, run, record, cwd } = await savedKeptRun();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);
    replaceGitFile(cwd, 'gitdir: /nowhere/at/all\n');

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false }).run();

    expect(result.unreadable).toEqual([{ sessionId: SESSION, runId: run.id, path: cwd }]);
    expect(result.unmerged).toEqual([]);
    expect(result.freed.runs).toBe(0);
    expect(existsSync(join(cwd, 'kept.txt'))).toBe(true);
    expect(loadSession(SESSION, dir)!.plan.isolation?.run.id).toBe(run.id);
  });

  it('leaves a run its session still answers for, a record left active, though git finds it merged', async () => {
    const { dir, iso, record, cwd } = await savedKeptRun();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);
    const saved = loadSession(SESSION, dir)!;
    saved.plan.isolation!.run.tasks[record.taskId].status = 'active';
    saveSession(saved.plan, saved.meta.goal, dir, SESSION);

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false }).run();

    expect(result).toEqual({ freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: [], unreadable: [] });
    expect(existsSync(cwd)).toBe(true);
  });

  // No git status sees a file beside the repos, and freeing the run removes the task folder it is in.
  it('lists a group run whose kept task wrote a file in its folder outside every repository, and leaves it in place', async () => {
    const dir = pair();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    run.session = SESSION;
    const t = task(1, 'Stopped');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'BESIDE.md'), 'written beside the repos\n');
    await iso.release(run, t.id, { keep: true });
    saveSession({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [{ ...t, status: 'failed' as const }], generatedAt: '2026-01-01T00:00:00.000Z', isolation: { run, resolvers: {} } }, 'An earlier goal', dir, SESSION);

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false }).run();

    expect(result.freed.runs).toBe(0);
    expect(result.unmerged.map((u) => u.runId)).toEqual([run.id]);
    expect(readFileSync(join(cwd, 'BESIDE.md'), 'utf-8')).toBe('written beside the repos\n');
  });

  /** A kept run whose task record was lost, as a crash or a lost save leaves it: its integration branch holds nothing for the user to merge. */
  async function lostRecord(leave: (dir: string, record: IsolationTaskRecord) => void) {
    const kept = await savedKeptRun();
    leave(kept.dir, kept.record);
    const saved = loadSession(SESSION, kept.dir)!;
    delete saved.plan.isolation!.run.tasks[kept.record.taskId];
    saveSession(saved.plan, saved.meta.goal, kept.dir, SESSION);
    return kept;
  }

  // A discard would keep it on a branch the sweep names to no one.
  it('lists a run whose task folder no record names holds a commit the user lacks, and keeps it', async () => {
    const { dir, iso, run, cwd } = await lostRecord((repoDir, record) => {
      git(record.workspace, 'checkout', '-q', '--detach');
      git(repoDir, 'branch', '-D', record.branch);
    });

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false }).run();

    expect(result.freed.runs).toBe(0);
    expect(result.unmerged.map((u) => u.runId)).toEqual([run.id]);
    expect(readFileSync(join(cwd, 'kept.txt'), 'utf-8')).toContain('kept work');
    expect(branches(dir, 'ordewell-preserved/*')).toEqual([]);
  });

  it('lists a run whose task branch no record names holds a commit the user lacks, and keeps it', async () => {
    const { dir, iso, run, record } = await lostRecord((repoDir, lost) => {
      git(repoDir, 'worktree', 'remove', '--force', lost.workspace);
    });

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false }).run();

    expect(result.freed.runs).toBe(0);
    expect(result.unmerged.map((u) => u.runId)).toEqual([run.id]);
    expect(git(dir, 'show', `${record.branch}:kept.txt`)).toContain('kept work');
    expect(branches(dir, 'ordewell-preserved/*')).toEqual([]);
  });

  it('leaves a held session\'s run alone, merged or not', async () => {
    const { dir, iso, record, cwd } = await savedKeptRun();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);

    const result = await new LeftoverSweep({ workspace: dir, isolation: iso, held: (id) => id === SESSION }).run();

    expect(result).toEqual({ freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: [], unreadable: [] });
    expect(existsSync(cwd)).toBe(true);
  });
});

describe.skipIf(!hasGit)('LeftoverSweep actions', () => {
  it('removes an unreadable folder the user asks to, after which the merged run it held back is freed', async () => {
    const { dir, iso, record, cwd } = await savedKeptRun();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);
    replaceGitFile(cwd, 'gitdir: /nowhere/at/all\n');
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false });

    await sweep.removeFolder(cwd);

    expect(existsSync(cwd)).toBe(false);
    expect(await sweep.read()).toEqual({ unmerged: [], unreadable: [] });
    expect((await sweep.run()).freed.runs).toBe(1);
  });

  it('refuses to remove a folder it does not list as unreadable, and removes nothing', async () => {
    const { dir, iso, cwd } = await savedKeptRun();
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false });

    await expect(sweep.removeFolder(cwd)).rejects.toThrow(/not a folder git can no longer read/);
    await expect(sweep.removeFolder(dir)).rejects.toThrow(/not a folder git can no longer read/);
    expect(existsSync(join(cwd, 'kept.txt'))).toBe(true);
    expect(existsSync(join(dir, 'README.md'))).toBe(true);
  });

  it('never lists or removes a folder a saved record names outside its run\'s own folder', async () => {
    const { dir, iso, record } = await savedKeptRun();
    const outside = repo();
    rmSync(join(outside, '.git'), { recursive: true, force: true });
    const saved = loadSession(SESSION, dir)!;
    saved.plan.isolation!.run.tasks[record.taskId].repos['.'].worktree = outside;
    saveSession(saved.plan, saved.meta.goal, dir, SESSION);
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false });

    expect((await sweep.read()).unreadable).toEqual([]);
    await expect(sweep.removeFolder(outside)).rejects.toThrow(/not a folder git can no longer read/);
    expect(existsSync(join(outside, 'README.md'))).toBe(true);
  });

  it('discards an unmerged run the user asks to, keeping its unlanded commit on a branch it names', async () => {
    const { dir, iso, cwd } = await savedKeptRun();
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false });

    const { preserved } = await sweep.discard(SESSION);

    expect(existsSync(cwd)).toBe(false);
    expect(preserved).toHaveLength(1);
    expect(git(dir, 'show', `${preserved[0]}:kept.txt`)).toContain('kept work');
    expect(branches(dir)).toEqual([]);
    const saved = loadSession(SESSION, dir)!;
    expect(saved.plan.isolation).toBeUndefined();
    expect(saved.plan.mergedRun).toBeUndefined();
    expect(await sweep.read()).toEqual({ unmerged: [], unreadable: [] });
  });

  it('refuses to discard a held session\'s run', async () => {
    const { dir, iso, cwd } = await savedKeptRun();
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => true });

    await expect(sweep.discard(SESSION)).rejects.toThrow(/open/);
    expect(existsSync(cwd)).toBe(true);
  });

  it('merges a run\'s landed work into the user\'s branch, then frees the run', async () => {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    run.session = SESSION;
    const t = task(1, 'Landed');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'landed.txt'), 'landed work\n');
    expect(await iso.integrate(t, run)).toBe('merged');
    const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [{ ...t, status: 'completed' as const }], generatedAt: '2026-01-01T00:00:00.000Z', isolation: { run, resolvers: {} } };
    saveSession(plan, 'Landed goal', dir, SESSION);
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false });
    // Its one task landed but is not in the user's branch: named as what Merge brings in, not as nothing.
    expect((await sweep.read()).unmerged).toEqual([{ sessionId: SESSION, goal: 'Landed goal', runId: run.id, tasks: [], landed: ['Landed'], checks: [] }]);

    const { result, freed } = await sweep.merge(SESSION);

    expect(result.outcome).toBe('merged');
    expect(freed).toBe(true);
    expect(readFileSync(join(dir, 'landed.txt'), 'utf-8')).toBe('landed work\n');
    expect(branches(dir)).toEqual([]);
    expect(loadSession(SESSION, dir)!.plan.mergedRun).toBe(run.id);
  });

  /** A saved run whose delegated task landed `delegated.txt`, and whose one check of it failed: a read-only script, or `checkAs`. */
  async function savedDelegatedRun(checkAs: Partial<Task> = {}) {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    run.session = SESSION;
    const delegated: Task = { ...task(1, 'Delegated'), type: 'delegated' };
    const { cwd } = await iso.prepare(delegated, run);
    writeFileSync(join(cwd, 'delegated.txt'), 'delegated work\n');
    expect(await iso.integrate(delegated, run)).toBe('merged');
    const check: Task = { ...task(2, 'Check it'), type: 'script', readOnly: true, script: 'npm test', dependencies: [delegated.id], status: 'failed', ...checkAs };
    const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [{ ...delegated, status: 'completed' as const }, check], generatedAt: '2026-01-01T00:00:00.000Z', isolation: { run, resolvers: {} } };
    saveSession(plan, 'Delegated goal', dir, SESSION);
    return { dir, iso, run };
  }

  it('holds Merge of work a delegated task landed past a check that failed, the check named, and merges nothing', async () => {
    const { dir, iso, run } = await savedDelegatedRun();
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false });
    expect((await sweep.read()).unmerged).toEqual([{ sessionId: SESSION, goal: 'Delegated goal', runId: run.id, tasks: [], landed: ['Delegated'], checks: ['#2 "Check it"'] }]);

    const held = await sweep.merge(SESSION).catch((err: unknown) => err);

    expect(held).toBeInstanceOf(LeftoverMergeHold);
    expect(held).toBeInstanceOf(LeftoverRefusal);
    expect((held as LeftoverMergeHold).checks).toEqual(['#2 "Check it"']);
    expect((held as Error).message).toBe('This merges work no check has passed: #2 "Check it" has not.');
    expect(existsSync(join(dir, 'delegated.txt'))).toBe(false);
    expect(loadSession(SESSION, dir)!.plan.isolation?.run.id).toBe(run.id);
  });

  it('merges past a check that failed once the user says so', async () => {
    const { dir, iso, run } = await savedDelegatedRun();
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false });

    const { result, freed } = await sweep.merge(SESSION, { pastChecks: true });

    expect(result.outcome).toBe('merged');
    expect(freed).toBe(true);
    expect(readFileSync(join(dir, 'delegated.txt'), 'utf-8')).toBe('delegated work\n');
    expect(loadSession(SESSION, dir)!.plan.mergedRun).toBe(run.id);
  });

  /** An AI check on Ordewell's own runner, whose read-only mode is `read-only`, not `plan`. */
  const ordewellCheck: Partial<Task> = { type: 'ai', assignedRunner: 'anthropic', taskMode: ORDEWELL_READ_ONLY_MODE, readOnly: undefined, script: undefined };

  it('holds Merge past a failed AI check on a runner whose read-only mode is not plan, read from the runner\'s modes', async () => {
    const { dir, iso, run } = await savedDelegatedRun(ordewellCheck);
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false, runnerModes: (runner) => (runner === 'anthropic' ? ORDEWELL_MODES : undefined) });
    expect((await sweep.read()).unmerged[0]?.checks).toEqual(['#2 "Check it"']);

    const held = await sweep.merge(SESSION).catch((err: unknown) => err);

    expect(held).toBeInstanceOf(LeftoverMergeHold);
    expect(existsSync(join(dir, 'delegated.txt'))).toBe(false);
    expect(loadSession(SESSION, dir)!.plan.isolation?.run.id).toBe(run.id);
  });

  it('holds Merge past a failed AI check whose runner it cannot read: the hold fails closed', async () => {
    const { dir, iso } = await savedDelegatedRun(ordewellCheck);
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false });

    const held = await sweep.merge(SESSION).catch((err: unknown) => err);

    expect(held).toBeInstanceOf(LeftoverMergeHold);
    expect((held as LeftoverMergeHold).checks).toEqual(['#2 "Check it"']);
    expect(existsSync(join(dir, 'delegated.txt'))).toBe(false);
  });

  it('merges past an AI task that depends on the delegated one in a mode that is not read-only: it is no check', async () => {
    const { dir, iso } = await savedDelegatedRun({ ...ordewellCheck, taskMode: ORDEWELL_FULL_MODE });
    const sweep = new LeftoverSweep({ workspace: dir, isolation: iso, held: () => false, runnerModes: () => ORDEWELL_MODES });
    expect((await sweep.read()).unmerged[0]?.checks).toEqual([]);

    const { result } = await sweep.merge(SESSION);

    expect(result.outcome).toBe('merged');
    expect(readFileSync(join(dir, 'delegated.txt'), 'utf-8')).toBe('delegated work\n');
  });
});
