/*
 * How long a question in a child plan waits (ADR-0029, ADR-0056 M8), on real
 * repositories: ten minutes for the planner that must answer it, and no time at
 * all while that planner waits on the plan above.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { LeaseHost } from '../sessionLease';
import { MAX_TURNS_AT_ONCE } from '../SlotPool';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { IAiService } from '../AiService';
import type { Session } from '../createSession';
import type { IRunner } from '../../interfaces/IRunner';
import type { SupervisorLevel } from '../../models/Execution';
import { createTask, type LegacyPlanState } from '../../models/Task';
import { fakeConfig, FakeRunnerSession, patient, removeDir } from '../../testing';
import { loadChildSession, loadSession, saveSession } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { closeSessions, fakeFs, makeSession, scriptedPlanner, takeEveryTurn, type PlannerTurn as Turn } from './sessionTestKit';
import { roots, repo, writingRunner, isolation, planOf, delegated, check, SUBMIT, childTask, DONE, CALL_BLOCKED, statusOf } from './delegatedTaskKit';

const MINUTE = 60_000;
const WAIT = { timeout: 30_000 };
const quiet = () => ({ signal: new AbortController().signal });

/** Real time still passes, since git takes some; a test jumps ahead on top of it. */
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true }); });
afterEach(async () => {
  vi.useRealTimers();
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MINUTE);

/** The delegated tasks, root's child first: `d` holds `e`, which holds `g`, which holds `h`. */
const LEVELS = ['d', 'e', 'g', 'h'] as const;
type Level = typeof LEVELS[number];
const TITLES: Record<Level, string> = { d: 'Level one', e: 'Level two', g: 'Level three', h: 'Level four' };

/** A plan whose first task is `level`'s, with the check a landing one owes. */
const HANDS_TO = (level: Level): Turn => SUBMIT([
  { id: level, order: 1, title: TITLES[level], description: level, type: 'delegated', goal: 'Write a', budget: { tokens: 4_000_000 + (3 - LEVELS.indexOf(level)) * 4_000_000 }, protectedPaths: ['tests/'], sliceType: 'AFK', dependencies: [] },
  { id: `check-${level}`, order: 2, title: `Check ${level}`, description: 'check', type: 'ai', prompt: 'read it', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: [level] },
]);
const ASK = (question: string): Turn => async (tools) => {
  const reply = await tools.checkpoint!({ question }, quiet());
  if (reply.isError) throw new Error(reply.text);
};
/** Passes down what it was just told, as the answer to its own child's question. */
const PASSES_DOWN = (level: Level): Turn => async (tools, text) => {
  const reply = await tools.answerCheckpoint!({ task: level, answer: 'approve', reason: /rate is [\d.]+/.exec(text)?.[0] ?? 'no rate', raiseTokens: undefined }, quiet());
  if (reply.isError) throw new Error(reply.text);
};
const NOTHING: Turn = async () => undefined;

interface Options { level?: SupervisorLevel; runner?: IRunner; parallel?: number; root?: string; plan?: LegacyPlanState }

function treeOf(turns: Partial<Record<Level, Turn[]>>, { level = 'watch', runner = writingRunner({ a: ['a.txt'] }), parallel = 3, root = repo(), plan }: Options = {}) {
  const planners = Object.fromEntries(LEVELS.map((id) => [id, scriptedPlanner(turns[id] ?? [])])) as Record<Level, ReturnType<typeof scriptedPlanner>>;
  const parent = makeSession({
    runner, isolation: isolation(), workspaceRoot: () => root, saveSession, openTaskLog, leaseHost: new LeaseHost(), sessionId: 'session-root',
    aiService: scriptedPlanner([]).service as IAiService,
    config: fakeConfig({ maxParallelSessions: parallel }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: level, delegationTokens: 40_000_000, delegationDepth: 4 } }),
    delegationOffered: true,
    childDeps: (task) => ({ aiService: { reset: vi.fn(), ...planners[task.id as Level].service } as unknown as IAiService, fsAdapter: { ...fakeFs(), getWorkspaceRoot: () => root } }),
  });
  parent.loadPlan(plan ?? planOf([delegated({ title: TITLES.d, grants: ['delegate'], budget: { tokens: 20_000_000 } }), check()]), 'the root goal', root, { sessionId: 'session-root' });
  return { root, parent, planners };
}

