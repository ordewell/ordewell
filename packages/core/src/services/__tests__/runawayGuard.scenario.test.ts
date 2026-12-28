import { describe, expect, it } from 'vitest';
import type { NotifyRun } from '../escalationNotifier';
import type { Session } from '../createSession';
import { TURN_RATE, WAKE_UP_RATE } from '../LoopGuards';
import { ctx } from './supervisorTestKit';
import { expectNoHumanWait, runScenario, task, type PlannerWake, type RunnerStep, type ScenarioOptions, type WorkspaceKind } from './scenarioKit';

/**
 * The wake-up rate guard at Act, over whole runs on a fake clock: a run that
 * only waits never trips it, and one that spins is paused for a while and
 * then acts again by itself, its level never left at Watch unless the user
 * set it there.
 */

const MINUTE = 60_000;
const PAUSED = /^Loop guard, wake-up rate: I woke \d+ times .*, so I am pausing for (.+?) and then I am back at Act by myself/;

const checkpoints = (n: number): RunnerStep[] => Array.from({ length: n }, (_, i) => ({ do: 'checkpoint', question: `step ${i + 1}?` }));
const failures = (n: number): RunnerStep[] => Array.from({ length: n }, (_, i) => ({ do: 'complete', status: 'failed', reason: `it broke, time ${i + 1}` }));
/** What waits on t1, and a task that works through it all, which keeps the run open and passes last. */
const beside = () => [task('after', 8, { dependencies: ['t1'] }), task('long', 9)];
const LONG: RunnerStep[] = [{ do: 'work', ms: 9 * 60 * MINUTE }, { do: 'complete' }];
/** A supervisor that may start a failed task again as often as a spinning one would. */
const SPINS = { mergeAtGatesAutomatically: true, supervisorRetryLimit: 50 };

