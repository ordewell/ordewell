// Part of GitWorktreeIsolation: split by describe so CI's shards (vitest splits by file) balance. Helpers: gitWorktreeIsolationKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fakeConfig, removeDir } from '../../testing';
import { hasGit, create, task, roots, repo, worktreePaths } from './gitWorktreeIsolationKit';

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
});
