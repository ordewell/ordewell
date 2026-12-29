// Part of GitWorktreeIsolation: a run takes in what is new on the user's branch (ADR-0013). Helpers: gitWorktreeIsolationKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'fs';
import { join } from 'path';
import type { IsolationRun, IWorktreeIsolation } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig, removeDir } from '../../testing';
import { defaultExecFile } from '../gitExec';
import { hasGit, branches, create, git, task, roots, repo, integrationOf } from './gitWorktreeIsolationKit';
import { filesIn, landAfterTakeIn as land, userCommits, watching, write } from './baseTakeInKit';
import { nothingInTheWay } from './gitWorktreeRevertKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

const isolation = (): IWorktreeIsolation => create({ config: fakeConfig({ worktreeIsolation: true }) });

/** What a running task does by itself (ADR-0013): it commits, and takes in the integration branch with the merge its note names. */
function taskWorks(cwd: string, integration: string): void {
  write(cwd, { 'own.txt': 'own\n' });
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'Own work');
  git(cwd, 'merge', '-q', '--no-edit', integration);
}

describe.skipIf(!hasGit)('WorktreeIsolation: a run takes in what is new on the user\'s branch', () => {
  it('cuts the next worktree with it, and leaves it out of the run\'s review diff', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'a.txt': 'a\n' });
    userCommits(dir, { 'user.txt': 'user\n' });

    const next = await iso.prepare(task(2, 'Next'), run, 'fresh', { takeIn: watching() });

    expect({ user: existsSync(join(next.cwd, 'user.txt')), a: existsSync(join(next.cwd, 'a.txt')) }).toEqual({ user: true, a: true });
    expect(filesIn(await iso.reviewDiff(run))).toEqual(['a.txt']);
    expect(git(dir, 'log', '-1', '--format=%s', integrationOf(run))).toBe('Merge: main (take in new commits)');
  });

  describe('counts only the run\'s own work', () => {
    it('in the review diff, once the user merged part of it and went on', async () => {
      const dir = repo();
      const iso = isolation();
      const run = await iso.startRun(dir);
      await land(iso, run, 1, { 'a.txt': 'a\n' });
      expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
      userCommits(dir, { 'user.txt': 'user\n' });
      await land(iso, run, 2, { 'b.txt': 'b\n' });

      // The first task is still this run's, though the user's branch has it.
      expect(filesIn(await iso.reviewDiff(run))).toEqual(['a.txt', 'b.txt']);
    });

    it('in the review diff, over a line the user changed beside it', async () => {
      const dir = repo({ 'list.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
      const iso = isolation();
      const run = await iso.startRun(dir);
      await land(iso, run, 1, { 'list.txt': 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
      userCommits(dir, { 'list.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n' });
      await iso.prepare(task(2, 'Next'), run, 'fresh', { takeIn: watching() });

      const changed = (await iso.reviewDiff(run)).split('\n').filter((line) => /^[+-][^+-]/.test(line));
      expect(changed).toEqual(['-one', '+ONE']);
    });

    it('in a task\'s diff and the paths a verdict protects, live and landed, though it took the integration branch in', async () => {
      const dir = repo();
      const iso = isolation();
      const run = await iso.startRun(dir);
      const running = task(1, 'Running');
      const { cwd } = await iso.prepare(running, run, 'fresh', { takeIn: watching() });
      userCommits(dir, { 'package.json': '{}\n' });
      await iso.prepare(task(2, 'Next'), run, 'fresh', { takeIn: watching() });
      expect(existsSync(join(cwd, 'package.json'))).toBe(false);

      taskWorks(cwd, integrationOf(run));
      const names = async () => {
        const read = await iso.taskDiff!(run, 'task-1', { names: true });
        return read.available ? read.text.split('\0') : read.reason;
      };
      expect(await names()).toEqual(['own.txt']);
      expect(await iso.integrate(running, run)).toBe('merged');
      expect(await names()).toEqual(['own.txt']);
      expect(run.tasks['task-1'].repos['.'].change).toMatchObject({ files: 1, added: 1, removed: 0 });
    });

    it('when a landed task is reverted: what the user committed stays', async () => {
      const dir = repo();
      const iso = isolation();
      const run = await iso.startRun(dir);
      await land(iso, run, 1, { 'a.txt': 'a\n' });
      userCommits(dir, { 'user.txt': 'user\n' });
      await land(iso, run, 2, { 'b.txt': 'b\n' });

      expect(await iso.revert(run, ['task-1'], nothingInTheWay)).toMatchObject({ outcome: 'reverted' });

      expect(git(dir, 'ls-tree', '--name-only', integrationOf(run)).split('\n')).toEqual(['README.md', 'b.txt', 'user.txt']);
      expect(filesIn(await iso.reviewDiff(run))).toEqual(['b.txt']);
    });

    it('when asked whether there is work to merge: a take-in alone is none', async () => {
      const dir = repo();
      const iso = isolation();
      const run = await iso.startRun(dir);
      const theirs = userCommits(dir, { 'user.txt': 'user\n' });
      const t = task(1, 'Changes nothing');
      await iso.prepare(t, run, 'fresh', { takeIn: watching() });
      expect(await iso.integrate(t, run)).toBe('merged');
      expect(git(dir, 'rev-parse', integrationOf(run))).not.toBe(theirs);

      expect(await iso.holdsUnmergedWork(run)).toBe(false);
      expect(await iso.userBranchHolds(run)).toBe(true);
      expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged', nothing: true });
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(theirs);

      // Even where the user has taken that commit back since.
      git(dir, 'reset', '-q', '--hard', 'HEAD~1');
      const before = git(dir, 'rev-parse', 'HEAD');
      expect(await iso.holdsUnmergedWork(run)).toBe(false);
      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged', nothing: true });
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(before);
      expect(existsSync(join(dir, 'user.txt'))).toBe(false);
      await iso.discard(run, { integration: 'delete-merged' });
      expect(branches(dir)).toEqual([]);
    });

    it('when all of it is merged and a take-in came after: no empty merge follows', async () => {
      const dir = repo();
      const iso = isolation();
      const run = await iso.startRun(dir);
      await land(iso, run, 1, { 'a.txt': 'a\n' });
      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
      const theirs = userCommits(dir, { 'user.txt': 'user\n' });
      await iso.prepare(task(2, 'Next'), run, 'fresh', { takeIn: watching() });

      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged', nothing: true });
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(theirs);
    });
  });

  it('merges into the user\'s branch on top of their commits, which stay its first-parent line', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'a.txt': 'a\n' });
    const theirs = userCommits(dir, { 'user.txt': 'user\n' });
    const watch = watching();

    expect(await iso.mergeIntoCheckedOut(run, watch)).toEqual({ outcome: 'merged' });

    expect(watch.said).toEqual([[{ repo: '.', branch: 'main', commits: 1 }]]);
    expect(git(dir, 'rev-parse', 'HEAD^1')).toBe(theirs);
    expect(git(dir, 'ls-files').split('\n')).toEqual(['README.md', 'a.txt', 'user.txt']);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('says once per call how many commits came, and nothing for a merge of its own work', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    for (const n of [1, 2, 3]) userCommits(dir, { [`user${n}.txt`]: 'user\n' });
    const watch = watching();
    await iso.prepare(task(1, 'One'), run, 'fresh', { takeIn: watch });
    await iso.prepare(task(2, 'Two'), run, 'fresh', { takeIn: watch });
    expect(watch.said).toEqual([[{ repo: '.', branch: 'main', commits: 3 }]]);

    await land(iso, run, 3, { 'a.txt': 'a\n' });
    expect(await iso.mergeIntoCheckedOut(run, watch)).toEqual({ outcome: 'merged' });
    const before = git(dir, 'rev-parse', integrationOf(run));
    await iso.prepare(task(4, 'Four'), run, 'fresh', { takeIn: watch });
    expect(watch.said).toHaveLength(1);
    expect(git(dir, 'rev-parse', integrationOf(run))).toBe(before);
  });

  describe('once the user takes a commit back that it took in', () => {
    /** The user commits `files`, the run takes that in and lands work of its own on top. */
    async function tookIn(files: Record<string, string>): Promise<{ dir: string; iso: IWorktreeIsolation; run: IsolationRun }> {
      const dir = repo();
      const iso = isolation();
      const run = await iso.startRun(dir);
      userCommits(dir, files, 'Too early');
      await land(iso, run, 1, { 'a.txt': 'a\n' });
      return { dir, iso, run };
    }

    it.each<[string, (dir: string) => void]>([
      ['reset away', (dir) => { git(dir, 'reset', '-q', '--hard', 'HEAD~1'); }],
      ['amended to say something else', (dir) => { write(dir, { 'user.txt': 'better\n' }); git(dir, 'commit', '-q', '-a', '--amend', '-m', 'Better'); }],
      ['amended to hold less', (dir) => { git(dir, 'rm', '-q', 'user.txt'); git(dir, 'commit', '-q', '--amend', '-m', 'Less'); }],
    ])('%s, it never comes back with nobody saying so: Merge all stops, and names it', async (_how, takesBack) => {
      const { dir, iso, run } = await tookIn({ 'user.txt': 'user\n', 'more.txt': 'more\n' });
      takesBack(dir);
      const before = [git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')];

      const stop = { repo: '.', reason: 'dropped-commits', files: [], branch: 'main', commits: ['Too early'] };
      expect(await iso.mergeBlocks!(run)).toEqual([stop]);
      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'blocked', blocked: [stop] });

      expect([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')]).toEqual(before);
      expect(filesIn(await iso.reviewDiff(run))).toEqual(['a.txt']);
    });

    it('undone to commit it again, better: it merges once what it held is back', async () => {
      const { dir, iso, run } = await tookIn({ 'user.txt': 'user\n' });
      git(dir, 'reset', '-q', '--soft', 'HEAD~1');
      expect(await iso.mergeIntoCheckedOut(run, watching())).toMatchObject({ outcome: 'blocked', blocked: [{ reason: 'dropped-commits' }] });
      const theirs = userCommits(dir, { 'more.txt': 'more\n' }, 'Now whole');

      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
      expect(git(dir, 'rev-parse', 'HEAD^1')).toBe(theirs);
      expect(git(dir, 'ls-files').split('\n')).toEqual(['README.md', 'a.txt', 'more.txt', 'user.txt']);
    });

    it.each<[string, (dir: string) => void]>([
      ['given another message', (dir) => { git(dir, 'commit', '-q', '--amend', '-m', 'Said better'); }],
      ['amended with what was forgotten', (dir) => { write(dir, { 'more.txt': 'more\n' }); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '--amend', '-m', 'Whole'); }],
      ['rebased onto what came from elsewhere', (dir) => {
        git(dir, 'checkout', '-q', '-b', 'elsewhere', 'HEAD~1');
        userCommits(dir, { 'more.txt': 'more\n' }, 'From elsewhere');
        git(dir, 'checkout', '-q', 'main');
        git(dir, 'rebase', '-q', 'elsewhere');
      }],
    ])('%s, nothing of it is gone, and Merge all goes through as it always did', async (_how, rewrites) => {
      const { dir, iso, run } = await tookIn({ 'user.txt': 'user\n' });
      rewrites(dir);
      const theirs = git(dir, 'rev-parse', 'HEAD');
      const files = git(dir, 'ls-files').split('\n');

      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
      expect(git(dir, 'rev-parse', 'HEAD^1')).toBe(theirs);
      expect(git(dir, 'ls-files').split('\n')).toEqual([...files, 'a.txt'].sort());
    });
  });

  it('asks git no more often after many take-ins', async () => {
    const dir = repo();
    let asked = 0;
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), execFileImpl: (file, args, opts) => { asked++; return defaultExecFile(file, args, opts); } });
    const run = await iso.startRun(dir);
    const asks = async (order: number): Promise<number> => {
      userCommits(dir, { 'user.txt': `${order}\n` });
      asked = 0;
      await iso.prepare(task(order, 'Next'), run, 'fresh', { takeIn: watching() });
      return asked;
    };
    await asks(1);
    const early = await asks(2);
    for (const order of [3, 4, 5]) await asks(order);
    expect(run.baseTakeIns!['.']).toHaveLength(5);
    expect(await asks(6)).toBe(early);
  });

  it('asks git no more often in a repository with many branches', async () => {
    const dir = repo();
    for (let i = 0; i < 40; i++) git(dir, 'branch', `topic-${i}`);
    let reflogs = 0;
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), execFileImpl: (file, args, opts) => { if (args.includes('-g')) reflogs++; return defaultExecFile(file, args, opts); } });
    const run = await iso.startRun(dir);
    userCommits(dir, { 'user.txt': 'user\n' });
    const watch = watching();
    await iso.prepare(task(1, 'One'), run, 'fresh', { takeIn: watch });
    expect(watch.said).toHaveLength(1);
    expect(reflogs).toBeLessThanOrEqual(2);
  });

  /** A run with a landed `README.md` edit, so that one of the user's to it conflicts. */
  async function started(): Promise<{ dir: string; iso: IWorktreeIsolation; run: IsolationRun; before: string; record: string }> {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n' });
    return { dir, iso, run, before: git(dir, 'rev-parse', integrationOf(run)), record: JSON.stringify({ ...run, tasks: {} }) };
  }

  /** The next task starts as it always did, and nothing of the run or the checkout moved. */
  async function staysAsItWas({ dir, iso, run, before, record }: Awaited<ReturnType<typeof started>>): Promise<void> {
    const [head, status, watch] = [git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain'), watching()];
    const next = await iso.prepare(task(2, 'Next'), run, 'fresh', { takeIn: watch });
    expect(git(next.cwd, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(dir, 'rev-parse', integrationOf(run))).toBe(before);
    expect({ said: watch.said, record: JSON.stringify({ ...run, tasks: {} }) }).toEqual({ said: [], record });
    expect([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')]).toEqual([head, status]);
  }

  describe('changes nothing and goes on', () => {
    it('where the user\'s commits conflict with the run\'s work, and takes them in once they no longer do', async () => {
      const at = await started();
      userCommits(at.dir, { 'README.md': 'from the user\n' });
      await staysAsItWas(at);
      userCommits(at.dir, { 'README.md': 'from the run\n', 'user.txt': 'user\n' });
      const watch = watching();
      await at.iso.prepare(task(3, 'Later'), at.run, 'fresh', { takeIn: watch });
      expect(watch.said).toEqual([[{ repo: '.', branch: 'main', commits: 2 }]]);
    });

    it.each(['.mcp.json', '.claude/settings.json', '.codex/config.toml'])('where they bring runner configuration (%s), which only a person\'s own start takes on', async (file) => {
      const at = await started();
      userCommits(at.dir, { [file]: '{}\n', 'user.txt': 'user\n' });
      await staysAsItWas(at);
    });

    it('where the branch was renamed, though a new one took its name', async () => {
      const at = await started();
      git(at.dir, 'branch', '-m', 'main', 'trunk');
      userCommits(at.dir, { 'user.txt': 'user\n' });
      await staysAsItWas(at);
      git(at.dir, 'checkout', '-q', '-b', 'main');
      userCommits(at.dir, { 'other.txt': 'other\n' });
      at.record = JSON.stringify({ ...at.run, tasks: {} });
      await staysAsItWas(at);
    });

    it('where another branch is checked out, or none, and the run\'s own was deleted', async () => {
      const at = await started();
      git(at.dir, 'checkout', '-q', '-b', 'feature');
      userCommits(at.dir, { 'user.txt': 'user\n' });
      await staysAsItWas(at);
      git(at.dir, 'branch', '-q', '-D', 'main');
      await staysAsItWas(at);
      git(at.dir, 'checkout', '-q', '--detach');
      await staysAsItWas(at);
    });

    it('where the branch was reset or rewritten below what the run knows', async () => {
      const at = await started();
      const start = git(at.dir, 'rev-parse', 'HEAD');
      write(at.dir, { 'user.txt': 'user\n' });
      git(at.dir, 'add', '-A');
      git(at.dir, 'commit', '-q', '--amend', '-m', 'Rewritten');
      expect(git(at.dir, 'rev-parse', 'HEAD')).not.toBe(start);
      await staysAsItWas(at);
    });
  });
});
