// Part of GitWorktreeIsolation: taking in what is new on the user's branch in a repository group, across a crash and beside another session. Helpers: baseTakeInKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { CHECKOUT_LOCK, takeCheckouts } from '../checkoutTurn';
import { defaultExecFile } from '../gitExec';
import type { IsolationRun, IWorktreeIsolation, TakeInWatch } from '../../interfaces/IWorktreeIsolation';
import type { WorktreeIsolationDeps } from '../GitWorktreeIsolation';
import { fakeConfig, removeDir } from '../../testing';
import { hasGit, create, crashAt, git, task, roots, repo, pair, integrationOf, tip } from './gitWorktreeIsolationKit';
import { filesIn, landAfterTakeIn as land, userCommits, watching, write } from './baseTakeInKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

const isolation = (deps: Partial<WorktreeIsolationDeps> = {}): IWorktreeIsolation => create({ config: fakeConfig({ worktreeIsolation: true }), ...deps });
const files = (dir: string, ref: string): string[] => git(dir, 'ls-tree', '-r', '--name-only', ref).split('\n');

describe.skipIf(!hasGit)('WorktreeIsolation: taking in the user\'s new commits in a repository group', () => {
  it('takes in each repository on its own: one that conflicts keeps none of the others back', async () => {
    const dir = pair();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'api/api.txt': 'from the run\n', 'web/own.txt': 'own\n' });
    const apiTip = tip(dir, 'api', run);
    userCommits(join(dir, 'api'), { 'api.txt': 'from the user\n' });
    userCommits(join(dir, 'web'), { 'user.txt': 'user\n' });
    const watch = watching();

    const next = await iso.prepare(task(2, 'Next'), run, 'fresh', { takeIn: watch });

    expect(watch.said).toEqual([[{ repo: 'web', branch: 'main', commits: 1 }]]);
    expect(tip(dir, 'api', run)).toBe(apiTip);
    expect(existsSync(join(next.cwd, 'web', 'user.txt'))).toBe(true);
    const review = await iso.reviewDiff(run);
    expect(filesIn(review)).toEqual(['api/api.txt', 'web/own.txt']);
    expect(await iso.mergeIntoCheckedOut(run, watch)).toMatchObject({ outcome: 'blocked', blocked: [{ repo: 'api', reason: 'conflict' }] });
  });

  it('merges only where the run has work: a repository it only took in from stays as the user has it', async () => {
    const dir = pair();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'api/own.txt': 'own\n' });
    const web = userCommits(join(dir, 'web'), { 'user.txt': 'user\n' });
    await iso.prepare(task(2, 'Next'), run, 'fresh', { takeIn: watching() });
    expect(tip(dir, 'web', run)).not.toBe(run.repos[1].baseRef);

    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });

    expect(git(join(dir, 'web'), 'rev-parse', 'HEAD')).toBe(web);
    expect(existsSync(join(dir, 'api', 'own.txt'))).toBe(true);
  });

  it('merges none of them where one would bring back what the user took off its branch', async () => {
    const dir = pair();
    const iso = isolation();
    const run = await iso.startRun(dir);
    userCommits(join(dir, 'web'), { 'user.txt': 'user\n' }, 'Too early');
    await land(iso, run, 1, { 'api/own.txt': 'own\n', 'web/own.txt': 'own\n' });
    git(join(dir, 'web'), 'reset', '-q', '--hard', 'HEAD~1');
    const heads = () => ['api', 'web'].map((name) => git(join(dir, name), 'rev-parse', 'HEAD'));
    const before = heads();

    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'blocked', blocked: [{ repo: 'web', reason: 'dropped-commits', files: [], branch: 'main', commits: ['Too early'] }] });
    expect(heads()).toEqual(before);
  });

  it('has a task read a repository it does not declare as the run last took it in, without a sibling\'s work', async () => {
    const dir = pair();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'web/sibling.txt': 'sibling\n' });
    userCommits(join(dir, 'web'), { 'user.txt': 'user\n' });

    const reader = { ...task(2, 'Reads web'), repos: ['api'] };
    const { cwd } = await iso.prepare(reader, run, 'fresh', { takeIn: watching() });

    expect({ user: existsSync(join(cwd, 'web', 'user.txt')), sibling: existsSync(join(cwd, 'web', 'sibling.txt')) }).toEqual({ user: true, sibling: false });
    write(cwd, { 'api/own.txt': 'own\n' });
    expect(await iso.integrate(reader, run)).toBe('merged');

    // The checkout it read goes once no task reads it any more.
    const read = () => readdirSync(join(dir, '.ordewell', 'worktrees', run.id, 'snapshots'));
    expect(read()).toEqual([`web@${git(join(dir, 'web'), 'rev-parse', 'HEAD')}`]);
    const newer = userCommits(join(dir, 'web'), { 'more.txt': 'more\n' });
    const later = await iso.prepare({ ...task(3, 'Reads it later'), repos: ['api'] }, run, 'fresh', { takeIn: watching() });
    expect(existsSync(join(later.cwd, 'web', 'more.txt'))).toBe(true);
    expect(read()).toEqual([`web@${newer}`]);
  });

  it('leaves a child plan\'s run as it is', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    const { cwd } = await iso.prepare(task(1, 'Delegated'), run);
    const child = await iso.startRun(cwd, dir);
    userCommits(cwd, { 'user.txt': 'user\n' });
    const watch = watching();
    const next = await iso.prepare(task(1, 'Of the child'), child, 'fresh', { takeIn: watch });
    expect({ said: watch.said, there: existsSync(join(next.cwd, 'user.txt')) }).toEqual({ said: [], there: false });
  });
});

