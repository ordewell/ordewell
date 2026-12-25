/*
 * A planner answers only the question it was shown whole (ADR-0029): one asked
 * since, or cut where it was shown, refuses the answer and is said in full.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolReply } from '../mcp/tools';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { ctx, NOW, settled, supervised, task, until, type Env } from './supervisorTestKit';

const FIRST = 'May I rename the column?';
const SECOND = 'May I drop the users table?';
/** Longer than any model takes to read an answer and ask for the next tool. */
const READS = 1_000;

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const woken = async (env: Env, turns = 1) => {
  await settled();
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => env.planner.calls.length === turns);
};
const reasonOf = (reply: McpToolReply): string => JSON.parse(reply.text).reason;
const act = () => supervised([task('t1', 1), task('t2', 2)], { settings: { supervisorLevel: 'act' } });

describe('answer_checkpoint', () => {
  const approve = (env: Env) => env.planner.tools().answerCheckpoint!({ task: '1', answer: 'approve' }, ctx);
  const rejected = (env: Env) => env.session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'reject', reason: 'No.' }, { kind: 'user' });

  it('does not land on a question asked after the one the turn was woken with', async () => {
    const env = await act();
    void env.run.of('t1').callCheckpoint(FIRST);
    await woken(env);
    await rejected(env);
    const second = env.run.of('t1').callCheckpoint(SECOND);
    await settled();

    const refused = await approve(env);

    expect(refused.isError).toBe(true);
    expect(reasonOf(refused)).toContain(SECOND);
    expect(env.session.awaitsCheckpoint('t1')).toBe(true);

    await vi.advanceTimersByTimeAsync(READS);
    expect((await approve(env)).isError).toBeFalsy();
    await expect(second).resolves.toEqual({ kind: 'continue', by: 'supervisor' });
  });

  it('does not land on one whose update still waits behind the turn, nor on the same words asked again', async () => {
    const env = await act();
    void env.run.of('t1').callCheckpoint(FIRST);
    await woken(env);
    await rejected(env);
    void env.run.of('t1').callCheckpoint(FIRST);
    await settled();
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
    await until(() => env.session.planState!.pendingTurns!.some((t) => t.shows?.length && t.text.includes(FIRST) && t.id !== env.session.planState!.pendingTurns![0].id));

    expect((await approve(env)).isError).toBe(true);
    expect(env.session.awaitsCheckpoint('t1')).toBe(true);
  });

  it('is refused to a call made beside the one that was told the question', async () => {
    const env = await act();
    void env.run.of('t1').callCheckpoint(FIRST);
    await woken(env);
    await rejected(env);
    void env.run.of('t1').callCheckpoint(SECOND);
    await settled();

    const beside = await Promise.all([approve(env), approve(env)]);

    expect(beside.map((reply) => reply.isError)).toEqual([true, true]);
    expect(env.session.awaitsCheckpoint('t1')).toBe(true);
  });

  const LONG = `${'The table holds rows of three years. '.repeat(150)}May I drop it for good?`;

  it('is refused for a question the update cut, and says it to the end', async () => {
    const env = await act();
    void env.run.of('t1').callCheckpoint(LONG);
    await woken(env);
    expect(env.planner.calls[0].message).not.toContain('May I drop it for good?');

    expect(reasonOf(await approve(env))).toContain(LONG);
  });

  it('counts at once for a cut question read with task_query, as the update says to', async () => {
    const env = await act();
    void env.run.of('t1').callCheckpoint(LONG);
    await woken(env);

    await env.planner.tools().taskQuery!({ tasks: ['1'], fields: undefined, catalog: undefined, closedRecord: undefined }, ctx);
    await vi.advanceTimersByTimeAsync(READS);

    expect((await approve(env)).isError).toBeFalsy();
  });

  it('is not let through by what a subagent of the planner read', async () => {
    const env = await act();
    void env.run.of('t1').callCheckpoint(LONG);
    await woken(env);

    await env.planner.tools().taskQuery!({ tasks: ['1'], fields: undefined, catalog: undefined, closedRecord: undefined }, { ...ctx, caller: { subagent: true } });
    await vi.advanceTimersByTimeAsync(READS);

    expect((await approve(env)).isError).toBe(true);
  });

  it('from Needs you, on any surface, does not land on a later question', async () => {
    const env = await act();
    void env.run.of('t1').callCheckpoint(FIRST);
    await settled();
    const listed = env.session.escalations().find((e) => e.kind === 'checkpoint')!;
    await rejected(env);
    void env.run.of('t1').callCheckpoint(SECOND);
    await settled();

    expect(await env.session.answerEscalation(listed.id, 'approve')).toMatchObject({ ok: false });
    expect(env.session.awaitsCheckpoint('t1')).toBe(true);
  });

  it('from a person lands only on the question they were shown', async () => {
    const env = await act();
    void env.run.of('t1').callCheckpoint(SECOND);
    await settled();
    const answer = (question: string) => env.session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'approve', question }, { kind: 'user' });

    expect(await answer(FIRST)).toMatchObject({ ok: false, message: expect.stringContaining(SECOND) });
    expect(env.session.awaitsCheckpoint('t1')).toBe(true);
    expect(await answer(SECOND)).toMatchObject({ ok: true });
  });
});

