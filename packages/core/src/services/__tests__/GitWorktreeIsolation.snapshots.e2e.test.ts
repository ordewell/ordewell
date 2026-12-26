// Part of GitWorktreeIsolation: a repo group's task reads the repos it does not declare through the run's read-only snapshots (ADR-0014). Helpers: gitWorktreeIsolationKit.ts
//
// The snapshot's shape was chosen by trying each candidate, made read-only
// with `chmod -R a-w`, against the read commands a task runs (git 2.50, macOS):
//
//   shape                                   log show ls-tree cat-file rev-parse diff status  writes
//   `git worktree add --detach`             ok  ok   ok      ok       ok        ok   ok      files denied, but `git commit`
//                                                                                            succeeds: it writes the user's
//                                                                                            object store and the worktree's
//                                                                                            admin dir, both in their repo
//   `git archive` into a folder             no  no   no      no       no        no   no      denied (no repository at all)
//   `git clone --bare --shared`             ok  ok   ok      ok       ok        rev  no      denied; status and a plain diff
//                                                                                            need a work tree
//   `git init` + `objects/info/alternates`  ok  ok   ok      ok       ok        ok   ok      files and `git commit` denied
//     + `checkout --detach <tip>`
//
// The last is a bare clone with alternates given a checkout: every command
// works, nothing written reaches the user's repo, and it holds no ref or
// remote of theirs, so it is the snapshot. (`git clone --shared` with a
// checkout read the same, but carried their branch and an `origin` a push
// from it would write.)

import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { dirname, isAbsolute, join, relative } from 'path';
import { fakeConfig, removeDir } from '../../testing';
import { removeSnapshots, snapshotOf, snapshotWritten, takeSnapshot } from '../repoSnapshot';
import { hasGit, create, git, task, roots, group, makeRepo, realpath, GROUP } from './gitWorktreeIsolationKit';
import type { Task } from '../../models/Task';
import type { IsolationRun, IWorktreeIsolation } from '../../interfaces/IWorktreeIsolation';

const started: { iso: IWorktreeIsolation; run: IsolationRun }[] = [];

afterEach(async () => {
  while (started.length) {
    const { iso, run } = started.pop()!;
    await iso.discard(run, { integration: 'delete' }).catch(() => undefined);
  }
  while (roots.length) await removeDir(roots.pop()!);
});

const declaring = (order: number, title: string, repos: string[]): Task => ({ ...task(order, title), repos });

async function startGroup() {
  const dir = group();
  const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
  const run = await iso.startRun(dir);
  started.push({ iso, run });
  return { dir, iso, run };
}

