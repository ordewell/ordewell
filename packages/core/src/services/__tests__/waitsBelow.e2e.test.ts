/*
 * What a plan below leaves to a person, in the root's one list (ADR-0053,
 * ADR-0055 D20), on real repositories. Helpers: childNavigationKit.ts
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { removeDir } from '../../testing';
import { PlanTurns } from '../PlanTurns';
import { closeSessions, type PlannerTurn } from './sessionTestKit';
import { roots, heldTasks, childTask, deferred, SUBMIT, REPLY, DONE, tree, WAIT } from './childNavigationKit';

afterEach(async () => {
  vi.restoreAllMocks();
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

/** A child whose tasks `a` and `b` run until released, its subplanner reading and leaving whatever they ask. */
async function asking(turns: PlannerTurn[] = [REPLY, REPLY, REPLY, REPLY, DONE]) {
  const held = heldTasks(['a', 'b']);
  const built = tree({ d: [SUBMIT([childTask('a', 1), childTask('b', 2)]), ...turns] }, held);
  await built.parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(held.sessions.has('a') && held.sessions.has('b')).toBe(true), WAIT);
  const ask = (taskId: string, question: string) => { void held.sessions.get(taskId)!.callCheckpoint(question).catch(() => undefined); };
  const waits = () => built.parent.escalations().map(({ task }) => task?.ref);
  return { ...built, held, ask, waits };
}

describe('a question left to a person', () => {
  it('stays on the list while another is answered beside it, and while its subplanner is in a turn about something else', async () => {
    const turn = deferred();
    const { parent, ask, waits, planners } = await asking([REPLY, REPLY, async () => turn.promise, REPLY, DONE]);
    ask('a', 'Drop the table?');
    await vi.waitFor(() => expect(waits()).toEqual(['1:#1']), WAIT);
    ask('b', 'Keep the index?');
    await vi.waitFor(() => expect(waits()).toEqual(['1:#1', '1:#2']), WAIT);

    const [first, second] = parent.escalations();
    expect(await parent.answerEscalation(first.id, 'approve')).toMatchObject({ ok: true });
    expect(waits()).toEqual(['1:#2']);

    const [entry] = await parent.children.list();
    const opened = planners.d.asked.length;
    (await parent.children.find(entry.sessionId))!.message('How is it going?');
    await vi.waitFor(() => expect(planners.d.asked.length).toBeGreaterThan(opened), WAIT);
    expect(waits()).toEqual(['1:#2']);
    expect(await parent.answerEscalation(second.id, 'reject', 'keep it')).toMatchObject({ ok: true });
    turn.resolve();
    await parent.destroy();
  });

  /** The turn that reads the question ends on its planner's usage limit, which says when it resets. */
  const limited = (minutes: number): PlannerTurn => async () => ({ kind: 'message', text: 'You\'ve hit your usage limit', researchLog: [], failed: true, usageLimit: { resetsAt: new Date(Date.now() + minutes * 60_000).toISOString() } });

  it('is on the list where its subplanner waits out a usage limit that resets after the question\'s deadline, and answered there', async () => {
    const { parent, ask, waits, planners } = await asking([limited(5 * 60), REPLY, DONE]);
    ask('a', 'Drop the table?');
    await vi.waitFor(() => expect(waits()).toEqual(['1:#1']), WAIT);
    expect(planners.d.asked).toHaveLength(2);
    const [wait] = parent.escalations();
    expect(await parent.answerEscalation(wait.id, 'approve')).toMatchObject({ ok: true });
    expect(waits()).toEqual([]);
    await parent.destroy();
  });

  it('stays its subplanner\'s where that limit resets before the deadline', async () => {
    const { parent, ask, waits, planners } = await asking([limited(2), REPLY, DONE]);
    ask('a', 'Drop the table?');
    await vi.waitFor(() => expect(planners.d.asked).toHaveLength(2), WAIT);
    await vi.waitFor(async () => expect((await parent.children.list())[0]).toMatchObject({ state: 'parked', checkpoints: ['a'] }), WAIT);
    expect(waits()).toEqual([]);
    await parent.destroy();
  });

  it('is on the list at once where its subplanner is paused on its context, since no turn will read it', async () => {
    const { parent, ask, waits } = await asking();
    vi.spyOn(PlanTurns.prototype, 'heldOnContext', 'get').mockReturnValue(true);
    ask('a', 'Drop the table?');
    await vi.waitFor(() => expect(waits()).toEqual(['1:#1']), WAIT);
    await parent.destroy();
  });
});

describe('a question in a child plan', () => {
  it('is the person\'s once its subplanner read it and left it, is told in the root\'s own updates, and is answered by its id', async () => {
    const held = heldTasks(['a']);
    let atRead: string[] | undefined;
    const { parent, frames } = tree({ d: [SUBMIT([childTask('a', 1)]), async () => { atRead = parent.escalations().map(({ id }) => id); }, REPLY, DONE] }, held);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.sessions.has('a')).toBe(true), WAIT);
    const answer = held.sessions.get('a')!.callCheckpoint('May I drop the table?');

    await vi.waitFor(() => expect(parent.escalations()).toHaveLength(1), WAIT);
    // Its subplanner had it first, and nobody else was asked meanwhile.
    expect(atRead).toEqual([]);
    const [wait] = parent.escalations();
    expect(wait).toMatchObject({ kind: 'checkpoint', task: { id: 'a', ref: '1:#1' }, plan: { node: '1', titles: ['Delegated subtree'] } });
    expect(wait.reason).toContain('May I drop the table?');
    await vi.waitFor(() => expect(frames.some((frame) => frame.type === 'status_update' && frame.escalations?.some(({ id }) => id === wait.id))).toBe(true), WAIT);

    expect(await parent.answerEscalation(wait.id, 'approve')).toMatchObject({ ok: true });
    await expect(answer).resolves.toMatchObject({ kind: 'continue' });
    expect(parent.escalations()).toEqual([]);
    expect(await parent.answerEscalation(wait.id, 'approve')).toMatchObject({ ok: false });
    held.release('a');
    await vi.waitFor(() => expect(parent.planTasks[0].status).toBe('completed'), WAIT);
    await parent.destroy();
  });
});
