/*
 * A question no planner gets to is a person's half-way to its deadline, whatever
 * keeps the planner from it (ADR-0053, "A wait below the root"): none ends
 * without anybody having seen it. Real repositories on a clock the test turns.
 * Helpers: childNavigationKit.ts
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { patient, removeDir } from '../../testing';
import { Session } from '../createSession';
import { closeSessions, takeEveryTurn, type PlannerTurn } from './sessionTestKit';
import { roots, heldTasks, childTask, deferred, SUBMIT, REPLY, DONE, tree, WAIT, type TreeOptions } from './childNavigationKit';

/** Holds a planner in its turn; let go as the test ends, or its session would never close. */
let hang = deferred();
beforeEach(() => { hang = deferred(); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true }); });

afterEach(async () => {
  hang.resolve();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);
const QUESTION = 'Drop the table?';

/** A child whose tasks `a` and `b` run until released. */
async function running(turns: PlannerTurn[], options: Partial<TreeOptions> = {}) {
  const held = heldTasks(['a', 'b']);
  const built = tree({ d: [SUBMIT([childTask('a', 1), childTask('b', 2)]), ...turns] }, { runner: held.runner, ...options });
  await built.parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(held.sessions.has('a') && held.sessions.has('b')).toBe(true), WAIT);
  await minutes(0.2);
  return { ...built, held, waits: () => built.parent.escalations().map(({ task }) => task?.ref) };
}

/** A root at Act whose planner takes `above`, over a child whose planner asks it something at once. */
async function askedAbove(above: PlannerTurn[]) {
  const ask: PlannerTurn = async (tools) => { await tools.checkpoint!({ question: 'Which rate?' }, { signal: new AbortController().signal }); };
  const built = tree({ d: [ask, REPLY] }, { runner: heldTasks([]).runner, level: 'act', above });
  return { ...built, waits: () => built.parent.escalations().map(({ task }) => task?.ref) };
}

describe('a question its planner does not get to', () => {
  const cases: [string, Partial<TreeOptions>, PlannerTurn[], (built: Awaited<ReturnType<typeof running>>) => Promise<unknown>][] = [
    ['every place for a turn is taken, so it gets none', {}, [REPLY, DONE], async ({ parent }) => { takeEveryTurn(parent); }],
    ['its planner cannot plan', {}, [REPLY, DONE], async () => {
      vi.spyOn(Session.prototype, 'assertPlannerReady').mockImplementation(() => { throw new Error('Claude Code is signed out.'); });
    }],
    ['a turn a person opened runs on', {}, [async () => hang.promise], async ({ parent, planners }) => {
      const [entry] = await parent.children.list();
      (await parent.children.find(entry.sessionId))!.message('Look into it');
      await vi.waitFor(() => expect(planners.d.asked).toHaveLength(2), WAIT);
    }],
  ];

  it.each(cases)('is on the list half-way to its deadline, and the root\'s updates say so, where %s', async (_why, options, turns, act) => {
    const built = await running(turns, options);
    await act(built);
    const { parent, held, frames, waits } = built;
    const answer = held.sessions.get('a')!.callCheckpoint(QUESTION);
    await minutes(4);
    // Its planner's alone for the first half: it may still come to it.
    expect(waits()).toEqual([]);
    await minutes(2);
    expect(waits()).toEqual(['1:#1']);
    const [wait] = parent.escalations();
    expect(wait.reason).toBe(`Checkpoint: ${QUESTION} Its subplanner has not answered it.`);
    expect(frames.some((frame) => frame.type === 'status_update' && frame.escalations?.some(({ id }) => id === wait.id))).toBe(true);
    expect(await parent.answerEscalation(wait.id, 'approve')).toMatchObject({ ok: true });
    await expect(answer).resolves.toMatchObject({ kind: 'continue' });
    expect(waits()).toEqual([]);
  }, patient(60_000));

  it('is on the list at once where its planner was woken too often to be woken before the deadline', async () => {
    const { parent, planners, held, waits } = await running(Array.from({ length: 8 }, () => REPLY));
    // Each wakes its planner, which leaves it, until the guard on wake-ups trips.
    for (let i = 1; i <= 6; i += 1) {
      void held.sessions.get('a')!.callCheckpoint(`Question ${i}?`).catch(() => undefined);
      await minutes(1);
      expect(waits()).toEqual(['1:#1']);
      expect(await parent.answerEscalation(parent.escalations()[0].id, 'approve')).toMatchObject({ ok: true });
      await minutes(0.1);
    }
    const woken = planners.d.asked.length;
    void held.sessions.get('a')!.callCheckpoint(QUESTION).catch(() => undefined);
    await minutes(1);
    expect(planners.d.asked).toHaveLength(woken);
    expect(waits()).toEqual(['1:#1']);
    // The deadline waits for the planner's return, and the question stays where the person saw it.
    await minutes(12);
    expect(planners.d.asked).toHaveLength(woken);
    expect(waits()).toEqual(['1:#1']);
  }, patient(60_000));
});

describe('a subplanner\'s question to the main planner at Act', () => {
  it('is on the list half-way to its deadline where the user stopped the turn it waited behind', async () => {
    const { parent, waits } = await askedAbove([async () => hang.promise, REPLY]);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    const talk = parent.continueConversation('Look around first').catch(() => undefined);
    await vi.waitFor(() => expect(parent.planTasks[0].status).toBe('awaiting_user'), WAIT);
    await minutes(1);
    expect(waits()).toEqual([]);
    parent.stopPlanner();
    hang.resolve();
    await talk;
    await minutes(3);
    expect(waits()).toEqual([]);
    await minutes(2);
    expect(waits()).toEqual(['#1']);
  }, patient(60_000));

  it('is told of as the user cancels the resend that would have read it', async () => {
    const limited: PlannerTurn = async () => ({ kind: 'message', text: 'You\'ve hit your usage limit', researchLog: [], failed: true, usageLimit: { resetsAt: new Date(Date.now() + 3 * 60_000).toISOString() } });
    const { parent, frames, waits, above } = await askedAbove([REPLY, limited, REPLY]);
    await parent.continueConversation('hello');
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(above.asked).toHaveLength(2), WAIT);
    await minutes(0.2);
    expect(waits()).toEqual([]);
    const from = frames.length;
    expect(parent.cancelPlannerResend()).toBe(true);
    await minutes(0.1);
    expect(frames.slice(from).some((frame) => frame.type === 'status_update' && frame.escalations?.some(({ task }) => task?.id === 'd'))).toBe(true);
  }, patient(60_000));
});