const run = (parent: Session) => parent.execute({ command: 'run_plan' }, { kind: 'user' });
const answers = (parent: Session, answer: 'approve' | 'reject', reason: string) =>
  parent.execute({ command: 'answer_checkpoint', task: 'd', answer, reason }, { kind: 'user' });
const heard = (planner: { asked: string[] }) => planner.asked.join('\n---\n');
const rootAsks = (parent: Session, question: string) => vi.waitFor(() => expect(parent.runSnapshot().tasks.find((t) => t.id === 'd')?.checkpoint).toBe(question), WAIT);
/** The question of `level` has reached the planner above it. */
const reaches = (planner: { asked: string[] }, question: string) => vi.waitFor(() => expect(heard(planner)).toContain(question), WAIT);
const UNANSWERED = 'Nobody answered your question in time';
const FAR: Turn[] = [ASK('Which rate for uk?')];
/** The far end once it knows: it writes the file and reports. */
const FINISHES: Turn[] = [SUBMIT([childTask('a', 1)]), DONE];

/** Holds the only slot from the moment it starts until it is let go. */
function slotTaker(): { runner: IRunner; busy: () => boolean; release: () => void } {
  const inner = writingRunner({ a: ['a.txt'] });
  let end: (() => void) | undefined;
  const runner: IRunner = {
    ...inner,
    spawn: vi.fn(async (opts) => {
      if (opts.taskId !== 'long') return inner.spawn(opts);
      const session = new FakeRunnerSession('s-long', opts.taskId);
      end = () => session.reportComplete({ status: 'done', summary: 'Done.' });
      return session;
    }),
  };
  return { runner, busy: () => end !== undefined, release: () => end?.() };
}
const BUSY_PLAN = () => planOf([delegated({ title: TITLES.d, budget: { tokens: 20_000_000 } }), check(), createTask({ id: 'long', order: 3, title: 'Long', prompt: 'long', readOnly: true })]);
/** A usage limit that resets in an hour. */
const LIMITED: Turn = async () => ({ kind: 'message', text: `You've hit your usage limit`, researchLog: [], failed: true, usageLimit: { resetsAt: new Date(Date.now() + 60 * MINUTE).toISOString() } });

