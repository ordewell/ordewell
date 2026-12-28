/*
 * A question to a planner is never left lying by its wake-up guard (ADR-0029),
 * on real repositories: a subplanner with four long subplanners of its own,
 * each of which asks it something while none of them passes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeaseHost } from '../sessionLease';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { IAiService } from '../AiService';
import type { IRunner } from '../../interfaces/IRunner';
import { fakeConfig, FakeRunnerSession, patient, removeDir } from '../../testing';
import { saveSession } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { closeSessions, fakeFs, makeSession, scriptedPlanner, type PlannerTurn as Turn } from './sessionTestKit';
import { check, childTask, delegated, heldTasks, isolation, planOf, repo, roots, SUBMIT } from './delegatedTaskKit';

const MINUTE = 60_000;
const WAIT = { timeout: 15_000 };
const quiet = () => ({ signal: new AbortController().signal });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true }); });
afterEach(async () => {
  vi.useRealTimers();
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MINUTE);

const CHILDREN = ['e1', 'e2', 'e3', 'e4'] as const;
type Child = typeof CHILDREN[number];
const QUESTIONS: Record<Child, string> = { e1: 'Which rate for uk?', e2: 'Keep the old table?', e3: 'Which font for the page?', e4: 'May I drop the index?' };

/** Its four subplanners, each with the check a landing one owes. */
const HANDS_OUT: Turn = SUBMIT(CHILDREN.flatMap((id, i) => [
  { id, order: 2 * i + 1, title: `Part ${id}`, description: id, type: 'delegated', goal: `Do ${id}`, budget: { tokens: 3_000_000 }, protectedPaths: ['tests/'], sliceType: 'AFK', dependencies: [] },
  { id: `check-${id}`, order: 2 * i + 2, title: `Check ${id}`, description: 'check', type: 'ai', prompt: 'read it', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: [id] },
]));

type Answers = (text: string, tools: Parameters<Turn>[0]) => Promise<unknown> | undefined;

