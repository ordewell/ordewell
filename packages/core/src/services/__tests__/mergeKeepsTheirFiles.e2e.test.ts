import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fakeConfig, patient, removeDir } from '../../testing';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';
import type { GitExecFn } from '../GitWorktreeIsolation';
import { change, filesOf, harness, mergeAll, merges, roots, settledRun, tempDir, theirs, USER, write } from './checkoutMergeKit';
import { create, execFileAsync, git, hasGit, initRepo, task } from './gitWorktreeIsolationKit';

/**
 * Merge all in any run, against real git: what git would merge over without a
 * word (a file the person deleted, one git ignores, a staged version an
 * autostash drops) stops the merge and is named, and what holds nothing of
 * theirs does not (ADR-0014).
 */

type Work = (cwd: string) => void;

afterEach(async () => { while (roots.length) await removeDir(roots.pop()!); });

const FILES = { 'gone.txt': 'gone\n', 'other.txt': 'other\n', 'both.txt': 'both\n' };
const inTheWay = (repo: string, ...files: string[]) => ({ outcome: 'blocked', blocked: [{ repo, reason: 'uncommitted-changes', files }] });
const read = (root: string, file: string) => readFileSync(join(root, file), 'utf8');
const ignore = (root: string, ...lines: string[]) => writeFileSync(join(root, '.git', 'info', 'exclude'), `${lines.join('\n')}\n`);
/** One disk, one file: whether names that differ in case are the same one here. */
const foldsCase = (root: string) => existsSync(join(root, 'GONE.txt'));

/** Both losses at once: a file deleted without staging it, and one only the person's own rules ignore. */
function leaveBoth(root: string): void {
  rmSync(join(root, 'gone.txt'));
  ignore(root, 'local.env');
  write(root, { 'local.env': 'MINE=1\n' });
}
const takesBoth: (cwd: string) => void = (cwd) => { write(cwd, { 'gone.txt': 'by the run\n', 'local.env': 'RUN=1\n' }); git(cwd, 'add', '-A', '-f', 'gone.txt', 'local.env'); };

describe.skipIf(!hasGit)('Merge all keeps a file of the person\'s, however the run started', () => {
  it('stops after a clean start on a file deleted since and on an ignored one, names both, and merges once they are out of the way', async () => {
    const root = initRepo(tempDir(), FILES);
    const { session, messages } = harness(root, [change('t1', 1)], { t1: takesBoth });
    ignore(root, 'local.env');
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't1');
    leaveBoth(root);
    const before = theirs(root);

    const result = await mergeAll(session);

    expect(result).toEqual(inTheWay('.', 'gone.txt', 'local.env'));
    expect(merges(messages)).toEqual([result]);
    expect(theirs(root)).toEqual(before);

    git(root, 'checkout', '-q', '--', 'gone.txt');
    renameSync(join(root, 'local.env'), join(root, 'mine.env'));
    expect(await mergeAll(session)).toMatchObject({ outcome: 'merged' });
    expect([read(root, 'gone.txt'), read(root, 'local.env'), read(root, 'mine.env')]).toEqual(['by the run\n', 'RUN=1\n', 'MINE=1\n']);
  });

  it('stops for a run the supervisor started at Act beside the edits, the merge at its end included', async () => {
    const root = initRepo(tempDir(), FILES);
    write(root, { 'other.txt': 'other, edited\n' });
    leaveBoth(root);
    const { session, messages, notices } = harness(root, [change('t1', 1)], { t1: takesBoth }, {}, { supervisorLevel: 'act', mergeAtGatesAutomatically: true });
    const before = theirs(root);
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't1');

    await vi.waitFor(() => expect(merges(messages)).toEqual([inTheWay('.', 'gone.txt', 'local.env')]));
    expect(theirs(root)).toEqual(before);
    expect(notices.map((n) => n.message)).toContainEqual(expect.stringContaining('your checkout has uncommitted changes to gone.txt, local.env'));
  });

  it('stops at a merge gate in the middle of a run, and the task behind it starts once the person made way', async () => {
    const root = initRepo(tempDir(), FILES);
    const tasks = [change('t1', 1), change('o2', 2, { ops: true, dependencies: ['t1'] })];
    const { session, spawned } = harness(root, tasks, { t1: takesBoth });
    await session.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(session.mergeGate('o2')).toEqual(['t1']), { timeout: patient(20_000) });
    leaveBoth(root);
    const before = theirs(root);

    expect(await mergeAll(session)).toEqual(inTheWay('.', 'gone.txt', 'local.env'));
    expect(theirs(root)).toEqual(before);
    expect(spawned.map((s) => s.taskId)).toEqual(['t1']);

    git(root, 'checkout', '-q', '--', 'gone.txt');
    rmSync(join(root, 'local.env'));
    expect(await mergeAll(session)).toMatchObject({ outcome: 'merged' });
    await vi.waitFor(() => expect(spawned.map((s) => s.taskId)).toEqual(['t1', 'o2']), { timeout: patient(20_000) });
  });

  it('merges no repository of a group while one holds such a file', async () => {
    const dir = tempDir();
    const [api, web] = ['api', 'web'].map((name) => initRepo(join(dir, name), FILES)) as [string, string];
    const { session } = harness(dir, [change('t1', 1)], {
      t1: (cwd) => { write(join(cwd, 'api'), { 'other.txt': 'by the run\n' }); takesBoth(join(cwd, 'web')); },
    });
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't1');
    leaveBoth(web);
    const before = [theirs(api), theirs(web)];

    expect(await mergeAll(session)).toEqual(inTheWay('web', 'gone.txt', 'local.env'));
    expect([theirs(api), theirs(web)]).toEqual(before);
  });
});

