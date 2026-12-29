// Part of GitWorktreeIsolation: a run that conflicts with what is new on the user's branch, repaired on the run's side (ADR-0015). Helpers: branchRepairKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { IWorktreeIsolation } from '../../interfaces/IWorktreeIsolation';
import { defaultExecFile, type GitExecFn } from '../gitExec';
import type { WorktreeIsolationDeps } from '../GitWorktreeIsolation';
import { fakeConfig, removeDir } from '../../testing';
import { hasGit, create, git, roots, repo, pair, integrationOf, tip } from './gitWorktreeIsolationKit';
import { filesIn, landAfterTakeIn as land, userCommits, watching } from './baseTakeInKit';
import { handoffOf, taskIsolationsOf } from '../isolationRecord';
import { held, mergeBy } from './branchRepairKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

const isolation = (deps: Partial<WorktreeIsolationDeps> = {}): IWorktreeIsolation => create({ config: fakeConfig({ worktreeIsolation: true }), ...deps });

describe.skipIf(!hasGit)('WorktreeIsolation: a conflict with the user\'s branch', () => {
  it('is repaired on the run\'s side: Merge all is clean after it, and nothing of the user\'s was touched before', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n', 'own.txt': 'own\n' });
    const theirs = userCommits(dir, { 'README.md': 'from the user\n', 'user.txt': 'user\n' }, 'Say it my way');
    expect(await iso.mergeIntoCheckedOut(run, watching())).toMatchObject({ outcome: 'conflict', files: ['README.md'] });

    const repair = await held(iso, run, 2);
    expect(run.tasks[repair.id]).toMatchObject({ status: 'conflict', conflictRepo: '.', conflictFiles: ['README.md'] });
    const { cwd } = await iso.reopen(repair, run);
    mergeBy(cwd, integrationOf(run), { 'README.md': 'from the run and the user\n' });
    expect(await iso.verifyRepair(repair, run)).toEqual({ ok: true });
    expect(await iso.integrate(repair, run)).toBe('merged');

    expect({ head: git(dir, 'rev-parse', 'HEAD'), status: git(dir, 'status', '--porcelain') }).toEqual({ head: theirs, status: '' });
    expect(git(dir, 'merge-base', theirs, integrationOf(run))).toBe(theirs);
    // Only the run's own work, with how the conflict came out: `user.txt` is the user's.
    expect(filesIn(await iso.reviewDiff(run))).toEqual(['README.md', 'own.txt']);
    expect((await iso.handoff(run)).landed.find((t) => t.taskId === repair.id)?.repairedFiles).toEqual(['README.md']);
    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('from the run and the user\n');
    expect(await iso.findInHead(run)).toEqual(['task-1', repair.id]);
  });

  it('where one side deleted the file the other changed: what the agent decides is what lands', async () => {
    const dir = repo({ 'README.md': 'hello\n', 'old.txt': 'old\n' });
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'old.txt': 'the run still needs it\n' });
    git(dir, 'rm', '-q', 'old.txt');
    git(dir, 'commit', '-q', '-m', 'Drop the old file');
    const [conflict] = (await iso.branchConflicts!(run, ['.']))!;
    expect(conflict).toMatchObject({ branch: 'main', files: ['old.txt'], changedBy: ['task-1'], commits: ['Drop the old file'] });

    const repair = await held(iso, run, 2);
    const { cwd } = await iso.reopen(repair, run);
    mergeBy(cwd, integrationOf(run), { 'old.txt': 'the run still needs it\n' });
    expect(await iso.verifyRepair(repair, run)).toEqual({ ok: true });
    expect(await iso.integrate(repair, run)).toBe('merged');

    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
    expect(readFileSync(join(dir, 'old.txt'), 'utf8')).toBe('the run still needs it\n');
  });

  it('shows how each conflict was settled as the repair\'s own change, and nothing of what either side brought', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n', 'own.txt': 'own\n' });
    userCommits(dir, { 'README.md': 'from the user\n', 'user.txt': 'user\n' });
    const repair = await held(iso, run, 2);
    const { cwd } = await iso.reopen(repair, run);
    mergeBy(cwd, integrationOf(run), { 'README.md': 'both\n' });
    const live = await iso.taskDiff!(run, repair.id, {});
    // A sibling lands while it repairs: none of the repair's either.
    await land(iso, run, 3, { 'sibling.txt': 'sibling\n' });
    expect(await iso.integrate(repair, run)).toBe('merged');

    const landed = await iso.taskDiff!(run, repair.id, {});
    for (const diff of [live, landed]) expect(diff).toMatchObject({ available: true, text: expect.stringMatching(/^\[repo \.\] README\.md: \+1 -\d+\n$/) });
    expect(await iso.taskDiff!(run, repair.id, { path: 'README.md' })).toMatchObject({ text: expect.stringContaining('+both') });
    expect(run.tasks[repair.id].repos['.'].change).toMatchObject({ files: 1, added: 1 });
  });

  it('leaves nothing its agent changed out of the review: the user\'s line it overwrote, and a file that never conflicted', async () => {
    const dir = repo({ 'README.md': 'hello\n', 'other.txt': 'other\n' });
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n' });
    userCommits(dir, { 'README.md': 'from the user\n', 'user.txt': 'user\n' });
    const repair = await held(iso, run, 2);
    const { cwd } = await iso.reopen(repair, run);
    mergeBy(cwd, integrationOf(run), { 'README.md': 'from the run\n', 'other.txt': 'unasked\n', 'new.txt': 'unasked\n' });
    expect(await iso.integrate(repair, run)).toBe('merged');

    const review = await iso.reviewDiff(run);
    expect(filesIn(review)).toEqual(['README.md', 'new.txt', 'other.txt']);
    expect(review).toContain('-from the user\n+from the run');
  });

  it('counts what the user committed meanwhile as theirs too, where the agent merged that as well', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n' });
    userCommits(dir, { 'README.md': 'from the user\n' });
    const repair = await held(iso, run, 2);
    const { cwd } = await iso.reopen(repair, run);
    const later = userCommits(dir, { 'later.txt': 'later\n' });
    mergeBy(cwd, integrationOf(run), { 'README.md': 'both\n' });
    git(cwd, 'merge', '-q', '--no-edit', 'main');
    expect(await iso.integrate(repair, run)).toBe('merged');

    expect(run.baseTakeIns!['.'].map(({ theirs }) => theirs)).toEqual([later]);
    expect(filesIn(await iso.reviewDiff(run))).toEqual(['README.md']);
    expect(await iso.taskDiff!(run, repair.id, { names: true })).toMatchObject({ text: 'README.md' });
    expect(run.tasks[repair.id].repos['.'].change).toMatchObject({ files: 1 });
  });

  it('retried from the start after its repairs failed: what lands is still known as the user\'s commits', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n' });
    const theirs = userCommits(dir, { 'README.md': 'from the user\n', 'user.txt': 'user\n' });
    const repair = await held(iso, run, 2);
    const { cwd } = await iso.prepare(repair, run, 'fresh', { takeIn: watching() });
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('from the run\n');
    mergeBy(cwd, theirs, { 'README.md': 'both\n' });
    expect(await iso.integrate(repair, run)).toBe('merged');

    expect(run.baseTakeIns!['.'].map((takeIn) => takeIn.theirs)).toEqual([theirs]);
    expect(filesIn(await iso.reviewDiff(run))).toEqual(['README.md']);
    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
  });

  it('is taken back where git cannot say what its merge brought: the user\'s commits never count as the run\'s work', async () => {
    const dir = repo();
    let theirs = '';
    let broken = false;
    const exec: GitExecFn = (file, args, opts) => (broken && args.includes('--is-ancestor') && args.includes(theirs) ? Promise.reject(Object.assign(new Error('fatal: broken'), { code: 128, stderr: 'fatal: broken' })) : defaultExecFile(file, args, opts));
    const iso = isolation({ execFileImpl: exec });
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n' });
    theirs = userCommits(dir, { 'README.md': 'from the user\n' });
    const repair = await held(iso, run, 2);
    const { cwd } = await iso.reopen(repair, run);
    mergeBy(cwd, integrationOf(run), { 'README.md': 'both\n' });
    const before = git(dir, 'rev-parse', integrationOf(run));
    broken = true;
    expect(await iso.integrate(repair, run)).toBe('failed');
    expect(run.tasks[repair.id].landingError).toContain('what its merge took in');
    expect({ tip: git(dir, 'rev-parse', integrationOf(run)), landing: run.landing, took: run.baseTakeIns }).toEqual({ tip: before, landing: undefined, took: undefined });

    broken = false;
    expect(await iso.integrate(repair, run)).toBe('merged');
    expect(run.baseTakeIns!['.']).toHaveLength(1);
  });

  it('is not reverted, since that would take the user\'s own commits back, and the tasks before it still are', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n' });
    await land(iso, run, 2, { 'other.txt': 'other\n' });
    userCommits(dir, { 'README.md': 'from the user\n', 'user.txt': 'user\n' });
    const repair = await held(iso, run, 3);
    const { cwd } = await iso.reopen(repair, run);
    mergeBy(cwd, integrationOf(run), { 'README.md': 'both\n' });
    expect(await iso.integrate(repair, run)).toBe('merged');

    const watch = { persist: () => undefined, refusal: () => null, settled: () => undefined };
    expect(await iso.revert(run, [repair.id], watch)).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('your own commits') });
    expect(handoffOf(run) && taskIsolationsOf(run)[repair.id]).not.toHaveProperty('revertible');
    expect(await iso.revert(run, ['task-2'], watch)).toMatchObject({ outcome: 'reverted' });
    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
    expect(git(dir, 'ls-files').split('\n')).toEqual(['README.md', 'user.txt']);
  });

  it('settled by the user with git instead: their word stands, and nothing is left to merge', async () => {
    const dir = repo();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'README.md': 'from the run\n' });
    userCommits(dir, { 'README.md': 'from the user\n' });
    const before = git(dir, 'rev-parse', integrationOf(run));
    const repair = await held(iso, run, 2);
    const { cwd } = await iso.reopen(repair, run);
    mergeBy(dir, before, { 'README.md': 'as the user has it\n' });
    mergeBy(cwd, integrationOf(run), { 'README.md': 'as the agent has it\n' });
    expect(await iso.integrate(repair, run)).toBe('merged');

    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged', nothing: true });
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('as the user has it\n');
    expect(await iso.findInHead(run)).toEqual(['task-1', repair.id]);
  });
});