/** `d` and its four subplanners at work on tasks that never end; `asks` has one of them put its question. */
async function fourAtWork(answers: Answers) {
  const root = repo();
  const gates = Object.fromEntries(CHILDREN.map((id) => {
    let open = () => undefined as void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return [id, { opened, open: () => open() }];
  })) as Record<Child, { opened: Promise<void>; open(): void }>;
  const wake: Turn = (tools, text) => answers(text, tools)?.then(() => undefined) ?? Promise.resolve(undefined);
  const d = scriptedPlanner([HANDS_OUT, ...Array.from({ length: 60 }, () => wake)]);
  const children = Object.fromEntries(CHILDREN.map((id) => [id, scriptedPlanner([async (tools, text) => {
    await SUBMIT([childTask(`long-${id}`, 1)])(tools, text);
    await gates[id].opened;
    const reply = await tools.checkpoint!({ question: QUESTIONS[id] }, quiet());
    if (reply.isError) throw new Error(reply.text);
  }])])) as Record<Child, ReturnType<typeof scriptedPlanner>>;
  const parent = makeSession({
    runner: heldTasks({}, CHILDREN.map((id) => `long-${id}`)).runner, isolation: isolation(), workspaceRoot: () => root, saveSession, openTaskLog, leaseHost: new LeaseHost(), sessionId: 'session-root',
    aiService: scriptedPlanner([]).service as IAiService,
    config: fakeConfig({ maxParallelSessions: 8 }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', delegationTokens: 40_000_000, delegationDepth: 4 } }),
    delegationOffered: true,
    childDeps: (task) => ({ aiService: { reset: vi.fn(), ...(task.id === 'd' ? d : children[task.id as Child]).service } as unknown as IAiService, fsAdapter: { ...fakeFs(), getWorkspaceRoot: () => root } }),
  });
  parent.loadPlan(planOf([delegated({ title: 'Level one', grants: ['delegate'], budget: { tokens: 30_000_000 } }), check()]), 'the root goal', root, { sessionId: 'session-root' });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  for (const id of CHILDREN) await vi.waitFor(() => expect(children[id].asked).toHaveLength(1), WAIT);
  const entry = (await parent.children.list()).find((plan) => plan.taskId === 'd')!;
  const level = (await parent.children.find(entry.sessionId))!;
  const said = () => (level.view().plan?.conversationHistory ?? []).map((m) => m.content).join('\n---\n');
  return {
    parent, d, children, said,
    /** The question is with the planner above, `d`, which no guard has paused. */
    asks: async (id: Child) => {
      gates[id].open();
      await vi.waitFor(() => expect({ id, read: d.asked.some((text) => text.includes(QUESTIONS[id])), paused: said().match(/Loop guard[^.]*/)?.[0] }).toEqual({ id, read: true, paused: undefined }), WAIT);
    },
  };
}

const answer = (tools: Parameters<Turn>[0], task: Child, raiseTokens?: number) =>
  tools.answerCheckpoint!({ task, answer: 'approve', reason: 'Do as you think best.', raiseTokens }, quiet());

describe('a subplanner that collects its children\'s questions', () => {
  it('reads each new one, though nothing passes for half an hour, and is reminded of one it left once', async () => {
    const { d, asks, said } = await fourAtWork((text, tools) => {
      // It answers the one before as the next comes, two of them with more budget, and leaves the last two for one question of its own.
      if (text.includes(`: at a checkpoint: ${QUESTIONS.e2}`)) return answer(tools, 'e1', 100_000);
      if (text.includes(`: at a checkpoint: ${QUESTIONS.e3}`)) return answer(tools, 'e2', 100_000);
      return undefined;
    });

    await asks('e1');
    await minutes(3);
    await asks('e2');
    await minutes(4);
    await asks('e3');
    await minutes(3.5);
    await asks('e4');
    await minutes(20);

    expect(said()).not.toContain('Loop guard');
    const reminders = (id: Child) => d.asked.filter((text) => text.includes(`"Part ${id}" is still waiting at a checkpoint after your turn`)).length;
    for (const id of CHILDREN) expect(reminders(id)).toBeLessThanOrEqual(1);
  }, patient(120_000));
});

/** `bad` fails each time it starts; `asker` works until it is told what to ask. */
function failsAndAsks() {
  const asker: { session?: FakeRunnerSession } = {};
  let spawned = 0;
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}-${++spawned}`, opts.taskId);
      if (opts.taskId === 'asker') asker.session = session;
      else setTimeout(() => session.reportComplete({ status: 'failed', summary: 'It broke.', reason: `It broke, time ${spawned}.` }), 5);
      return session;
    }),
    stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
  };
  return { runner, asker };
}

/** Three levels down, `g` starts its failing task again and again. */
async function circlesAtTheThirdLevel() {
    const root = repo();
    const { runner, asker } = failsAndAsks();
    const handsTo = (id: string, title: string, tokens: number): Turn => SUBMIT([
      { id, order: 1, title, description: id, type: 'delegated', goal: 'Go on', budget: { tokens }, protectedPaths: ['tests/'], sliceType: 'AFK', dependencies: [] },
      { id: `check-${id}`, order: 2, title: `Check ${id}`, description: 'check', type: 'ai', prompt: 'read it', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: [id] },
    ]);
    const again: Turn = async (tools, text) => {
      if (/"Write bad" failed/.test(text)) await tools.retryTask!({ task: 'bad', from: 'fresh', message: `Try ${text.length}-${Date.now()}.` }, quiet());
    };
    const planners = {
      d: scriptedPlanner([handsTo('e', 'Level two', 20_000_000)]),
      e: scriptedPlanner([handsTo('g', 'Level three', 10_000_000)]),
      g: scriptedPlanner([SUBMIT([childTask('bad', 1), childTask('after', 2, ['bad']), childTask('asker', 3)]), ...Array.from({ length: 30 }, () => again)]),
    };
    const parent = makeSession({
      runner, isolation: isolation(), workspaceRoot: () => root, saveSession, openTaskLog, leaseHost: new LeaseHost(), sessionId: 'session-root',
      aiService: scriptedPlanner([]).service as IAiService,
      config: fakeConfig({ maxParallelSessions: 8 }),
      settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', supervisorRetryLimit: 50, delegationTokens: 40_000_000, delegationDepth: 4 } }),
      delegationOffered: true,
      childDeps: (task) => ({ aiService: { reset: vi.fn(), ...planners[task.id as keyof typeof planners].service } as unknown as IAiService, fsAdapter: { ...fakeFs(), getWorkspaceRoot: () => root } }),
    });
    parent.loadPlan(planOf([delegated({ title: 'Level one', grants: ['delegate'], budget: { tokens: 30_000_000 } }), check()]), 'the root goal', root, { sessionId: 'session-root' });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });

    return { parent, planners, asker };
}

describe('a subplanner at the third level that turns in circles', () => {
  it('is paused, which the plan right above it is told at once, and a question of its task still reaches it and is no person\'s', async () => {
    const { parent, planners, asker } = await circlesAtTheThirdLevel();
    // Each round is a failure, its wake-up's debounce and a turn that starts it again.
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(planners.e.asked.join('\n')).toMatch(/task #1 "Level three": its planner is paused by its wake-up guard until \S+Z and then goes on by itself\. Waiting for it: task #1 "Write bad" failed/);
    }, WAIT);
    expect(planners.d.asked.join('\n')).not.toContain('is paused by its wake-up guard');
    const entry = (await parent.children.list()).find((plan) => plan.taskId === 'g')!;
    const level = (await parent.children.find(entry.sessionId))!;
    const until = level.view().plan!.runSettings!.pausedUntil!;
    expect(until).toBeGreaterThan(Date.now() + 20 * MINUTE);
    const note = level.view().plan!.conversationHistory!.map((m) => m.content).find((said) => said.startsWith('Loop guard'))!;
    expect(note).toContain('then I go on by myself');
    expect(note).not.toContain('/settings');

    const before = planners.g.asked.length;
    void asker.session!.callCheckpoint('May I drop the index?');
    await vi.waitFor(() => expect(planners.g.asked.slice(before).join('\n')).toContain('May I drop the index?'), WAIT);
    await minutes(12);

    expect(level.view().plan!.runSettings!.pausedUntil).toBe(until);
    expect(level.view().run.tasks.find((t) => t.id === 'asker')?.checkpoint).toBe('May I drop the index?');
    expect(parent.escalations().filter((e) => e.kind === 'checkpoint')).toEqual([]);
    expect((await parent.children.list()).find((plan) => plan.taskId === 'g')?.leftToPerson).toBeUndefined();
  }, patient(120_000));

  it('leaves with the person, in its pause too, a question it had read and left before', async () => {
    const { parent, planners, asker } = await circlesAtTheThirdLevel();
    const listed = async () => (await parent.children.list()).find((plan) => plan.taskId === 'g');
    await vi.waitFor(() => expect(asker.session).toBeDefined(), WAIT);
    void asker.session!.callCheckpoint('May I drop the index?');
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await listed())?.leftToPerson).toBeDefined();
    }, WAIT);

    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(planners.e.asked.join('\n')).toContain('is paused by its wake-up guard until');
    }, WAIT);

    expect((await listed())?.leftToPerson).toBeDefined();
  }, patient(120_000));
});