describe.skipIf(!hasGit)('WorktreeIsolation: a crash while the user\'s new commits are taken in', () => {
  /** The run as the session's file had it when the process died, `at` one of its git calls. */
  async function crashed(at: (args: string[]) => boolean): Promise<{ dir: string; saved: IsolationRun; tipAfter: string; before: string }> {
    const dir = repo();
    const first = isolation();
    const run = await first.startRun(dir);
    await land(first, run, 1, { 'a.txt': 'a\n' });
    userCommits(dir, { 'user.txt': 'user\n' });
    const before = git(dir, 'rev-parse', integrationOf(run));
    let saved = JSON.stringify(run);
    const { exec, crashed: died } = crashAt((args) => at(args));
    const watch: TakeInWatch = { persist: () => { saved = JSON.stringify(run); }, took: () => undefined };
    void isolation({ execFileImpl: exec }).prepare(task(2, 'Next'), run, 'fresh', { takeIn: watch });
    await expect.poll(died, { timeout: 20_000 }).toBe(true);
    return { dir, saved: JSON.parse(saved) as IsolationRun, before, tipAfter: git(dir, 'rev-parse', integrationOf(run)) };
  }

  it('between the record and the merge: nothing was taken in, and the next start takes it in once', async () => {
    const { dir, saved, before, tipAfter } = await crashed((args) => args.includes('update-ref'));
    expect(tipAfter).toBe(before);
    expect(saved.baseTakeIns!['.']).toHaveLength(1);
    const iso = isolation();
    expect(filesIn(await iso.reviewDiff(saved))).toEqual(['a.txt']);

    await iso.pruneOrphans(saved);
    const next = await iso.prepare(task(2, 'Next'), saved, 'fresh', { takeIn: watching() });

    expect(existsSync(join(next.cwd, 'user.txt'))).toBe(true);
    expect(saved.baseTakeIns!['.'].map(({ merge }) => merge)).toEqual([git(dir, 'rev-parse', integrationOf(saved))]);
    expect(filesIn(await iso.reviewDiff(saved))).toEqual(['a.txt']);
  });

  it('after the merge: the record names it already', async () => {
    let moved = false;
    const { dir, saved, before, tipAfter } = await crashed((args) => {
      if (moved) return true;
      moved = args.includes('update-ref');
      return false;
    });
    expect(tipAfter).not.toBe(before);
    expect(saved.baseTakeIns!['.'].map(({ merge }) => merge)).toEqual([tipAfter]);

    const iso = isolation();
    await iso.pruneOrphans(saved);
    expect(git(dir, 'rev-parse', integrationOf(saved))).toBe(tipAfter);
    expect(filesIn(await iso.reviewDiff(saved))).toEqual(['a.txt']);
    await land(iso, saved, 3, { 'b.txt': 'b\n' });
    expect(files(dir, integrationOf(saved))).toEqual(['README.md', 'a.txt', 'b.txt', 'user.txt']);
    expect(await iso.mergeIntoCheckedOut(saved, watching())).toEqual({ outcome: 'merged' });
  });
});

