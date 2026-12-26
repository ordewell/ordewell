/*
 * A child plan's budget runs out, and its subplanner still reports (ADR-0056
 * M5): on real repositories, with only the planner and the runners faked.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import type { IRunner } from '../../interfaces/IRunner';
import type { UsageRecord } from '../../models/Usage';
import { FakeRunnerSession, removeDir } from '../../testing';
import { closeSessions, type PlannerTurn as Turn } from './sessionTestKit';
import { roots, delegated, check, SUBMIT, childTask, DONE, tree, statusOf } from './delegatedTaskKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const quiet = () => ({ signal: new AbortController().signal });
const soon = { timeout: 20_000 };
const AWAIT: Turn = async () => undefined;
const REPORT: Turn = async (tools) => {
  await tools.taskComplete!({ status: 'blocked', summary: 'a found the leak; b never ran.', reason: 'Its budget ran out.', findings: [{ severity: 'major', title: 'The leak is in the pool' }] }, quiet());
};

/** Each spawn of a task takes the next of its steps: the usage it reports, then whether it passes or works on. */
function spendingRunner(steps: Record<string, { record: Partial<UsageRecord>; passes?: boolean; after?: number; failsTurn?: true }[]>) {
  const spawned: string[] = [];
  const starts: { taskId: string; prompt: string; resumed: boolean }[] = [];
  const stopped: string[] = [];
  const byId = new Map<string, string>();
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const nth = spawned.filter((id) => id === opts.taskId).length;
      spawned.push(opts.taskId);
      starts.push({ taskId: opts.taskId, prompt: opts.prompt, resumed: opts.resumeSessionId !== undefined });
      const session = new FakeRunnerSession(`s-${opts.taskId}-${spawned.length}`, opts.taskId);
      byId.set(session.id, opts.taskId);
      const step = steps[opts.taskId]?.[nth] ?? { record: {}, passes: true };
      setTimeout(() => {
        if (step.failsTurn) {
          session.emitEvent({ type: 'error', message: 'API Error: 502 Bad Gateway', usageLimit: false });
          session.emitTurnEnd('failed');
          return;
        }
        session.emitEvent({ type: 'usage', record: { source: 'claude-code', ...step.record } });
        if (step.passes) session.reportComplete({ status: 'done', summary: `${opts.taskId} is done.` });
      }, step.after ?? 5);
      return session;
    }),
    stop: vi.fn(async (id: string) => { stopped.push(byId.get(id) ?? id); }),
    stopAll: vi.fn(),
    activeCount: 0,
  };
  return { runner, spawned, starts, stopped };
}

const verdictOf = (parent: ReturnType<typeof tree>['parent']) => parent.planTasks.find((t) => t.id === 'd')?.verdict;
const readOnlyTree = () => [delegated({ readOnly: true, protectedPaths: undefined }), check()];
const reading = (id: string, order: number, dependencies: string[] = []) => ({ ...childTask(id, order, dependencies), readOnly: true });

describe('a child whose task spends everything', () => {
  it.each<[string, Partial<UsageRecord>]>([
    ['one call at a time', { inputTokens: 1_900_000 }],
    ['in one total for its whole turn, past the limit', { inputTokens: 2_600_000, aggregate: true }],
  ])('still gets its subplanner a turn for the report: %s', async (_how, record) => {
    const { runner, spawned, stopped } = spendingRunner({ a: [{ record }] });
    const { parent, planner } = tree([SUBMIT([reading('a', 1), reading('b', 2, ['a'])]), REPORT], { runner, tasks: readOnlyTree() });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);

    expect(new Set(stopped)).toEqual(new Set(['a']));
    expect(spawned).toEqual(['a']);
    expect(planner.asked.slice(1)).toEqual([expect.stringContaining('last turn')]);
    expect(verdictOf(parent)?.reason).toContain('Its budget ran out.');
    expect(parent.planTasks.find((t) => t.id === 'd')?.verdict?.reported).toBe('blocked');
    parent.destroy();
  });
});