describe('answer_approval', () => {
  it('does not land on a second request of the task, made once the first was decided', async () => {
    const env = await act();
    const runner = env.run.of('t1');
    runner.requestPermission('p1', 'Bash', { command: 'git status' });
    await woken(env);
    const [first] = env.session.outstandingApprovals();
    await env.session.execute({ command: 'answer_approval', task: 't1', approval: first.id, answer: 'deny' }, { kind: 'user' });
    runner.requestPermission('p2', 'Bash', { command: 'git log' });
    await until(() => env.session.outstandingApprovals().length === 1);
    const allow = () => env.planner.tools().answerApproval!({ task: '1', answer: 'allow', approval: undefined, note: undefined }, ctx);

    const refused = await allow();

    expect(refused.isError).toBe(true);
    expect(reasonOf(refused)).toContain('git log');
    expect(env.session.outstandingApprovals()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(READS);
    // Read now: what is left to judge it is the request classifier.
    expect(reasonOf(await allow())).not.toContain('had not been shown');
  });

  it('answers the request the turn was woken with at once', async () => {
    const env = await act();
    env.run.of('t1').requestPermission('p1', 'Bash', { command: 'git push --force' });
    await woken(env);

    expect((await env.planner.tools().answerApproval!({ task: '1', answer: 'deny', note: 'Push without --force.', approval: undefined }, ctx)).isError).toBeFalsy();
  });
});

describe('message_task to a task that waits for input', () => {
  const ends = (env: Env, words: string) => {
    env.run.of('t1').emitOutput(`${words}\n`);
    env.run.of('t1').waitForInput();
  };
  const says = (env: Env, text: string) => env.planner.tools().messageTask!({ task: '1', text }, ctx);

  it('does not answer what it asked after the turn read its last question', async () => {
    const env = await act();
    ends(env, FIRST);
    await woken(env);
    await env.session.execute({ command: 'message_task', task: 't1', text: 'No.' }, { kind: 'user' });
    ends(env, SECOND);
    await settled();

    const refused = await says(env, 'Yes, go ahead.');

    expect(refused.isError).toBe(true);
    expect(reasonOf(refused)).toContain(SECOND);
    expect(env.run.of('t1').delivered).not.toContain('Yes, go ahead.');
    await vi.advanceTimersByTimeAsync(READS);
    expect((await says(env, 'Yes, go ahead.')).isError).toBeFalsy();
  });

  it('passes on at once what the user says of a question that waited as they wrote, and no later one', async () => {
    const env = await supervised([task('t1', 1), task('t2', 2)], { settings: { supervisorLevel: 'off' } });
    ends(env, FIRST);
    await settled();
    void env.session.continueConversation('Tell task 1 yes.').catch(() => undefined);
    await until(() => env.planner.calls.length === 1);

    expect((await says(env, 'Yes.')).isError).toBeFalsy();
    ends(env, SECOND);
    await settled();
    expect((await says(env, 'Yes.')).isError).toBe(true);
  });
});
