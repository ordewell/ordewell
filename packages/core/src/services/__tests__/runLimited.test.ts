import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRunnerSession } from '../../testing';
import { runLimitOf, type SessionMessage } from '../SessionMessage';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { hitLimit, LIMIT, NOW, prose, settled, supervised, task, until, wokenUp } from './supervisorTestKit';

/*
 * What a follower that pays for the time ends on (`ordewell run
 * --stop-on-limit`): the run says which usage limits it stands still on, once
 * nothing of it is at work or can start before one resets, and only then.
 */

const RESETS_AT = '2026-10-11T20:10:00.000Z';

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

function untimedLimit(session: FakeRunnerSession): void {
  session.emitEvent({ type: 'error', message: "You've hit your session limit." });
  session.emitOutput("You've hit your session limit.\n");
  session.emitTurnEnd('failed');
}

const lastSaid = (messages: readonly SessionMessage[]) => messages.flatMap((m) => (m.type === 'status_update' ? [m] : [])).at(-1)?.limited;

describe('a run whose tasks paused on a usage limit', () => {
  it('stands on it once the other work has ended, with the reset as the runner said it, and says so in its status', async () => {
    const env = await supervised([task('t1', 1), task('t2', 2), task('t3', 3, { dependencies: ['t1'] })], { settings: { supervisorLevel: 'off' } });
    hitLimit(env.run.of('t1'));
    await until(() => env.session.planTasks[0].status === 'awaiting_user');
    // Task 2 is at work: what it does is worth waiting for.
    expect(env.session.limited).toBeUndefined();

    env.run.of('t2').reportComplete({ status: 'done', summary: 'done' });
    await until(() => env.session.limited !== undefined);
    expect(env.session.limited).toEqual({ resetsAt: RESETS_AT, runners: [{ runner: 'claude-code', resetsAt: RESETS_AT }] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lastSaid(env.messages)).toEqual(env.session.limited);
    expect(env.session.runSnapshot().limited).toEqual(env.session.limited);
  });

  it('does not stand on a limit with no reset time while another runner\'s task can start', async () => {
    const env = await supervised([task('t1', 1), task('t2', 2, { assignedRunner: 'codex' })], { settings: { supervisorLevel: 'off' }, config: { maxParallelSessions: 1, enabledRunners: ['claude-code', 'codex'] }, plan: { runners: ['claude-code', 'codex'] } });
    untimedLimit(env.run.of('t1'));
    await until(() => env.session.planTasks[1].status === 'in_progress');
    expect(env.session.limited).toBeUndefined();

    env.run.of('t2').reportComplete({ status: 'done', summary: 'done' });
    await until(() => env.session.limited !== undefined);
    expect(env.session.limited).toEqual({ resetsAt: null, runners: [{ runner: 'claude-code', resetsAt: null }] });
  });

  it('stands on no reset it only guesses: at Act the next try is not the reset', async () => {
    const env = await supervised([task('t1', 1)], { settings: { supervisorLevel: 'act' } });
    untimedLimit(env.run.of('t1'));
    // Its supervisor is told first, and may move the task to another runner.
    await until(() => env.session.planTasks[0].status === 'awaiting_user');
    expect(env.session.limited).toBeUndefined();
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
    await until(() => env.planner.calls.length === 1);
    expect(env.session.limited).toBeUndefined();

    env.planner.calls[0].finish(prose('It waits.'));
    await until(() => env.session.limited !== undefined);
    expect(env.session.planTasks[0].resumeAt).toBeDefined();
    expect(env.session.limited?.resetsAt).toBeNull();
  });

  it('moves again as the task resumes', async () => {
    const env = await supervised([task('t1', 1)], { settings: { supervisorLevel: 'off' } });
    hitLimit(env.run.of('t1'));
    await until(() => env.session.limited !== undefined);
    await vi.advanceTimersByTimeAsync(Date.parse(RESETS_AT) + 61_000 - Date.now());
    await until(() => env.session.planTasks[0].status === 'in_progress');
    expect(env.session.limited).toBeUndefined();
  });

  it('stands on none where it only waits for a person', async () => {
    const env = await supervised([task('t1', 1, { type: 'user' }), task('t2', 2, { dependencies: ['t1'] })], { settings: { supervisorLevel: 'off' } });
    await settled();
    expect(env.session.activity.waitsOnUser).toBe(true);
    expect(env.session.limited).toBeUndefined();
  });
});

describe('a run whose supervisor hit its usage limit', () => {
  const limited = { kind: 'message' as const, text: LIMIT, researchLog: [], failed: true as const };

  it('stands on it at Act, where what waits is the supervisor\'s to move on, once its tasks have ended', async () => {
    const env = await wokenUp({ settings: { supervisorLevel: 'act' }, config: { aiProvider: 'claude-code' } }, [task('t1', 1), task('t2', 2, { type: 'user' })]);
    env.planner.calls[0].finish(limited);
    await until(() => env.session.planState?.plannerResend !== undefined);
    // Its runner still waits for an answer, which a later turn may give.
    expect(env.session.limited).toBeUndefined();

    env.run.of('t1').reportComplete({ status: 'done', summary: 'done' });
    await until(() => env.session.planTasks[0].status === 'completed');
    await settled();
    expect(env.session.limited).toEqual({ resetsAt: RESETS_AT, runners: [{ runner: 'claude-code', resetsAt: RESETS_AT }] });
  });
});

describe('the limits as one word', () => {
  it('names the last reset, one a runner, and none known where a runner gave no time', () => {
    const early = '2026-10-11T20:10:00.000Z';
    const late = '2026-10-11T22:10:00.000Z';
    expect(runLimitOf([])).toBeUndefined();
    expect(runLimitOf([{ runner: 'a', resetsAt: late }, { runner: 'a', resetsAt: early }, { runner: 'b', resetsAt: early }])).toEqual({ resetsAt: late, runners: [{ runner: 'a', resetsAt: late }, { runner: 'b', resetsAt: early }] });
    expect(runLimitOf([{ runner: 'a', resetsAt: early }, { runner: 'b', resetsAt: null }])).toEqual({ resetsAt: null, runners: [{ runner: 'a', resetsAt: early }, { runner: 'b', resetsAt: null }] });
  });
});
