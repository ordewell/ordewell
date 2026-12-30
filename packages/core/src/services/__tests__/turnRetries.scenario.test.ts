import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../createSession';
import type { NotifyRun } from '../escalationNotifier';
import type { CommandOutcome } from '../ExecutionCommands';
import { taskRowView } from '../../taskRow/view';
import { ctx } from './supervisorTestKit';
import { expectNoHumanWait, runScenario, task, type RunnerStep, type ScenarioOptions, type ScenarioResult, type TurnErrorKind, type WorkspaceKind } from './scenarioKit';

/**
 * A turn that ends without `task_complete` on a provider error, a spent
 * balance, a lost login or a usage limit with no reset, over whole runs on a
 * fake clock: at Act the task retries from its saved session on a growing
 * delay, by itself, and below Act it waits for the user as before.
 */

const MINUTE = 60_000;

const failing = (error: TurnErrorKind, times: number): RunnerStep[] => Array.from({ length: times }, () => ({ do: 'fail-turn', error }));

/**
 * Each try's delay, in minutes after the failure it follows: the resume time
 * each status update first showed for the task, read against when its runner
 * failed. Not the spawns: in a git workspace the harness moves its clock while
 * real git prepares a worktree, which says nothing of the delay.
 */
function delays(result: ScenarioResult, taskId: string): number[] {
  const fails = result.runner.log.filter((e) => e.kind === 'step' && e.taskId === taskId && (e.step.do === 'fail-turn' || e.step.do === 'usage-limit')).map((e) => e.at);
  const seen: string[] = [];
  for (const m of result.messages) {
    if (m.type !== 'status_update') continue;
    const at = m.tasks.find((t) => t.id === taskId)?.resumeAt;
    if (at && !seen.includes(at)) seen.push(at);
  }
  return seen.map((at, i) => Math.round((Date.parse(at) - fails[i]) / MINUTE));
}

/** What the notify command was told about retries. */
function told() {
  const sent: Record<string, string>[] = [];
  const runNotifyCommand: NotifyRun = async (_command, env) => { sent.push(env); };
  const options: Pick<ScenarioOptions, 'runNotifyCommand' | 'config'> = { runNotifyCommand, config: { notifyCommand: ['notify-me'] } };
  return { sent, options };
}