/** A supervisor at Act that approves whichever task waits at a checkpoint, and remembers when it was woken. */
function answering() {
  const wakes: number[] = [];
  const supervisor = async ({ message, tools }: PlannerWake): Promise<string> => {
    wakes.push(Date.now());
    const waiting = [...message.matchAll(/task #\d+ "Task (\w+)" is waiting for input/g)].map((m) => m[1]);
    // Refused at Watch, which leaves it to the user: a run that stalls on it fails expectNoHumanWait.
    for (const id of new Set(waiting)) await tools.answerCheckpoint!({ task: id, answer: 'approve' }, ctx);
    return 'Answered.';
  };
  return { wakes, supervisor };
}

/** One that starts whatever failed again: nothing is asked or answered, so each of its turns is idle until something passes. */
function retrying() {
  const wakes: number[] = [];
  const supervisor = async ({ message, tools }: PlannerWake): Promise<string> => {
    wakes.push(Date.now());
    const failed = [...message.matchAll(/task #\d+ "Task (\w+)" failed/g)].map((m) => m[1]);
    for (const id of new Set(failed)) await tools.retryTask!({ task: id, from: 'fresh', message: `Try ${wakes.length}.` }, ctx);
    return 'Started it again.';
  };
  return { wakes, supervisor };
}

/** Every level the run stood at, read each scenario minute, and the pauses the notify command was told of. */
function watched() {
  const levels = new Set<string>();
  const told: Record<string, string>[] = [];
  let session: Session | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  // A checkpoint is an escalation the command is told of too: only the pauses are this guard's.
  const runNotifyCommand: NotifyRun = async (_command, env) => { if (env.ORDEWELL_ESCALATION_KIND === 'supervisor-paused') told.push(env); };
  const options: Pick<ScenarioOptions, 'runNotifyCommand' | 'onSession' | 'config'> = {
    runNotifyCommand,
    // Started with the session, once the scenario's clock is the fake one.
    onSession: (s) => {
      session = s;
      timer = setInterval(() => {
        const level = s.planState?.runSettings?.supervisorLevel;
        if (level) levels.add(level);
      }, MINUTE);
    },
    config: { notifyCommand: ['notify-me'] },
  };
  return { levels, told, options, stop: () => clearInterval(timer), session: () => session! };
}

const pauses = (notices: readonly { message: string }[]) => notices.flatMap((n) => PAUSED.exec(n.message)?.[1] ?? []);

describe.each<WorkspaceKind>(['non-git', 'git'])('the runaway guard in a %s workspace', (workspace) => {
  it('never trips on a run that only waits, its tasks paused on usage limits that resume by themselves', async () => {
    const seen = watched();
    const { wakes, supervisor } = answering();
    // One task more than the rate allows, each hitting its limit a minute after the last, and none passing until all have.
    const ids = Array.from({ length: WAKE_UP_RATE.max + 2 }, (_, i) => `t${i + 1}`);
    const runnerScript = Object.fromEntries(ids.map((id, i): [string, RunnerStep[]] => [id, [
      { do: 'work', ms: (i + 1) * MINUTE }, { do: 'usage-limit', resetInMs: MINUTE }, { do: 'work', ms: 10 * MINUTE }, { do: 'complete' },
    ]]));

    const result = await runScenario({
      workspace, supervisorLevel: 'act', autonomy: 'full', autorun: true, settings: { mergeAtGatesAutomatically: true },
      // In place in a git workspace: eight worktrees' real git would cost seconds, and this run is about waits, not landing.
      config: { notifyCommand: ['notify-me'], maxParallelSessions: ids.length, worktreeIsolation: false },
      plan: ids.map((id, i) => task(id, i + 1)), runnerScript, supervisor, runNotifyCommand: seen.options.runNotifyCommand, onSession: seen.options.onSession,
    });
    seen.stop();

    expectNoHumanWait(result);
    expect(result.runner.sessions.length).toBeGreaterThan(ids.length);
    expect(wakes.length).toBeGreaterThan(WAKE_UP_RATE.max);
    expect(pauses(result.notices)).toEqual([]);
    expect(seen.told).toEqual([]);
    expect([...seen.levels]).toEqual(['act']);
  });

  it('pauses a runaway for 30 minutes, tells the notify command once, and resumes at Act by itself', async () => {
    const seen = watched();
    const { wakes, supervisor } = retrying();

    const result = await runScenario({
      workspace, supervisorLevel: 'act', autonomy: 'full', autorun: true, settings: SPINS,
      plan: [task('t1', 1), ...beside()], runnerScript: { t1: [...failures(WAKE_UP_RATE.max + 1), { do: 'complete' }], long: LONG }, supervisor, ...seen.options,
    });
    seen.stop();

    expectNoHumanWait(result);
    expect(pauses(result.notices)).toEqual(['30 minutes']);
    expect(seen.told).toHaveLength(1);
    expect(seen.told[0]).toMatchObject({ ORDEWELL_ESCALATION_KIND: 'supervisor-paused', ORDEWELL_ESCALATION_REASON: expect.stringMatching(PAUSED) });
    // The wake-up that tipped it is held through the pause, and delivered once it is over.
    const gap = wakes[WAKE_UP_RATE.max] - wakes[WAKE_UP_RATE.max - 1];
    expect(gap).toBeGreaterThanOrEqual(30 * MINUTE);
    expect(gap).toBeLessThan(32 * MINUTE);
    expect(result.tasks[0].status).toBe('completed');
    expect([...seen.levels]).toEqual(['act']);
    expect(result.session.planState!.runSettings!.supervisorLevel).toBe('act');
  });
});

describe('the runaway guard, tripped again', () => {
  it('lengthens each pause, 30 minutes, 1 hour, 2 hours, and starts over after a pass', async () => {
    const seen = watched();
    const { supervisor } = retrying();
    // Each pause holds the wake-up that tipped it, which counts first in the next window.
    const tripsThrice = 3 * WAKE_UP_RATE.max + 1;

    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true, settings: SPINS,
      plan: [task('t1', 1), task('t2', 2, { dependencies: ['t1'] }), task('t3', 3, { dependencies: ['t2'] }), ...beside()],
      runnerScript: { t1: [...failures(tripsThrice), { do: 'complete' }], t2: [...failures(WAKE_UP_RATE.max + 1), { do: 'complete' }], long: LONG },
      supervisor, ...seen.options,
    });
    seen.stop();

    expectNoHumanWait(result);
    expect(pauses(result.notices)).toEqual(['30 minutes', '1 hour', '2 hours', '30 minutes']);
    expect(seen.told).toHaveLength(4);
    expect([...seen.levels]).toEqual(['act']);
  });
});

describe('an exchange of questions', () => {
  it('goes on past the rate for idle turns, and is slowed down once it is past the ceiling on all of them', async () => {
    const seen = watched();
    const { wakes, supervisor } = answering();

    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      plan: [task('t1', 1)], runnerScript: { t1: [...checkpoints(TURN_RATE.max + 2), { do: 'complete' }] }, supervisor, ...seen.options,
    });
    seen.stop();

    expectNoHumanWait(result);
    expect(pauses(result.notices)).toEqual(['30 minutes']);
    // The question that tips it has the turn each task keeps in the pause; the one after it waits for the end.
    const gaps = wakes.map((at, i) => (i === 0 ? 0 : at - wakes[i - 1]));
    expect(gaps.findIndex((gap) => gap >= 25 * MINUTE)).toBe(TURN_RATE.max + 1);
    expect(gaps[TURN_RATE.max]).toBeLessThan(MINUTE);
    expect(result.tasks[0].status).toBe('completed');
  });
});

