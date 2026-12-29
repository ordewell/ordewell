import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';
import type { Task } from '../../models/Task';
import { fakeConfig } from '../../testing';
import { setEnv } from '../../testEnv';
import { pushToMirror } from '../container/taskWorkspace';
import { cleanEnv, defaultExecFile } from '../gitExec';
import { landingMessage } from '../landingMessage';
import { buildConflictRepairPrompt } from '../PlanPrompts';
import { renderLandingBeside } from '../promptAugment';
import { watching } from './baseTakeInKit';
import { create, git, hasGit, initRepo, makeRepo, realpath, task } from './gitWorktreeIsolationKit';

/**
 * A person's own git settings, in a global config of the test's, against real
 * git: Ordewell's own branches merge as if none were set, and one that says
 * how their branch takes a merge is named and left to them (ADR-0013).
 */
describe.skipIf(!hasGit)('WorktreeIsolation under a user\'s own git settings', () => {
  const dirs: string[] = [];
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const kept = (dir: string) => { dirs.push(dir); return dir; };
  const repo = (files: Record<string, string>) => kept(makeRepo(files));
  const isolation = () => create({ config: fakeConfig({ worktreeIsolation: true }) });

  /** The user's global git config, from here to the end of the test. */
  function configured(...settings: Array<[key: string, value: string]>): void {
    const file = join(kept(realpath(mkdtempSync(join(tmpdir(), 'ordewell-gitconfig-')))), 'config');
    writeFileSync(file, '');
    for (const [key, value] of settings) execFileSync('git', ['config', '-f', file, key, value]);
    restore?.();
    restore = setEnv({ GIT_CONFIG_GLOBAL: file });
  }

  async function landed(iso: ReturnType<typeof isolation>, run: IsolationRun, t: Task, files: Record<string, string>) {
    const { cwd } = await iso.prepare(t, run);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
    return iso.integrate(t, run);
  }

  const STRICT: Array<[string, string]> = [['merge.ff', 'only'], ['merge.verifySignatures', 'true'], ['merge.log', 'true']];

  it('lands and restores unsigned work, and writes no internal branch name into history', async () => {
    const root = repo({ 'a.txt': 'a\n' });
    configured(...STRICT);
    const iso = isolation();
    const run = await iso.startRun(root);
    const stopped = task(1, 'Stopped');
    writeFileSync(join((await iso.prepare(stopped, run)).cwd, 'half.txt'), 'half\n');
    expect(await landed(iso, run, task(2, 'Else'), { 'b.txt': 'b\n' })).toBe('merged');

    expect((await iso.prepare(stopped, run, 'restore')).restoration).toBe('restored');
    expect(await iso.integrate(stopped, run)).toBe('merged');

    expect(git(root, 'log', '--format=%B', run.repos[0].integrationBranch)).not.toContain('ordewell/');
  });

  it('still falls back, whole, where kept work really conflicts', async () => {
    const root = repo({ 'a.txt': 'a\n' });
    configured(...STRICT);
    const iso = isolation();
    const run = await iso.startRun(root);
    const stopped = task(1, 'Stopped');
    writeFileSync(join((await iso.prepare(stopped, run)).cwd, 'a.txt'), 'half\n');
    expect(await landed(iso, run, task(2, 'Else'), { 'a.txt': 'other\n' })).toBe('merged');

    const again = await iso.prepare(stopped, run, 'restore');

    expect(again.restoration).toBe('fallback');
    expect(git(again.cwd, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(again.cwd, 'a.txt'), 'utf8')).toBe('other\n');
  });

  it.each(['repair', 'take-in'] as const)('gives a runner a merge command that works under them (%s)', async (kind) => {
    const root = repo({ 'a.txt': 'a\n' });
    configured(...STRICT, ['rerere.enabled', 'true'], ['rerere.autoUpdate', 'true']);
    const iso = isolation();
    const run = await iso.startRun(root);
    const t = task(1, 'Mine');
    const { cwd, branch } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'mine.txt'), 'mine\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', 'mine');
    expect(await landed(iso, run, task(2, 'Else'), { 'b.txt': 'b\n' })).toBe('merged');
    const { integrationBranch } = run.repos[0];

    const text = kind === 'repair'
      ? buildConflictRepairPrompt(t, { branch, message: landingMessage('repair-merge', { title: 'Mine' }), repos: ['.'] }, integrationBranch)
      : renderLandingBeside({ integrationBranch, message: landingMessage('take-in', { title: 'Mine' }), repos: ['.'] });
    const command = /`(git merge [^`]*integration)`/.exec(text)![1];
    execFileSync('sh', ['-c', command], { cwd, env: cleanEnv(), stdio: 'pipe' });

    expect(existsSync(join(cwd, 'b.txt'))).toBe(true);
    expect(git(cwd, 'log', '-1', '--format=%B')).not.toContain('ordewell/');
  });

  it('lands a submodule moved to another commit (diff.ignoreSubmodules=all), and shows it as a patch (diff.submodule=log)', async () => {
    const lib = repo({ 'l.txt': 'one\n' });
    const root = repo({ 'a.txt': 'a\n' });
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
    git(root, 'commit', '-qm', 'lib');
    git(lib, 'commit', '-q', '--allow-empty', '-m', 'two');
    const moved = git(lib, 'rev-parse', 'HEAD');
    configured(['diff.ignoreSubmodules', 'all'], ['diff.submodule', 'log']);
    const iso = isolation();
    const run = await iso.startRun(root);
    const t = task(1, 'Move lib');
    git((await iso.prepare(t, run)).cwd, 'update-index', '--cacheinfo', `160000,${moved},lib`);

    expect(await iso.integrate(t, run)).toBe('merged');

    expect(git(root, 'ls-tree', run.repos[0].integrationBranch, 'lib')).toContain(moved);
    expect(await iso.reviewDiff(run)).toContain(`+Subproject commit ${moved}`);
  });

  it('sees a change outside a workspace folder of its repository (diff.relative)', async () => {
    const top = repo({ 'out.txt': 'base\n', 'ws/a.txt': 'a\n' });
    configured(['diff.relative', 'true']);
    const iso = isolation();
    const run = await iso.startRun(join(top, 'ws'));
    expect(await landed(iso, run, task(1, 'Out'), { '../out.txt': 'run\n' })).toBe('merged');
    expect(await iso.reviewDiff(run)).toContain('+++ b/out.txt');
    writeFileSync(join(top, 'out.txt'), 'mine\n');
    git(top, 'commit', '-qam', 'mine');

    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'conflict', repo: '.', files: ['out.txt'] });
    expect(git(top, 'status', '--porcelain', '--untracked-files=no')).toBe('');
  });

  it('keeps an undeclared repo of a group a snapshot where new repositories are SHA-256', async () => {
    const dir = kept(realpath(mkdtempSync(join(tmpdir(), 'ordewell-ws-'))));
    for (const name of ['api', 'web']) initRepo(join(dir, name));
    configured(['init.defaultObjectFormat', 'sha256']);
    const iso = isolation();
    const run = await iso.startRun(dir);

    const { cwd } = await iso.prepare({ ...task(1, 'Api'), repos: ['api'] }, run);

    expect(run.tasks['task-1'].repos.web).toBeUndefined();
    expect(readFileSync(join(cwd, 'web', 'README.md'), 'utf8')).toBe('hello\n');
    // A snapshot is read-only on disk, which only its own removal undoes.
    await iso.discard(run, { integration: 'delete' });
  });

  it('pushes to a container\'s mirror unsigned and without the user\'s tags (push.gpgSign, push.followTags)', async () => {
    const root = repo({ 'a.txt': 'a\n' });
    git(root, 'tag', '-a', 'v1', '-m', 'v1');
    const mirror = kept(realpath(mkdtempSync(join(tmpdir(), 'ordewell-mirror-'))));
    git(mirror, 'init', '-q', '--bare');
    configured(['push.gpgSign', 'true'], ['push.followTags', 'true']);
    // Docker's place taken by the bare repository itself: the rest of the push is the real one.
    const exec: typeof defaultExecFile = (file, args, opts) => defaultExecFile(file, args.map((arg) => (arg.startsWith('ext::') ? mirror : arg)), opts);

    await pushToMirror({ exec, resolvePath: async () => process.env.PATH ?? '' }, { path: '.', root, worktree: root, branch: 'main', integrationBranch: 'main', linked: [] }, { args: [], env: {} }, ['+main:refs/ordewell/pins/one/head']);

    expect(git(mirror, 'for-each-ref', '--format=%(refname)')).toBe('refs/ordewell/pins/one/head');
  });

  it('stops Merge all over a new file in a submodule the run replaced (status.showUntrackedFiles=no)', async () => {
    const lib = repo({ 'l.txt': 'one\n' });
    const root = repo({ 'a.txt': 'a\n' });
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
    git(root, 'commit', '-qm', 'lib');
    configured(['status.showUntrackedFiles', 'no']);
    const iso = isolation();
    const run = await iso.startRun(root);
    const t = task(1, 'A file instead');
    const { cwd } = await iso.prepare(t, run);
    git(cwd, 'rm', '-q', '--cached', 'lib');
    rmSync(join(cwd, 'lib'), { recursive: true });
    writeFileSync(join(cwd, 'lib'), 'a file\n');
    expect(await iso.integrate(t, run)).toBe('merged');
    writeFileSync(join(root, 'lib', 'mine.txt'), 'mine\n');

    expect(await iso.mergeIntoCheckedOut(run)).toMatchObject({ outcome: 'blocked', blocked: [{ reason: 'uncommitted-changes', files: ['lib'] }] });

    expect(readFileSync(join(root, 'lib', 'mine.txt'), 'utf8')).toBe('mine\n');
  });

  describe('Merge all, into the user\'s own branch', () => {
    const effect = { stage: 'stage the merge without committing it', refuse: 'refuse it, as the branch has commits this run does not' };

    /** A run with one landed task, over a branch the user has committed to since. */
    async function diverged(...settings: Array<[string, string]>) {
      const root = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
      configured(...settings);
      const iso = isolation();
      const run = await iso.startRun(root);
      expect(await landed(iso, run, task(1, 'Right'), { 'a.txt': 'run\n' })).toBe('merged');
      writeFileSync(join(root, 'b.txt'), 'mine\n');
      git(root, 'commit', '-qam', 'mine');
      return { root, iso, run, head: git(root, 'rev-parse', 'HEAD') };
    }

    it.each([
      ['merge.ff=only', 'merge.ff', 'only', effect.refuse],
      ['branch.main.mergeOptions=--ff-only', 'branch.main.mergeOptions', '--ff-only', effect.refuse],
      ['branch.main.mergeOptions=--squash', 'branch.main.mergeOptions', '--squash', effect.stage],
      ['branch.main.mergeOptions=--no-commit', 'branch.main.mergeOptions', '--no-ff --no-commit', effect.stage],
      ['merge.verifySignatures=true', 'merge.verifySignatures', 'true', 'refuse it, as the run\'s last commit has no signature it accepts'],
      ['branch.main.mergeOptions=--verify-signatures', 'branch.main.mergeOptions', '--verify-signatures', 'refuse it, as the run\'s last commit has no signature it accepts'],
    ])('names %s and changes nothing', async (setting, key, value, does) => {
      const { root, iso, run, head } = await diverged([key, value]);

      expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'git-setting', files: [], setting, effect: does }] });

      expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(root, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    });

    it.each([
      ['a branch\'s own option over the general one', [['merge.ff', 'only'], ['branch.main.mergeOptions', '--ff']]],
      ['the last of a branch\'s options', [['branch.main.mergeOptions', '--squash --no-squash --no-commit --commit --verify-signatures --no-verify-signatures']]],
      ['another branch\'s options', [['branch.other.mergeOptions', '--squash']]],
    ] as Array<[string, Array<[string, string]>]>)('reads them as git does: %s', async (_, settings) => {
      const { root, iso, run } = await diverged(...settings, ['merge.log', 'true']);

      expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });

      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('run\n');
      expect(git(root, 'log', '-1', '--format=%B')).toBe('Merge: Right');
    });

    it('fast-forwards under merge.ff=only, and under --no-commit, which then has nothing to leave uncommitted', async () => {
      const root = repo({ 'a.txt': 'a\n' });
      configured(['merge.ff', 'only'], ['branch.main.mergeOptions', '--no-commit']);
      const iso = isolation();
      const run = await iso.startRun(root);
      expect(await landed(iso, run, task(1, 'Right'), { 'a.txt': 'run\n' })).toBe('merged');

      expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });

      expect(git(root, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', run.repos[0].integrationBranch));
    });

    it.each([
      ['merge.ff=only', 'merge.ff', 'only'],
      ['branch.main.mergeOptions=--ff-only', 'branch.main.mergeOptions', '--ff-only'],
    ])('names %s, and goes over it with no merge commit, once the run took in their commits', async (setting, key, value) => {
      const { root, iso, run, head } = await diverged([key, value]);
      const watch = watching();

      const stopped = await iso.mergeIntoCheckedOut(run, watch);

      expect(watch.said).toEqual([[{ repo: '.', branch: 'main', commits: 1 }]]);
      expect(stopped).toEqual({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'git-setting', files: [], setting, effect: 'refuse it, as this run took in commits from the branch and needs a merge commit' }] });
      expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(root, 'status', '--porcelain', '--untracked-files=no')).toBe('');
      // What the notice says would help: the setting changed, Merge all goes through on top of their commits.
      configured();
      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged' });
      expect(git(root, 'rev-parse', 'HEAD^1')).toBe(head);
    });

    it('leaves a run that took in their commits to be merged by hand as merge.ff=only wants it', async () => {
      const { root, iso, run } = await diverged(['merge.ff', 'only']);
      expect(await iso.mergeIntoCheckedOut(run, watching())).toMatchObject({ outcome: 'blocked', blocked: [{ reason: 'git-setting' }] });

      git(root, 'merge', '-q', run.repos[0].integrationBranch);

      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged', nothing: true });
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('run\n');
    });

    it('stops at merge.ff=only for no run that has nothing to merge, though it took in their commits', async () => {
      const root = repo({ 'a.txt': 'a\n' });
      configured(['merge.ff', 'only']);
      const iso = isolation();
      const run = await iso.startRun(root);
      writeFileSync(join(root, 'a.txt'), 'mine\n');
      git(root, 'commit', '-qam', 'mine');
      const watch = watching();
      const t = task(1, 'Changes nothing');
      await iso.prepare(t, run, 'fresh', { takeIn: watch });
      expect(watch.said).toEqual([[{ repo: '.', branch: 'main', commits: 1 }]]);
      expect(await iso.integrate(t, run)).toBe('merged');
      const head = git(root, 'rev-parse', 'HEAD');

      expect(await iso.mergeBlocks!(run)).toEqual([]);
      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged', nothing: true });
      expect(git(root, 'rev-parse', 'HEAD')).toBe(head);

      // The same with their commit taken back: it does not return, and there is still nothing to stop.
      git(root, 'reset', '-q', '--hard', 'HEAD~1');
      const back = git(root, 'rev-parse', 'HEAD');
      expect(await iso.mergeIntoCheckedOut(run, watching())).toEqual({ outcome: 'merged', nothing: true });
      expect(git(root, 'rev-parse', 'HEAD')).toBe(back);
    });

    it('merges a child plan into its delegated task\'s branch, which is Ordewell\'s own, whatever they say', async () => {
      const root = repo({ 'a.txt': 'a\n' });
      configured(...STRICT);
      const iso = isolation();
      const parent = await iso.startRun(root);
      const { cwd } = await iso.prepare(task(1, 'Delegated'), parent);
      const child = await iso.startRun(cwd, root);
      expect(await landed(iso, child, task(1, 'Part'), { 'b.txt': 'b\n' })).toBe('merged');
      git(cwd, 'commit', '-q', '--allow-empty', '-m', 'meanwhile');

      expect(await iso.mergeIntoCheckedOut(child)).toEqual({ outcome: 'merged' });

      expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b\n');
    });

    it('merges work the user\'s git signs and trusts under merge.verifySignatures', async () => {
      const root = repo({ 'a.txt': 'a\n' });
      const keys = kept(realpath(mkdtempSync(join(tmpdir(), 'ordewell-key-'))));
      const key = join(keys, 'id');
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', key]);
      writeFileSync(join(keys, 'allowed'), `test@example.com ${readFileSync(`${key}.pub`, 'utf8')}`);
      git(root, 'config', 'commit.gpgsign', 'true');
      configured(['merge.verifySignatures', 'true'], ['gpg.format', 'ssh'], ['user.signingKey', `${key}.pub`], ['gpg.ssh.allowedSignersFile', join(keys, 'allowed')]);
      const iso = isolation();
      const run = await iso.startRun(root);
      expect(await landed(iso, run, task(1, 'Signed'), { 'a.txt': 'run\n' })).toBe('merged');

      expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    });

    it('merges no repo of a group where one has it refused', async () => {
      const dir = kept(realpath(mkdtempSync(join(tmpdir(), 'ordewell-ws-'))));
      const [api, web] = ['api', 'web'].map((name) => initRepo(join(dir, name)));
      configured(['merge.ff', 'only']);
      const iso = isolation();
      const run = await iso.startRun(dir);
      expect(await landed(iso, run, task(1, 'Both'), { 'api/x.txt': 'x\n', 'web/x.txt': 'x\n' })).toBe('merged');
      writeFileSync(join(web, 'mine.txt'), 'mine\n');
      git(web, 'add', '-A');
      git(web, 'commit', '-qm', 'mine');
      const before = git(api, 'rev-parse', 'HEAD');

      expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'blocked', blocked: [{ repo: 'web', reason: 'git-setting', files: [], setting: 'merge.ff=only', effect: effect.refuse }] });

      expect(git(api, 'rev-parse', 'HEAD')).toBe(before);
    });
  });
});