describe.skipIf(!hasGit)('WorktreeIsolation: a conflict with the user\'s branch in a repository group', () => {
  it('is repaired in each repository that has one, and the others come with it untouched', async () => {
    const dir = pair();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'api/api.txt': 'from the run\n', 'web/own.txt': 'own\n' });
    userCommits(join(dir, 'api'), { 'api.txt': 'from the user\n' });
    userCommits(join(dir, 'web'), { 'user.txt': 'user\n' });
    expect(await iso.mergeIntoCheckedOut(run, watching())).toMatchObject({ outcome: 'blocked', blocked: [{ repo: 'api', reason: 'conflict' }] });
    const web = tip(dir, 'web', run);

    const repair = await held(iso, run, 2, ['api']);
    expect(run.tasks[repair.id]).toMatchObject({ conflictRepo: 'api', repairedFiles: ['api/api.txt'] });
    const { cwd } = await iso.reopen(repair, run);
    // It reads the other repository as the run has it, and has no branch there to write.
    expect(readFileSync(join(cwd, 'web', 'own.txt'), 'utf8')).toBe('own\n');
    expect(Object.keys(run.tasks[repair.id].repos)).toEqual(['api']);
    mergeBy(join(cwd, 'api'), integrationOf(run), { 'api.txt': 'both\n' });
    expect(await iso.verifyRepair(repair, run)).toEqual({ ok: true });
    expect(await iso.integrate(repair, run)).toBe('merged');

    expect(tip(dir, 'web', run)).toBe(web);
    expect(filesIn(await iso.reviewDiff(run))).toEqual(['api/api.txt', 'web/own.txt']);
    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
    expect(readFileSync(join(dir, 'api', 'api.txt'), 'utf8')).toBe('both\n');
  });

  it('in two repositories at once: one repair, which lands in both or in neither', async () => {
    const dir = pair();
    const iso = isolation();
    const run = await iso.startRun(dir);
    await land(iso, run, 1, { 'api/api.txt': 'from the run\n', 'web/web.txt': 'from the run\n' });
    userCommits(join(dir, 'api'), { 'api.txt': 'from the user\n' });
    userCommits(join(dir, 'web'), { 'web.txt': 'from the user\n' });
    const before = [tip(dir, 'api', run), tip(dir, 'web', run)];
    const repair = await held(iso, run, 2, ['api', 'web']);
    const { cwd } = await iso.reopen(repair, run);
    mergeBy(join(cwd, 'api'), integrationOf(run), { 'api.txt': 'both\n' });
    expect(await iso.verifyRepair(repair, run)).toEqual({ ok: false, reason: 'not-merged', repo: 'web' });
    expect(await iso.integrate(repair, run)).toBe('conflict');
    expect([tip(dir, 'api', run), tip(dir, 'web', run)]).toEqual(before);

    mergeBy(join(cwd, 'web'), integrationOf(run), { 'web.txt': 'both\n' });
    expect(await iso.integrate(repair, run)).toBe('merged');
    expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
    expect(['api', 'web'].map((name) => readFileSync(join(dir, name, `${name}.txt`), 'utf8'))).toEqual(['both\n', 'both\n']);
  });
});
