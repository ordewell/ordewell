/*
 * The person's token limit for one subplanner where something else happens at
 * the same moment (ADR-0056 M5): two answers, a planner that stops the run, a
 * closing turn cut by it, a usage limit that resets while it waits. On real
 * repositories, with only the planners and the runners faked.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { removeDir } from '../../testing';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import type { Session } from '../createSession';
import { closeSessions, type PlannerTurn as Turn } from './sessionTestKit';
import { check, roots, SIGNAL, SUBMIT, statusOf, tree, wait } from './childRunLifecycleKit';
import { LIMIT, limitQuestions, passes, reading, REPORT, shared, spendingRunner, spends } from './subplannerLimitKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const soon = { timeout: 20_000 };
const USER = { kind: 'user' } as const;
/** Reports done as soon as it can: any turn before that ends with nothing said. */
const DONE_WHEN_READY: Turn = async (tools) => { await tools.taskComplete!({ status: 'done', summary: 'It is done.', commit: { subject: 'Do it' } }, { signal: SIGNAL }); };
const times = (turn: Turn, n: number): Turn[] => Array.from({ length: n }, () => turn);
const atLimit = (session: Session) => vi.waitFor(() => expect(limitQuestions(session)).toHaveLength(1), soon);
const TASKS = () => [shared('d', 1), check()];

describe('the question at the limit', () => {
  it('takes the first of two answers given at once, and says so to the other', async () => {
    const fake = spendingRunner({ a: [spends(1_900_000), passes(1_000)] });
    const { parent } = tree([SUBMIT([reading('a', 1)]), ...times(DONE_WHEN_READY, 4)], { runner: fake.runner, tokens: () => LIMIT, tasks: TASKS() });
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    const [{ id }] = limitQuestions(parent);
    const answers = await Promise.all([parent.answerEscalation(id, 'approve'), parent.answerEscalation(id, 'reject'), parent.answerEscalation(id, 'approve')]);
    expect(answers.map(({ ok }) => ok)).toEqual([true, false, false]);
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    parent.destroy();
  });

  it('wakes no planner at Act, though all that is left waits on it', async () => {
    const heard: string[] = [];
    const HEARS: Turn = async (_tools, text) => { heard.push(text); };
    const fake = spendingRunner({ a: [spends(1_900_000)] });
    const { parent } = tree([SUBMIT([reading('a', 1)])], { runner: fake.runner, tokens: () => LIMIT, tasks: TASKS(), rootTurns: times(HEARS, 8) });
    await parent.continueConversation('Hello.');
    parent.applyRunSettings({ supervisorLevel: 'act', autorun: true });
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    // Long enough for what the supervisor gathered to be due.
    await wait(WAKE_DEBOUNCE_MS + 1_000);
    expect(heard).toHaveLength(1);
    parent.destroy();
  });

  it('is not taken away by a planner that stops the whole run, and is by the person who does', async () => {
    const fake = spendingRunner({ a: [spends(1_900_000)] });
    const { parent } = tree([SUBMIT([reading('a', 1)])], { runner: fake.runner, tokens: () => LIMIT, tasks: TASKS() });
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    parent.applyRunSettings({ supervisorLevel: 'act', autorun: true });
    const [asked] = limitQuestions(parent);
    for (const actor of [{ kind: 'supervisor', level: 'act' }, { kind: 'planner-turn' }] as const) {
      expect(await parent.execute({ command: 'stop_run' }, actor as never)).toMatchObject({ ok: false, message: expect.stringContaining('only they can answer') });
    }
    expect(limitQuestions(parent).map(({ id }) => id)).toEqual([asked.id]);
    expect(await parent.execute({ command: 'stop_run' }, USER)).toMatchObject({ ok: true });
    expect(limitQuestions(parent)).toEqual([]);
    parent.destroy();
  });
});

describe('what the pause cut or held', () => {
  it.each(['approve', 'reject'] as const)('has the words sent to it meanwhile read once, on %s', async (answer) => {
    const fake = spendingRunner({ a: [spends(1_900_000), passes(1_000)] });
    const { parent, planner } = tree([SUBMIT([reading('a', 1)]), ...times(answer === 'approve' ? DONE_WHEN_READY : REPORT, 6)], { runner: fake.runner, tokens: () => LIMIT, tasks: TASKS() });
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    expect(await parent.execute({ command: 'message_task', task: 'd', text: 'Mind the zebra.' }, USER)).toMatchObject({ ok: true });
    await wait(200);
    expect(planner.asked).toHaveLength(1);
    await parent.answerEscalation(limitQuestions(parent)[0].id, answer);
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe(answer === 'approve' ? 'completed' : 'failed'), soon);
    expect(planner.asked.filter((text) => text.includes('Mind the zebra.'))).toHaveLength(1);
    if (answer === 'reject') expect(planner.asked.slice(1)).toEqual([expect.stringContaining('last turn')]);
    parent.destroy();
  });

  it('has its closing turn again, where a smaller budget had left it only that one', async () => {
    let closing = (): void => undefined;
    const inClosingTurn = new Promise<void>((resolve) => { closing = resolve; });
    // `n` runs out of its own budget and is in its closing turn as `s`, beside it, meets the person's limit.
    const fake = spendingRunner({ a: [spends(2_900_000)], s: [{ ...spends(3_000_000), when: inClosingTurn }, passes(1_000)] });
    const HANGS: Turn = () => { closing(); return new Promise(() => undefined); };
    const { parent, planner } = tree([
      SUBMIT([
        { id: 'n', order: 1, title: 'Nested', description: 'n', type: 'delegated', goal: 'Look at a', readOnly: true, sliceType: 'AFK', assignedRunner: 'claude-code', dependencies: [], budget: { tokens: 3_000_000 } },
        { ...reading('nc', 2, ['n']), title: 'Check nested' },
        reading('s', 3),
      ]),
      SUBMIT([reading('a', 1)]), HANGS, ...times(REPORT, 6),
    ], { runner: fake.runner, tokens: () => 6_000_000, tasks: TASKS() });
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    const before = planner.asked.length;
    await parent.answerEscalation(limitQuestions(parent)[0].id, 'approve');
    await vi.waitFor(() => expect(planner.asked.slice(before).filter((text) => text.includes('last turn'))).toHaveLength(1), soon);
    parent.destroy();
  });

  it('goes on after it where a usage limit reset meanwhile', async () => {
    // Work goes again a minute after a reset, which then falls into the pause.
    const until = new Date(Date.now() - 50_000);
    const fake = spendingRunner({ a: [{ record: {}, usageLimitUntil: () => until.toISOString() }, passes(1_000)], s: [{ ...spends(1_900_000), after: 500 }, passes(1_000)] });
    const { parent } = tree([SUBMIT([reading('a', 1), reading('s', 2)]), ...times(DONE_WHEN_READY, 6)], { runner: fake.runner, tokens: () => LIMIT, tasks: TASKS() });
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    await wait(until.getTime() + 61_500 - Date.now());
    expect(fake.spawned).toEqual(['a', 's']);
    await parent.answerEscalation(limitQuestions(parent)[0].id, 'approve');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    for (const id of ['a', 's']) expect(fake.starts.filter(({ taskId }) => taskId === id)).toHaveLength(2);
    parent.destroy();
  });
});