describe('the user\'s level set in a pause', () => {
  it('ends the pause at once when they set Act again', async () => {
    const seen = watched();
    const { wakes, supervisor } = retrying();
    const tipped = async (wake: PlannerWake) => {
      // The user looks in ten minutes into the pause the next wake-up trips, and sets Act.
      if (wakes.length === WAKE_UP_RATE.max - 1) setTimeout(() => seen.session().applyRunSettings({ supervisorLevel: 'act' }), 10 * MINUTE);
      return supervisor(wake);
    };

    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true, settings: SPINS,
      plan: [task('t1', 1), ...beside()], runnerScript: { t1: [...failures(WAKE_UP_RATE.max + 1), { do: 'complete' }], long: LONG }, supervisor: tipped, ...seen.options,
    });
    seen.stop();

    expectNoHumanWait(result);
    expect(pauses(result.notices)).toEqual(['30 minutes']);
    const gap = wakes[WAKE_UP_RATE.max] - wakes[WAKE_UP_RATE.max - 1];
    expect(gap).toBeGreaterThanOrEqual(10 * MINUTE);
    expect(gap).toBeLessThan(12 * MINUTE);
    expect(result.session.planState!.conversationHistory!.some((e) => e.content === 'You set the supervisor to Act.')).toBe(true);
  });

  it('keeps the Watch they set: the pause does not lift it back to Act', async () => {
    const seen = watched();
    const { wakes, supervisor } = retrying();
    const tipped = async (wake: PlannerWake) => {
      if (wakes.length === WAKE_UP_RATE.max - 1) setTimeout(() => seen.session().applyRunSettings({ supervisorLevel: 'watch' }), 10 * MINUTE);
      return supervisor(wake);
    };

    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true, horizonMs: 6 * 60 * MINUTE, settings: SPINS,
      plan: [task('t1', 1), ...beside()], runnerScript: { t1: [...failures(WAKE_UP_RATE.max + 1), { do: 'complete' }], long: LONG }, supervisor: tipped, ...seen.options,
    });
    seen.stop();

    expect(pauses(result.notices)).toEqual(['30 minutes']);
    expect(result.session.planState!.runSettings!.supervisorLevel).toBe('watch');
    expect(result.notices.some((n) => /back at Act\./.test(n.message))).toBe(false);
    expect(result.session.planState!.conversationHistory!.some((e) => e.content === 'Loop guard, wake-up rate: my pause is over, and I am back at Act.')).toBe(false);
  });
});