describe.each<WorkspaceKind>(['non-git', 'git'])('a failed turn at Act in a %s workspace', (workspace) => {
  it('retries a transient error from the saved session, and recovers on the 3rd retry', async () => {
    const result = await runScenario({
      workspace, supervisorLevel: 'act', autonomy: 'full', autorun: true, settings: { mergeAtGatesAutomatically: true },
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('transient', 3), { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(result.tasks[0].status).toBe('completed');
    expect(delays(result, 't1')).toEqual([1, 2, 4]);
    // Each retry continues the session the failed turn ran in.
    const spawns = result.runner.runner.spawn.mock.calls;
    expect(spawns).toHaveLength(4);
    expect(spawns.slice(1).every(([o]) => typeof o.resumeSessionId === 'string')).toBe(true);
  });

  it.each<TurnErrorKind>(['funds', 'auth'])('waits out %s on the same delay, and resumes by itself once it is fixed', async (error) => {
    const result = await runScenario({
      workspace, supervisorLevel: 'act', autonomy: 'guarded', autorun: true, settings: { mergeAtGatesAutomatically: true },
      // Fixed by the user, unseen, after the second try.
      plan: [task('t1', 1)], runnerScript: { t1: [...failing(error, 2), { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(result.tasks[0].status).toBe('completed');
    expect(delays(result, 't1')).toEqual([1, 2]);
  });

  it('tells the notify command once when the wait starts, and never per try', async () => {
    const { sent, options } = told();
    const result = await runScenario({
      workspace, supervisorLevel: 'act', autonomy: 'full', autorun: true, settings: { mergeAtGatesAutomatically: true }, ...options,
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('transient', 4), { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ ORDEWELL_ESCALATION_KIND: 'turn-retrying', ORDEWELL_ESCALATION_TASK: '#1 Task t1' });
    expect(sent[0].ORDEWELL_ESCALATION_REASON).toMatch(/provider or network error/);
  });
});

describe.each<WorkspaceKind>(['non-git', 'git'])('a usage limit with no reset at Act in a %s workspace', (workspace) => {
  it('is tried again on the retry delay, even when it hits the limit again right after a try', async () => {
    const { sent, options } = told();
    const result = await runScenario({
      workspace, supervisorLevel: 'act', autonomy: 'full', autorun: true, settings: { mergeAtGatesAutomatically: true }, ...options,
      plan: [task('t1', 1)], runnerScript: { t1: [{ do: 'usage-limit' }, { do: 'usage-limit' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(result.tasks[0].status).toBe('completed');
    expect(delays(result, 't1')).toEqual([1, 2]);
    expect(sent.filter((e) => e.ORDEWELL_ESCALATION_KIND === 'turn-retrying')).toHaveLength(1);
  });
});

describe('a task waiting on its retry', () => {
  it('gives its slot to independent work, and holds back what depends on it', async () => {
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      config: { maxParallelSessions: 1 },
      plan: [task('t1', 1), task('t2', 2), task('t3', 3, { dependencies: ['t1'] })],
      runnerScript: { t1: [...failing('transient', 2), { do: 'complete' }], t2: [{ do: 'work', ms: 30_000 }, { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed', 'completed', 'completed']);
    const spawned = result.runner.log.filter((e) => e.kind === 'spawn').map((e) => e.taskId);
    // t2 takes the one slot while t1 waits; t3 starts only once t1 is done.
    expect(spawned).toEqual(['t1', 't2', 't1', 't1', 't3']);
  });
});

describe('a retry the user cancels', () => {
  it('leaves the task waiting for them, with Resume now offered, and resumes it from its session when asked', async () => {
    let session: Session | undefined;
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true, horizonMs: 3 * 60 * MINUTE,
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('auth', 1), { do: 'complete' }] },
      onSession: (s) => {
        session = s;
        // Don't resume, half a minute into the first wait.
        setTimeout(() => { void s.execute({ command: 'cancel_resume', task: 't1' }, { kind: 'user' }); }, 30_000);
      },
    });

    expect(result.tasks[0]).toMatchObject({ status: 'awaiting_user', awaitingReason: 'turn-failed' });
    expect(result.tasks[0].resumeAt).toBeUndefined();
    expect(result.runner.sessions).toHaveLength(1);
    const wait = result.session.escalations().find((e) => e.task?.id === 't1');
    expect(wait?.options.map((o) => o.id)).toContain('resume');

    await session!.execute({ command: 'retry_task', task: 't1', from: 'session' }, { kind: 'user' });
    await result.clock.advance(MINUTE);
    expect(result.runner.runner.spawn.mock.calls).toHaveLength(2);
    expect(result.runner.runner.spawn.mock.calls[1][0].resumeSessionId).toEqual(expect.any(String));
    await vi.waitFor(() => expect(result.session.planTasks[0].status).toBe('completed'));
  });
});

/** Calls `act` once, as the user, when the task waits on its failed turn: looked for on the clock, since git takes its own time. */
function onceWaiting(session: Session, taskId: string, act: () => void): void {
  const timer = setInterval(() => {
    if (session.planTasks.find((t) => t.id === taskId)?.awaitingReason !== 'turn-failed') return;
    clearInterval(timer);
    act();
  }, 5_000);
}

describe.each<WorkspaceKind>(['non-git', 'git'])('a task moved to another runner while it waits on its retry, in a %s workspace', (workspace) => {
  it('starts there at once in a session of its own, told whose files it goes on from', async () => {
    const result = await runScenario({
      workspace, supervisorLevel: 'act', autonomy: 'full', autorun: true, settings: { mergeAtGatesAutomatically: true },
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('transient', 1), { do: 'complete' }] },
      onSession: (s) => onceWaiting(s, 't1', () => { void s.setTaskRunner('t1', 'codex'); }),
    });

    expectNoHumanWait(result);
    expect(result.tasks[0].status).toBe('completed');
    const spawns = result.runner.runner.spawn.mock.calls.map(([o]) => o);
    expect(spawns.map((o) => o.runner)).toEqual(['claude-code', 'codex']);
    expect(spawns[1].resumeSessionId).toBeUndefined();
    expect(spawns[1].prompt).toContain('previous attempt on claude-code');
  });
});

describe('a task moved to another runner after its failed turn', () => {
  it('does not wait for the usage limit of another task, whose hold on the run stays', async () => {
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      plan: [task('t1', 1), task('t2', 2), task('t3', 3, { dependencies: ['t1'] })],
      runnerScript: { t1: [...failing('transient', 1), { do: 'complete' }], t2: [{ do: 'usage-limit', resetInMs: 3 * 60 * MINUTE }, { do: 'complete' }] },
      onSession: (s) => onceWaiting(s, 't1', () => { void s.setTaskRunner('t1', 'codex'); }),
    });

    expectNoHumanWait(result);
    const spawned = result.runner.log.filter((e) => e.kind === 'spawn');
    const start = spawned[0].at;
    const second = (id: string) => spawned.filter((e) => e.taskId === id)[1].at - start;
    expect(result.runner.runner.spawn.mock.calls.filter(([o]) => o.taskId === 't1').map(([o]) => o.runner)).toEqual(['claude-code', 'codex']);
    expect(second('t1')).toBeLessThan(MINUTE);
    expect(second('t2')).toBeGreaterThanOrEqual(3 * 60 * MINUTE);
    expect(spawned.find((e) => e.taskId === 't3')!.at - start).toBeGreaterThanOrEqual(3 * 60 * MINUTE);
  });

  it.each(['fresh', 'session'] as const)('waits for the user as before once its retry was cancelled, and a retry from %s takes no session across', async (from) => {
    const answers: CommandOutcome[] = [];
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true, horizonMs: 60 * MINUTE,
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('auth', 1), { do: 'complete' }] },
      onSession: (s) => onceWaiting(s, 't1', () => {
        void (async () => {
          await s.execute({ command: 'cancel_resume', task: 't1' }, { kind: 'user' });
          await s.setTaskRunner('t1', 'codex');
          answers.push(await s.execute({ command: 'retry_task', task: 't1', from }, { kind: 'user' }));
        })();
      }),
    });

    const later = result.runner.runner.spawn.mock.calls.slice(1).map(([o]) => o);
    expect(later.every((o) => o.runner === 'codex' && o.resumeSessionId === undefined)).toBe(true);
    if (from === 'fresh') expect(later).toHaveLength(1);
    else expect(answers[0]).toMatchObject({ ok: false, message: expect.stringContaining('belongs to claude-code') });
  });
});

describe('a revert of landed work a task waiting on its retry depends on', () => {
  it('is refused, as the retry would go on from that work', async () => {
    const answers: CommandOutcome[] = [];
    const result = await runScenario({
      workspace: 'git', supervisorLevel: 'act', autonomy: 'full', autorun: true, horizonMs: 60 * MINUTE,
      plan: [task('t1', 1), task('t2', 2, { dependencies: ['t1'] })],
      runnerScript: { t1: [{ do: 'write', file: 'a.txt' }, { do: 'complete' }], t2: [...failing('transient', 1), { do: 'complete' }] },
      onSession: (s) => onceWaiting(s, 't2', () => {
        void s.execute({ command: 'revert_task', task: 't1', confirmed: true }, { kind: 'user' }).then((a) => answers.push(a));
      }),
    });

    expect(answers).toEqual([expect.objectContaining({ ok: false, message: expect.stringContaining('"Task t2" depends on it and is still running or waiting on you') })]);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed', 'completed']);
  });
});

describe('the assignment flag of a task waiting on its retry', () => {
  it('says it runs there unless moved, not that it is running', async () => {
    const flags: (string | null)[] = [];
    await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('transient', 1), { do: 'complete' }] },
      onSession: (s) => onceWaiting(s, 't1', () => {
        flags.push(taskRowView(s.planTasks[0], { runnerScope: { enabledRunners: ['codex'], allowlist: {} } }).assignmentConsequence);
      }),
    });

    expect(flags).toEqual(['runs as assigned unless moved']);
  });

  it('says nothing runs once the retry was cancelled', async () => {
    const flags: (string | null)[] = [];
    await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true, horizonMs: 10 * MINUTE,
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('transient', 1), { do: 'complete' }] },
      onSession: (s) => onceWaiting(s, 't1', () => {
        void s.execute({ command: 'cancel_resume', task: 't1' }, { kind: 'user' }).then(() => {
          flags.push(taskRowView(s.planTasks[0], { runnerScope: { enabledRunners: ['codex'], allowlist: {} } }).assignmentConsequence);
        });
      }),
    });

    expect(flags).toEqual(['waiting after a failed turn; a retry would run it there unless moved']);
  });
});

