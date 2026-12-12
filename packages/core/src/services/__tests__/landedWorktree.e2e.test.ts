import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { IsolationRun, IsolationTaskRecord } from '../../interfaces/IWorktreeIsolation';
import { createEmptyPlan, type Task } from '../../models/Task';
import { fakeConfig, removeDir } from '../../testing';
import { loadSession, saveSession } from '../../utils/sessionStore';
import { LeftoverSweep } from '../leftoverSweep';
import { hasGit, create, git, task, roots, repo, pair, worktreePaths } from './gitWorktreeIsolationKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

const SESSION = 'session-2222222222222222';
const BUILD_BYTES = 64 * 1024;

const passed = { outcome: 'pass' as const, reason: 'Verified', checks: [], decidedAt: '2026-01-01T00:00:00.000Z' };
const failed = { outcome: 'fail' as const, reason: 'The runner reported the task failed', checks: [], decidedAt: '2026-01-01T00:00:00.000Z' };

/** What a landing whose clean-up failed leaves: each repo's worktree back, on the task branch at its landed tip. */
function leaveWorktrees(run: IsolationRun, record: IsolationTaskRecord): void {
  for (const r of run.repos) {
    const entry = record.repos[r.path];
    git(r.root, 'branch', record.branch, entry.taskTip!);
    git(r.root, 'worktree', 'add', '-q', entry.worktree, record.branch);
  }
}

/**
 * A saved session whose one task passed and landed `landed.txt`, and whose
 * worktree a landing's clean-up left behind: back on its task branch at the
 * landed tip, holding ignored build output. `as` is what the plan says of the
 * task; a passed, completed one unless a test says otherwise.
 */
async function savedLandedRun(as: Partial<Task> = {}) {
  const dir = repo({ 'README.md': 'hello\n', '.gitignore': 'dist/\n' });
  const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
  const run = await iso.startRun(dir);
  run.session = SESSION;
  const t = task(1, 'Landed');
  const { cwd } = await iso.prepare(t, run);
  writeFileSync(join(cwd, 'landed.txt'), 'landed work\n');
  expect(await iso.integrate(t, run)).toBe('merged');
  const record = run.tasks[t.id];
  const tip = record.repos['.'].taskTip!;
  leaveWorktrees(run, record);
  mkdirSync(join(cwd, 'dist'));
  writeFileSync(join(cwd, 'dist', 'bundle.js'), 'x'.repeat(BUILD_BYTES));
  const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [{ ...t, status: 'completed' as const, verdict: passed, ...as }], generatedAt: '2026-01-01T00:00:00.000Z', isolation: { run, resolvers: {} } };
  saveSession(plan, 'Landed goal', dir, SESSION);
  return { dir, iso, run, record, cwd, tip, t };
}

const sweepOf = (dir: string, iso: ReturnType<typeof create>, held = false) => new LeftoverSweep({ workspace: dir, isolation: iso, held: () => held });

describe.skipIf(!hasGit)('a task\'s worktree at its end', () => {
  it('goes once the task passed and landed, and its commits stay on the integration branch', async () => {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Passed');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'passed.txt'), 'passed work\n');

    expect(await iso.integrate(t, run)).toBe('merged');

    const integration = run.repos[0].integrationBranch;
    expect(existsSync(cwd)).toBe(false);
    expect(worktreePaths(dir)).not.toContain(cwd);
    expect(git(dir, 'show', `${integration}:passed.txt`)).toBe('passed work');
    expect(git(dir, 'merge-base', '--is-ancestor', run.tasks[t.id].repos['.'].taskTip!, integration)).toBe('');
  });

  it('stays when the task failed, its work as it was', async () => {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Failed');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'unfinished.txt'), 'unfinished\n');

    await iso.release(run, t.id, { keep: true });

    expect(readFileSync(join(cwd, 'unfinished.txt'), 'utf-8')).toBe('unfinished\n');
    expect(run.tasks[t.id].status).toBe('kept');
  });
});

