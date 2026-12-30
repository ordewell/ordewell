import { afterEach, describe, expect, it, vi } from 'vitest';
import { patient, removeDir } from '../../testing';
import { change, harness, mergeAll, merges, roots, settledRun, tempDir, USER, write } from './checkoutMergeKit';
import { git, hasGit, initRepo } from './gitWorktreeIsolationKit';

/**
 * A session open since before the person committed, edited or switched outside
 * Ordewell, against real git: whatever acts on the checkout reads it as it
 * acts, and nothing the first screen was told before (its notice) decides.
 */

afterEach(async () => { while (roots.length) await removeDir(roots.pop()!); });

const FILES = { 'a.txt': 'a\n', 'b.txt': 'b\n' };
const head = (root: string) => git(root, 'rev-parse', 'HEAD');
const commit = (root: string, message: string) => { git(root, 'commit', '-qam', message); return head(root); };

/** A session whose one task writes `a.txt` and says what commit its worktree started from. */
function opened(root: string, settings: Parameters<typeof harness>[4] = {}, meanwhile: () => void = () => undefined) {
  const bases: string[] = [];
  const run = harness(root, [change('t1', 1)], {
    t1: (cwd) => { bases.push(head(cwd)); write(cwd, { 'a.txt': 'by the run\n' }); meanwhile(); },
  }, {}, settings);
  const asked = () => run.messages.filter((m) => m.type === 'isolation_blocked').length;
  return { ...run, bases, asked, start: () => run.session.execute({ command: 'run_plan' }, USER) };
}

describe.skipIf(!hasGit)('a checkout moved outside Ordewell while a session is open', () => {
  it('is committed: the run starts from that commit, and asks about no uncommitted change', async () => {
    const root = initRepo(tempDir(), FILES);
    write(root, { 'b.txt': 'edited\n' });
    const { session, bases, asked, start } = opened(root);
    await start();
    await vi.waitFor(() => expect(asked()).toBe(1));
    expect(bases).toEqual([]);

    const now = commit(root, 'outside');
    await start();
    await settledRun(session, 't1');

    expect(bases).toEqual([now]);
    expect(asked()).toBe(1);
  });

  it('is edited after a clean look: the start asks', async () => {
    const root = initRepo(tempDir(), FILES);
    const { spawned, asked, start } = opened(root);
    write(root, { 'b.txt': 'edited\n' });
    await start();
    await vi.waitFor(() => expect(asked()).toBe(1));
    expect(spawned).toEqual([]);
  });

  it('is switched to another branch, or reset: the run starts from what is checked out', async () => {
    const root = initRepo(tempDir(), FILES);
    const first = head(root);
    write(root, { 'b.txt': 'second\n' });
    commit(root, 'second');
    const { session, bases, start } = opened(root);
    git(root, 'checkout', '-q', '-b', 'feature');
    git(root, 'reset', '-q', '--hard', first);
    await start();
    await settledRun(session, 't1');
    expect(bases).toEqual([first]);
  });

  it('gains an edit the merge would write over, then is clean and a commit further: Merge all stops, then merges onto it', async () => {
    const root = initRepo(tempDir(), FILES);
    const { session, start } = opened(root);
    await start();
    await settledRun(session, 't1');

    write(root, { 'a.txt': 'mine\n' });
    expect(await mergeAll(session)).toEqual({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'uncommitted-changes', files: ['a.txt'] }] });

    git(root, 'stash', '-q');
    write(root, { 'b.txt': 'mine\n' });
    const now = commit(root, 'outside');
    expect(await mergeAll(session)).toMatchObject({ outcome: 'merged' });
    expect(git(root, 'merge-base', '--is-ancestor', now, 'HEAD')).toBe('');
    expect(git(root, 'show', 'HEAD:a.txt')).toBe('by the run');
  });

  it('is switched while the run works: the automatic merge at its end stops there', async () => {
    const root = initRepo(tempDir(), FILES);
    const { session, messages, start } = opened(root, { mergeAtGatesAutomatically: true }, () => { git(root, 'checkout', '-q', '-b', 'elsewhere'); });
    const before = head(root);
    await start();
    await settledRun(session, 't1');
    await vi.waitFor(() => expect(merges(messages)).toEqual([
      { outcome: 'blocked', blocked: [{ repo: '.', reason: 'wrong-branch', files: [], expected: 'main', actual: 'elsewhere' }] },
    ]), { timeout: patient(20_000) });
    expect(head(root)).toBe(before);
  });
});