describe.each(['watch', 'off'] as const)('below Act, at %s', (level) => {
  it('leaves a turn failed on its funds waiting for the user, as before', async () => {
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: level, autonomy: 'full', autorun: true, horizonMs: 3 * 60 * MINUTE,
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('funds', 1), { do: 'complete' }] },
    });

    expect(result.tasks[0]).toMatchObject({ status: 'awaiting_user', awaitingReason: 'input' });
    expect(result.runner.sessions).toHaveLength(1);
    expect(result.openWaits.map((w) => w.kind)).toEqual(['mark-complete']);
  });

  it('retries a transient error in the same session three times, then waits for the user, as before', async () => {
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: level, autonomy: 'full', autorun: true, horizonMs: 3 * 60 * MINUTE,
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('transient', 4), { do: 'complete' }] },
    });

    expect(result.tasks[0]).toMatchObject({ status: 'awaiting_user', awaitingReason: 'input' });
    expect(result.runner.sessions).toHaveLength(1);
    expect(result.runner.log.filter((e) => e.kind === 'step')).toHaveLength(4);
  });

  it('leaves a usage limit with no reset to a manual retry, as before', async () => {
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: level, autonomy: 'full', autorun: true, horizonMs: 3 * 60 * MINUTE,
      plan: [task('t1', 1)], runnerScript: { t1: [{ do: 'usage-limit' }, { do: 'complete' }] },
    });

    expect(result.tasks[0]).toMatchObject({ status: 'awaiting_user', awaitingReason: 'usage-limit' });
    expect(result.tasks[0].resumeAt).toBeUndefined();
    expect(result.runner.sessions).toHaveLength(1);
  });
});