describe.skipIf(!hasGit)('a landed task\'s worktree in a run the sweep keeps', () => {
  it('goes when the task passed, is clean and its commits are on the integration branch; its commits, branch and run stay, and the bytes are reported', async () => {
    const { dir, iso, run, record, cwd, tip } = await savedLandedRun();
    const integration = run.repos[0].integrationBranch;

    const result = await sweepOf(dir, iso).run();

    expect(existsSync(cwd)).toBe(false);
    expect(worktreePaths(dir)).not.toContain(cwd);
    expect(result.freed.runs).toBe(0);
    expect(result.freed.worktrees).toBe(1);
    expect(result.freed.bytes).toBeGreaterThanOrEqual(BUILD_BYTES);
    expect(git(dir, 'rev-parse', record.branch)).toBe(tip);
    expect(git(dir, 'merge-base', '--is-ancestor', tip, integration)).toBe('');
    expect(git(dir, 'show', `${integration}:landed.txt`)).toBe('landed work');
    // The run is still the user's to merge: only the worktree went.
    expect(result.unmerged).toEqual([{ sessionId: SESSION, goal: 'Landed goal', runId: run.id, tasks: [], landed: ['Landed'], checks: [] }]);
    expect(loadSession(SESSION, dir)!.plan.isolation?.run.id).toBe(run.id);
  });

  it('stays while it holds an uncommitted edit', async () => {
    const { dir, iso, cwd } = await savedLandedRun();
    writeFileSync(join(cwd, 'landed.txt'), 'edited after landing\n');

    const result = await sweepOf(dir, iso).run();

    expect(result.freed).toEqual({ bytes: 0, runs: 0 });
    expect(readFileSync(join(cwd, 'landed.txt'), 'utf-8')).toBe('edited after landing\n');
  });

  it('stays while it holds an untracked file that is not ignored', async () => {
    const { dir, iso, cwd } = await savedLandedRun();
    writeFileSync(join(cwd, 'notes.md'), 'not committed\n');

    const result = await sweepOf(dir, iso).run();

    expect(result.freed).toEqual({ bytes: 0, runs: 0 });
    expect(existsSync(join(cwd, 'notes.md'))).toBe(true);
  });

  it('stays when its task failed', async () => {
    const { dir, iso, cwd } = await savedLandedRun({ status: 'failed', verdict: failed });

    const result = await sweepOf(dir, iso).run();

    expect(result.freed).toEqual({ bytes: 0, runs: 0 });
    expect(existsSync(join(cwd, 'dist', 'bundle.js'))).toBe(true);
  });

  it('stays while it holds a commit the integration branch lacks', async () => {
    const { dir, iso, cwd, record } = await savedLandedRun();
    writeFileSync(join(cwd, 'later.txt'), 'committed after landing\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', 'Later work');

    const result = await sweepOf(dir, iso).run();

    expect(result.freed).toEqual({ bytes: 0, runs: 0 });
    expect(existsSync(join(cwd, 'later.txt'))).toBe(true);
    expect(git(dir, 'show', `${record.branch}:later.txt`)).toBe('committed after landing');
  });

  /** A group of two repos whose one task passed and landed `api/landed.txt`, its worktrees left behind. */
  async function savedLandedPair() {
    const dir = pair();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    run.session = SESSION;
    const t = task(1, 'Landed');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'api', 'landed.txt'), 'landed work\n');
    expect(await iso.integrate(t, run)).toBe('merged');
    leaveWorktrees(run, run.tasks[t.id]);
    const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [{ ...t, status: 'completed' as const, verdict: passed }], generatedAt: '2026-01-01T00:00:00.000Z', isolation: { run, resolvers: {} } };
    saveSession(plan, 'Landed goal', dir, SESSION);
    return { dir, iso, cwd };
  }

  it('goes from a group of repositories, every repo\'s worktree and the task folder', async () => {
    const { dir, iso, cwd } = await savedLandedPair();

    const result = await sweepOf(dir, iso).run();

    expect(result.freed.worktrees).toBe(1);
    expect(existsSync(cwd)).toBe(false);
    expect(worktreePaths(join(dir, 'api'))).not.toContain(join(cwd, 'api'));
    expect(worktreePaths(join(dir, 'web'))).not.toContain(join(cwd, 'web'));
  });

  it('stays in a group while the task folder holds a file outside every repository, which no git status sees', async () => {
    const { dir, iso, cwd } = await savedLandedPair();
    writeFileSync(join(cwd, 'NOTES.md'), 'written beside the repos\n');

    const result = await sweepOf(dir, iso).run();

    expect(result.freed).toEqual({ bytes: 0, runs: 0 });
    expect(readFileSync(join(cwd, 'NOTES.md'), 'utf-8')).toBe('written beside the repos\n');
    expect(existsSync(join(cwd, 'api', 'landed.txt'))).toBe(true);
  });

  it('never removes a worktree a saved record names outside its run\'s own folder, clean and landed though it is', async () => {
    const { dir, iso, tip, t } = await savedLandedRun();
    const outside = join(repo(), 'elsewhere');
    git(dir, 'worktree', 'add', '-q', '--detach', outside, tip);
    const saved = loadSession(SESSION, dir)!;
    const record = saved.plan.isolation!.run.tasks[t.id];
    record.workspace = outside;
    record.repos['.'].worktree = outside;
    saveSession(saved.plan, saved.meta.goal, dir, SESSION);

    const result = await sweepOf(dir, iso).run();

    expect(result.freed).toEqual({ bytes: 0, runs: 0 });
    expect(existsSync(join(outside, 'landed.txt'))).toBe(true);
  });

  it('stays while its session is held', async () => {
    const { dir, iso, cwd } = await savedLandedRun();

    const result = await sweepOf(dir, iso, true).run();

    expect(result.freed).toEqual({ bytes: 0, runs: 0 });
    expect(existsSync(cwd)).toBe(true);
  });
});

