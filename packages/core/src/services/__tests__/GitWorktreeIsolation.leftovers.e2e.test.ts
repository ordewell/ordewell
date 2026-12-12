// Part of GitWorktreeIsolation: split by describe so CI's shards (vitest splits by file) balance. Helpers: gitWorktreeIsolationKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fakeConfig, removeDir } from '../../testing';
import { hasGit, create, git, task, roots, repo, group, branches, worktreePaths, realpath } from './gitWorktreeIsolationKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

/**
 * What a finished run left in a kept worktree may go only when nothing in it
 * is work the user's branch lacks: no uncommitted edit, and its tip in HEAD or
 * merging into HEAD as no change at all.
 */
describe.skipIf(!hasGit)('holdsUnmergedWork', () => {
  /** A run over a fresh repo whose one task committed `file` in its worktree and was stopped, its worktree kept. */
  async function keptAttempt(file = 'kept.txt') {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Stopped');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, file), 'kept work\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', 'Kept work');
    await iso.release(run, t.id, { keep: true });
    const record = run.tasks[t.id];
    expect(record.status).toBe('kept');
    return { dir, iso, run, record, cwd };
  }

  it('finds none in a kept worktree whose commit the user merged by hand', async () => {
    const { dir, iso, run, record } = await keptAttempt();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);

    expect(await iso.holdsUnmergedWork(run, record)).toBe(false);
  });

  it('finds none once a squash merge brought its work in, though HEAD lacks its commit', async () => {
    const { dir, iso, run, record } = await keptAttempt();
    git(dir, 'merge', '-q', '--squash', record.branch);
    git(dir, 'commit', '-q', '-m', 'Squashed');
    expect(() => git(dir, 'merge-base', '--is-ancestor', record.branch, 'HEAD')).toThrow();

    expect(await iso.holdsUnmergedWork(run, record)).toBe(false);
  });

  it('finds none in a stopped attempt that never changed anything', async () => {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Stopped at once');
    await iso.prepare(t, run);
    await iso.release(run, t.id, { keep: true });

    expect(await iso.holdsUnmergedWork(run, run.tasks[t.id])).toBe(false);
  });

  it('finds work in a commit the user never merged', async () => {
    const { iso, run, record } = await keptAttempt();

    expect(await iso.holdsUnmergedWork(run, record)).toBe(true);
  });

  it('finds work in a merged worktree that holds an edit never committed', async () => {
    const { dir, iso, run, record, cwd } = await keptAttempt();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);
    writeFileSync(join(cwd, 'later.txt'), 'never committed\n');

    expect(await iso.holdsUnmergedWork(run, record)).toBe(true);
  });

  it('finds work on a detached HEAD, which is no branch of the user\'s, even one that holds the tip', async () => {
    const { dir, iso, run, record } = await keptAttempt();
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Take it in', record.branch);
    git(dir, 'checkout', '-q', '--detach', 'HEAD');

    expect(await iso.holdsUnmergedWork(run, record)).toBe(true);
  });

  it('finds work on the task branch of a worktree moved off it, though the worktree\'s own HEAD is merged', async () => {
    const { iso, run, record, cwd } = await keptAttempt();
    git(cwd, 'checkout', '-q', '--detach', 'HEAD~1');

    expect(await iso.holdsUnmergedWork(run, record)).toBe(true);
    expect(await iso.holdsUnmergedWork(run)).toBe(true);
  });

  it('asked of the whole run, finds work in an integration branch the user has not merged', async () => {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Landed');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'landed.txt'), 'landed\n');
    expect(await iso.integrate(t, run)).toBe('merged');

    expect(await iso.holdsUnmergedWork(run)).toBe(true);
    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    expect(await iso.holdsUnmergedWork(run)).toBe(false);
  });

  /** A run over a repo group whose one task wrote nothing and was stopped, its task folder kept: every repo's worktree and the shared links. */
  async function keptGroupAttempt() {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Stopped');
    const { cwd } = await iso.prepare(t, run);
    await iso.release(run, t.id, { keep: true });
    return { dir, iso, run, record: run.tasks[t.id], cwd };
  }

  it('finds none in a group task\'s folder that holds only its worktrees and the links the run shares', async () => {
    const { iso, run, record, cwd } = await keptGroupAttempt();
    expect(existsSync(join(cwd, 'NOTES.md'))).toBe(true);
    expect(existsSync(join(cwd, 'design', 'mock.txt'))).toBe(true);

    expect(await iso.holdsUnmergedWork(run, record)).toBe(false);
    expect(await iso.holdsUnmergedWork(run)).toBe(false);
  });

  // Where links cannot be made a shared file is hard-linked or copied in: it is the run's, not the task's work.
  it('finds none in a shared file a group task\'s folder holds as a copy', async () => {
    const { iso, run, record, cwd } = await keptGroupAttempt();
    rmSync(join(cwd, 'NOTES.md'));
    writeFileSync(join(cwd, 'NOTES.md'), 'notes\n');

    expect(await iso.holdsUnmergedWork(run, record)).toBe(false);
  });

  // No git status sees it, and discarding the run removes the folder it is in.
  it.each([
    ['beside the repos', ['BESIDE.md']],
    ['in a folder of its own', ['drafts', 'plan.md']],
  ])('finds work in a file a group task wrote in its folder outside every repository, %s', async (_, at) => {
    const { iso, run, record, cwd } = await keptGroupAttempt();
    mkdirSync(join(cwd, ...at.slice(0, -1)), { recursive: true });
    writeFileSync(join(cwd, ...at), 'written beside the repos\n');

    expect(await iso.holdsUnmergedWork(run, record)).toBe(true);
    expect(await iso.holdsUnmergedWork(run)).toBe(true);
  });

  it('asked of the whole run, finds the work of a kept attempt its integration branch never had', async () => {
    const { dir, iso, run, record } = await keptAttempt();

    expect(await iso.holdsUnmergedWork(run)).toBe(true);
    git(dir, 'merge', '-q', '--squash', record.branch);
    git(dir, 'commit', '-q', '-m', 'Squashed');
    expect(await iso.holdsUnmergedWork(run)).toBe(false);
  });
});

