/*
 * The person's token limit for one subplanner (ADR-0056 M5): each delegated
 * task of the session's own plan has the whole of it, and at the limit its
 * work is saved and one question goes to the person. On real repositories,
 * with only the planner and the runners faked.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { removeDir } from '../../testing';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { closeSessions } from './sessionTestKit';
import type { PlannerTurn as Turn } from './sessionTestKit';
import { roots, check, SUBMIT, DONE, tree, statusOf } from './delegatedTaskKit';
import { roots as moreRoots, tree as twoPlanners } from './childRunLifecycleKit';
import { LIMIT, limitQuestions, passes, reading, REPORT, shared, spendingRunner, spends } from './subplannerLimitKit';

afterEach(async () => {
  await closeSessions();
  for (const made of [roots, moreRoots]) while (made.length) await removeDir(made.pop()!);
});

const soon = { timeout: 20_000 };

describe('the limit for each subplanner', () => {
  it('gives two at once the whole of it each, and asks nobody while both stay under', async () => {
    const spend = passes(1_300_000);
    const { runner } = spendingRunner({ a: [spend], b: [spend] });
    const turns = [SUBMIT([reading('a', 1)]), SUBMIT([reading('b', 1)]), DONE, DONE];
    const { parent } = twoPlanners(turns, { runner, tokens: () => LIMIT, tasks: [shared('d', 1), check(), shared('e', 3), check({ id: 'f', order: 4, dependencies: ['e'] })] });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => { expect(statusOf(parent, 'd')).toBe('completed'); expect(statusOf(parent, 'e')).toBe('completed'); }, soon);
    parent.destroy();
  });

  it('counts a finished one for nothing', async () => {
    const spend = passes(1_500_000);
    const { runner } = spendingRunner({ a: [spend], b: [spend] });
    const { parent } = tree([SUBMIT([reading('a', 1)]), DONE, SUBMIT([reading('b', 1)]), DONE], {
      runner, tokens: () => LIMIT, tasks: [shared('d', 1), check(), shared('e', 3, { dependencies: ['c'] }), check({ id: 'f', order: 4, dependencies: ['e'] })],
    });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'f')).toBe('completed'), soon);
    parent.destroy();
  });
});

const AWAIT: Turn = async () => undefined;
const USER = { kind: 'user' } as const;

/** `a` spends the limit and works on, and `b` waits for it. */
const atTheLimit = (turns: Turn[], steps: Parameters<typeof spendingRunner>[0], over: Parameters<typeof tree>[1] = {}) => {
  const fake = spendingRunner(steps);
  const made = tree([SUBMIT([reading('a', 1), reading('b', 2, ['a'])]), ...turns], { runner: fake.runner, tokens: () => LIMIT, tasks: [shared('d', 1), check()], ...over });
  return { ...made, ...fake };
};