describe('a question passed up to a person', () => {
  it.each([12.5, 45])('waits for them: an answer after %s minutes reaches the one that asked, which finishes', async (after) => {
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?'), PASSES_DOWN('e'), DONE],
      e: [...FAR, ...FINISHES],
    });
    await run(parent);
    await rootAsks(parent, 'Level two asks: which rate for uk?');
    await minutes(after);
    expect(planners.e.asked).toHaveLength(1);
    expect(await answers(parent, 'approve', 'The rate is 0.2')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), WAIT);
    expect(heard(planners.e)).toContain('approved, so go on. rate is 0.2');
    // What a surface tells a retried task's child plans apart by.
    const { attemptUsage, runnerSessionId } = parent.planTasks.find((t) => t.id === 'd')!;
    expect(attemptUsage?.map(({ attempt, sessionId }) => [attempt, sessionId])).toEqual([[1, runnerSessionId]]);
    expect(heard(planners.e)).not.toContain(UNANSWERED);
  }, patient(60_000));

  it('gets a whole new ten minutes once that person answers, and expires if the plan above still says nothing', async () => {
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?'), NOTHING],
      e: [...FAR, CALL_BLOCKED],
    });
    await run(parent);
    await rootAsks(parent, 'Level two asks: which rate for uk?');
    await minutes(9);
    await answers(parent, 'approve', 'The rate is 0.2');
    await reaches(planners.d, 'The rate is 0.2');
    await minutes(9);
    expect(planners.e.asked).toHaveLength(1);
    await minutes(1.5);
    await reaches(planners.e, UNANSWERED);
  }, patient(60_000));

  it('still ends once the plan above is told no and says nothing more', async () => {
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?'), NOTHING],
      e: [...FAR, CALL_BLOCKED],
    });
    await run(parent);
    await rootAsks(parent, 'Level two asks: which rate for uk?');
    await minutes(20);
    await answers(parent, 'reject', 'No rate for uk.');
    await reaches(planners.d, 'No rate for uk.');
    await minutes(10.5);
    await reaches(planners.e, UNANSWERED);
  }, patient(60_000));

  it('ends with the plan above when that one gives up while its own question is open', async () => {
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), async (tools, text) => { await ASK('Which rate?')(tools, text); await CALL_BLOCKED(tools, text); }],
      e: [...FAR],
    });
    await run(parent);
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), WAIT);
    await minutes(30);
    expect(planners.e.asked).toHaveLength(1);
    expect(parent.isExecuting).toBe(false);
  }, patient(60_000));

  it('at Act, where nobody is waited for, ends one level at a time', async () => {
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?'), NOTHING],
      e: [...FAR, CALL_BLOCKED],
    }, { level: 'act' });
    await run(parent);
    await rootAsks(parent, 'Level two asks: which rate for uk?');
    await minutes(10.5);
    await reaches(planners.d, UNANSWERED);
    expect(planners.e.asked).toHaveLength(1);
    await minutes(10.5);
    await reaches(planners.e, UNANSWERED);
  }, patient(60_000));
});

describe('a person\'s answer on its way down', () => {
  it('is not lost to a busy tree: the question below waits until the plan above gets its turn', async () => {
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?'), PASSES_DOWN('e'), DONE],
      e: [...FAR, ...FINISHES],
    });
    await run(parent);
    await rootAsks(parent, 'Level two asks: which rate for uk?');
    // The levels' own turns are over once the question stands, or end within this wait.
    const others = takeEveryTurn(parent);
    await vi.waitFor(() => expect(others.taken()).toBe(MAX_TURNS_AT_ONCE), WAIT);
    await minutes(5);
    await answers(parent, 'approve', 'The rate is 0.2');
    await minutes(9);
    expect(planners.d.asked.length).toBe(2);
    expect(heard(planners.e)).not.toContain(UNANSWERED);
    others.freeAll();
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), WAIT);
    expect(heard(planners.e)).toContain('rate is 0.2');
  }, patient(90_000));

  it('is not lost to a usage limit the plan above meets as it reads it', async () => {
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?'), LIMITED, PASSES_DOWN('e'), DONE],
      e: [...FAR, ...FINISHES],
    });
    await run(parent);
    await rootAsks(parent, 'Level two asks: which rate for uk?');
    await answers(parent, 'approve', 'The rate is 0.2');
    await reaches(planners.d, 'The rate is 0.2');
    await minutes(30);
    expect(heard(planners.e)).not.toContain(UNANSWERED);
    await minutes(35);
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), WAIT);
    expect(heard(planners.e)).toContain('0.2');
  }, patient(90_000));

  it('holds nothing for ever when the turn that reads it hangs', async () => {
    let unhang = () => undefined as void;
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?'), () => new Promise<void>((resolve) => { unhang = resolve; })],
      e: [...FAR, CALL_BLOCKED],
    });
    await run(parent);
    await rootAsks(parent, 'Level two asks: which rate for uk?');
    await minutes(12);
    await answers(parent, 'approve', 'The rate is 0.2');
    await reaches(planners.d, 'The rate is 0.2');
    await minutes(10.5);
    await reaches(planners.e, UNANSWERED);
    unhang();
  }, patient(60_000));

  it('is followed by another question above: the one below waits through that too', async () => {
    const { parent, planners } = treeOf({
      d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?'), ASK('Gross or net?'), PASSES_DOWN('e'), DONE],
      e: [...FAR, ...FINISHES],
    });
    await run(parent);
    await rootAsks(parent, 'Level two asks: which rate for uk?');
    await minutes(15);
    await answers(parent, 'approve', 'It depends.');
    await rootAsks(parent, 'Gross or net?');
    await minutes(15);
    expect(heard(planners.e)).not.toContain(UNANSWERED);
    await answers(parent, 'approve', 'Net: the rate is 0.2');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), WAIT);
    expect(heard(planners.e)).toContain('rate is 0.2');
  }, patient(60_000));
});

