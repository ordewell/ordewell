/*
 * What a child plan's own run says of its merge (ADR-0055 D12), on real
 * repositories: it merges into its delegated task's branch, in that task's
 * worktree, never into the user's.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import type { ChildPlanHandle } from '../ChildDirectory';
import { FakeRunnerSession, fakeConfig, removeDir } from '../../testing';
import type { IRunner } from '../../interfaces/IRunner';
import type { PlannerTurn } from './sessionTestKit';
import { tree as delegatedTree, check, delegated, removeRepos } from './delegationTestKit';
import { closeSessions } from './sessionTestKit';
import { roots, git, heldTasks, childTask, deferred, SUBMIT, DONE, REPLY, tree, WAIT } from './childNavigationKit';

afterEach(async () => {
  await closeSessions();
  await removeRepos();
  while (roots.length) await removeDir(roots.pop()!);
});

/** A child at work on `a`, watched, with the worktree its run merges into. `atEnd` is its subplanner's turn once that run ends. */
async function watchedChild(atEnd: PlannerTurn) {
  const { runner, release } = heldTasks(['a']);
  const { parent } = tree({ d: [SUBMIT([childTask('a', 1)]), atEnd, REPLY, REPLY] }, { runner });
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
    const { parent, said, release } = await watchedChild(DONE);

    release();
    await vi.waitFor(() => expect(parent.planTasks[0].status).toBe('completed'), WAIT);

    expect(said).toContainEqual(expect.stringMatching(/^Merged ordewell\/\S+ into its delegated task's branch\.$/));
    expect(said.filter((line) => line.includes('checked-out branch'))).toEqual([]);
    parent.destroy();
  });

  it('names that branch and worktree when the merge conflicts', async () => {
    // The subplanner stays in its next turn: once its turns are over the child closes, and its waiting list with it.
    const turn = deferred();
    const { parent, child, said, worktree, release } = await watchedChild(() => turn.promise);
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
    expect(told(child)).not.toMatch(YOURS);
    turn.resolve();
    parent.destroy();
  });

  it('names that worktree when something in it keeps the merge back', async () => {
    // The subplanner stays in its next turn: once its turns are over the child closes, and its waiting list with it.
    const turn = deferred();
    const { parent, child, said, worktree, release } = await watchedChild(() => turn.promise);
    writeFileSync(join(worktree, 'a.txt'), 'left there, uncommitted\n');

    release();
    await vi.waitFor(() => expect(said).toContainEqual(expect.stringMatching(/^Automatic Merge all at the end of the run is held back/)), WAIT);

    expect(said).toContainEqual('Merged nothing, so every tree is as it was: its delegated task\'s worktree has uncommitted changes to a.txt.');
    expect(said.filter((line) => USERS.test(line))).toEqual([]);
    await vi.waitFor(() => expect(waits(child)).toContain('It is held back because its delegated task\'s worktree has uncommitted changes to a.txt'), WAIT);
    expect(waits(child)).not.toMatch(USERS);
    turn.resolve();
    parent.destroy();
  });
});

/** A script runner that holds each script until {@link release}. */
function heldScripts() {
  const waiting = new Map<string, () => void>();
  const spawned: string[] = [];
  const runner: IRunner = {
    spawn: async (opts) => {
      spawned.push(opts.taskId);
      const session = new FakeRunnerSession(`script-${opts.taskId}-${spawned.length}`, opts.taskId);
      waiting.set(opts.taskId, () => session.reportScriptExit({ outcome: 'passed' }));
      return session;
    },
    stop: async () => undefined,
    stopAll: () => undefined,
    activeCount: 0,
  };
  return { runner, spawned, release: (id: string) => waiting.get(id)?.() };
}

/** A script of a child's plan that works in its delegated task's worktree, so it waits at a merge gate (ADR-0056 M9). */
const script = (id: string, order: number, dependencies: string[] = []) =>
  ({ id, order, title: `Run ${id}`, description: id, type: 'script', sliceType: 'AFK', commands: [['git', 'log', '-1']], dependencies });