describe('the question at the limit', () => {
  it('stops the work with its session saved, and asks the person once: Continue or Stop here', async () => {
    const { parent, planner, spawned, stopped } = atTheLimit([], { a: [spends(1_900_000)] });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);

    const [asked] = limitQuestions(parent);
    expect(asked.task?.id).toBe('d');
    expect(asked.reason).toContain('2 million tokens');
    expect(asked.options).toEqual([{ id: 'approve', label: 'Continue' }, { id: 'reject', label: 'Stop here' }]);
    expect(stopped).toEqual(['a']);
    expect(spawned).toEqual(['a']);
    // Its planner is asked nothing and told nothing: only the person can move this.
    expect(planner.asked).toHaveLength(1);
    parent.destroy();
  });

  it('gives the same amount again on Continue, in the session that was cut, and asks again when that is used up', async () => {
    const { parent, starts } = atTheLimit([DONE], { a: [spends(1_900_000), spends(1_900_000), passes(100_000)], b: [passes(100_000)] });
    await parent.execute({ command: 'run_plan' }, USER);
    const ids = new Set<string>();
    for (const round of [1, 2]) {
      await vi.waitFor(() => expect(limitQuestions(parent).filter(({ id }) => !ids.has(id))).toHaveLength(1), soon);
      const [asked] = limitQuestions(parent);
      ids.add(asked.id);
      expect(starts.filter(({ taskId }) => taskId === 'a')).toHaveLength(round);
      expect(await parent.answerEscalation(asked.id, 'approve')).toMatchObject({ ok: true });
    }
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    expect(starts.filter(({ taskId }) => taskId === 'a').map(({ resumed }) => resumed)).toEqual([false, true, true]);
    parent.destroy();
  });

  it('gives its planner one closing turn on Stop here, and starts nothing more', async () => {
    const { parent, planner, spawned } = atTheLimit([REPORT], { a: [spends(1_900_000)] });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    expect(await parent.answerEscalation(limitQuestions(parent)[0].id, 'reject')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);

    expect(planner.asked.slice(1)).toEqual([expect.stringContaining('last turn')]);
    expect(planner.asked[1]).not.toMatch(/\d{4,}|\d+(\.\d+)?\s*(k|M|million)\b/);
    expect(parent.planTasks.find(({ id }) => id === 'd')?.verdict?.reason).toContain('a found the leak');
    expect(spawned).toEqual(['a']);
    expect(limitQuestions(parent)).toEqual([]);
    parent.destroy();
  });

  it('gives it no turn beside that one, though a task failed just before the limit', async () => {
    const fake = spendingRunner({ a: [{ ...spends(1_900_000), after: 60 }], x: [{ record: {}, fails: true }] });
    const { parent, planner } = tree([SUBMIT([reading('a', 1), reading('x', 2)]), REPORT, REPORT], { runner: fake.runner, tokens: () => LIMIT, tasks: [shared('d', 1), check()] });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    // Long enough for what the supervisor gathered to be due.
    await new Promise((resolve) => setTimeout(resolve, WAKE_DEBOUNCE_MS + 200));
    expect(planner.asked).toHaveLength(1);
    await parent.answerEscalation(limitQuestions(parent)[0].id, 'reject');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);
    expect(planner.asked.slice(1)).toEqual([expect.stringContaining('last turn')]);
    parent.destroy();
  });

  it('leaves the other tasks of the session running', async () => {
    const { parent } = atTheLimit([], { a: [spends(1_900_000)], s: [{ record: {}, passes: true, after: 1500 }] }, {
      tasks: [shared('d', 1), check(), { ...check({ id: 's', order: 3, dependencies: [] }), title: 'Sibling' }],
    });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    await vi.waitFor(() => expect(statusOf(parent, 's')).toBe('completed'), soon);
    expect(limitQuestions(parent)).toHaveLength(1);
    parent.destroy();
  });

  it('goes on by itself when the person lifts the limit in the setting instead', async () => {
    const { parent } = atTheLimit([DONE], { a: [spends(1_900_000), passes(100_000)], b: [passes(100_000)] });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    parent.applyRunSettings({ delegationUnlimited: true });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    parent.destroy();
  });

  it('does not run its clock while it waits', async () => {
    const { parent } = atTheLimit([DONE], { a: [spends(1_900_000), passes(100_000)], b: [passes(100_000)] }, { tasks: [shared('d', 1, { budget: { wallClockMs: 6_000 } }), check()] });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    expect(limitQuestions(parent)).toHaveLength(1);
    await parent.answerEscalation(limitQuestions(parent)[0].id, 'approve');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    parent.destroy();
  });

  it('is no planner\'s to answer or to get around, at Act with Autorun', async () => {
    const { parent } = atTheLimit([], { a: [spends(1_900_000)] }, { config: { autonomousMode: true } });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    parent.applyRunSettings({ supervisorLevel: 'act', autorun: true });
    const supervisor = { kind: 'supervisor', level: 'act' } as const;
    const tries = [
      { command: 'answer_checkpoint', task: 'd', answer: 'approve' },
      { command: 'answer_checkpoint', task: 'd', answer: 'approve', raiseTokens: 9_000_000 },
      { command: 'answer_checkpoint', task: 'd', answer: 'reject', reason: 'enough' },
      { command: 'stop_task', task: 'd' },
      { command: 'skip_task', task: 'd', reason: 'enough' },
      { command: 'retry_task', task: 'd', from: 'fresh', message: 'again' },
      { command: 'retry_task', task: 'd', from: 'session', message: 'on', raiseTokens: 9_000_000 },
    ] as const;
    for (const command of tries) for (const actor of [supervisor, { kind: 'planner-turn' }, { kind: 'autorun' }] as const) {
      expect(await parent.execute(command, actor as never)).toMatchObject({ ok: false });
    }
    // Whatever its level, it is the person's: a wait of theirs, which no surface holds back for a planner to answer first.
    expect(limitQuestions(parent)).toMatchObject([{ kind: 'checkpoint' }]);
    expect(limitQuestions(parent)[0].heldBy).toBeUndefined();
    expect(statusOf(parent, 'd')).toBe('awaiting_user');
    parent.destroy();
  });
});

