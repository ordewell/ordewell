/*
 * Stopping one task or one plan at any depth, and reading how a tree is doing
 * (ADR-0055 D20), on real repositories. Helpers: childNavigationKit.ts
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { removeDir } from '../../testing';
import { closeSessions, type PlannerTurn as Turn } from './sessionTestKit';
import { roots, heldTasks, deepTasks, childTask, nestedTask, nestedCheck, SUBMIT, REPLY, tree, deferred, WAIT } from './childNavigationKit';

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

describe('a stop from above that lands during the subplanner\'s turn', () => {
  const never = { signal: new AbortController().signal };
  const DONE_CALL = { status: 'done' as const, summary: 'All written.', commit: { subject: 'Write it' } };

  /** A child whose second turn, opened by a person's message, waits for `stopped` and then does `acts`. */
  async function stoppedMidTurn(acts: Turn, after: Turn[] = []) {
    const held = heldTasks(['a', 'b']);
    const stopped = deferred();
    const over = deferred();
    const turn: Turn = async (tools, text) => {
      await stopped.promise;
      try { await acts(tools, text); } finally { over.resolve(); }
    };
    const built = tree({ d: [SUBMIT([childTask('a', 1), childTask('b', 2, ['a'])]), turn, ...after, REPLY, REPLY, REPLY] }, held);
    await built.parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.runner.spawned).toEqual(['a']), WAIT);
    const child = (await built.parent.children.find((await built.parent.children.list())[0].sessionId))!;
    await vi.waitFor(() => expect(child.message('how is it going?')).toMatchObject({ ok: true }), WAIT);
    await vi.waitFor(() => expect(built.planners.d.asked.length).toBe(2), WAIT);
    return { ...built, ...held, child, stopped, over };
  }

  it('is named by the refused done, and a person\'s holds against the subplanner starting the task again until someone asks', async () => {
    const said: { text: string; isError?: boolean }[] = [];
    const { parent, runner, child, stopped, over } = await stoppedMidTurn(async (tools) => {
      // Asked from the press on: the task is pending before the stop has let its worktree go.
      let refused = await tools.taskComplete!(DONE_CALL, never);
      while (!refused.text.includes('is pending')) {
        await new Promise((next) => setImmediate(next));
        refused = await tools.taskComplete!(DONE_CALL, never);
      }
      said.push(refused);
      said.push(await tools.retryTask!({ task: '#1', from: 'fresh' }, never));
      said.push(await tools.runTask!({ task: '#1' }, never));
      said.push(await tools.runPlan!({}, never));
    }, [async (tools) => {
      await tools.retryTask!({ task: '#1', from: 'fresh' }, never);
      said.push(await tools.taskComplete!(DONE_CALL, never));
    }]);

    const pressed = child.control('a', { kind: 'stop' });
    stopped.resolve();
    expect(await pressed).toMatchObject({ ok: true });
    await over.promise;

    expect(said[0]).toMatchObject({ isError: true, text: expect.stringContaining('#1 "Write a" is pending, stopped by a person') });
    expect(said[0].text).toContain('Do not start again what was stopped from above unless asked to');
    expect(said[1].text).toContain('a person stopped task #1');
    expect(said[2].text).toContain('a person stopped task #1');
    expect(runner.spawned).toEqual(['a']);

    expect(child.message('start #1 again')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(runner.spawned).toEqual(['a', 'a']), WAIT);
    // Started again, it is nobody's stop any more.
    await vi.waitFor(() => expect(said).toHaveLength(5), WAIT);
    expect(said[4].text).toMatch(/^Not done yet: /);
    expect(said[4].text).not.toContain('stopped by');
    parent.destroy();
  });

  it('names a plan above as well', async () => {
    const said: { text: string }[] = [];
    const { parent, stopped, over } = await stoppedMidTurn(async (tools) => {
      said.push(await tools.taskComplete!(DONE_CALL, never));
    });

    expect(await parent.execute({ command: 'stop_task', task: '1:#1' }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: true });
    stopped.resolve();
    await over.promise;

    expect(said[0].text).toContain('#1 "Write a" is pending, stopped by a plan above');
    parent.destroy();
  });

  it.each([
    ['person', 'during its turn', 'a person'], ['above', 'during its turn', 'a plan above'],
    ['person', 'between its turns', 'a person'], ['above', 'between its turns', 'a plan above'],
  ] as const)('tells an idle plan who put its task on hold, and never to retry it: %s, %s', async (by, when, who) => {
    const { parent, planners, child, stopped, over } = await stoppedMidTurn(REPLY);
    const settled = async () => (await parent.children.list())[0].state === 'parked';
    if (when === 'between its turns') {
      stopped.resolve();
      await over.promise;
      await vi.waitFor(async () => expect(await settled()).toBe(true), WAIT);
    }

    if (by === 'person') await child.control('a', { kind: 'stop' });
    else await parent.execute({ command: 'stop_task', task: '1:#1' }, { kind: 'supervisor', level: 'act' });
    stopped.resolve();

    await vi.waitFor(() => expect(planners.d.asked.join('\n')).toContain('put there by '), WAIT);
    const wake = planners.d.asked.find((text) => text.includes('put there by '))!;
    expect(wake).toContain(`put there by ${who},`);
    expect(wake).toContain('Do not start again what was stopped from above unless asked to');
    expect(wake).not.toContain('starts again once it is retried');
    expect(wake).not.toContain('Release it:');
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