/** A runner whose sessions work in steps and never say what they used, as Cline and Cursor do. */
function silentRunner(steps: number) {
  const stopped: string[] = [];
  const sessions = new Map<string, FakeRunnerSession>();
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      sessions.set(session.id, session);
      setTimeout(() => void (async () => {
        session.emitEvent({ type: 'turn_start', text: opts.prompt });
        for (let step = 0; step < steps && !stopped.includes(session.id); step += 1) {
          session.emitEvent({ type: 'tool_call', id: `c${step}`, name: 'read', args: { path: 'a' } });
          // 30k bytes: about 10k tokens more in every later call.
          session.emitEvent({ type: 'tool_result', id: `c${step}`, name: 'read', output: 'abc'.repeat(10_000), success: true });
          await new Promise(setImmediate);
        }
        if (steps < 10) session.reportComplete({ status: 'done', summary: 'Done.' });
      })(), 5);
      return session;
    }),
    stop: vi.fn(async (id: string) => { stopped.push(id); sessions.get(id)?.emitExit(0); }),
    stopAll: vi.fn(),
    activeCount: 0,
  };
  return { runner, stopped };
}

describe('a child whose task reports no tokens', () => {
  const byCline = (id: string, order: number) => ({ ...reading(id, order), assignedRunner: 'cline' });
  const withCline = { tasks: readOnlyTree(), runners: ['claude-code', 'cline'], config: { enabledRunners: ['claude-code', 'cline'] } };

  it('is stopped at its budget all the same, within one endless turn, and the spend is called an estimate', async () => {
    const { runner, stopped } = silentRunner(100);
    const { parent } = tree([SUBMIT([byCline('a', 1)]), REPORT], { runner, ...withCline });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);
    expect(stopped).toContain('s-a');
    const { subtree } = parent.planTasks.find((t) => t.id === 'd')!.handoff!;
    expect(subtree!.counts.tokens).toBe(subtree!.counts.estimatedTokens);
    // Its budget is 2M, and one call more is on its way as it stops.
    expect(subtree!.counts.tokens).toBeLessThan(2_300_000);
    expect(parent.delegatedRow('d')?.tokens).toMatchObject({ estimated: true });
    parent.destroy();
  });

  it('is charged for what it did when it passes', async () => {
    const { runner } = silentRunner(3);
    const { parent } = tree([SUBMIT([byCline('a', 1)]), REPORT], { runner, ...withCline });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);
    // Four calls, of 20k, 30k, 40k and 50k tokens, and the prompt in each.
    const { tokens } = parent.planTasks.find((t) => t.id === 'd')!.handoff!.subtree!.counts;
    expect(tokens).toBeGreaterThan(140_000);
    expect(tokens).toBeLessThan(155_000);
    parent.destroy();
  });
});

describe('a child whose last turn says nothing', () => {
  it('ends blocked, and the plan above is told how to raise it and keep its work', async () => {
    const { runner } = spendingRunner({ b: [{ record: { inputTokens: 1_900_000 } }] });
    const { parent, planner } = tree([SUBMIT([reading('a', 1), reading('b', 2, ['a'])]), AWAIT], { runner, tasks: readOnlyTree() });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);

    expect(planner.asked).toHaveLength(2);
    const reason = verdictOf(parent)?.reason ?? '';
    expect(reason).toContain('out of budget for its tasks');
    expect(reason).toContain('#1 "Write a": completed');
    expect(reason).toContain('raiseTokens');
    parent.destroy();
  });

  it('goes on with its finished work once it is raised and continued', async () => {
    const { runner, spawned } = spendingRunner({ b: [{ record: { inputTokens: 1_900_000 } }] });
    const { parent, planner } = tree([SUBMIT([reading('a', 1), reading('b', 2, ['a'])]), AWAIT, DONE], { runner, tasks: readOnlyTree() });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);

    // A reopened child's planner is a new process, with that attempt's own token.
    planner.service.hasActiveConversation = () => false;
    const more = { command: 'retry_task', task: 'd', from: 'session', message: 'Finish b.' } as const;
    expect(await parent.execute({ ...more, raiseTokens: 9_000_000 }, { kind: 'user' })).toMatchObject({ ok: false, message: expect.stringContaining('are left') });
    expect(await parent.execute({ ...more, raiseTokens: 1_500_000 }, { kind: 'user' })).toMatchObject({ ok: true, message: expect.stringContaining('1500000') });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    expect(spawned.filter((id) => id === 'a')).toHaveLength(1);
    expect(spawned.filter((id) => id === 'b')).toHaveLength(2);
    parent.destroy();
  });
});