describe('no way round the limit for a planner', () => {
  const SUPERVISOR = { kind: 'supervisor', level: 'act' } as const;

  it('takes no edit of the plan that would let the work go on, or take the question away', async () => {
    const replies: { text: string; isError?: boolean }[] = [];
    const edits = [
      { op: 'update', taskId: 'd', changes: { budget: { tokens: 90_000_000 } } },
      { op: 'remove', taskId: 'd' },
    ];
    const EDIT = (op: unknown): Turn => async (tools) => { replies.push(await tools.editPlan!({ ops: [op] } as never, { signal: new AbortController().signal })); };
    const { runner, spawned } = spendingRunner({ a: [spends(1_900_000)] });
    const { parent } = twoPlanners([SUBMIT([reading('a', 1)])], { runner, tokens: () => LIMIT, tasks: [shared('d', 1), check()], rootTurns: edits.map(EDIT) });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    const [asked] = limitQuestions(parent);
    for (const { op } of edits) await parent.continueConversation(`Get it going again: ${op}.`);

    expect(replies[1]).toMatchObject({ isError: true });
    expect(limitQuestions(parent)).toMatchObject([{ id: asked.id }]);
    expect(spawned).toEqual(['a']);
    parent.destroy();
  });

  it('asks the person again before a Continue of one they stopped spends anything, and a fresh attempt gets no more', async () => {
    const { parent, planner, spawned } = atTheLimit([REPORT, REPORT], { a: [spends(1_900_000)] });
    await parent.execute({ command: 'run_plan' }, USER);
    const stopHere = async () => {
      await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
      const turns = planner.asked.length;
      await parent.answerEscalation(limitQuestions(parent)[0].id, 'reject');
      await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);
      expect(planner.asked.slice(turns).map((text) => (text.includes('last turn') ? 'last turn' : text.slice(-400)))).toEqual(['last turn']);
    };
    await stopHere();

    parent.applyRunSettings({ supervisorLevel: 'act', autorun: true });
    const onward = { command: 'retry_task', task: 'd', from: 'session', message: 'on' } as const;
    expect(await parent.execute({ ...onward, raiseTokens: 9_000_000 }, SUPERVISOR)).toMatchObject({ ok: false });
    expect(await parent.execute(onward, SUPERVISOR)).toMatchObject({ ok: true });
    await stopHere();

    expect(await parent.execute({ command: 'retry_task', task: 'd', from: 'fresh' }, USER)).toMatchObject({ ok: true });
    const turns = planner.asked.length;
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    expect(planner.asked).toHaveLength(turns);
    expect(spawned).toEqual(['a']);
    parent.destroy();
  });
});

describe('no limit', () => {
  it('is on, stops nobody for tokens, and is never read as off', async () => {
    const { runner } = spendingRunner({ a: [passes(900_000_000)] });
    const { parent } = tree([SUBMIT([reading('a', 1)]), DONE], { runner, tasks: [shared('d', 1), check()], tokens: () => LIMIT });
    parent.applyRunSettings({ delegationUnlimited: true });
    expect(parent.mandate().grants.has('delegate')).toBe(true);
    expect(parent.mandate().limits.tokens).toBeNull();
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    parent.destroy();
  });
});

describe('a smaller budget a planner wrote', () => {
  it('ends in its report as before, and its planner lifts it by itself inside the person\'s limit', async () => {
    const { parent, spawned } = atTheLimit([AWAIT, DONE], { a: [passes(100_000)], b: [spends(2_900_000), passes(100_000)] }, {
      tokens: () => 20_000_000, tasks: [shared('d', 1, { budget: { tokens: 3_000_000 } }), check()],
    });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);
    expect(limitQuestions(parent)).toEqual([]);
    parent.applyRunSettings({ supervisorLevel: 'act', autorun: true });
    expect(await parent.execute({ command: 'retry_task', task: 'd', from: 'session', message: 'Finish b.', raiseTokens: 3_000_000 }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(spawned.filter((id) => id === 'b')).toHaveLength(2), soon);
    parent.destroy();
  });

  it('is under the person\'s limit however large it is', async () => {
    const { parent } = atTheLimit([], { a: [spends(1_900_000)] }, { tasks: [shared('d', 1, { budget: { tokens: 50_000_000 } }), check()] });
    await parent.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(limitQuestions(parent)).toHaveLength(1), soon);
    parent.destroy();
  });
});