describe.skipIf(!hasGit)('WorktreeIsolation: two sessions in one repository take in what the other merged', () => {
  it('has each build on the other\'s merged work, and each review only its own', async () => {
    const dir = repo();
    const [one, two] = [isolation(), isolation()];
    const [a, b] = [await one.startRun(dir), await two.startRun(dir)];
    await land(one, a, 1, { 'a.txt': 'a\n' });
    await land(two, b, 1, { 'b.txt': 'b\n' });
    expect(await one.mergeIntoCheckedOut(a, watching())).toEqual({ outcome: 'merged' });

    const next = await two.prepare(task(2, 'Next'), b, 'fresh', { takeIn: watching() });
    expect(readFileSync(join(next.cwd, 'a.txt'), 'utf8')).toBe('a\n');
    write(next.cwd, { 'a.txt': 'a, and more of b\n' });
    expect(await two.integrate(task(2, 'Next'), b)).toBe('merged');
    expect(filesIn(await two.reviewDiff(b))).toEqual(['a.txt', 'b.txt']);
    expect(await two.reviewDiff(b)).toContain('-a\n+a, and more of b');

    expect(await two.mergeIntoCheckedOut(b, watching())).toEqual({ outcome: 'merged' });
    await land(one, a, 2, { 'c.txt': 'c\n' });
    // `a.txt` is as the other session left it on the user's branch: no change of this run's is left in it to review.
    expect(filesIn(await one.reviewDiff(a))).toEqual(['c.txt']);
    expect(await one.mergeIntoCheckedOut(a, watching())).toEqual({ outcome: 'merged' });
    expect(files(dir, 'HEAD')).toEqual(['README.md', 'a.txt', 'b.txt', 'c.txt']);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('merges and takes in at the same moment, and both sessions end whole', async () => {
    const dir = repo();
    const [one, two] = [isolation(), isolation()];
    const [a, b] = [await one.startRun(dir), await two.startRun(dir)];
    await land(one, a, 1, { 'a.txt': 'a\n' });
    await land(two, b, 1, { 'b.txt': 'b\n' });
    userCommits(dir, { 'user.txt': 'user\n' });

    const [merged] = await Promise.all([
      one.mergeIntoCheckedOut(a, watching()),
      two.prepare(task(2, 'Next'), b, 'fresh', { takeIn: watching() }),
      two.prepare(task(3, 'Other'), b, 'fresh', { takeIn: watching() }),
    ]);

    expect(merged).toEqual({ outcome: 'merged' });
    expect(filesIn(await two.reviewDiff(b))).toEqual(['b.txt']);
    expect(await two.mergeIntoCheckedOut(b, watching())).toEqual({ outcome: 'merged' });
    expect(files(dir, 'HEAD')).toEqual(['README.md', 'a.txt', 'b.txt', 'user.txt']);
    expect({ status: git(dir, 'status', '--porcelain'), lock: existsSync(join(dir, '.git', CHECKOUT_LOCK)) }).toEqual({ status: '', lock: false });
  });

  it('does not wait for a session that is merging, and looks again at the next start', async () => {
    const dir = repo();
    let looked = 0;
    const iso = isolation({ execFileImpl: (file, args, opts) => { if (args.includes('merge-tree')) looked++; return defaultExecFile(file, args, opts); } });
    const run = await iso.startRun(dir);
    userCommits(dir, { 'user.txt': 'user\n' });
    const other = await takeCheckouts([join(dir, '.git', CHECKOUT_LOCK)]);
    if ('busy' in other) throw new Error('the turn was not free');
    const watch = watching();
    await iso.prepare(task(1, 'One'), run, 'fresh', { takeIn: watch });
    expect({ said: watch.said, looked }).toEqual({ said: [], looked: 0 });

    other.release();
    await iso.prepare(task(2, 'Two'), run, 'fresh', { takeIn: watch });
    expect(watch.said).toEqual([[{ repo: '.', branch: 'main', commits: 1 }]]);
  });
});