describe('what a plan is told of its spending', () => {
  it('tells a subplanner what its plan has spent and has left once, as it hears of its tasks', async () => {
    const { runner } = spendingRunner({ a: [{ record: { inputTokens: 600_000, aggregate: true }, passes: true }] });
    const { parent, planner } = tree([SUBMIT([reading('a', 1)]), DONE], { runner, tasks: readOnlyTree() });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    const told = planner.asked.filter((text) => text.includes('Tokens spent:'));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('Tokens spent: yours 600k of 2M, 1.4M left');
    parent.destroy();
  });
});

describe('a child whose budget runs low', () => {
  it('is told once, while it can still choose, and hears again only after a raise', async () => {
    const step = { record: { inputTokens: 100_000 }, passes: true };
    const { runner } = spendingRunner({ a: [{ record: { inputTokens: 1_300_000, aggregate: true }, passes: true }], b: [step], c1: [step] });
    const { parent, planner } = tree([SUBMIT([reading('a', 1), reading('b', 2, ['a']), reading('c1', 3, ['b'])]), AWAIT, DONE, DONE], { runner, tasks: readOnlyTree() });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    const low = planner.asked.filter((text) => text.includes('your budget is low'));
    expect(low).toHaveLength(1);
    expect(low[0]).toContain('500000 of its 2000000 tokens are left for tasks');
    parent.destroy();
  });
});

describe('what else is under way as the budget runs out', () => {
  it('does not hold the last turn for a task that would only retry a failed turn: its retry has no budget', async () => {
    const { runner } = spendingRunner({ a: [{ record: {}, failsTurn: true }], b: [{ record: { inputTokens: 1_900_000 }, after: 300 }] });
    const { parent, planner } = tree([SUBMIT([reading('a', 1), reading('b', 2)]), REPORT], { runner, tasks: readOnlyTree() });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);
    expect(planner.asked.at(-1)).toContain('last turn');
    expect(verdictOf(parent)?.reason).toContain('Its budget ran out.');
    parent.destroy();
  });

  const raisedAfter = async (inLastTurn: Turn) => {
    const { runner, starts } = spendingRunner({ b: [{ record: { inputTokens: 1_900_000 } }] });
    const ASK: Turn = async (tools, text) => {
      await inLastTurn(tools, text);
      await tools.checkpoint!({ question: 'May I have more?' }, quiet());
    };
    const { parent } = tree([SUBMIT([reading('b', 1)]), ASK, AWAIT, DONE], { runner, tasks: readOnlyTree() });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(parent.awaitsCheckpoint('d')).toBe(true), soon);
    expect(await parent.execute({ command: 'answer_checkpoint', task: 'd', answer: 'approve', raiseTokens: 1_500_000 }, { kind: 'user' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(starts.filter(({ taskId }) => taskId === 'b')).toHaveLength(2), soon);
    parent.destroy();
    return starts.filter(({ taskId }) => taskId === 'b')[1];
  };

  it('goes on in the cut task\'s own session once a raise answers the last turn', async () => {
    expect((await raisedAfter(AWAIT)).resumed).toBe(true);
  });

  it('starts it afresh where the last turn edited it, so its new prompt is what runs', async () => {
    const EDIT: Turn = async (tools) => { await tools.editPlan!({ ops: [{ op: 'update', taskId: 'b', changes: { prompt: 'only look at the pool' } }] } as never, quiet()); };
    const again = await raisedAfter(EDIT);
    expect(again.resumed).toBe(false);
    expect(again.prompt).toContain('only look at the pool');
  });
});
