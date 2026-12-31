import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUserGit, createWorkspaceReader } from '@ordewell/core';
import type { DaemonCallResult } from '../../../../shared/bridge';
import { FrameStore } from '../../../frame/store';
import { windowStore } from '../../../session/desktopHostEnv';
import { fakeDaemon, ok } from '../../../session/__tests__/fakeDaemon';
import { discardTakes, parseCheckoutStatus } from '../../checkout/checkoutModel';
import { notifyCheckoutChange } from '../../checkout/checkoutEvents';
import { watchStashes } from '../restoreStash';

/** What Ordewell set aside or deletes, against real repositories: nothing a person has may go without a word. */

const OWN = 'ordewell: before Merge all of r1';
const OLD = 'ordewell: stashed before an isolated run';

let tmp: string;
let workspace: string;
let offs: Array<() => void> = [];

const git = (cwd: string, ...args: string[]): string => {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
};
const write = (file: string, text: string, root = workspace) => fs.writeFileSync(path.join(root, file), text);
const read = (file: string) => fs.readFileSync(path.join(workspace, file), 'utf8');
const stash = (message: string, root = workspace) => { git(root, 'stash', 'push', '-q', '--include-untracked', '-m', message); return git(root, 'rev-parse', 'refs/stash').trim(); };

const reader = createWorkspaceReader({ config: { workspaceRepos: [] } });
const userGit = createUserGit({ reader, landingRuns: () => [], record: () => undefined });

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-restore-')));
  workspace = path.join(tmp, 'work');
  fs.mkdirSync(workspace);
  git(workspace, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false'], ['core.hooksPath', '.git/hooks']]) git(workspace, 'config', key!, value!);
  write('a.txt', 'one\n');
  write('b.txt', 'one\n');
  git(workspace, 'add', '-A');
  git(workspace, 'commit', '-q', '-m', 'initial');
});