describe.skipIf(!hasGit)('what of the person\'s stops a merge', () => {
  /** A run whose one task did `work` and landed, in a repository on its own; `diverged`: the person committed meanwhile, so it takes a merge commit. */
  async function landed(root: string, work: Work, { diverged = false, exec }: { diverged?: boolean; exec?: GitExecFn } = {}) {
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), ...(exec ? { execFileImpl: exec } : {}) });
    const run = await iso.startRun(root);
    const t = task(1, 'Work');
    const { cwd } = await iso.prepare(t, run);
    work(cwd);
    git(cwd, 'add', '-A', '-f', '.');
    expect(await iso.integrate(t, run)).toBe('merged');
    await iso.handoff(run);
    if (diverged) git(root, 'commit', '-q', '--allow-empty', '-m', 'meanwhile');
    return { iso, run };
  }

  it.each([false, true])('keeps the staged version of a file edited again since, though git is told to autostash at a merge (diverged: %s)', async (diverged) => {
    const root = initRepo(tempDir(), FILES);
    // The branch's own options win over a setting, and either one asks for it.
    git(root, 'config', diverged ? 'branch.main.mergeOptions' : 'merge.autoStash', diverged ? '--autostash' : 'true');
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'feature.txt': 'feature\n' }), { diverged });
    write(root, { 'both.txt': 'staged\n' });
    git(root, 'add', 'both.txt');
    write(root, { 'both.txt': 'edited since\n' });

    // Beside a staged file git makes no merge commit, as without the setting.
    expect(await iso.mergeIntoCheckedOut(run)).toEqual(diverged ? inTheWay('.', 'both.txt') : { outcome: 'merged' });

    expect([git(root, 'show', ':both.txt'), read(root, 'both.txt'), git(root, 'stash', 'list')]).toEqual(['staged', 'edited since\n', '']);
  });

  it.each([['Notes.txt', 'notes.txt'], ['Docs/a.txt', 'docs/a.txt'], ['É.txt', 'é.txt']])('keeps an ignored %s from the run\'s %s, where the disk calls them one file', async (mine, runs) => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => write(cwd, { [runs]: 'by the run\n' }));
    ignore(root, '*.txt');
    write(root, { [mine]: 'mine\n' });

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(foldsCase(root) ? inTheWay('.', mine) : { outcome: 'merged' });
    expect(read(root, mine)).toBe('mine\n');
  });

  it('keeps a staged new file whose name differs from the run\'s only in case', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'notes.txt': 'by the run\n' }));
    write(root, { 'Notes.txt': 'mine\n' });
    git(root, 'add', 'Notes.txt');

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(foldsCase(root) ? inTheWay('.', 'Notes.txt') : { outcome: 'merged' });
    expect(read(root, 'Notes.txt')).toBe('mine\n');
  });

  it('keeps an ignored file from a merge that conflicts elsewhere, which would delete it as it is taken back', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'other.txt': 'by the run\n', 'local.env': 'RUN=1\n' }));
    write(root, { 'other.txt': 'by hand\n', 'local.env': 'MINE=1\n' });
    git(root, 'commit', '-q', '-m', 'by hand', 'other.txt');
    ignore(root, 'local.env');

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'local.env'));
    expect(read(root, 'local.env')).toBe('MINE=1\n');
    rmSync(join(root, 'local.env'));
    expect(await iso.mergeIntoCheckedOut(run)).toMatchObject({ outcome: 'conflict', files: ['other.txt'] });
  });

  it.each(['edits', 'deletes'])('keeps what the person %s of a file they committed and the run deleted, which taking the conflict back would reset', async (does) => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => rmSync(join(cwd, 'other.txt')));
    write(root, { 'other.txt': 'by hand\n' });
    git(root, 'commit', '-q', '-am', 'by hand');
    if (does === 'edits') write(root, { 'other.txt': 'by hand, and more\n' });
    else rmSync(join(root, 'other.txt'));
    const before = theirs(root);

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'other.txt'));
    expect(theirs(root)).toEqual(before);
  });

  it('keeps an ignored folder where the run adds a file, an ignored file where it adds a folder, and a file of an ignored nested repository', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => write(cwd, { out: 'by the run\n', 'cache/a.txt': 'by the run\n', 'lib/lib.txt': 'by the run\n' }));
    ignore(root, 'out', 'cache', 'lib');
    write(root, { 'out/mine.txt': 'mine\n', cache: 'mine\n' });
    initRepo(join(root, 'lib'), { 'lib.txt': 'mine\n' });

    const result = await iso.mergeIntoCheckedOut(run);

    expect(result).toMatchObject({ outcome: 'blocked', blocked: [{ reason: 'uncommitted-changes' }] });
    expect(result.outcome === 'blocked' && [...result.blocked[0]!.files].sort()).toEqual(['cache', 'lib/lib.txt', 'out/']);
    expect([read(root, 'out/mine.txt'), read(root, 'cache'), read(root, 'lib/lib.txt')]).toEqual(['mine\n', 'mine\n', 'mine\n']);
  });

  it('follows a folder the person renamed to where the merge would really write', async () => {
    const root = initRepo(tempDir(), { 'old/a.txt': 'a\nb\nc\nd\n', 'old/b.txt': 'e\nf\ng\nh\n' });
    git(root, 'config', 'merge.directoryRenames', 'true');
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'old/new.txt': 'by the run\n' }));
    git(root, 'mv', 'old', 'moved');
    git(root, 'commit', '-q', '-m', 'move');
    ignore(root, 'new.txt');
    write(root, { 'moved/new.txt': 'mine\n' });

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'moved/new.txt'));
    expect(read(root, 'moved/new.txt')).toBe('mine\n');
  });

  it('finds such a file in a workspace that is a folder of its repository', async () => {
    const top = initRepo(tempDir(), { 'app/a.txt': 'a\n', 'gone.txt': 'gone\n' });
    const { iso, run } = await landed(join(top, 'app'), (cwd) => write(cwd, { 'local.env': 'RUN=1\n' }));
    ignore(top, 'local.env');
    write(top, { 'app/local.env': 'MINE=1\n' });

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'app/local.env'));
    expect(read(top, 'app/local.env')).toBe('MINE=1\n');
  });

  it('checks on a git too old to try the merge first too', async () => {
    const root = initRepo(tempDir(), FILES);
    const exec: GitExecFn = async (file, args, opts) => {
      if (args[0] === '--version') return { stdout: 'git version 2.37.1\n', stderr: '' };
      const { stdout, stderr } = await execFileAsync(file, args, { cwd: opts.cwd, env: opts.env });
      return { stdout: String(stdout), stderr: String(stderr) };
    };
    const { iso, run } = await landed(root, takesBoth, { exec });
    leaveBoth(root);
    const before = theirs(root);

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'gone.txt', 'local.env'));
    expect(theirs(root)).toEqual(before);
  });

  /** What a run can bring beside files of the person's that hold nothing it would lose. */
  const beside: [string, Work, (root: string) => void][] = [
    ['build output, a linked .env and dependencies the run does not hold', (cwd) => write(cwd, { 'other.txt': 'by the run\n', 'src/dist.ts': 'x\n' }), (root) => {
      ignore(root, 'dist', '.env', 'node_modules');
      write(root, { 'dist/out.js': 'built\n', '.env': 'MINE=1\n', 'node_modules/a/index.js': 'a\n', 'src/dist/out.js': 'built\n' });
    }],
    ['an ignored file that says what the run\'s says', (cwd) => write(cwd, { 'dist/out.js': 'built\n' }), (root) => { ignore(root, 'dist'); write(root, { 'dist/out.js': 'built\n' }); }],
    ['a file both deleted', (cwd) => rmSync(join(cwd, 'gone.txt')), (root) => rmSync(join(root, 'gone.txt'))],
    ['a deleted file the run left alone', (cwd) => write(cwd, { 'other.txt': 'by the run\n' }), (root) => rmSync(join(root, 'gone.txt'))],
  ];
  it.each(beside.flatMap(([what, work, mine]) => [false, true].map((diverged) => ({ what, work, mine, diverged }))))('merges beside $what (diverged: $diverged)', async ({ work, mine, diverged }) => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, work, { diverged });
    mine(root);
    const before = filesOf(theirs(root));

    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });

    const after = filesOf(theirs(root));
    for (const [file, bytes] of Object.entries(before)) if (file !== 'other.txt') expect([file, after[file]]).toEqual([file, bytes]);
    expect('gone.txt' in after).toBe('gone.txt' in before);
  });

  it('merges beside the same change, staged, edited since or not, which a fast-forward leaves as it is', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => { write(cwd, { 'other.txt': 'agreed\n', 'both.txt': 'agreed\n' }); rmSync(join(cwd, 'gone.txt')); });
    write(root, { 'other.txt': 'agreed\n', 'both.txt': 'agreed\n' });
    git(root, 'rm', '-q', 'gone.txt');
    git(root, 'add', 'other.txt', 'both.txt');
    write(root, { 'both.txt': 'agreed, and more\n' });

    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    expect(git(root, 'status', '--porcelain')).toBe('M both.txt');
    expect(read(root, 'both.txt')).toBe('agreed, and more\n');
  });

  it('is not stopped by edits to a file whose change the person already has, nor by staged files once all of it is merged', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'other.txt': 'agreed\n' }));
    write(root, { 'other.txt': 'agreed\n' });
    git(root, 'commit', '-q', '-am', 'the same');
    write(root, { 'other.txt': 'agreed, and more\n' });
    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    git(root, 'add', 'other.txt');

    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged', nothing: true });
    expect(await iso.mergeBlocks!(run)).toEqual([]);
    expect(read(root, 'other.txt')).toBe('agreed, and more\n');
  });

  it('is not stopped by a submodule with work in it, which a merge does not touch', async () => {
    const dir = tempDir();
    const sub = initRepo(join(dir, 'sub'), { 'lib.txt': 'one\n' });
    const root = initRepo(join(dir, 'app'), FILES);
    git(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub, 'lib');
    git(root, 'commit', '-q', '-m', 'submodule');
    write(sub, { 'lib.txt': 'two\n' });
    git(sub, 'commit', '-q', '-am', 'two');
    const two = git(sub, 'rev-parse', 'HEAD');
    const { iso, run } = await landed(root, (cwd) => {
      rmSync(join(cwd, 'lib'), { recursive: true, force: true });
      git(cwd, 'update-index', '--cacheinfo', `160000,${two},lib`);
      git(cwd, 'commit', '-q', '-m', 'move the submodule');
      mkdirSync(join(cwd, 'lib'));
    });
    write(root, { 'lib/lib.txt': 'mine\n' });

    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    expect(git(root, 'ls-files', '-s', 'lib')).toContain(two);
    expect(read(root, 'lib/lib.txt')).toBe('mine\n');
  });

  it('puts back an ignored file that said the same, when a hook refuses the merge and it is taken back', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'dist/out.js': 'built\n' }), { diverged: true });
    ignore(root, 'dist');
    write(root, { 'dist/out.js': 'built\n' });
    writeFileSync(join(root, '.git', 'hooks', 'pre-merge-commit'), '#!/bin/sh\necho "not today" >&2\nexit 1\n', { mode: 0o755 });

    expect(await iso.mergeIntoCheckedOut(run)).toMatchObject({ outcome: 'failed', error: 'not today' });
    expect(read(root, 'dist/out.js')).toBe('built\n');
    expect(git(root, 'status', '--porcelain')).toBe('');
  });

  it('leaves a file both deleted as it was, gone, when a conflict elsewhere is taken back', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => { rmSync(join(cwd, 'gone.txt')); write(cwd, { 'other.txt': 'by the run\n' }); });
    write(root, { 'other.txt': 'by hand\n' });
    git(root, 'commit', '-q', '-am', 'by hand');
    rmSync(join(root, 'gone.txt'));

    expect(await iso.mergeIntoCheckedOut(run)).toMatchObject({ outcome: 'conflict', files: ['other.txt'] });
    expect(git(root, 'status', '--porcelain')).toBe('D gone.txt');
  });

  /** The run changed a file the person committed another change to, so its merge conflicts there and is taken back. */
  function conflictsOver(root: string): void {
    write(root, { 'other.txt': 'by hand\n' });
    git(root, 'commit', '-q', '-m', 'by hand', 'other.txt');
  }

  it.each<[string, (root: string) => void, string[]]>([
    ['a folder with a file in it', (root) => { rmSync(join(root, 'gone.txt')); write(root, { 'gone.txt/mine.txt': 'mine\n' }); }, ['gone.txt']],
    ['a file where its folder was', (root) => { rmSync(join(root, 'dir'), { recursive: true }); write(root, { dir: 'mine\n' }); }, ['dir/a.txt', 'dir']],
  ])('keeps what the person put in place of a file both deleted: %s', async (_, mine, files) => {
    const root = initRepo(tempDir(), { ...FILES, 'dir/a.txt': 'a\n' });
    const { iso, run } = await landed(root, (cwd) => {
      rmSync(join(cwd, 'gone.txt'));
      rmSync(join(cwd, 'dir'), { recursive: true });
      write(cwd, { 'other.txt': 'by the run\n' });
    });
    conflictsOver(root);
    mine(root);
    const before = theirs(root);

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', ...files));
    expect(theirs(root)).toEqual(before);
  });

  it('says so before it merges where both stopped tracking a file the person still has, unless they ignore it', async () => {
    const root = initRepo(tempDir(), { ...FILES, '.env': 'A=1\n' });
    const { iso, run } = await landed(root, (cwd) => git(cwd, 'rm', '-q', '.env'));
    git(root, 'rm', '-q', '--cached', '.env');
    write(root, { '.env': 'MINE=1\n' });

    expect(await iso.mergeBlocks!(run)).toEqual(inTheWay('.', '.env').blocked);
    ignore(root, '.env');
    expect(await iso.mergeBlocks!(run)).toEqual([]);
    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    expect(read(root, '.env')).toBe('MINE=1\n');
  });

  it('does not bring back a file the person deleted under the name the run gave it, where only the case differs', async () => {
    const root = initRepo(tempDir(), { ...FILES, 'Readme.md': 'read me\n' });
    const { iso, run } = await landed(root, (cwd) => git(cwd, 'mv', 'Readme.md', 'README.md'));
    rmSync(join(root, 'Readme.md'));

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(foldsCase(root) ? inTheWay('.', 'Readme.md') : { outcome: 'merged' });
  });

  it.each<[string, (root: string) => void]>([
    ['deleted', (root) => rmSync(join(root, 'other.txt'))],
    ['edited', (root) => write(root, { 'other.txt': 'mine\n' })],
  ])('keeps a file the person told git to overlook and %s, which no diff lists', async (_, mine) => {
    for (const mark of ['--assume-unchanged', '--skip-worktree']) {
      const root = initRepo(tempDir(), FILES);
      const { iso, run } = await landed(root, (cwd) => write(cwd, { 'other.txt': 'by the run\n' }));
      conflictsOver(root);
      git(root, 'update-index', mark, 'other.txt');
      expect(await iso.mergeIntoCheckedOut(run)).toMatchObject({ outcome: 'conflict' });
      git(root, 'update-index', mark, 'other.txt');
      mine(root);
      const before = theirs(root);

      expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'other.txt'));
      expect(theirs(root)).toEqual(before);
    }
  });

  it('is not stopped by the files a sparse checkout leaves out', async () => {
    const root = initRepo(tempDir(), { ...FILES, 'in/a.txt': 'a\n', 'out/b.txt': 'b\n' });
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'in/a.txt': 'by the run\n', 'out/b.txt': 'by the run\n' }));
    git(root, 'sparse-checkout', 'set', 'in');

    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    expect(existsSync(join(root, 'out'))).toBe(false);
  });

  it('keeps the work in a submodule the run put a file in place of, and merges over one with none', async () => {
    const dir = tempDir();
    const sub = initRepo(join(dir, 'sub'), { 'lib.txt': 'one\n' });
    const root = initRepo(join(dir, 'app'), FILES);
    git(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub, 'lib');
    git(root, 'commit', '-q', '-m', 'submodule');
    const { iso, run } = await landed(root, (cwd) => {
      rmSync(join(cwd, 'lib'), { recursive: true, force: true });
      write(cwd, { lib: 'by the run\n' });
    });
    write(root, { 'lib/new.txt': 'mine\n' });

    expect(await iso.mergeBlocks!(run)).toEqual(inTheWay('.', 'lib').blocked);
    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'lib'));
    expect(read(root, 'lib/new.txt')).toBe('mine\n');
    rmSync(join(root, 'lib/new.txt'));
    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    expect(read(root, 'lib')).toBe('by the run\n');
  });

  it('keeps a repository of the person\'s that the run put a file in place of', async () => {
    const root = initRepo(tempDir(), FILES);
    initRepo(join(root, 'lib'), { 'lib.txt': 'one\n' });
    git(root, '-c', 'advice.addEmbeddedRepo=false', 'add', 'lib');
    git(root, 'commit', '-q', '-m', 'embedded');
    const { iso, run } = await landed(root, (cwd) => {
      rmSync(join(cwd, 'lib'), { recursive: true, force: true });
      write(cwd, { lib: 'by the run\n' });
    });

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'lib'));
    expect(existsSync(join(root, 'lib/.git/HEAD'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names an ignored file it cannot read', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'local.env': 'RUN=1\n' }));
    ignore(root, 'local.env');
    write(root, { 'local.env': 'MINE=1\n' });
    chmodSync(join(root, 'local.env'), 0);

    expect(await iso.mergeIntoCheckedOut(run)).toEqual(inTheWay('.', 'local.env'));
  });

  it('says what git says where the person amended the only commit there was', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run } = await landed(root, (cwd) => write(cwd, { 'other.txt': 'by the run\n' }));
    git(root, 'commit', '-q', '--amend', '-m', 'amended');

    expect(await iso.mergeIntoCheckedOut(run)).toMatchObject({ outcome: 'failed', error: expect.stringContaining('unrelated histories') });
  });

  it('says the same to an automatic merge that looks again, merging nothing', async () => {
    const root = initRepo(tempDir(), FILES);
    const { iso, run }: { iso: ReturnType<typeof create>; run: IsolationRun } = await landed(root, takesBoth);
    leaveBoth(root);
    const before = theirs(root);

    expect(await iso.mergeBlocks!(run)).toEqual(inTheWay('.', 'gone.txt', 'local.env').blocked);
    expect(theirs(root)).toEqual(before);
    git(root, 'checkout', '-q', '--', 'gone.txt');
    rmSync(join(root, 'local.env'));
    expect(await iso.mergeBlocks!(run)).toEqual([]);
    expect(readdirSync(root)).not.toContain('local.env');
  });
});
