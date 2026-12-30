import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { LegacyPlanState } from '../../models/Task';
import { fakeConfig, patient, removeDir } from '../../testing';
import type { SessionMessage } from '../SessionMessage';
import { change, filesOf, harness, mergeAll, merges, roots, settledRun, tempDir, theirs, USER, write, type Work } from './checkoutMergeKit';
import { create, git, hasGit, initRepo } from './gitWorktreeIsolationKit';
import { taskOf } from './sessionTestKit';

/**
 * A person with uncommitted edits starts a run from their last commit
 * (ADR-0013): against real git, their files, index and untracked files stay
 * byte for byte as they were, and the merge at the end never overwrites them.
 */

afterEach(async () => { while (roots.length) await removeDir(roots.pop()!); });

const TRACKED = { 'staged.txt': 'staged\n', 'unstaged.txt': 'unstaged\n', 'both.txt': 'both\n', 'moved.txt': 'moved\n', 'gone.txt': 'gone\n', 'other.txt': 'other\n' };

/** Every way a person leaves work uncommitted. */
function edit(root: string): void {
  write(root, { 'staged.txt': 'staged, edited\n', 'both.txt': 'both, staged\n', 'added.txt': 'added\n' });
  git(root, 'add', 'staged.txt', 'both.txt', 'added.txt');
  git(root, 'mv', 'moved.txt', 'renamed.txt');
  write(root, { 'unstaged.txt': 'unstaged, edited\n', 'both.txt': 'both, staged and edited\n', 'untracked.txt': 'untracked\n', 'dir/untracked.txt': 'deeper\n' });
  rmSync(join(root, 'gone.txt'));
}

const blocks = (messages: readonly SessionMessage[]) => messages.filter((m) => m.type === 'isolation_blocked');