afterEach(() => {
  for (const off of offs) off();
  offs = [];
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A window opened on `root`, its daemon's git routes answered by the real services. */
function openWindow(root = workspace) {
  const answered = async (work: Promise<unknown>): Promise<DaemonCallResult> => work.then(ok, (error: Error) => ({ ok: false as const, status: 400, error: error.message }));
  fakeDaemon({
    'git.repos': () => answered(reader.repos(root).then((repos) => (Array.isArray(repos) ? { repos } : repos))),
    'git.branches': (params) => answered(reader.branches({ workspace: root, repo: String(params?.repo) })),
    'git.stashPop': (_params, body) => answered(userGit.stashPop({ workspace: root }, { stash: (body as { stash: string }).stash })),
  });
  const store = new FrameStore({ workspace: root, platform: 'linux' });
  offs.push(watchStashes(store.api));
  const offer = () => store.getSnapshot().banners.find((b) => b.id === 'changes.restoreStash');
  const press = async (label: string) => { await offer()!.actions!.find((a) => a.label === label)!.run(); };
  /** Time for a look that should offer nothing. */
  const settled = () => new Promise((resolve) => { setTimeout(resolve, 400); });
  return { offer, press, settled };
}

describe('Restore my changes, when the project is opened', () => {
  it.each([['a Stash and merge', OWN], ['a run of 0.20.0 or before', OLD]])('is offered for a stash left by %s, and gives the edits back', async (_what, message) => {
    write('a.txt', 'mine\n');
    write('new.txt', 'new\n');
    stash(message);
    const { offer, press } = openWindow();
    await vi.waitFor(() => expect(offer()?.title).toBe('Your uncommitted changes are still stashed, from before a run or its merge.'));
    await press('Restore my changes');
    expect([read('a.txt'), read('new.txt')]).toEqual(['mine\n', 'new\n']);
    expect(git(workspace, 'stash', 'list')).toBe('');
    expect(offer()).toBeUndefined();

    const again = openWindow();
    await again.settled();
    expect(again.offer()).toBeUndefined();
  });

  it('is not offered for the person\'s own stashes, whatever they are called', async () => {
    for (const [text, message] of [['x\n', 'wip'], ['y\n', 'ordewell: my notes'], ['z\n', `see ${OWN}`]]) { write('a.txt', text!); stash(message!); }
    const { offer, settled } = openWindow();
    await settled();
    expect(offer()).toBeUndefined();
  });

  it('gives back several, the oldest first, and leaves the person\'s own between them', async () => {
    write('a.txt', 'first\n'); stash(OLD);
    write('a.txt', 'theirs\n'); const theirs = stash('wip');
    write('b.txt', 'second\n'); stash(OWN);
    const { offer, press } = openWindow();
    await vi.waitFor(() => expect(offer()?.body).toBe('Restore my changes gives back both stashes, the oldest first.'));
    await press('Restore my changes');
    expect([read('a.txt'), read('b.txt')]).toEqual(['first\n', 'second\n']);
    expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(theirs);
  });

  it('goes once the stash is dropped elsewhere', async () => {
    write('a.txt', 'mine\n');
    stash(OWN);
    const { offer } = openWindow();
    await vi.waitFor(() => expect(offer()).toBeDefined());
    git(workspace, 'stash', 'drop', '-q');
    notifyCheckoutChange();
    await vi.waitFor(() => expect(offer()).toBeUndefined());
  });

  it('once dismissed is not made again for that stash, which is kept, but is for a later one', async () => {
    write('a.txt', 'mine\n');
    const first = stash(OWN);
    const { offer, press } = openWindow();
    await vi.waitFor(() => expect(offer()).toBeDefined());
    await press('Dismiss');
    expect(offer()).toBeUndefined();
    const second = openWindow();
    await second.settled();
    expect(second.offer()).toBeUndefined();
    expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(first);

    write('b.txt', 'later\n');
    stash(OWN);
    const third = openWindow();
    await vi.waitFor(() => expect(third.offer()).toBeDefined());
    expect(third.offer()!.body).toBeUndefined();
    await third.press('Restore my changes');
    expect([read('a.txt'), read('b.txt')]).toEqual(['one\n', 'later\n']);
  });

  it('keeps the stash and the newer edits when both changed a file, and says so where the offer was', async () => {
    write('a.txt', 'mine\n');
    const sha = stash(OWN);
    write('a.txt', 'newer\n');
    const { offer, press, settled } = openWindow();
    await vi.waitFor(() => expect(offer()).toBeDefined());
    await press('Restore my changes');
    expect(read('a.txt')).toBe('newer\n');
    expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(sha);
    expect(offer()?.title).toBe('Some changes could not be restored as they were');
    notifyCheckoutChange();
    await settled();
    expect(offer()?.title).toBe('Some changes could not be restored as they were');
  });

  it('says a conflict with what was committed since as a sentence of its own, and can be closed', async () => {
    write('a.txt', 'mine\n');
    const sha = stash(OWN);
    write('a.txt', 'merged\n');
    git(workspace, 'commit', '-q', '-am', 'merged');
    const { offer, press } = openWindow();
    await vi.waitFor(() => expect(offer()).toBeDefined());
    await press('Restore my changes');
    expect(offer()?.body).toMatch(/^The stash and your checkout both changed a\.txt/);
    await press('Dismiss');
    expect(offer()).toBeUndefined();
    expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(sha);
  });

  it('is not made in another folder of the same repository, whose stash it is not', async () => {
    const other = path.join(tmp, 'other');
    git(workspace, 'worktree', 'add', '-q', '-b', 'side', other);
    write('a.txt', 'side\n', other);
    stash(OWN, other);
    const here = openWindow();
    await here.settled();
    expect(here.offer()).toBeUndefined();
    const there = openWindow(other);
    await vi.waitFor(() => expect(there.offer()).toBeDefined());
  });

  it('reads a damaged record of what was dismissed as none', async () => {
    write('a.txt', 'mine\n');
    stash(OWN);
    windowStore.set(`restoreStash.dismissed::${workspace}`, '{');
    const { offer } = openWindow();
    await vi.waitFor(() => expect(offer()).toBeDefined());
  });
});

describe('the files a discard is said to delete', () => {
  it('are those it does delete, and no other', async () => {
    write('a.txt', 'edited\n');
    write('b.txt', 'staged\n');
    git(workspace, 'add', 'b.txt');
    write('untracked.txt', 'x\n');
    write('staged-new.txt', 'x\n');
    git(workspace, 'add', 'staged-new.txt');
    write('intent.txt', 'x\n');
    git(workspace, 'add', '-N', 'intent.txt');
    const status = parseCheckoutStatus(await reader.status({ workspace, repo: '.' }))!;
    const paths = ['a.txt', 'b.txt', 'intent.txt', 'staged-new.txt', 'untracked.txt'];
    const { fresh, staged } = discardTakes(status, paths);
    expect({ fresh, staged }).toEqual({ fresh: ['intent.txt', 'staged-new.txt', 'untracked.txt'], staged: 1 });

    await userGit.discard({ workspace }, { paths, confirm: { files: paths } });
    expect(paths.filter((file) => !fs.existsSync(path.join(workspace, file)))).toEqual(fresh);
    expect([read('a.txt'), read('b.txt')]).toEqual(['one\n', 'one\n']);
  });
});