/** A child granted `effect`, so its covered scripts run unsealed in its own worktree, watched, with `a` held. */
async function childWithScripts(turns: PlannerTurn[]) {
  const { runner, release } = heldTasks(['a']);
  const scripts = heldScripts();
  const { parent } = delegatedTree(turns, {
    runner, scriptRunner: scripts.runner, seals: true, config: fakeConfig({ effectAllowlist: ['git log -1'] }),
    tasks: [delegated({ grants: ['effect'] }), check({ taskMode: 'plan', readOnly: true })],
  });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(runner.spawned).toEqual(['a']), WAIT);
  const [entry] = await parent.children.list();
  const child = (await parent.children.find(entry.sessionId))!;
  const said: string[] = [];
  child.watch((frame) => { if (frame.type === 'notice') said.push(frame.message); });
  const worktree = Object.values(parent.planState!.isolation!.run.tasks.d.repos)[0].worktree;
  return { parent, child, said, worktree, scripts, release: () => release('a') };
}

/** The reason and the guide of everything the child's own view says waits on someone. */
const told = (child: ChildPlanHandle): string => (child.view().run.escalations ?? []).map(({ reason, guide }) => `${reason}\n${JSON.stringify(guide)}`).join('\n');

const YOURS = /your (checkout|branch|checked-out branch|tree)|branch you have checked out/;

describe('a child plan\'s merge gate, as whoever watches it reads it', () => {
  it('names its delegated task\'s branch while the merge it waits for is held back', async () => {
    // The subplanner stays in its next turn, so its child is open while its waiting list is read.
    const turn = deferred();
    const { parent, child, said, worktree, release } = await childWithScripts([SUBMIT([childTask('a', 1), script('s', 2, ['a'])]), () => turn.promise, REPLY, REPLY]);
    writeFileSync(join(worktree, 'a.txt'), 'left there, uncommitted\n');

    release();
    await vi.waitFor(() => expect(said).toContainEqual('Waiting for Merge all: "Run s" needs work that is not merged into its delegated task\'s branch yet.'), WAIT);
    await vi.waitFor(() => expect(told(child)).toContain('the work of #1 is not merged into its delegated task\'s branch yet. It is held back because its delegated task\'s worktree has uncommitted changes to a.txt'), WAIT);

    expect(said.filter((line) => YOURS.test(line))).toEqual([]);
    expect(told(child)).not.toMatch(YOURS);
    turn.resolve();
    parent.destroy();
  });

  it('names it for a script its subplanner added behind unmerged work', async () => {
    const ADD: PlannerTurn = async (tools) => {
      const reply = await tools.runScript!({ title: 'Run s', commands: [['git', 'log', '-1']], dependencies: ['a'] }, { signal: new AbortController().signal });
      if (reply.isError) throw new Error(reply.text);
    };
    const { parent, said, worktree, release } = await childWithScripts([SUBMIT([childTask('a', 1)]), ADD, REPLY, REPLY]);
    writeFileSync(join(worktree, 'a.txt'), 'left there, uncommitted\n');

    release();
    await vi.waitFor(() => expect(said).toContainEqual('Task "Run s" waits for Merge all: the work of "Write a" is not merged into its delegated task\'s branch yet.'), WAIT);

    expect(said.filter((line) => YOURS.test(line))).toEqual([]);
    parent.destroy();
  });

  it('names its delegated task\'s worktree while a script running there holds the merge', async () => {
    const { parent, child, said, scripts, release } = await childWithScripts([SUBMIT([script('t', 1), childTask('a', 2), script('s', 3, ['a'])]), REPLY, REPLY, REPLY]);
    await vi.waitFor(() => expect(scripts.spawned).toEqual(['t']), WAIT);

    release();
    await vi.waitFor(() => expect(said).toContainEqual(expect.stringMatching(/^Automatic merging waits for task .*"Run t".*, which runs in its delegated task's worktree\. It merges when that task ends\.$/)), WAIT);
    await vi.waitFor(() => expect(told(child)).toContain('Automatic merging waits for #1 "Run t", which runs in its delegated task\'s worktree.'), WAIT);

    expect(said.filter((line) => YOURS.test(line))).toEqual([]);
    expect(told(child)).not.toMatch(YOURS);
    parent.destroy();
  });
});