// Merged into the user's branch, the run would be freed whole: a landed record's leftover worktree is looked at first.
describe.skipIf(!hasGit)('a landed task\'s leftover worktree in a run the user\'s branch merged', () => {
  async function mergedByUser() {
    const landed = await savedLandedRun();
    git(landed.dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', landed.run.repos[0].integrationBranch);
    return landed;
  }

  it('frees the run while the worktree holds nothing the user\'s branch lacks', async () => {
    const { dir, iso, cwd } = await mergedByUser();

    const result = await sweepOf(dir, iso).run();

    expect(result.freed.runs).toBe(1);
    expect(existsSync(cwd)).toBe(false);
  });

  it.each([
    ['an uncommitted edit', (cwd: string) => writeFileSync(join(cwd, 'landed.txt'), 'edited after landing\n')],
    ['a commit made after the landing', (cwd: string) => {
      writeFileSync(join(cwd, 'later.txt'), 'committed after landing\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-q', '-m', 'Later work');
    }],
  ])('keeps the run, listed, while the worktree holds %s', async (_, work) => {
    const { dir, iso, run, cwd } = await mergedByUser();
    work(cwd);
    const before = readdirSync(cwd).sort();

    const result = await sweepOf(dir, iso).run();

    expect(result.freed.runs).toBe(0);
    expect(result.unmerged.map((u) => u.runId)).toEqual([run.id]);
    expect(readdirSync(cwd).sort()).toEqual(before);
    expect(git(dir, 'branch', '--list', 'ordewell-preserved/*')).toBe('');
    expect(loadSession(SESSION, dir)!.plan.isolation?.run.id).toBe(run.id);
  });
});

describe.skipIf(!hasGit)('a landed task whose worktree the sweep removed', () => {
  const nothingInTheWay = { refusal: () => null, persist: () => undefined, settled: () => undefined };

  it('reverts: its landing comes off the integration branch, which needs no worktree of it', async () => {
    const { dir, iso, t } = await savedLandedRun();
    expect((await sweepOf(dir, iso).run()).freed.worktrees).toBe(1);
    const run = loadSession(SESSION, dir)!.plan.isolation!.run;
    const integration = run.repos[0].integrationBranch;

    const result = await iso.revert(run, [t.id], nothingInTheWay);

    expect(result.outcome).toBe('reverted');
    expect(() => git(dir, 'show', `${integration}:landed.txt`)).toThrow();
  });

  it('retries: a new attempt starts from the integration tip in a worktree of its own', async () => {
    const { dir, iso, t, cwd } = await savedLandedRun();
    expect((await sweepOf(dir, iso).run()).freed.worktrees).toBe(1);
    const run = loadSession(SESSION, dir)!.plan.isolation!.run;

    const { cwd: again, preserved } = await iso.prepare(t, run);

    expect(again).toBe(cwd);
    expect(readFileSync(join(again, 'landed.txt'), 'utf-8')).toBe('landed work\n');
    expect(preserved ?? []).toEqual([]);
    expect(run.tasks[t.id].status).toBe('active');
  });
});
