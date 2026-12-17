// Part of GitWorktreeIsolation: split by describe so CI's shards (vitest splits by file) balance. Helpers: gitWorktreeIsolationKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, sep } from 'path';
import { fakeConfig, removeDir } from '../../testing';
import type { GitExecFn } from '../GitWorktreeIsolation';
import { hasGit, create, task, roots, repo, worktreePaths, group, realpath, branches, git, lexists, execFileAsync } from './gitWorktreeIsolationKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

/**
 * Git for Windows removes a junction by walking into it and emptying what it
 * leads to, so a worktree is removed only once no link is left in it. A link
 * that will not go leaves the worktree alone (ADR-0010).
 */
describe.skipIf(!hasGit)('removing a worktree never walks a link', () => {
  /** Its `vendor/` is ignored, so what git reads of a worktree never reaches through a link a task put there. */
  function repoWithInstall(): string {
    const root = repo({ '.gitignore': 'node_modules/\nvendor\n', 'README.md': 'hi\n' });
    mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
    return root;
  }

  const stuck = (): never => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); };

  it('leaves the worktree and what its links lead to alone when a link will not unlink', async () => {
    const root = repoWithInstall();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), platform: 'win32', unlink: stuck });
    const run = await iso.startRun(root);
    const { cwd } = await iso.prepare(task(1, 'Stuck link'), run);
    expect(lstatSync(join(cwd, 'node_modules', 'left-pad')).isSymbolicLink()).toBe(true);

    const removal = await iso.release(run, 'task-1', { keep: false });

    expect(removal.refused).toEqual([expect.objectContaining({ worktree: cwd, reason: expect.stringContaining(join(cwd, 'node_modules', 'left-pad')) })]);
    expect(worktreePaths(root)).toContain(cwd);
    expect(lstatSync(join(cwd, 'node_modules', 'left-pad')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(run.tasks['task-1']).toBeDefined();
  });

  it('refuses over a link a task left outside the ones the bootstrap made', async () => {
    const root = repoWithInstall();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), platform: 'win32', unlink: stuck });
    const run = await iso.startRun(root);
    const { cwd } = await iso.prepare(task(1, 'Task link'), run);
    // The mirrored install is unlinked by name, so make the stuck one the task's own.
    mkdirSync(join(cwd, 'src'));
    symlinkSync(join(root, 'node_modules'), join(cwd, 'src', 'vendor'), 'dir');

    const removal = await iso.release(run, 'task-1', { keep: false });

    expect(removal.refused).toHaveLength(1);
    expect(worktreePaths(root)).toContain(cwd);
    expect(readFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
  });

  // The junction is what Git for Windows walks into; only a Windows host makes a real one.
  it.skipIf(process.platform !== 'win32')('on Windows removes a worktree holding junctions to the user\'s node_modules and leaves every file in them', async () => {
    const root = repoWithInstall();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(root);
    const { cwd } = await iso.prepare(task(1, 'Junctions'), run);
    mkdirSync(join(cwd, 'src'));
    symlinkSync(join(root, 'node_modules'), join(cwd, 'src', 'vendor'), 'junction');
    expect(lstatSync(join(cwd, 'src', 'vendor')).isSymbolicLink()).toBe(true);

    const removal = await iso.release(run, 'task-1', { keep: false });

    expect(removal.refused).toEqual([]);
    expect(existsSync(cwd)).toBe(false);
    expect(readFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
  });

  // A task owns its worktrees and can move the folder above them: the path stays lexically inside the run, and leads elsewhere.
  it.skipIf(process.platform === 'win32')('removes nothing through a task workspace a task replaced with a link out of the run', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const { cwd } = await iso.prepare({ ...task(1, 'Moved parent'), repos: ['api', 'web'] }, run);
    const outside = realpath(mkdtempSync(join(tmpdir(), 'ordewell-outside-')));
    roots.push(outside);
    // A real worktree copy out there, so git itself would work in it, holding a file git ignores.
    cpSync(cwd, join(outside, 'ws'), { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(outside, 'ws', 'api', '.env'), 'USER_DATA=1\n');
    renameSync(cwd, cwd + '.moved');
    symlinkSync(join(outside, 'ws'), cwd, 'dir');

    const removal = await iso.release(run, 'task-1', { keep: false });

    expect(removal.refused.length).toBeGreaterThan(0);
    expect(readFileSync(join(outside, 'ws', 'api', '.env'), 'utf8')).toBe('USER_DATA=1\n');
    expect(existsSync(join(outside, 'ws', 'web'))).toBe(true);
    expect(run.tasks['task-1']).toBeDefined();
  });

  it('stops at the first repo that refuses, and removes nothing of the ones after it', async () => {
    const dir = group();
    const left: string[] = [];
    let api = '';
    const iso = create({
      config: fakeConfig({ worktreeIsolation: true }), platform: 'win32',
      unlink: (target: string) => { if (target.startsWith(join(api, 'api'))) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); left.push(target); },
    });
    const run = await iso.startRun(dir);
    const { cwd } = await iso.prepare({ ...task(1, 'Two repos'), repos: ['api', 'web'] }, run);
    api = cwd;
    mkdirSync(join(cwd, 'api', 'src'));
    symlinkSync(join(dir, 'api', 'README.md'), join(cwd, 'api', 'src', 'stuck'), 'file');

    const removal = await iso.release(run, 'task-1', { keep: false });

    expect(removal.refused).toHaveLength(1);
    expect(removal.refused[0].worktree).toBe(join(cwd, 'api'));
    expect(existsSync(join(cwd, 'web'))).toBe(true);
    expect(branches(join(dir, 'web'))).toContain(run.tasks['task-1'].branch);
    expect(run.tasks['task-1']).toBeDefined();
  });

  // The workspace itself can be the link: only the link goes, and nothing a walk could reach beyond it.
  it.skipIf(process.platform === 'win32')('unlinks an unowned workspace that is a link, and walks nothing through it', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const { cwd } = await iso.prepare({ ...task(1, 'Owned'), repos: ['api'] }, run);
    const outside = realpath(mkdtempSync(join(tmpdir(), 'ordewell-outside-')));
    roots.push(outside);
    mkdirSync(join(outside, 'deep'));
    writeFileSync(join(outside, 'keep.txt'), 'USER_DATA\n');
    symlinkSync(join(outside, 'keep.txt'), join(outside, 'deep', 'nested'), 'file');
    symlinkSync(outside, join(dirname(cwd), '9-stray'), 'dir');

    const removal = await iso.discard(run, { integration: 'keep' });

    expect(removal.refused).toHaveLength(0);
    expect(lexists(join(dirname(cwd), '9-stray'))).toBe(false);
    expect(lexists(join(outside, 'deep', 'nested'))).toBe(true);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('USER_DATA\n');
  });

  it('stops an unowned cleanup at the first refusal, before later workspaces and the branch sweep', async () => {
    const dir = group();
    let first = '';
    const iso = create({
      config: fakeConfig({ worktreeIsolation: true }), platform: 'win32',
      unlink: (target: string) => { if (target.startsWith(first)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); },
    });
    const run = await iso.startRun(dir);
    const one = await iso.prepare({ ...task(1, 'First'), repos: ['api'] }, run);
    const two = await iso.prepare({ ...task(2, 'Second'), repos: ['api'] }, run);
    first = join(one.cwd, 'api');
    mkdirSync(join(first, 'src'));
    symlinkSync(join(dir, 'api', 'README.md'), join(first, 'src', 'stuck'), 'file');
    const branchesBefore = branches(join(dir, 'api'));
    // Their records are lost: both workspaces are now unowned.
    run.tasks = {};

    const removal = await iso.discard(run, { integration: 'keep' });

    expect(removal.refused).toHaveLength(1);
    expect(removal.refused[0].worktree).toBe(one.cwd);
    expect(existsSync(two.cwd)).toBe(true);
    expect(branches(join(dir, 'api'))).toEqual(branchesBefore);
  });

  it('stops at the first integration worktree that refuses, in discard, prune and handoff', async () => {
    const dir = group();
    let api = '';
    const iso = create({
      config: fakeConfig({ worktreeIsolation: true }), platform: 'win32',
      unlink: (target: string) => { if (target.startsWith(api)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); },
    });
    const run = await iso.startRun(dir);
    const { cwd } = await iso.prepare({ ...task(1, 'Owned'), repos: ['api', 'web'] }, run);
    const integration = join(dirname(cwd), 'integration');
    api = join(integration, 'api');
    for (const name of ['api', 'web']) git(join(dir, name), 'worktree', 'add', '-q', join(integration, name), `ordewell/${run.id}/integration`);
    mkdirSync(join(api, 'src'));
    symlinkSync(join(dir, 'api', 'README.md'), join(api, 'src', 'stuck'), 'file');

    await expect(iso.handoff(run)).rejects.toThrow(/left in place/);
    const pruned = await iso.pruneOrphans(run);
    expect(pruned.refused.map((r) => r.worktree)).toEqual([api]);
    const removal = await iso.discard(run, { integration: 'delete' });

    expect(removal.refused.map((r) => r.worktree)).toEqual([api]);
    expect(existsSync(join(integration, 'web'))).toBe(true);
    expect(existsSync(cwd)).toBe(true);
    expect(run.tasks['task-1']).toBeDefined();
    expect(branches(join(dir, 'api'))).toContain(`ordewell/${run.id}/integration`);
  });
  // Preserving runs git in the recorded worktree: a path a task made a link to another worktree must not be dereferenced for it.
  it.skipIf(process.platform === 'win32')('keeps nothing through a recorded worktree a task replaced with a link to another worktree', async () => {
    const root = repo();
    const cwds: string[] = [];
    const exec: GitExecFn = async (file, args, opts) => {
      cwds.push(opts.cwd ?? '');
      const { stdout, stderr } = await execFileAsync(file, args, { cwd: opts.cwd, env: opts.env });
      return { stdout: String(stdout), stderr: String(stderr) };
    };
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), execFileImpl: exec });
    const run = await iso.startRun(root);
    const one = await iso.prepare(task(1, 'Replaced'), run);
    const two = await iso.prepare(task(2, 'Other'), run);
    writeFileSync(join(two.cwd, 'other-work.txt'), 'not committed\n');
    const tipBefore = git(two.cwd, 'rev-parse', 'HEAD');
    git(root, 'worktree', 'remove', '--force', one.cwd);
    symlinkSync(two.cwd, one.cwd, 'dir');
    cwds.length = 0;

    const removal = await iso.release(run, 'task-1', { keep: false });

    expect(cwds.filter((cwd) => cwd === one.cwd || cwd.startsWith(one.cwd + sep))).toEqual([]);
    expect(removal.preserved).toEqual([]);
    expect(removal.refused.length).toBeGreaterThan(0);
    expect(git(two.cwd, 'rev-parse', 'HEAD')).toBe(tipBefore);
    expect(readFileSync(join(two.cwd, 'other-work.txt'), 'utf8')).toBe('not committed\n');
    expect(run.tasks['task-1']).toBeDefined();
  });

  it('stops an unowned cleanup when keeping a workspace\'s work fails, before later workspaces and the branch sweep', async () => {
    const root = repo();
    // Real git, except that a rescue commit fails, as it does for a repository with no identity set.
    const rescueFails: GitExecFn = async (file, args, opts) => {
      if (args.includes('--no-verify')) throw Object.assign(new Error('fatal: unable to auto-detect email address'), { stderr: 'fatal: unable to auto-detect email address', code: 128 });
      const { stdout, stderr } = await execFileAsync(file, args, { cwd: opts.cwd, env: opts.env });
      return { stdout: String(stdout), stderr: String(stderr) };
    };
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), execFileImpl: rescueFails });
    const run = await iso.startRun(root);
    const one = await iso.prepare(task(1, 'First'), run);
    const two = await iso.prepare(task(2, 'Second'), run);
    writeFileSync(join(one.cwd, 'unsaved.txt'), 'not committed\n');
    const branchesBefore = branches(root);
    // Their records are lost: both workspaces are now unowned.
    run.tasks = {};

    const removal = await iso.pruneOrphans(run);

    expect(removal.refused.map((r) => r.worktree)).toEqual([one.cwd]);
    expect(existsSync(one.cwd)).toBe(true);
    expect(existsSync(two.cwd)).toBe(true);
    expect(branches(root)).toEqual(branchesBefore);
  });

  it('stops an unowned cleanup at the repo whose work cannot be kept, running no git in the next repo of that workspace', async () => {
    const dir = group();
    let api = '';
    const cwds: string[] = [];
    // Real git, except that api's rescue commit fails; every directory git runs in is recorded.
    const exec: GitExecFn = async (file, args, opts) => {
      cwds.push(opts.cwd ?? '');
      if (args.includes('--no-verify') && (opts.cwd ?? '').startsWith(api)) throw Object.assign(new Error('fatal: unable to auto-detect email address'), { stderr: 'fatal: unable to auto-detect email address', code: 128 });
      const { stdout, stderr } = await execFileAsync(file, args, { cwd: opts.cwd, env: opts.env });
      return { stdout: String(stdout), stderr: String(stderr) };
    };
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), execFileImpl: exec });
    const run = await iso.startRun(dir);
    const one = await iso.prepare({ ...task(1, 'First'), repos: ['api', 'web'] }, run);
    api = join(one.cwd, 'api');
    const web = join(one.cwd, 'web');
    writeFileSync(join(api, 'unsaved.txt'), 'not committed\n');
    writeFileSync(join(web, 'unsaved.txt'), 'not committed\n');
    // Its record is lost: the workspace is now unowned.
    run.tasks = {};
    cwds.length = 0;

    const removal = await iso.pruneOrphans(run);

    expect(removal.refused.map((r) => r.worktree)).toEqual([api]);
    expect(cwds.filter((cwd) => cwd === web || cwd.startsWith(web + sep))).toEqual([]);
    expect(existsSync(api)).toBe(true);
    expect(readFileSync(join(web, 'unsaved.txt'), 'utf8')).toBe('not committed\n');
  });
});