describe.skipIf(!hasGit)('a run started from the last commit', () => {
  it('is offered beside running without isolation, runs on the committed files, and leaves staged, unstaged and untracked work as it was', async () => {
    const root = initRepo(tempDir(), TRACKED);
    edit(root);
    const before = theirs(root);
    const { session, spawned, messages } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'feature.txt': 'feature\n' }) });

    await session.execute({ command: 'run_plan' }, USER);

    expect(blocks(messages)).toEqual([expect.objectContaining({ reason: 'dirty', fromLastCommit: true })]);
    const again = await session.execute({ command: 'run_plan' }, USER);
    expect(again.message).toBe('Nothing started: your checkout has uncommitted changes. Start from your last commit, or run without isolation.');
    expect(theirs(root)).toEqual(before);

    await session.continueFromLastCommit();
    await settledRun(session, 't1');

    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cwd).not.toBe(root);
    expect(spawned[0]!.saw).toEqual(['both.txt', 'gone.txt', 'moved.txt', 'other.txt', 'staged.txt', 'unstaged.txt']);
    expect(theirs(root)).toEqual(before);
  });

  it('says once that it started there, and that the edits stay', async () => {
    const root = initRepo(tempDir(), TRACKED);
    write(root, { 'other.txt': 'other, edited\n' });
    const { session, notices } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'feature.txt': 'feature\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');

    expect(notices.filter((n) => /last commit|committed HEAD/.test(n.message))).toEqual([
      { type: 'notice', level: 'info', message: 'Started from your last commit. Your edits stay as they are, and the agents do not see them.' },
    ]);
  });

  it('merges work that touches none of the edits beside them, staged ones included', async () => {
    const root = initRepo(tempDir(), TRACKED);
    edit(root);
    const { session } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'other.txt': 'other, by the run\n', 'feature.txt': 'feature\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');
    const before = theirs(root);
    const staged = git(root, 'diff', '--cached');
    const unstaged = git(root, 'diff');

    expect(await mergeAll(session)).toMatchObject({ outcome: 'merged' });

    const at = (text: string) => Buffer.from(text).toString('base64');
    expect(filesOf(theirs(root))).toEqual({ ...filesOf(before), 'other.txt': at('other, by the run\n'), 'feature.txt': at('feature\n') });
    expect(git(root, 'diff', '--cached')).toBe(staged);
    expect(git(root, 'diff')).toBe(unstaged);
  });

  it.each([
    ['staged', 'staged.txt'],
    ['unstaged', 'unstaged.txt'],
    ['staged and new', 'added.txt'],
    ['untracked', 'untracked.txt'],
    ['deleted', 'gone.txt'],
    ['renamed', 'moved.txt'],
  ])('stops the merge on a file with %s work of theirs, names it, and changes nothing', async (_how, file) => {
    const root = initRepo(tempDir(), TRACKED);
    edit(root);
    const { session, messages } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { [file]: 'by the run\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');
    const before = theirs(root);

    const result = await mergeAll(session);

    expect(result).toEqual({ outcome: 'blocked', blocked: [expect.objectContaining({ reason: 'uncommitted-changes', files: [file] })] });
    expect(merges(messages)).toEqual([result]);
    expect(theirs(root)).toEqual(before);
  });

  it('stops the merge on a file only their uncommitted .gitignore ignores, which git would write over without a word', async () => {
    const root = initRepo(tempDir(), { ...TRACKED, '.gitignore': 'dist\n' });
    write(root, { '.gitignore': 'dist\nnotes\n', 'notes/mine.txt': 'mine\n' });
    // The run's last commit knows no such rule, so its landing takes the file in.
    const { session } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'notes/mine.txt': 'by the run\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');
    const before = theirs(root);

    expect(await mergeAll(session)).toEqual({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'uncommitted-changes', files: ['notes/mine.txt'] }] });
    expect(theirs(root)).toEqual(before);

    rmSync(join(root, 'notes'), { recursive: true });
    expect(await mergeAll(session)).toMatchObject({ outcome: 'merged' });
    expect(readFileSync(join(root, 'notes', 'mine.txt'), 'utf8')).toBe('by the run\n');
  });

  it('leaves edits alone when the merge conflicts with a commit they made meanwhile', async () => {
    const root = initRepo(tempDir(), TRACKED);
    write(root, { 'unstaged.txt': 'unstaged, edited\n', 'untracked.txt': 'untracked\n' });
    const { session } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'other.txt': 'by the run\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');
    write(root, { 'other.txt': 'by hand\n' });
    git(root, 'commit', '-q', '-m', 'by hand', 'other.txt');
    const before = filesOf(theirs(root));

    expect(await mergeAll(session)).toMatchObject({ outcome: 'conflict', files: ['other.txt'] });
    expect(filesOf(theirs(root))).toEqual(before);
    expect(git(root, 'status', '--porcelain')).toBe('M unstaged.txt\n?? untracked.txt');
  });

  it('says at the landing which file of theirs it changes too, before any merge', async () => {
    const root = initRepo(tempDir(), TRACKED);
    write(root, { 'other.txt': 'other, edited\n' });
    const { session, notices } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'other.txt': 'by the run\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');

    expect(notices.filter((n) => n.level === 'warn').map((n) => n.message)).toEqual([expect.stringMatching(/"other\.txt", which you are editing in your checkout/)]);
  });

  it('covers a group of repositories with the one choice', async () => {
    const dir = tempDir();
    const [api, web] = ['api', 'web'].map((name) => initRepo(join(dir, name), TRACKED)) as [string, string];
    edit(api);
    write(web, { 'other.txt': 'other, edited\n' });
    const before = [theirs(api), theirs(web)];
    const { session, spawned, messages } = harness(dir, [change('t1', 1)], {
      t1: (cwd) => write(cwd, { 'api/feature.txt': 'feature\n', 'web/other.txt': 'by the run\n' }),
    });
    await session.execute({ command: 'run_plan' }, USER);
    expect(blocks(messages)).toEqual([{ type: 'isolation_blocked', reason: 'dirty', repos: ['api', 'web'], fromLastCommit: true, message: 'You have uncommitted changes in api, web. How should this run start?' }]);

    await session.continueFromLastCommit();
    await settledRun(session, 't1');
    expect(spawned[0]!.cwd).not.toBe(dir);
    expect([theirs(api), theirs(web)]).toEqual(before);

    // One repo holds an edit of theirs the run changed too, so neither merges.
    expect(await mergeAll(session)).toMatchObject({ outcome: 'blocked', blocked: [{ repo: 'web', reason: 'uncommitted-changes', files: ['other.txt'] }] });
    expect([theirs(api), theirs(web)]).toEqual(before);

    git(web, 'checkout', '-q', '--', 'other.txt');
    expect(await mergeAll(session)).toMatchObject({ outcome: 'merged' });
    expect(readFileSync(join(api, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(readFileSync(join(api, 'both.txt'), 'utf8')).toBe('both, staged and edited\n');
    expect(readFileSync(join(web, 'other.txt'), 'utf8')).toBe('by the run\n');
  });

  it('is not offered, and refused, while a repository of the group has no commit yet: its files would be shared live', async () => {
    const dir = tempDir();
    const api = initRepo(join(dir, 'api'), TRACKED);
    mkdirSync(join(dir, 'fresh'));
    git(join(dir, 'fresh'), 'init', '-q', '-b', 'main');
    write(join(dir, 'fresh'), { 'draft.txt': 'draft\n' });
    edit(api);
    const { session, spawned, messages } = harness(dir, [change('t1', 1)], {});
    await session.execute({ command: 'run_plan' }, USER);

    expect(blocks(messages)).toEqual([{ type: 'isolation_blocked', reason: 'dirty', repos: ['api'], message: 'Tracked files have uncommitted changes in api, so tasks cannot run in isolated worktrees. Commit or stash them and run again, or run this plan without isolation.' }]);
    await expect(session.continueFromLastCommit()).rejects.toThrow('a repository that has no commit yet');
    expect(spawned).toEqual([]);
    // The other still answers it.
    await session.continueWithoutIsolation();
    await settledRun(session, 't1');
  });

  it('is not offered while a repository nested in the workspace holds edits: it is linked live, so the agents would see and change them', async () => {
    const root = initRepo(tempDir(), { ...TRACKED, '.gitignore': 'libs\n' });
    const lib = initRepo(join(root, 'libs', 'lib'), { 'lib.txt': 'lib\n' });
    write(root, { 'other.txt': 'other, edited\n' });
    write(lib, { 'lib.txt': 'lib, edited\n' });
    const { session, spawned, messages } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'libs/lib/lib.txt': 'by the run\n' }) });
    await session.execute({ command: 'run_plan' }, USER);

    expect(blocks(messages)).toEqual([expect.not.objectContaining({ fromLastCommit: true })]);
    await expect(session.continueFromLastCommit()).rejects.toThrow('nested inside this one that has uncommitted changes');
    expect(spawned).toEqual([]);
    expect(readFileSync(join(lib, 'lib.txt'), 'utf8')).toBe('lib, edited\n');

    // Clean, it holds nothing of theirs to give away.
    git(lib, 'checkout', '-q', '--', 'lib.txt');
    await session.execute({ command: 'stop_run' }, USER);
    await session.execute({ command: 'run_plan' }, USER);
    expect(blocks(messages).at(-1)).toMatchObject({ fromLastCommit: true });
  });

  it('gives the agents no new file of theirs through a link, and links what git ignores as ever', async () => {
    const root = initRepo(tempDir(), { ...TRACKED, '.gitignore': '.env\n' });
    write(root, { '.env': 'SECRET=1\n', '.env.example': 'KEY=mine\n', '.claude/skills/mine.md': 'draft\n' });
    git(root, 'add', '.env.example');
    let linked: string[] = [];
    const { session } = harness(root, [change('t1', 1)], {
      t1: (cwd) => { linked = readdirSync(cwd).filter((name) => name.startsWith('.') && !name.startsWith('.git')); write(cwd, { '.env.example': 'KEY=agent\n' }); },
    });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');

    expect(linked).toEqual(['.env']);
    expect(readFileSync(join(root, '.env.example'), 'utf8')).toBe('KEY=mine\n');
    expect(await mergeAll(session)).toMatchObject({ outcome: 'blocked', blocked: [{ reason: 'uncommitted-changes', files: ['.env.example'] }] });
  });

  it.each([[true, false], [undefined, true]] as const)('a delegated task\'s own tasks get such a file only where it did (from the last commit: %s)', async (fromLastCommit, linked) => {
    const root = initRepo(tempDir(), { ...TRACKED, '.gitignore': '.env\n' });
    write(root, { '.env': 'SECRET=1\n', '.env.example': 'KEY=mine\n' });
    const isolation = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await isolation.startRun(root);
    if (fromLastCommit) run.fromLastCommit = fromLastCommit;
    const { cwd: above } = await isolation.prepare(change('parent', 1), run);
    const child = await isolation.startRun(above, root);
    const { cwd } = await isolation.prepare(change('child', 1), child);

    expect(readdirSync(cwd)).toContain('.env');
    expect(readdirSync(cwd).includes('.env.example')).toBe(linked);
  });

  it('keeps what they staged of a file they went on editing, though they told git to autostash at a merge', async () => {
    const root = initRepo(tempDir(), TRACKED);
    git(root, 'config', 'merge.autoStash', 'true');
    edit(root);
    const { session } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'feature.txt': 'feature\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');
    const staged = git(root, 'diff', '--cached');
    const unstaged = git(root, 'diff');

    expect(await mergeAll(session)).toMatchObject({ outcome: 'merged' });
    expect(git(root, 'diff', '--cached')).toBe(staged);
    expect(git(root, 'diff')).toBe(unstaged);
  });

  it('stops the merge on an ignored file whose name differs from the run\'s only in case, where that is one file', async () => {
    const root = initRepo(tempDir(), { ...TRACKED, '.gitignore': 'dist\n' });
    write(root, { '.gitignore': 'dist\nNotes.txt\n', 'Notes.txt': 'mine\n' });
    const oneFile = readdirSync(root).includes('Notes.txt') && existsSync(join(root, 'notes.txt'));
    const { session } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'notes.txt': 'by the run\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueFromLastCommit();
    await settledRun(session, 't1');

    expect(await mergeAll(session)).toMatchObject(oneFile ? { outcome: 'blocked', blocked: [{ files: ['Notes.txt'] }] } : { outcome: 'merged' });
    expect(readFileSync(join(root, 'Notes.txt'), 'utf8')).toBe('mine\n');
  });

  it('is never asked of a lone repository with no commit yet, which runs as it always has', async () => {
    const root = tempDir();
    git(root, 'init', '-q', '-b', 'main');
    write(root, { 'draft.txt': 'draft\n' });
    const { session, spawned, messages } = harness(root, [change('t1', 1)], {});
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't1');

    expect(blocks(messages)).toEqual([]);
    expect(spawned[0]!.cwd).toBe(root);
  });

  it('starts nothing where git can make no worktree, rather than share the checkout the person meant to keep', async () => {
    const root = initRepo(tempDir(), TRACKED);
    edit(root);
    const { session, spawned, notices } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'other.txt': 'by the run\n' }) });
    await session.execute({ command: 'run_plan' }, USER);
    // A file where git keeps its worktrees: every `git worktree add` fails.
    rmSync(join(root, '.git', 'worktrees'), { recursive: true, force: true });
    writeFileSync(join(root, '.git', 'worktrees'), '');
    const before = theirs(root);

    await session.continueFromLastCommit();

    expect(spawned).toEqual([]);
    expect(theirs(root)).toEqual(before);
    // Said on the stream: the daemon's surfaces have no other word of a start refused in its scheduler.
    expect(notices.filter((n) => n.level !== 'info').map((n) => n.message)).toEqual([expect.stringMatching(/^Nothing was started, and your edits are as they were\. This run cannot start from your last commit: /)]);
    expect(notices.filter((n) => /without worktree isolation/.test(n.message))).toEqual([]);
    expect(git(root, 'branch', '--list', 'ordewell/*')).toBe('');
  });

  it('starts nothing where git refuses a worktree in one edited repository of a group', async () => {
    const dir = tempDir();
    const [api, web] = ['api', 'web'].map((name) => initRepo(join(dir, name), TRACKED)) as [string, string];
    edit(api);
    writeFileSync(join(api, '.git', 'worktrees'), '');
    const before = theirs(api);
    const { session, spawned, notices } = harness(dir, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'api/other.txt': 'by the run\n' }) });
    await session.execute({ command: 'run_plan' }, USER);

    await session.continueFromLastCommit();

    expect(spawned).toEqual([]);
    expect(theirs(api)).toEqual(before);
    expect(notices.map((n) => n.message)).toContainEqual(expect.stringContaining('git refused a worktree in api'));
    expect(git(web, 'branch', '--list', 'ordewell/*')).toBe('');
  });

  it('retries, goes on after a reload and runs again, asking only as a new run starts', async () => {
    const root = initRepo(tempDir(), TRACKED);
    edit(root);
    const before = theirs(root);
    let failures = 1;
    const tasks = [change('t1', 1), change('t2', 2, { dependencies: ['t1'] })];
    const work: Record<string, Work> = {
      t1: (cwd) => { if (failures-- > 0) throw new Error('not yet'); write(cwd, { 'one.txt': 'one\n' }); },
      t2: (cwd) => write(cwd, { 'two.txt': readFileSync(join(cwd, 'one.txt'), 'utf8') }),
    };
    const first = harness(root, tasks, work);
    // Only the first task, so the second is what is left for after the reload.
    await first.session.execute({ command: 'run_task', task: 't1' }, USER);
    await first.session.continueFromLastCommit();
    await vi.waitFor(() => expect(taskOf(first.session, 't1')?.status).toBe('failed'), { timeout: patient(20_000) });
    await vi.waitFor(() => expect(first.session.isExecuting).toBe(false));
    expect(await first.session.execute({ command: 'retry_task', task: 't1', from: 'fresh' }, USER)).toMatchObject({ ok: true });
    await settledRun(first.session, 't1');
    expect(theirs(root)).toEqual(before);

    const saved: LegacyPlanState = structuredClone(first.session.planState!);
    first.session.destroy();
    const again = harness(root, saved.tasks, work, saved);
    await again.session.execute({ command: 'run_plan' }, USER);
    await settledRun(again.session, 't2');
    // Neither the retry nor the reload asked again: it is one run's choice, until its work is merged.
    expect([...blocks(first.messages), ...blocks(again.messages)]).toHaveLength(1);
    expect(theirs(root)).toEqual(before);

    expect(await mergeAll(again.session)).toMatchObject({ outcome: 'merged' });
    expect(readFileSync(join(root, 'two.txt'), 'utf8')).toBe('one\n');
    expect(await again.session.execute({ command: 'mark_not_done', task: 't2', confirmed: true }, USER)).toMatchObject({ ok: true });
    expect(await again.session.execute({ command: 'retry_task', task: 't2', from: 'fresh' }, USER)).toMatchObject({ ok: true });
    // A run of its own over the same edits: the choice before was for that run only.
    expect(blocks(again.messages)).toHaveLength(1);
    const edited = theirs(root);
    await again.session.continueFromLastCommit();
    await settledRun(again.session, 't2');
    expect(theirs(root)).toEqual(edited);
  });
});
