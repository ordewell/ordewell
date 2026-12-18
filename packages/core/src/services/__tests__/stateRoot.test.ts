import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { isTaskWorkspaceOf, removableUnder, samePlace } from '../stateRoot';
import { savedRunFault } from '../savedRunCheck';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';

/*
 * A folder can have two names: a link to it, or on Windows its 8.3 short name
 * (`C:\Users\RUNNER~1\...` for `C:\Users\runneradmin\...`). The file system
 * gives the long name for what exists, and nothing for what does not, so a
 * path that is gone must still be read under the same name as one that is
 * there. A link here stands for the short name, which only Windows can make.
 */

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A fresh folder, its long name and a second name for it. */
function twoNames(): { long: string; short: string; top: string } {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-stateroot-')));
  made.push(top);
  const long = join(top, 'long-name');
  mkdirSync(long);
  const short = join(top, 'SHORT~1');
  symlinkSync(long, short, 'dir');
  return { long, short, top };
}

describe.skipIf(process.platform === 'win32')('isTaskWorkspaceOf, a folder by two names', () => {
  it('takes a task worktree that is gone, under a state root named by its other name', () => {
    const { short } = twoNames();
    mkdirSync(join(short, '.ordewell', 'worktrees'), { recursive: true });

    expect(isTaskWorkspaceOf(short, join(short, '.ordewell', 'worktrees', 'run00001', '1-x'))).toBe(true);
  });

  it('refuses a code root outside the worktrees folder, by either name', () => {
    const { long, short, top } = twoNames();
    mkdirSync(join(long, '.ordewell', 'worktrees'), { recursive: true });

    expect(isTaskWorkspaceOf(short, join(top, 'elsewhere', '1-x'))).toBe(false);
    expect(isTaskWorkspaceOf(short, join(long, 'src'))).toBe(false);
    expect(isTaskWorkspaceOf(short, join(long, '.ordewell', 'worktrees'))).toBe(false);
    expect(isTaskWorkspaceOf(short, join(short, '.ordewell', 'worktrees', '..', '..', 'src'))).toBe(false);
  });

  it('refuses a code root through a link in the worktrees folder that leads out, there or gone', () => {
    const { long, short, top } = twoNames();
    const worktrees = join(long, '.ordewell', 'worktrees');
    mkdirSync(worktrees, { recursive: true });
    mkdirSync(join(top, 'outside'));
    symlinkSync(join(top, 'outside'), join(worktrees, 'run00001'), 'dir');

    expect(isTaskWorkspaceOf(short, join(short, '.ordewell', 'worktrees', 'run00001'))).toBe(false);
    expect(isTaskWorkspaceOf(short, join(short, '.ordewell', 'worktrees', 'run00001', '1-gone'))).toBe(false);
  });

  /*
   * On POSIX the file system follows a link before the `..` after it, so
   * `<task>/up/..` with `up` a link to the checkout's `src` is the checkout
   * itself, though by its name it is the task worktree.
   */
  it('refuses a code root that leaves the worktrees folder by a link and `..`', () => {
    const { long, short } = twoNames();
    const task = join(long, '.ordewell', 'worktrees', 'run00001', '1-x');
    mkdirSync(task, { recursive: true });
    mkdirSync(join(long, 'src'));
    symlinkSync(join(long, 'src'), join(task, 'up'), 'dir');

    expect(isTaskWorkspaceOf(short, `${task}/up/..`)).toBe(false);
    expect(isTaskWorkspaceOf(short, `${task}/up/../proj`)).toBe(false);
    expect(isTaskWorkspaceOf(short, `${task}/up/../gone`)).toBe(false);
  });

  it('refuses a code root that leaves by a link out of the workspace and `..`, there or gone', () => {
    const { long, short, top } = twoNames();
    const task = join(long, '.ordewell', 'worktrees', 'run00001', '1-x');
    mkdirSync(task, { recursive: true });
    mkdirSync(join(top, 'elsewhere'));
    mkdirSync(join(top, 'outside'));
    symlinkSync(join(top, 'elsewhere'), join(task, 'evil'), 'dir');

    expect(isTaskWorkspaceOf(short, `${task}/evil/../outside`)).toBe(false);
    expect(isTaskWorkspaceOf(short, `${task}/evil/../proj`)).toBe(false);
  });

  it('refuses a `..` after a link that leads nowhere yet, which cannot be named until it does', () => {
    const { long, short, top } = twoNames();
    const task = join(long, '.ordewell', 'worktrees', 'run00001', '1-x');
    mkdirSync(task, { recursive: true });
    symlinkSync(join(top, 'later', 'deep'), join(task, 'dangle'), 'dir');

    expect(isTaskWorkspaceOf(short, `${task}/dangle/..`)).toBe(false);
    expect(isTaskWorkspaceOf(short, `${task}/gone/../1-y`)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('samePlace', () => {
  it('is one folder by its two names, there or gone', () => {
    const { long, short } = twoNames();

    expect(samePlace(short, long)).toBe(true);
    expect(samePlace(join(short, 'gone', 'deeper'), join(long, 'gone', 'deeper'))).toBe(true);
  });

  it('is not a folder beside, above or below it', () => {
    const { long, short, top } = twoNames();

    expect(samePlace(short, top)).toBe(false);
    expect(samePlace(join(short, 'gone'), long)).toBe(false);
    expect(samePlace(join(short, 'gone'), join(top, 'gone'))).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('savedRunFault, a child read under the other name of its roots', () => {
  /** A child's run whose code root is one of its root's task worktrees, the workspace named `root`. */
  function childRun(root: string): IsolationRun {
    const codeRoot = join(root, '.ordewell', 'worktrees', 'parentrun', '1-delegated');
    return {
      id: 'childrun', workspaceRoot: codeRoot, stateRoot: root,
      repos: [{ path: '.', root: codeRoot, baseRef: 'abc', baseBranch: 'main', integrationBranch: 'ordewell/childrun/integration' }],
      shared: [], sharedRepos: [], carried: {}, tasks: {},
    } as unknown as IsolationRun;
  }

  it('takes a child whose delegated worktree is gone, its roots saved by the other name', () => {
    const { long, short } = twoNames();
    mkdirSync(join(long, '.ordewell', 'worktrees'), { recursive: true });

    expect(savedRunFault(childRun(short), { stateRoot: long })).toBeNull();
    expect(savedRunFault(childRun(short), { stateRoot: long, workspaceRoot: childRun(long).workspaceRoot })).toBeNull();
  });

  it('still refuses a child of another workspace', () => {
    const { long, top } = twoNames();
    mkdirSync(join(long, '.ordewell', 'worktrees'), { recursive: true });
    const other = join(top, 'other');
    mkdirSync(other);

    expect(savedRunFault(childRun(other), { stateRoot: long })).toBe('it names another state root');
    expect(savedRunFault({ ...childRun(other), stateRoot: long }, { stateRoot: long })).toBe('it names another code root');
  });

  it('refuses a child whose saved code root leaves its worktree by a link and `..`', () => {
    const { long } = twoNames();
    const task = childRun(long).workspaceRoot;
    mkdirSync(task, { recursive: true });
    mkdirSync(join(long, 'src'));
    symlinkSync(join(long, 'src'), join(task, 'up'), 'dir');
    const run = { ...childRun(long), workspaceRoot: `${task}/up/..` };

    expect(savedRunFault(run, { stateRoot: long, workspaceRoot: task })).toBe('it names another code root');
    expect(savedRunFault(run, { stateRoot: long })).toBe('it names another code root');
  });
});

describe.skipIf(process.platform === 'win32')('removableUnder, an entry named through a link and `..`', () => {
  it('takes an entry of a task folder, and refuses one a link and `..` put outside the worktrees folder', () => {
    const { long, top } = twoNames();
    const task = join(long, '.ordewell', 'worktrees', 'run00001', '1-x');
    mkdirSync(task, { recursive: true });
    mkdirSync(join(top, 'elsewhere'));
    mkdirSync(join(top, 'proj'));
    symlinkSync(join(top, 'elsewhere'), join(task, 'evil'), 'dir');

    expect(removableUnder(long, join(task, 'proj'))).toBe(true);
    expect(removableUnder(long, `${task}/evil/../proj`)).toBe(false);
    expect(removableUnder(long, `${task}/evil/..`)).toBe(false);
  });
});