describe('the retry delay', () => {
  it('is 1, 2, 4, 8, 16 minutes, then 30 at most, and never gives up, the supervisor told once', async () => {
    const wakes: string[] = [];
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('transient', 7), { do: 'complete' }] },
      supervisor: ({ message }) => { wakes.push(message); },
    });

    expectNoHumanWait(result);
    expect(delays(result, 't1')).toEqual([1, 2, 4, 8, 16, 30, 30]);
    expect(result.tasks[0].status).toBe('completed');
    // Each try's end is no news: the wait is told as it begins, and nothing reads as a task waiting for input.
    expect(wakes.filter((m) => /retries a failed turn on its own from its saved session/.test(m))).toHaveLength(1);
    expect(wakes.some((m) => /waiting for input/.test(m))).toBe(false);
    expect(result.notices.some((n) => /wake-up rate/.test(n.message))).toBe(false);
  });

  it('starts over after a turn that goes through', async () => {
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      // The turn that ends cleanly, without task_complete, is answered with the completion reminder, whose turn fails again.
      plan: [task('t1', 1)], runnerScript: { t1: [...failing('transient', 2), { do: 'end-turn' }, ...failing('transient', 1), { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(delays(result, 't1')).toEqual([1, 2, 1]);
  });
});

describe('the supervisor\'s own failed wake-up turns, at Act', () => {
  /** A supervisor whose first `failures` turns fail as `error` does, and which then retries t0. */
  function failsThenRetries(failures: number, error: string) {
    const turns: number[] = [];
    let n = 0;
    return {
      turns,
      supervisor: async ({ tools }: Parameters<NonNullable<ScenarioOptions['supervisor']>>[0]) => {
        n += 1;
        turns.push(Date.now());
        if (n <= failures) return new Error(error);
        const retried = await tools.retryTask!({ task: '1', from: 'fresh', message: 'Try again.' }, ctx);
        return retried.text;
      },
    };
  }

  it.each([
    // The first failure is retried at once with the planner restarted, as below Act.
    ['a provider error', 'API Error: 502 Bad Gateway', [0, 1, 2, 4]],
    ['a usage limit with no reset', 'Claude AI usage limit reached.', [1, 2, 4, 8]],
  ])('are retried on a growing delay, never handing the run over unsupervised (%s)', async (_what, error, minutes) => {
    const script = failsThenRetries(4, error);
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [task('t0', 1)],
      runnerScript: { t0: [{ do: 'complete', status: 'blocked', reason: 'The API was down.' }, { do: 'complete' }] },
      supervisor: script.supervisor,
      // The run concludes while the supervisor's try waits, with that said; the try goes all the same.
      afterConclusionMs: 60 * MINUTE,
      horizonMs: 6 * 60 * MINUTE,
    });

    const said = result.notices.map((n) => n.message).join('\n');
    expect(said).not.toContain('The supervisor stopped');
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expectNoHumanWait(result);
    const tries = script.turns.slice(0, 5);
    expect(tries.slice(1).map((at, i) => Math.round((at - tries[i]) / MINUTE))).toEqual(minutes);
  });
});
