/*
 * Stopping one task or one plan at any depth, and reading how a tree is doing
 * (ADR-0055 D20), on real repositories. Helpers: childNavigationKit.ts
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { removeDir } from '../../testing';
import { closeSessions, type PlannerTurn as Turn } from './sessionTestKit';
import { roots, heldTasks, deepTasks, childTask, nestedTask, nestedCheck, SUBMIT, REPLY, tree, WAIT } from './childNavigationKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

/** A root over a plan over a plan, whose two tasks `a` and `b` both run until released. */
async function deepRun(more: Record<string, Turn[]> = {}) {
  const held = heldTasks(['a', 'b']);
  const built = tree({
    d: [SUBMIT([nestedTask('n', 1), nestedCheck('c', 2, 'n')]), ...(more.d ?? [REPLY, REPLY, REPLY])],
    n: [SUBMIT([childTask('a', 1), childTask('b', 2)]), ...(more.n ?? [REPLY, REPLY, REPLY])],
  }, { ...held, tasks: deepTasks() });
  await built.parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect([...held.runner.spawned].sort()).toEqual(['a', 'b']), WAIT);
  const nested = async () => (await built.parent.children.list()).find((entry) => entry.depth === 2)!;
  const statuses = async () => Object.fromEntries((await built.parent.children.find((await nested()).sessionId))!.view().run.tasks.map((task) => [task.id, task.status]));
  return { ...held, ...built, nested, statuses };
}

describe('stopping below the first level', () => {
  it('stops one task two plans down by the reference the view shows, leaves the one beside it running, and tells the plan that holds it', async () => {
    const { parent, planners, statuses, release } = await deepRun({ n: [REPLY, REPLY, REPLY] });
    const opened = planners.n.asked.length;

    const outcome = await parent.execute({ command: 'stop_task', task: '1/1:#1' }, { kind: 'supervisor', level: 'act' });

    expect(outcome).toMatchObject({ ok: true, message: expect.stringContaining('Stopped 1/1:#1 "Write a"') });
    expect(await statuses()).toEqual({ a: 'pending', b: 'in_progress' });
    expect(planners.n.asked.length).toBe(opened);
    release('b');
    await vi.waitFor(() => expect(planners.n.asked.slice(opened).join('\n')).toContain('A plan above stopped #1 "Write a"'), WAIT);
    parent.destroy();
  });

  it('keeps a stop whose path names a planner\'s own child from a task further down with that number', async () => {
    const { parent, statuses } = await deepRun();
    const above = (await parent.children.list()).find((entry) => entry.depth === 1)!;

    // What a subplanner at root/1 would once have stopped with the root's name for its own #1: the child's #1 in its place.
    expect(await parent.children.stopTask('1:#1', above.node, 'above')).toMatchObject({ ok: false });
    expect(await statuses()).toEqual({ a: 'in_progress', b: 'in_progress' });
    parent.destroy();
  });

  it('refuses a planner the level does not let stop, and stops nothing', async () => {
    const { parent, statuses } = await deepRun();

    const outcome = await parent.execute({ command: 'stop_task', task: '1/1:#1' }, { kind: 'supervisor', level: 'watch' });

    expect(outcome.ok).toBe(false);
    expect(await statuses()).toEqual({ a: 'in_progress', b: 'in_progress' });
    parent.destroy();
  });

  it('stops a whole plan by its task, for a person, by the ids a surface holds', async () => {
    const { parent, planners, nested } = await deepRun();
    const { parent: above, taskId, sessionId } = await nested();

    const outcome = await (await parent.children.find(above))!.control(taskId!, { kind: 'stop' });

    expect(outcome).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await nested()).state).toBe('ended'), WAIT);
    expect(await (await parent.children.find(sessionId))!.control('a', { kind: 'stop' })).toMatchObject({ ok: false, code: 'view_only' });
    await vi.waitFor(() => expect(planners.d.asked.join('\n')).toContain('A person stopped #1 "Nested n"'), WAIT);
    parent.destroy();
  });
});

describe('a planner reading how it is going', () => {
  it('reads its tree by "tree", and one plan of it by the path that shows', async () => {
    const { parent } = await deepRun();

    const text = (await parent.reading.read({ task: 'tree' })).text;
    expect(text).toContain('- plan 1 (#1) parked: "Write a"; 0 of 2 done, 1 running;');
    expect(text).toContain('- plan 1/1 (1:#1) parked: "Reach n"; 0 of 2 done, 2 running;');
    expect(text).toContain('waits for #1, #2 to end');
    const one = (await parent.reading.read({ task: 'tree:1/1' })).text;
    expect(one).toContain('1/1:#1 "Write a": in_progress');
    expect((await parent.reading.read({ task: 'tree:4' })).isError).toBe(true);
    parent.destroy();
  });
});