describe.skipIf(!hasGit)('WorktreeIsolation over a repo group: undeclared repos as read-only snapshots', () => {
  it('answers every read command a task runs on an undeclared repo', async () => {
    const { dir, iso, run } = await startGroup();
    const { cwd } = await iso.prepare(declaring(1, 'Api only', ['api']), run);
    const web = join(cwd, 'web');
    const tipAtStart = git(join(dir, 'web'), 'rev-parse', `ordewell/${run.id}/integration`);

    // Not a worktree of the task's branch: a checkout of the run's start, on no branch.
    expect(git(web, 'branch', '--show-current')).toBe('');
    // And what its task is told of it (`renderSnapshots`): no branch, and no worktree but itself.
    expect(git(web, 'for-each-ref')).toBe('');
    expect(git(web, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(web, 'rev-parse', 'HEAD')).toBe(tipAtStart);
    expect(git(web, 'log', '--format=%s', '-1')).toBe('initial');
    expect(git(web, 'show', 'HEAD:index.html')).toBe('<p>web</p>');
    expect(git(web, 'ls-tree', '--name-only', 'HEAD')).toBe('index.html');
    expect(git(web, 'cat-file', '-t', 'HEAD')).toBe('commit');
    expect(git(web, 'diff', 'HEAD')).toBe('');
    expect(git(web, 'diff', `${tipAtStart}^{tree}`, 'HEAD')).toBe('');
    expect(git(web, 'status', '--porcelain')).toBe('');
  });

  it('reads an undeclared repo as the run started, from outside the task workspace and every repo, and writes the declared one', async () => {
    const { dir, iso, run } = await startGroup();
    // A sibling lands in web after the run started; the snapshot is of the start.
    const first = declaring(1, 'Web page', ['web']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'web', 'page.html'), 'page\n');
    expect(await iso.integrate(first, run)).toBe('merged');

    const { cwd } = await iso.prepare(declaring(2, 'Api only', ['api']), run);
    expect(readFileSync(join(cwd, 'web', 'index.html'), 'utf8')).toBe('<p>web</p>\n');
    expect(existsSync(join(cwd, 'web', 'page.html'))).toBe(false);
    const snapshot = realpath(join(cwd, 'web'));
    for (const outside of [cwd, ...GROUP.map((repo) => join(dir, repo))]) expect(isInside(outside, snapshot), outside).toBe(false);
    // The declared repo is the task's own worktree, on its branch.
    expect(git(join(cwd, 'api'), 'branch', '--show-current')).toBe(run.tasks['task-2'].branch);
    expect(run.tasks['task-2'].repos.web).toBeUndefined();
  });

  /** A run whose first task landed `web/page.html`, the integration tip after it, and what the controller records as two more tasks are cut: task 2 depends on task 1, task 3 on nothing. */
  async function landedPage() {
    const started = await startGroup();
    const { dir, iso, run } = started;
    const first = declaring(1, 'Web page', ['web']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'web', 'page.html'), 'page\n');
    expect(await iso.integrate(first, run)).toBe('merged');
    run.landedOn = { ...run.landedOn, 'task-2': ['task-1'], 'task-3': [] };
    return { ...started, tip: git(join(dir, 'web'), 'rev-parse', `ordewell/${run.id}/integration`) };
  }

  // D20: a sibling's landing in a repo a task only reads is the task's to read when it depends on that sibling, and only then.
  it('reads an undeclared repo at the integration tip once a task it depends on landed there, and leaves every other reading at the run\'s start', async () => {
    const { dir, iso, run, tip } = await landedPage();

    const dependent = await iso.prepare(declaring(2, 'Api, after the page', ['api']), run);
    const other = await iso.prepare(declaring(3, 'Api, unordered', ['api']), run);

    expect(readFileSync(join(dependent.cwd, 'web', 'page.html'), 'utf8')).toBe('page\n');
    expect(git(join(dependent.cwd, 'web'), 'rev-parse', 'HEAD')).toBe(tip);
    expect(git(join(dependent.cwd, 'web'), 'status', '--porcelain')).toBe('');
    expect(run.tasks['task-2'].snapshotTips).toEqual({ web: tip });
    expect(existsSync(join(other.cwd, 'web', 'page.html'))).toBe(false);
    expect(run.tasks['task-3'].snapshotTips).toBeUndefined();
    // Its own snapshot, outside the task workspace and every repo; infra, where no dependency landed, is the run's start both read.
    const snapshot = realpath(join(dependent.cwd, 'web'));
    expect(snapshot).not.toBe(realpath(join(other.cwd, 'web')));
    for (const outside of [dependent.cwd, ...GROUP.map((repo) => join(dir, repo))]) expect(isInside(outside, snapshot), outside).toBe(false);
    expect(realpath(join(dependent.cwd, 'infra'))).toBe(realpath(join(other.cwd, 'infra')));

    await iso.discard(run, { integration: 'delete' });
    expect(existsSync(snapshot)).toBe(false);
    expect(run.tipSnapshotDigests).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses the landing of a dependent that wrote its snapshot of the tip, and holds no task that read the run\'s start', async () => {
    const { iso, run } = await landedPage();
    const dependentTask = declaring(2, 'Api, after the page', ['api']);
    const otherTask = declaring(3, 'Api, unordered', ['api']);
    const dependent = await iso.prepare(dependentTask, run);
    const other = await iso.prepare(otherTask, run);
    writeFileSync(join(dependent.cwd, 'api', 'route.ts'), 'route\n');
    writeFileSync(join(other.cwd, 'api', 'other.ts'), 'other\n');
    const web = join(dependent.cwd, 'web');
    expect(() => writeFileSync(join(web, 'page.html'), 'changed\n')).toThrow(/EACCES|EPERM/);
    chmodSync(web, 0o755);
    writeFileSync(join(web, 'new.html'), 'new\n');

    expect(await iso.integrate(dependentTask, run)).toBe('failed');
    expect(run.tasks['task-2'].lostSnapshotWrites).toEqual(['web']);
    expect(await iso.integrate(otherTask, run)).toBe('merged');
    expect(run.tasks['task-3'].snapshotWrites).toBeUndefined();
  });

  // File modes: Windows keeps no write bit on a directory, and root writes whatever the modes say.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('denies a write to the snapshot, by file or by git, and the user\'s repo takes nothing', async () => {
    const { dir, iso, run } = await startGroup();
    const { cwd } = await iso.prepare(declaring(1, 'Api only', ['api']), run);
    const web = join(cwd, 'web');
    const before = git(join(dir, 'web'), 'for-each-ref');

    expect(() => writeFileSync(join(web, 'index.html'), 'changed\n')).toThrow(/EACCES|EPERM/);
    expect(() => writeFileSync(join(web, 'new.html'), 'new\n')).toThrow(/EACCES|EPERM/);
    expect(() => git(web, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'w')).toThrow();
    expect(readFileSync(join(web, 'index.html'), 'utf8')).toBe('<p>web</p>\n');
    expect(git(join(dir, 'web'), 'for-each-ref')).toBe(before);
    expect(git(join(dir, 'web'), 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1);
  });

  // The modes deny a write, but the runner owns the files: a write it gives itself back the bit for is caught by what the snapshot holds.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses the landing of a task that lifted the snapshot\'s modes and wrote it, and the next task reads the run\'s start', async () => {
    const { dir, iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'api', 'route.ts'), 'route\n');
    const web = join(one.cwd, 'web');
    chmodSync(web, 0o755);
    chmodSync(join(web, 'index.html'), 0o644);
    writeFileSync(join(web, 'index.html'), 'CHANGED BY TASK 1\n');
    const apiTip = git(join(dir, 'api'), 'rev-parse', `ordewell/${run.id}/integration`);

    expect(await iso.integrate(first, run)).toBe('failed');
    // No kept work there to land once its repos include web: the write is gone.
    expect(run.tasks['task-1'].undeclaredWrites).toBeUndefined();
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
    expect(run.tasks['task-1'].landingError).toBe('the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too, which no file tells apart; the snapshot was taken again without that write, so none of it is kept');
    // Lands nowhere, the repo it declares included.
    expect(git(join(dir, 'api'), 'rev-parse', `ordewell/${run.id}/integration`)).toBe(apiTip);

    const { cwd } = await iso.prepare(declaring(2, 'Api again', ['api']), run);
    expect(readFileSync(join(cwd, 'web', 'index.html'), 'utf8')).toBe('<p>web</p>\n');
    expect(git(join(cwd, 'web'), 'status', '--porcelain', '--ignored')).toBe('');
    expect(() => writeFileSync(join(cwd, 'web', 'index.html'), 'again\n')).toThrow(/EACCES|EPERM/);
  });

  // Its list may change while it runs (a planner edit while it waits, a user's edit): the snapshots it was given are checked all the same.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses the landing of a task that wrote a snapshot, after its list was removed or widened to that repo', async () => {
    for (const repos of [undefined, ['api', 'web']]) {
      const { dir, iso, run } = await startGroup();
      const first = declaring(1, 'Api only', ['api']);
      const one = await iso.prepare(first, run);
      writeFileSync(join(one.cwd, 'api', 'route.ts'), 'route\n');
      const web = join(one.cwd, 'web');
      chmodSync(web, 0o755);
      chmodSync(join(web, 'index.html'), 0o644);
      writeFileSync(join(web, 'index.html'), 'CHANGED BY TASK 1\n');
      const apiTip = git(join(dir, 'api'), 'rev-parse', `ordewell/${run.id}/integration`);

      expect(await iso.integrate({ ...first, repos }, run), String(repos)).toBe('failed');
      expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
      expect(run.tasks['task-1'].undeclaredWrites).toBeUndefined();
      expect(git(join(dir, 'api'), 'rev-parse', `ordewell/${run.id}/integration`)).toBe(apiTip);
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('takes a written snapshot again for the next task, and holds every task that had it to the write', async () => {
    const { iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    const web = join(one.cwd, 'web');
    chmodSync(web, 0o755);
    writeFileSync(join(web, 'new.html'), 'new\n');

    // Given while task 1 still runs: it reads the run's start, not task 1's write.
    const { cwd } = await iso.prepare(declaring(2, 'Infra only', ['infra']), run);
    expect(existsSync(join(cwd, 'web', 'new.html'))).toBe(false);
    expect(git(join(cwd, 'web'), 'status', '--porcelain', '--ignored')).toBe('');

    // The snapshot is clean again by the time task 1 lands, and its landing still refuses the write.
    expect(await iso.integrate(first, run)).toBe('failed');
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
  });

  // Which task that had the snapshot wrote it no file says, so an honest one is held too, but never told it wrote it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses a task that read a snapshot another task wrote without saying it wrote it, or that it has work there to land', async () => {
    const { iso, run } = await startGroup();
    const one = await iso.prepare(declaring(1, 'Api only', ['api']), run);
    const second = declaring(2, 'Infra only', ['infra']);
    const two = await iso.prepare(second, run);
    const web = join(one.cwd, 'web');
    chmodSync(web, 0o755);
    writeFileSync(join(web, 'new.html'), 'new\n');
    writeFileSync(join(two.cwd, 'infra', 'x.tf'), '# x\n');

    expect(await iso.integrate(second, run)).toBe('failed');
    expect(run.tasks['task-2'].landingError).not.toMatch(/it wrote web/);
    expect(run.tasks['task-2'].landingError).toMatch(/^the run's read-only snapshot of web was written while it read it, by it or by another task that read it too/);
    expect(run.tasks['task-2'].undeclaredWrites).toBeUndefined();
    expect(run.tasks['task-2'].lostSnapshotWrites).toEqual(['web']);
  });

  // `status` skips an index entry flagged so, which the runner can set once it has lifted `.git`'s modes too.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each(['--skip-worktree', '--assume-unchanged'])('refuses the landing of a task that hid its snapshot write from git status with %s', async (flag) => {
    const { iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'api', 'route.ts'), 'route\n');
    const web = join(one.cwd, 'web');
    chmodSync(web, 0o755);
    chmodSync(join(web, 'index.html'), 0o644);
    writeFileSync(join(web, 'index.html'), 'CHANGED\n');
    chmodSync(join(realpath(web), '.git'), 0o755);
    git(web, 'update-index', flag, 'index.html');
    expect(git(web, 'status', '--porcelain', '--ignored', '--untracked-files=all')).toBe('');

    expect(await iso.integrate(first, run)).toBe('failed');
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
    const { cwd } = await iso.prepare(declaring(2, 'Api again', ['api']), run);
    expect(readFileSync(join(cwd, 'web', 'index.html'), 'utf8')).toBe('<p>web</p>\n');
  });

  // The snapshot's own config is the runner's to write as well, and a setting there can have `status` look elsewhere or not at all.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses the landing of a task that hid its snapshot write by pointing its config\'s work tree elsewhere', async () => {
    const { dir, iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    const web = join(one.cwd, 'web');
    chmodSync(web, 0o755);
    writeFileSync(join(web, 'new.html'), 'new\n');
    const gitDir = join(realpath(web), '.git');
    chmodSync(gitDir, 0o755);
    chmodSync(join(gitDir, 'config'), 0o644);
    git(web, 'config', 'core.worktree', join(dir, 'web'));
    expect(git(web, 'status', '--porcelain', '--ignored', '--untracked-files=all')).toBe('');

    expect(await iso.integrate(first, run)).toBe('failed');
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
  });

  // The index is the runner's to write too: a clean filter that hashes the old content has `update-index --refresh`
  // record a write's own stat data as clean, and nothing git reports tells it apart, so what the files hold is checked.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['a write of another length, its filter removed after', 'HIDDEN WRITE OF ANY LENGTH AT ALL\n', true],
    ['a write of the same length, its filter left in place', '<p>WEB</p>\n', false],
  ])('refuses the landing of a task that hid %s by refreshing the index through a clean filter', async (_, content, removeFilter) => {
    const { iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'api', 'route.ts'), 'route\n');
    const web = realpath(join(one.cwd, 'web'));
    const original = join(one.cwd, 'original.html');
    writeFileSync(original, readFileSync(join(web, 'index.html')));
    chmodSync(web, 0o755);
    chmodSync(join(web, 'index.html'), 0o644);
    writeFileSync(join(web, 'index.html'), content);
    chmodSync(join(web, 'index.html'), 0o444);
    const gitDir = join(web, '.git');
    chmodSync(gitDir, 0o755);
    chmodSync(join(gitDir, 'config'), 0o644);
    mkdirSync(join(gitDir, 'info'), { recursive: true });
    chmodSync(join(gitDir, 'info'), 0o755);
    const attributes = join(gitDir, 'info', 'attributes');
    const [config, attributesAsTaken] = [readFileSync(join(gitDir, 'config')), existsSync(attributes) ? readFileSync(attributes) : null];
    if (attributesAsTaken) chmodSync(attributes, 0o644);
    git(web, 'config', 'filter.h.clean', `cat '${original}'`);
    writeFileSync(attributes, `${attributesAsTaken ?? ''}index.html filter=h\n`);
    git(web, 'update-index', '--cacheinfo', `100644,${git(web, 'rev-parse', 'HEAD:index.html')},index.html`);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    git(web, 'update-index', '-q', '--refresh');
    if (removeFilter) {
      // Config and attributes put back byte for byte: only the index keeps the forged stat data.
      writeFileSync(join(gitDir, 'config'), config);
      if (attributesAsTaken) writeFileSync(attributes, attributesAsTaken);
      else rmSync(attributes);
    }
    // Nothing git says of the snapshot shows the write.
    expect(git(web, 'status', '--porcelain', '--ignored', '--untracked-files=all')).toBe('');
    expect(git(web, 'ls-files', '-v')).toBe('H index.html');
    expect(readFileSync(join(web, 'index.html'), 'utf8')).toBe(content);

    expect(await iso.integrate(first, run)).toBe('failed');
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
    const { cwd } = await iso.prepare(declaring(2, 'Api again', ['api']), run);
    expect(readFileSync(join(cwd, 'web', 'index.html'), 'utf8')).toBe('<p>web</p>\n');
  });

  // `.git` untouched and `status` silent: only a walk of the tree finds a directory with nothing in it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses the landing of a task that added only an empty directory to the snapshot', async () => {
    const { iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    const web = join(one.cwd, 'web');
    chmodSync(web, 0o755);
    mkdirSync(join(web, 'drafts'));
    chmodSync(web, 0o555);
    expect(git(web, 'status', '--porcelain', '--ignored', '--untracked-files=all')).toBe('');

    expect(await iso.integrate(first, run)).toBe('failed');
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
  });

  // The files untouched, `.git` alone can have the next task read what the run's start never held.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['a replace ref that has git show another blob', (web: string) => {
      chmodSync(join(web, '.git', 'objects'), 0o755);
      chmodSync(join(web, '.git', 'refs'), 0o755);
      const forged = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: web, input: '<p>forged</p>\n', encoding: 'utf8' }).trim();
      git(web, 'replace', git(web, 'rev-parse', 'HEAD:index.html'), forged);
      expect(git(web, 'show', 'HEAD:index.html')).toBe('<p>forged</p>');
    }],
    ['a config setting', (web: string) => {
      chmodSync(join(web, '.git', 'config'), 0o644);
      git(web, 'config', 'alias.st', 'status');
    }],
  ])('refuses the landing of a task that wrote only the snapshot\'s .git: %s', async (_, write) => {
    const { iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    const web = realpath(join(one.cwd, 'web'));
    chmodSync(join(web, '.git'), 0o755);
    write(web);
    expect(git(web, 'status', '--porcelain', '--ignored', '--untracked-files=all')).toBe('');

    expect(await iso.integrate(first, run)).toBe('failed');
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
  });

  // A snapshot the run took is held to the digest in its record, so a task cannot pass its write off as a take a crash cut short.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['its index deleted', (web: string) => {
      chmodSync(join(web, '.git'), 0o755);
      rmSync(join(web, '.git', 'index'));
    }],
    ['the whole snapshot deleted', (web: string) => {
      execFileSync('chmod', ['-R', 'u+w', web]);
      rmSync(web, { recursive: true, force: true });
    }],
  ])('refuses the landing of a task that wrote the snapshot and left it as a cut-short take: %s', async (_, undo) => {
    const { iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'api', 'route.ts'), 'route\n');
    const web = realpath(join(one.cwd, 'web'));
    chmodSync(web, 0o755);
    chmodSync(join(web, 'index.html'), 0o644);
    writeFileSync(join(web, 'index.html'), 'HIDDEN WRITE\n');
    undo(web);
    // And whatever beside it could say it was taken, as a record kept there once did.
    for (const name of readdirSync(dirname(web))) if (name.startsWith('.web')) rmSync(join(dirname(web), name), { force: true });

    expect(await iso.integrate(first, run)).toBe('failed');
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
    const { cwd } = await iso.prepare(declaring(2, 'Api again', ['api']), run);
    expect(readFileSync(join(cwd, 'web', 'index.html'), 'utf8')).toBe('<p>web</p>\n');
  });

  // No task was given a snapshot the run's record holds no digest for, so taking it again holds none to a write.
  it('takes again, holding no task, a snapshot the run\'s record holds no digest for, as a take a crash cut short', async () => {
    const { dir, iso, run } = await startGroup();
    // A take a crash cut short: the snapshot is there, and its digest never reached the run's record.
    const web = run.repos.find((repo) => repo.path === 'web')!;
    await takeSnapshot(async (cwd, args) => git(cwd, ...args), web.root, web.baseRef, snapshotOf(join(dir, '.ordewell', 'worktrees', run.id), 'web'));
    expect(run.snapshotDigests?.web).toBeUndefined();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'api', 'route.ts'), 'route\n');
    expect(run.snapshotDigests?.web).toMatch(/^[0-9a-f]{64}$/);

    expect(await iso.integrate(first, run)).toBe('merged');
  });

  // The digest a `.git` write is held to is not where a task can write one to match it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses the landing of a task that wrote the snapshot\'s .git and a digest to match beside it, and the next task reads the run\'s start', async () => {
    const { dir, iso, run } = await startGroup();
    const snapshots = join(dir, '.ordewell', 'worktrees', run.id, 'snapshots');
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    // Nothing beside the snapshots: no record of them a task's link leads to.
    expect(readdirSync(snapshots).sort()).toEqual(GROUP.filter((repo) => repo !== 'api'));
    writeFileSync(join(one.cwd, 'api', 'route.ts'), 'route\n');
    const web = realpath(join(one.cwd, 'web'));
    for (const at of ['.git', '.git/objects', '.git/refs']) chmodSync(join(web, at), 0o755);
    const forged = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: web, input: '<p>forged</p>\n', encoding: 'utf8' }).trim();
    git(web, 'replace', git(web, 'rev-parse', 'HEAD:index.html'), forged);
    chmodSync(join(web, '.git'), 0o555);
    // Where the digest was kept before, and every name a task could guess beside the snapshot.
    for (const name of ['.web.taken', 'web.taken', '.web.digest']) writeFileSync(join(dirname(web), name), `${gitDirDigestOf(join(web, '.git'))}\n`);

    expect(await iso.integrate(first, run)).toBe('failed');
    expect(run.tasks['task-1'].lostSnapshotWrites).toEqual(['web']);
    const { cwd } = await iso.prepare(declaring(2, 'Api again', ['api']), run);
    expect(git(join(cwd, 'web'), 'show', 'HEAD:index.html')).toBe('<p>web</p>');
  });

  // The index is git's cache, which a reader's git may save again where `.git` takes a write (Windows keeps no write bit
  // on a directory): what it lists is held to the tree, not its bytes, or an honest landing beside it would be refused.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('lands a task whose snapshot\'s index was only saved again, its entries the same', async () => {
    const { iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'api', 'route.ts'), 'route\n');
    const web = realpath(join(one.cwd, 'web'));
    const index = readFileSync(join(web, '.git', 'index'));
    chmodSync(join(web, '.git'), 0o755);
    git(web, 'update-index', '--index-version', '4');
    chmodSync(join(web, '.git'), 0o555);
    expect(readFileSync(join(web, '.git', 'index')).equals(index)).toBe(false);

    expect(await iso.integrate(first, run)).toBe('merged');
  });

  // What a checkout writes is what the blobs hold, whatever the user's config or the tree's attributes convert, or every
  // snapshot of such a repo would read as written and every landing beside it be refused.
  it.skipIf(process.platform === 'win32')('judges a snapshot as taken unwritten, with executables, links, folders and converting attributes', async () => {
    const repo = makeRepo({
      '.gitattributes': '*.txt text eol=crlf\n*.up filter=up\n*.c ident\n',
      'notes.txt': 'one\ntwo\n',
      'shout.up': 'quiet\n',
      'src/deep/id.c': '/* $Id$ */\n',
      'bin/run.sh': '#!/bin/sh\necho run\n',
      'empty.txt': '',
    });
    roots.push(repo);
    chmodSync(join(repo, 'bin', 'run.sh'), 0o755);
    symlinkSync('src/deep', join(repo, 'link'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'more');
    const converting = async (cwd: string, args: string[]) => git(cwd, '-c', 'core.autocrlf=true', '-c', 'filter.up.smudge=tr a-z A-Z', '-c', 'filter.up.clean=tr A-Z a-z', ...args);
    const runRoot = join(group(), 'run');
    const snapshot = snapshotOf(runRoot, 'repo');
    const head = git(repo, 'rev-parse', 'HEAD');
    const taken = await takeSnapshot(converting, repo, head, snapshot);
    try {
      expect(readFileSync(join(snapshot, 'shout.up'), 'utf8')).toBe('quiet\n');
      expect(await snapshotWritten(converting, snapshot, head, taken)).toBe(false);
      // Taken twice is taken once.
      expect(await takeSnapshot(converting, repo, head, snapshot, taken)).toBe(taken);
      expect(await snapshotWritten(converting, snapshot, head, taken)).toBe(false);
    } finally {
      await removeSnapshots(runRoot, () => undefined, async (target) => rmSync(target, { recursive: true, force: true }));
    }
  });

  // Windows keeps no ctime for git to compare.
  it.skipIf(process.platform === 'win32')('seals a snapshot with its index fresh, so git hashes no file there again', async () => {
    const dir = group();
    const runRoot = join(dir, 'run');
    const snapshot = snapshotOf(runRoot, 'web');
    // Sealing a file changes its ctime, and git compares it to the second: a seal a second after the checkout, as a
    // large repo's is, leaves an index that has git hash every file again on each `git status`, which the read-only
    // `.git` can never save. What the index records is what the file has.
    await takeSnapshot(async (cwd, args) => {
      const out = git(cwd, ...args);
      if (args.includes('checkout')) await new Promise((resolve) => setTimeout(resolve, 1100));
      return out;
    }, join(dir, 'web'), git(join(dir, 'web'), 'rev-parse', 'HEAD'), snapshot);
    try {
      const recorded = /ctime: (\d+):/.exec(git(snapshot, 'ls-files', '--debug', 'index.html'));
      expect(recorded?.[1]).toBe(String(statSync(join(snapshot, 'index.html'), { bigint: true }).ctimeNs / 1_000_000_000n));
    } finally {
      await removeSnapshots(runRoot, () => undefined, async (target) => rmSync(target, { recursive: true, force: true }));
    }
  });

  // An immutable flag stops the chmod that gives a directory's write bit back, and with it the whole removal (ADR-0046).
  it.skipIf(process.platform !== 'darwin')('discards the run though a snapshot file is immutable', async () => {
    const { dir, iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const { cwd } = await iso.prepare(first, run);
    const snapshot = realpath(join(cwd, 'web'));
    execFileSync('/usr/bin/chflags', ['uchg', join(snapshot, 'index.html')]);
    await iso.release(run, first.id, { keep: false });

    await iso.discard(run, { integration: 'delete' });
    for (const repo of GROUP) expect(git(join(dir, repo), 'branch', '--list', `ordewell/${run.id}/*`), repo).toBe('');
    expect(existsSync(join(snapshot, '..'))).toBe(false);
  });

  it.each(['keep', 'delete', 'delete-merged'] as const)('keeps the snapshots while the run goes on, and removes them when it ends (%s)', async (integration) => {
    const { iso, run } = await startGroup();
    const first = declaring(1, 'Api only', ['api']);
    const { cwd } = await iso.prepare(first, run);
    const snapshot = realpath(join(cwd, 'web'));
    await iso.release(run, first.id, { keep: false });
    // A task's end takes its way to the snapshot, never the snapshot: the next task reads it.
    expect(existsSync(cwd)).toBe(false);
    expect(readFileSync(join(snapshot, 'index.html'), 'utf8')).toBe('<p>web</p>\n');
    await iso.pruneOrphans(run);
    expect(existsSync(snapshot)).toBe(true);

    await iso.prepare(declaring(2, 'Api again', ['api']), run);
    await iso.discard(run, { integration });
    for (const repo of GROUP) expect(existsSync(join(snapshot, '..', repo)), repo).toBe(false);
    expect(existsSync(join(snapshot, '..'))).toBe(false);
  });

  it('reads a task\'s diff from the repos it declares, none from the ones it only read', async () => {
    const { iso, run } = await startGroup();
    const t = declaring(1, 'Api only', ['api']);
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'api', 'route.ts'), 'route\n');

    const diff = await iso.taskDiff?.(run, t.id, { names: true });
    expect(diff).toMatchObject({ available: true });
    expect(diff?.available && diff.text.split('\0').filter(Boolean)).toEqual(['api/route.ts']);
  });

  it('takes the snapshot of the run\'s start again for a run that has none, as one from before snapshots', async () => {
    const { dir, iso, run } = await startGroup();
    const first = declaring(1, 'Web page', ['web']);
    const one = await iso.prepare(first, run);
    writeFileSync(join(one.cwd, 'web', 'page.html'), 'page\n');
    expect(await iso.integrate(first, run)).toBe('merged');
    await removeDir(join(dir, '.ordewell', 'worktrees', run.id, 'snapshots'));

    const { cwd } = await iso.prepare(declaring(2, 'Api only', ['api']), run);
    expect(git(join(cwd, 'web'), 'rev-parse', 'HEAD')).toBe(run.repos.find((repo) => repo.path === 'web')!.baseRef);
    expect(existsSync(join(cwd, 'web', 'page.html'))).toBe(false);
  });

  it('gives a worktree to an undeclared repo whose kept work a retry goes on from', async () => {
    const { iso, run } = await startGroup();
    // Its repos narrowed after it wrote web: the work there is kept, not lost to a snapshot.
    const { cwd } = await iso.prepare(declaring(1, 'Api and web', ['api', 'web']), run);
    writeFileSync(join(cwd, 'web', 'page.html'), 'page\n');
    await iso.release(run, 'task-1', { keep: true });

    const retry = await iso.prepare(declaring(1, 'Api and web', ['api']), run, 'restore');
    expect(retry.restoration).toBe('restored');
    expect(readFileSync(join(retry.cwd, 'web', 'page.html'), 'utf8')).toBe('page\n');
    expect(git(join(retry.cwd, 'web'), 'branch', '--show-current')).toBe(run.tasks['task-1'].branch);
    expect(git(join(retry.cwd, 'infra'), 'branch', '--show-current')).toBe('');
  });
});

/** A task's copy of how `repoSnapshot` digests a `.git`: the algorithm is in the source for any task to read. */
function gitDirDigestOf(gitDir: string): string {
  const lines: string[] = [];
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(gitDir, rel)).sort()) {
      if (rel === '' && name === 'index') continue;
      const entry = rel === '' ? name : `${rel}/${name}`;
      const full = join(gitDir, entry);
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        lines.push(`d ${entry}`);
        walk(entry);
      } else if (stat.isSymbolicLink()) {
        lines.push(`l ${entry} ${readlinkSync(full)}`);
      } else if (stat.isFile()) {
        lines.push(`f ${entry} ${stat.mode & 0o111 ? 'x' : '-'} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
      } else {
        lines.push(`o ${entry}`);
      }
    }
  };
  walk('');
  return createHash('sha256').update(lines.join('\0')).digest('hex');
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