describe('a question the plan above leaves', () => {
  it('expires ten minutes after it was asked, and its subplanner is told that nobody answered', async () => {
    const { parent, planners } = treeOf({ d: [HANDS_TO('e'), NOTHING], e: [...FAR, CALL_BLOCKED] });
    await run(parent);
    await reaches(planners.d, 'Which rate for uk?');
    await minutes(9);
    expect(planners.e.asked).toHaveLength(1);
    await minutes(1.5);
    await reaches(planners.e, UNANSWERED);
    expect(heard(planners.e)).not.toContain('The plan above answered');
  }, patient(60_000));
});

describe('a question the plan above has had no turn to read', () => {
  const ANSWERS: Turn = async (tools) => {
    const reply = await tools.answerCheckpoint!({ task: 'e', answer: 'approve', reason: 'The rate is 0.2', raiseTokens: undefined }, quiet());
    if (reply.isError) throw new Error(reply.text);
  };
  /** The question goes up, and other subplanners take every place for a turn before the plan above has woken to it. */
  async function busyTree(d: Turn[], e: Turn[]) {
    const tree = treeOf({ d: [HANDS_TO('e'), ...d], e: [...FAR, ...e] });
    await run(tree.parent);
    await vi.waitFor(() => expect(tree.planners.e.asked).toHaveLength(1), { ...WAIT, interval: 5 });
    const others = takeEveryTurn(tree.parent);
    await vi.waitFor(() => expect(others.taken()).toBe(MAX_TURNS_AT_ONCE), { timeout: 5_000, interval: 5 });
    expect(tree.planners.d.asked).toHaveLength(1);
    return { ...tree, others };
  }

  it('waits while every place for a turn is taken, and is answered in the turn that comes', async () => {
    const { parent, planners, others } = await busyTree([ANSWERS, DONE], [...FINISHES]);
    await minutes(9);
    expect(planners.d.asked).toHaveLength(1);
    expect(heard(planners.e)).not.toContain(UNANSWERED);
    others.freeAll();
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), WAIT);
    expect(heard(planners.e)).toContain('approved, so go on. The rate is 0.2');
  }, patient(90_000));

  it('is answered though none of those turns ever ends', async () => {
    const { planners } = await busyTree([ANSWERS, NOTHING], [NOTHING]);
    await minutes(11);
    await reaches(planners.d, 'Which rate for uk?');
  }, patient(90_000));

  it('has ten minutes from when that turn runs, and then expires if it says nothing', async () => {
    const { planners, others } = await busyTree([NOTHING], [CALL_BLOCKED]);
    await minutes(8);
    others.freeAll();
    await reaches(planners.d, 'Which rate for uk?');
    await minutes(9);
    expect(planners.e.asked).toHaveLength(1);
    await minutes(1.5);
    await reaches(planners.e, UNANSWERED);
  }, patient(90_000));

  it('waits out a usage limit the plan above meets as it reads it', async () => {
    const { parent, planners } = treeOf({ d: [HANDS_TO('e'), LIMITED, ANSWERS, DONE], e: [...FAR, ...FINISHES] });
    await run(parent);
    await reaches(planners.d, 'Which rate for uk?');
    await minutes(55);
    expect(heard(planners.e)).not.toContain(UNANSWERED);
    await minutes(10);
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), WAIT);
    expect(heard(planners.e)).toContain('The rate is 0.2');
  }, patient(90_000));

  it('expires ten minutes into a turn that hangs', async () => {
    let unhang = () => undefined as void;
    const taker = slotTaker();
    const { parent, planners } = treeOf({ d: [HANDS_TO('e'), () => new Promise<void>((resolve) => { unhang = resolve; })], e: [...FAR, CALL_BLOCKED] }, { runner: taker.runner, parallel: 2, plan: BUSY_PLAN() });
    await run(parent);
    await reaches(planners.d, 'Which rate for uk?');
    await minutes(10.2);
    await reaches(planners.e, UNANSWERED);
    unhang();
  }, patient(60_000));

  it('goes with the plan above when that one is stopped before its turn comes', async () => {
    const { parent, planners, others } = await busyTree([], []);
    await minutes(8);
    expect(await parent.execute({ command: 'stop_task', task: 'd' }, { kind: 'user' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(parent.runSnapshot().tasks.find((t) => t.id === 'd')?.status).not.toBe('in_progress'), WAIT);
    others.freeAll();
    await minutes(30);
    expect(planners.d.asked).toHaveLength(1);
    expect(planners.e.asked).toHaveLength(1);
  }, patient(60_000));
});

