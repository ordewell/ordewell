/*
 * What a child plan's own run says of its merge (ADR-0055 D12), on real
 * repositories: it merges into its delegated task's branch, in that task's
 * worktree, never into the user's.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import type { ChildPlanHandle } from '../ChildDirectory';
import { removeDir } from '../../testing';
import { closeSessions } from './sessionTestKit';
import { roots, git, heldTasks, childTask, SUBMIT, DONE, REPLY, tree, WAIT } from './childNavigationKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

/** A child at work on `a`, watched, with the worktree its run merges into. */
async function watchedChild() {
  const { runner, release } = heldTasks(['a']);
  const { parent } = tree({ d: [SUBMIT([childTask('a', 1)]), DONE, REPLY, REPLY] }, { runner });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(runner.spawned).toEqual(['a']), WAIT);
  const [entry] = await parent.children.list();
  const child = (await parent.children.find(entry.sessionId))!;
  const said: string[] = [];
  child.watch((frame) => { if (frame.type === 'notice') said.push(frame.message); });
  const worktree = Object.values(parent.planState!.isolation!.run.tasks.d.repos)[0].worktree;
  return { parent, child, said, worktree, release: () => release('a') };
}

const USERS = /your (checkout|branch|checked-out branch|tree)|Merge all again|when you use Merge all|handed over to you/;

/** What the child's own view says waits on someone. */
const waits = (child: ChildPlanHandle): string => (child.view().run.escalations ?? []).map((wait) => wait.reason).join('\n');

describe('a child plan\'s own merge, as whoever watches it reads it', () => {
  it('says the work went into its delegated task\'s branch', async () => {
    const { parent, said, release } = await watchedChild();

    release();
    await vi.waitFor(() => expect(parent.planTasks[0].status).toBe('completed'), WAIT);

    expect(said).toContainEqual(expect.stringMatching(/^Merged ordewell\/\S+ into its delegated task's branch\.$/));
    expect(said.filter((line) => line.includes('checked-out branch'))).toEqual([]);
    parent.destroy();
  });

  it('names that branch and worktree when the merge conflicts', async () => {
    const { parent, child, said, worktree, release } = await watchedChild();
    writeFileSync(join(worktree, 'a.txt'), 'written beside the run\n');
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-q', '-m', 'beside the run');

    release();
    await vi.waitFor(() => expect(said).toContainEqual(expect.stringMatching(/^Automatic Merge all at the end of the run stopped/)), WAIT);

    expect(said).toContainEqual(expect.stringMatching(/^Merging ordewell\/\S+ conflicted, so it was aborted: its delegated task's worktree is as it was\.$/));
    expect(said).toContainEqual(expect.stringMatching(/stopped: merging into its delegated task's branch conflicts in a\.txt: .*Ordewell tries again by itself once its delegated task's branch moves\.$/));
    expect(said.filter((line) => USERS.test(line))).toEqual([]);
    await vi.waitFor(() => expect(waits(child)).toContain('merging into its delegated task\'s branch conflicts in a.txt'), WAIT);
    expect(waits(child)).not.toMatch(USERS);
    parent.destroy();
  });

  it('names that worktree when something in it keeps the merge back', async () => {
    const { parent, child, said, worktree, release } = await watchedChild();
    writeFileSync(join(worktree, 'a.txt'), 'left there, uncommitted\n');

    release();
    await vi.waitFor(() => expect(said).toContainEqual(expect.stringMatching(/^Automatic Merge all at the end of the run is held back/)), WAIT);

    expect(said).toContainEqual('Merged nothing, so every tree is as it was: its delegated task\'s worktree has uncommitted changes to a.txt.');
    expect(said.filter((line) => USERS.test(line))).toEqual([]);
    await vi.waitFor(() => expect(waits(child)).toContain('It is held back because its delegated task\'s worktree has uncommitted changes to a.txt'), WAIT);
    expect(waits(child)).not.toMatch(USERS);
    parent.destroy();
  });
});
