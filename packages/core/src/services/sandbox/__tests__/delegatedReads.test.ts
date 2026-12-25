import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delegatedReads } from '../delegatedReads';

/** What a child plan's sealed runs read of the user's checkout, and what a repository cannot add to it. */
describe('the reads of a child plan beyond its worktree', () => {
  let base: string;
  let checkout: string;
  let codeRoot: string;
  const dir = (...parts: string[]) => { mkdirSync(join(...parts), { recursive: true }); return join(...parts); };
  const link = (target: string, at: string) => symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  /** A repository that ignores its installs, as one with any does. */
  const init = (...parts: string[]) => {
    const at = dir(...parts);
    git(at, 'init', '-q');
    writeFileSync(join(at, '.gitignore'), 'node_modules\n.venv\nvendor\n');
    git(at, 'add', '.gitignore');
  };
  const reads = (repos: string[] = ['.']) => delegatedReads(codeRoot, { stateRoot: checkout, repos: () => repos });

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-delegated-reads-')));
    checkout = dir(base, 'checkout');
    codeRoot = dir(checkout, '.ordewell', 'worktrees', 'run', '1-part');
    init(checkout);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("names the repository's git directory and its installs, a workspace package's included", async () => {
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["packages/*"]}');
    for (const at of ['node_modules', 'packages/a/node_modules', '.venv', 'vendor']) dir(checkout, at);
    writeFileSync(join(checkout, '.env'), 'TOKEN=x\n');
    expect(await reads()).toEqual({
      git: [join(checkout, '.git')],
      installs: [join(checkout, 'node_modules'), join(checkout, '.venv'), join(checkout, 'vendor'), join(checkout, 'packages', 'a', 'node_modules')],
    });
  });

  describe('in a repository group', () => {
    beforeEach(() => {
      rmSync(join(checkout, '.git'), { recursive: true });
      for (const repo of ['api', 'web', 'vendor']) init(checkout, repo);
      for (const at of ['node_modules', 'api/node_modules', 'web/node_modules']) dir(checkout, at);
      dir(codeRoot, 'api');
      dir(codeRoot, 'web');
    });

    it("names each repository's own, and the install at the group's root", async () => {
      expect(await reads(['api', 'web'])).toEqual({
        git: [join(checkout, 'api', '.git'), join(checkout, 'web', '.git')],
        installs: [join(checkout, 'node_modules'), join(checkout, 'api', 'node_modules'), join(checkout, 'web', 'node_modules')],
      });
    });

    it('names nothing of a repository the delegated task was given no worktree of, one called vendor included', async () => {
      link(dir(base, 'snapshot'), join(codeRoot, 'vendor'));
      expect(await reads(['api', 'vendor'])).toEqual({
        git: [join(checkout, 'api', '.git')],
        installs: [join(checkout, 'node_modules'), join(checkout, 'api', 'node_modules')],
      });
    });
  });

  it('leaves out a folder that is a repository of its own', async () => {
    init(checkout, 'vendor');
    init(checkout, '.venv');
    expect((await reads()).installs).toEqual([]);
  });

  it('leaves out a folder the checkout tracks, whatever the worktree still holds of it', async () => {
    // No vendor in the code root: a task of the child removed it there.
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["src"]}');
    for (const at of ['vendor/lib', 'src/node_modules/app', 'node_modules/dep']) writeFileSync(join(dir(checkout, at), 'index.js'), '');
    git(checkout, 'add', '-f', 'vendor', 'src');
    expect((await reads()).installs).toEqual([join(checkout, 'node_modules')]);
  });

  it.each([
    // What APFS folds and git does not; a file system that keeps them apart has two folders, and the install is not the tracked one.
    ['an accent written as two characters', 'cafe\u0301', 'caf\u00e9'],
    ['a letter whose case only the file system folds', '\u017frc', 'src'],
    ['another case', 'Src', 'src'],
  ])('leaves out a folder the checkout tracks under %s', async (_, spelling, folder) => {
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({ workspaces: [folder, spelling] }));
    writeFileSync(join(dir(checkout, folder, 'node_modules', 'app'), 'index.js'), 'live');
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: checkout, input: 'committed', encoding: 'utf8' }).trim();
    git(checkout, '-c', 'core.precomposeunicode=false', '-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${spelling}/node_modules/app/index.js`);
    // An accented folder is never named, and neither is one that differs in case alone, even where they are two.
    const apart = !existsSync(join(checkout, spelling));
    expect((await reads()).installs).toEqual(apart && folder === 'src' && spelling !== 'Src' ? [join(checkout, folder, 'node_modules')] : []);
  });

  it.skipIf(process.platform === 'win32')('leaves out a folder whose name holds a backslash, which Windows cannot hold', async () => {
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["src?"]}');
    writeFileSync(join(dir(checkout, 'src', 'node_modules', 'app'), 'index.js'), '');
    git(checkout, 'add', '-f', 'src');
    symlinkSync('src', join(checkout, 'src\\'));
    expect((await reads()).installs).toEqual([]);
  });

  it('leaves out a folder in a repository inside the checkout, and one with a clone in it', async () => {
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["mine/src"]}');
    init(checkout, 'mine');
    dir(checkout, 'mine', 'src', 'node_modules');
    init(checkout, 'vendor', 'acme', 'lib');
    dir(checkout, '.venv', 'src', '.ordewell', 'sessions');
    expect((await reads()).installs).toEqual([]);
  });

  it('leaves out a folder git does not ignore, which may be new source, and keeps an environment that ignores itself', async () => {
    writeFileSync(join(checkout, '.gitignore'), 'node_modules\n');
    dir(checkout, 'vendor');
    writeFileSync(join(dir(checkout, '.venv'), '.gitignore'), '*\n');
    expect((await reads()).installs).toEqual([join(checkout, '.venv')]);
  });

  it('leaves out a folder with new source in it that a pattern keeps, or that a repository says it ignores', async () => {
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["src"]}');
    writeFileSync(join(checkout, '.gitignore'), 'vendor/*\n!vendor/ours\n.ordewell-install\n');
    writeFileSync(join(dir(checkout, 'vendor', 'ours'), 'new.go'), '');
    writeFileSync(join(dir(checkout, 'src', 'node_modules', 'app'), 'index.js'), '');
    expect((await reads()).installs).toEqual([]);
  });

  it.each(['node_modules/acme', 'node_modules/@acme/lib', 'vendor/github.com/acme/lib'])('leaves out an install with a clone at %s', async (at) => {
    init(checkout, at);
    expect((await reads()).installs).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('runs no git the repository holds, whatever the PATH (Windows seals nothing, so asks nothing)', async () => {
    dir(checkout, 'node_modules');
    writeFileSync(join(checkout, 'git'), `#!/bin/sh\ntouch '${join(base, 'ran')}'\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `:.:${process.env.PATH}`);
    expect((await reads()).installs).toEqual([join(checkout, 'node_modules')]);
    expect(existsSync(join(base, 'ran'))).toBe(false);
  });

  it("starts nothing the repository's config names, and takes no answer from an index it cannot read whole", async () => {
    // A sparse index whose tree is missing: expanding it fetches from the remote, by a program its config names.
    const ran = join(base, 'ran');
    for (const at of ['vendor/lib', 'kept']) writeFileSync(join(dir(checkout, at), 'a.txt'), at);
    git(checkout, 'add', '-f', 'vendor', 'kept');
    git(checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'one');
    git(checkout, 'sparse-checkout', 'set', '--cone', '--sparse-index', 'kept');
    writeFileSync(join(dir(checkout, 'vendor'), '.env'), 'TOKEN=x');
    const tree = execFileSync('git', ['rev-parse', 'HEAD:vendor'], { cwd: checkout, encoding: 'utf8' }).trim();
    rmSync(join(checkout, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
    for (const [key, value] of [['remote.origin.url', base], ['remote.origin.promisor', 'true'], ['remote.origin.uploadpack', `touch '${ran.split('\\').join('/')}';`], ['core.fsmonitor', `touch '${ran.split('\\').join('/')}';`]]) {
      git(checkout, 'config', key, value);
    }
    expect((await reads()).installs).toEqual([]);
    expect(existsSync(ran)).toBe(false);
  });

  it('names no install where git cannot say what the checkout tracks', async () => {
    dir(checkout, 'node_modules');
    writeFileSync(join(checkout, '.git', 'index'), 'not an index');
    expect((await reads()).installs).toEqual([]);
  });

  it("stops at a number of installs a sandbox starts promptly with, the repository's own first", async () => {
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["packages/*"]}');
    for (let i = 0; i < 200; i += 1) dir(checkout, 'packages', `p${i}`, 'node_modules');
    dir(checkout, 'node_modules');
    const { installs } = await reads();
    expect(installs).toHaveLength(128);
    expect(installs[0]).toBe(join(checkout, 'node_modules'));
  });

  it('follows no link, whether the folder is one or a folder above it is', async () => {
    const outside = dir(base, 'outside');
    for (const at of ['node_modules', '.git', 'pkg/node_modules']) dir(outside, at);
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["linked"]}');
    link(join(outside, 'node_modules'), join(checkout, 'node_modules'));
    link(outside, join(checkout, 'vendor'));
    link(join(outside, 'pkg'), join(checkout, 'linked'));
    link(outside, join(checkout, 'repo'));
    expect(await reads(['repo'])).toEqual({ git: [], installs: [] });
  });

  it("names nothing under .ordewell, nor outside the checkout, whatever a manifest's globs say", async () => {
    dir(checkout, '.ordewell', 'sessions', 'node_modules');
    dir(base, 'sibling', 'node_modules');
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":[".ordewell/sessions",".ORDEWELL/sessions","../sibling","packages/../../sibling"]}');
    expect(await reads(['.', '.ordewell/worktrees/run/1-part', '../sibling'])).toEqual({ git: [join(checkout, '.git')], installs: [] });
  });

  it("takes no word of a .git file for where the git directory is", async () => {
    rmSync(join(checkout, '.git'), { recursive: true });
    writeFileSync(join(checkout, '.git'), `gitdir: ${dir(base, 'elsewhere')}\n`);
    expect((await reads()).git).toEqual([]);
  });

  it('names nothing once the checkout is gone', async () => {
    expect(await delegatedReads(codeRoot, { stateRoot: join(base, 'gone'), repos: () => ['.'] })).toEqual({ git: [], installs: [] });
  });
});