describe('a question passed up through every level', () => {
  it.each([
    [3, ['d', 'e', 'g']],
    [4, ['d', 'e', 'g', 'h']],
  ] as const)('waits at depth %i until a person answers, and the answer goes all the way down', async (_depth, levels) => {
    const turns: Partial<Record<Level, Turn[]>> = {};
    levels.forEach((level, i) => {
      const below = levels[i + 1];
      turns[level] = below ? [HANDS_TO(below), ASK(`${below} asks: which rate?`), PASSES_DOWN(below), DONE] : [...FAR, ...FINISHES];
    });
    const { parent, planners } = treeOf(turns);
    await run(parent);
    await rootAsks(parent, 'e asks: which rate?');
    await minutes(35);
    for (const level of levels) expect(heard(planners[level])).not.toContain(UNANSWERED);
    await answers(parent, 'approve', 'The rate is 0.2');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), { timeout: 60_000 });
    for (const level of levels) expect(heard(planners[level])).toContain('rate is 0.2');
  }, patient(120_000));
});

describe('after the session is closed and opened again', () => {
  const askedAgain = async (d: Turn[], e: Turn[]) => {
    const dead = treeOf({ d: [HANDS_TO('e'), ASK('Level two asks: which rate for uk?')], e: [...FAR] });
    await run(dead.parent);
    await rootAsks(dead.parent, 'Level two asks: which rate for uk?');
    const childId = dead.parent.planState!.isolation!.run.tasks.d.childSession!;
    await vi.waitFor(() => expect(loadChildSession({ baseDir: dead.root, rootSessionId: 'session-root', sessionId: childId })?.plan.tasks.find((t) => t.id === 'e')).toMatchObject({ parkedQuestion: 'Which rate for uk?' }), WAIT);
    dead.parent.destroy();
    await dead.parent.gone;
    const again = treeOf({ d, e }, { root: dead.root, plan: loadSession('session-root', dead.root)!.plan });
    expect(await again.parent.execute({ command: 'retry_task', task: 'd', from: 'session', message: 'Go on.' }, { kind: 'user' })).toMatchObject({ ok: true });
    return again;
  };

  it('waits for the person again, past ten minutes', async () => {
    // The two levels wake in no fixed order, so the upper one asks once it has heard the lower.
    const upper: Turn = async (tools, text) => { if (text.includes('Which rate, again?')) await ASK('Asked again: which rate?')(tools, text); else again.unshift(upper); };
    const again: Turn[] = [upper, PASSES_DOWN('e'), DONE];
    const { parent, planners } = await askedAgain(again, [ASK('Which rate, again?'), ...FINISHES]);
    await rootAsks(parent, 'Asked again: which rate?');
    await minutes(25);
    expect(heard(planners.e)).not.toContain(UNANSWERED);
    await answers(parent, 'approve', 'The rate is 0.2');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), WAIT);
    expect(heard(planners.e)).toContain('rate is 0.2');
  }, patient(90_000));

  it('expires again when the plan above leaves it', async () => {
    const { planners } = await askedAgain([NOTHING, NOTHING], [ASK('Which rate, again?'), CALL_BLOCKED]);
    await reaches(planners.d, 'Which rate, again?');
    await minutes(10.5);
    await reaches(planners.e, UNANSWERED);
  }, patient(90_000));
});