describe.skipIf(!hasGit)('discarding a run whose kept worktree is merged', () => {
  it('leaves no worktree, task branch or preserved branch once a squash merge brought the work in', async () => {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Stopped');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'kept.txt'), 'kept work\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', 'Kept work');
    await iso.release(run, t.id, { keep: true });
    git(dir, 'merge', '-q', '--squash', run.tasks[t.id].branch);
    git(dir, 'commit', '-q', '-m', 'Squashed');

    const removal = await iso.discard(run, { integration: 'delete-merged' });

    expect(removal).toEqual({ preserved: [], refused: [] });
    expect(existsSync(cwd)).toBe(false);
    expect(branches(dir, 'ordewell*')).toEqual([]);
    expect(worktreePaths(dir)).toEqual([realpath(dir)]);
  });

  it('keeps the task branch\'s commit on a preserved branch when the worktree was moved off it', async () => {
    const dir = repo();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Stopped');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'kept.txt'), 'kept work\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', 'Kept work');
    const work = git(cwd, 'rev-parse', 'HEAD').trim();
    git(cwd, 'checkout', '-q', '--detach', 'HEAD~1');
    await iso.release(run, t.id, { keep: true });

    const removal = await iso.discard(run, { integration: 'delete-merged' });

    expect(removal.refused).toEqual([]);
    expect(removal.preserved.map((p) => p.commit)).toEqual([work]);
    expect(git(dir, 'for-each-ref', '--contains', work, '--format=%(refname)').trim()).toMatch(/^refs\/heads\/ordewell-preserved\//);
  });
});