describe('a task runner\'s checkpoint at Act', () => {
  /** A runner whose task `a` asks before it finishes. */
  function asking(answered: unknown[]): IRunner {
    const inner = writingRunner({ a: ['a.txt'] });
    return {
      ...inner,
      spawn: vi.fn(async (opts) => {
        if (opts.taskId !== 'a') return inner.spawn(opts);
        const session = new FakeRunnerSession(`s-a-${answered.length}`, opts.taskId);
        setTimeout(() => {
          void session.callCheckpoint('Drop the table?').then((answer) => {
            answered.push(answer);
            session.reportComplete({ status: 'blocked', summary: 'Not without a yes.', reason: 'Not without a yes.' });
          });
        }, 5);
        return session;
      }),
    };
  }

  it('is rejected ten minutes after it was asked, as before', async () => {
    const answered: unknown[] = [];
    const { parent, planners } = treeOf({ d: [SUBMIT([childTask('a', 1)]), NOTHING] }, { runner: asking(answered) });
    await run(parent);
    await reaches(planners.d, 'Drop the table?');
    await minutes(9);
    expect(answered).toEqual([]);
    await minutes(1.5);
    await vi.waitFor(() => expect(answered).toEqual([expect.objectContaining({ kind: 'rejected', by: 'supervisor', reason: expect.stringMatching(/^no decision in time/) })]), WAIT);
  }, patient(60_000));

  it('has its own ten minutes on a retry, not what the last attempt left of its', async () => {
    const answered: unknown[] = [];
    const runner = asking(answered);
    const { parent } = treeOf({}, { runner, level: 'act', plan: planOf([createTask({ id: 'a', order: 1, title: 'Write a', prompt: 'write a' })]) });
    const asked = () => vi.waitFor(() => expect(parent.runSnapshot().tasks[0].checkpoint).toBe('Drop the table?'), WAIT);
    await run(parent);
    await asked();
    await minutes(7);
    expect(await parent.execute({ command: 'stop_task', task: 'a' }, { kind: 'user' })).toMatchObject({ ok: true });
    expect(await parent.execute({ command: 'retry_task', task: 'a', from: 'fresh' }, { kind: 'user' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(runner.spawn).toHaveBeenCalledTimes(2), WAIT);
    await asked();
    await minutes(5);
    expect(answered.filter((answer) => (answer as { kind: string }).kind === 'rejected')).toEqual([]);
    await minutes(5.5);
    await vi.waitFor(() => expect(answered.at(-1)).toMatchObject({ kind: 'rejected', by: 'supervisor' }), WAIT);
  }, patient(60_000));

  it('waits too while its subplanner has passed it up', async () => {
    const answered: unknown[] = [];
    const { parent, planners } = treeOf({
      d: [SUBMIT([childTask('a', 1)]), ASK('May the runner drop the table?'), async (tools) => { await tools.answerCheckpoint!({ task: 'a', answer: 'approve', reason: undefined, raiseTokens: undefined }, quiet()); }],
    }, { runner: asking(answered) });
    await run(parent);
    await rootAsks(parent, 'May the runner drop the table?');
    await minutes(25);
    expect(answered).toEqual([]);
    await answers(parent, 'approve', 'Yes.');
    await vi.waitFor(() => expect(answered).toEqual([expect.objectContaining({ kind: 'continue' })]), WAIT);
    expect(heard(planners.d)).toContain('Yes.');
  }, patient(60_000));
});
