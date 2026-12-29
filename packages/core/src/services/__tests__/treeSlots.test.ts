import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegacyPlanState, Task } from '../../models/Task';
import type { ChildPlacement, Session, SessionDeps } from '../createSession';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';
import type { IAiService } from '../AiService';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { FakeRunnerSession, FakeWorktreeIsolation } from '../../testing';
import { MAX_COMMANDS_AT_ONCE, MAX_TURNS_AT_ONCE, SlotPool, type PoolNode } from '../SlotPool';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { fakeConfig, fakeFs, fakeNotification, makeSession, memoryTaskLogs, scriptedPlanner, taskOf } from './sessionTestKit';
import { heldPlanner, hitLimit, NOW, plan, prose, RESUME_AT, recordingRunner, settled, task, until } from './supervisorTestKit';

/**
 * One pool of slots across a tree (ADR-0055 D18), with real Sessions beside
 * each other as `Session.hostChild` seats them; only the runners, the planner
 * and git are faked. Nothing yet delegates, so the root's task gives its slot
 * back as a delegated task never takes one, and keeps the worktree it seats a
 * child in.
 */

beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }));
afterEach(() => vi.useRealTimers());

interface Node {
  session: Session;
  planner: ReturnType<typeof heldPlanner>;
  run: ReturnType<typeof recordingRunner>;
  notices: string[];
}

async function tree(maxParallelSessions: number, settingsOf: Partial<GlobalRunSettings> = {}) {
  const config = fakeConfig({ maxParallelSessions, worktreeIsolation: true, conflictRepairAttempts: 1 });
  const isolation = new FakeWorktreeIsolation();
  const settings = () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' as const, ...settingsOf } });
  const rootRun = recordingRunner();
  const rootPlanner = heldPlanner();
  const root = makeSession({ config, isolation, runner: rootRun.runner, aiService: rootPlanner.aiService, settings, workspaceRoot: () => '/repo', sessionId: 'root' });
  root.loadPlan(plan([task('delegated', 1)]), 'the root goal', '/repo');
  await root.execute({ command: 'run_plan' }, { kind: 'user' });
  await until(() => rootRun.spawnedIds().includes('delegated'));
  await root.execute({ command: 'stop_task', task: 'delegated' }, { kind: 'user' });
  await settled();
  const seat: ChildPlacement = root.hostChild('delegated');
  const seats: Node[] = [];

  const child = (name: string, tasks: Task[], deps: Partial<SessionDeps> = {}): Node => {
    const planner = heldPlanner();
    const run = recordingRunner();
    const notices: string[] = [];
    const tell = (message: string) => { notices.push(message); };
    const codeRoot = `/repo/.ordewell/worktrees/run1/${name}`;
    const session = makeSession({
      config, runner: run.runner, aiService: planner.aiService, settings,
      workspaceRoot: () => codeRoot,
      placement: { ...seat, sessionId: name },
      saveSession: vi.fn(),
      openTaskLog: memoryTaskLogs(),
      notifications: { info: tell, warn: tell, error: tell, confirm: vi.fn().mockResolvedValue(undefined) },
      ...deps,
    });
    session.loadPlan(plan(tasks) as LegacyPlanState, `the goal of ${name}`, codeRoot);
    const node = { session, planner, run, notices };
    seats.push(node);
    return node;
  };
  return { root, rootRun, rootPlanner, child, seat, isolation, seats };
}

const run = (node: Node) => node.session.execute({ command: 'run_plan' }, { kind: 'user' });
const started = (node: Node) => node.run.spawnedIds();
const pass = async (node: Node, taskId: string) => {
  node.run.of(taskId).reportComplete({ status: 'done', summary: 'Done.' });
  await settled();
};

describe('two children on one Parallel limit (ADR-0055 D18)', () => {
  it('Parallel 1: the task the pool refused starts when the other child\'s ends, and no child waits on a user', async () => {
    const { child } = await tree(1);
    const a = child('a', [task('a1', 1)]);
    const b = child('b', [task('b1', 1)]);
    await run(a);
    await until(() => started(a).includes('a1'));

    await run(b);
    await settled();

    expect(started(b)).toEqual([]);
    expect(taskOf(b.session, 'b1')!.status).not.toBe('in_progress');
    // Ready, and its run not settled: nothing told anyone it waits on them.
    expect(b.notices.join('\n')).not.toMatch(/require user action|Run finished|All tasks completed/);
    expect(b.session.runSnapshot().tasks.find((t) => t.id === 'b1')?.roomWait).toBe('place');

    await pass(a, 'a1');

    await until(() => started(b).includes('b1'));
  });

  it('holds the whole tree to the limit however many children are ready', async () => {
    const { child } = await tree(2);
    const a = child('a', [task('a1', 1), task('a2', 2)]);
    const b = child('b', [task('b1', 1), task('b2', 2)]);
    await run(a);
    await until(() => started(a).length === 2);
    await run(b);
    await settled();
    expect(started(b)).toEqual([]);

    await pass(a, 'a1');
    await until(() => started(b).length === 1);
    await settled();
    expect(started(a).length + started(b).length).toBe(3);
  });

  it('gives a freed slot to the Session refused first', async () => {
    const { child } = await tree(1);
    const a = child('a', [task('a1', 1)]);
    const b = child('b', [task('b1', 1)]);
    const c = child('c', [task('c1', 1)]);
    await run(a);
    await until(() => started(a).includes('a1'));
    await run(b);
    await settled();
    await run(c);
    await settled();

    await pass(a, 'a1');

    await until(() => started(b).includes('b1'));
    expect(started(c)).toEqual([]);
    await pass(b, 'b1');
    await until(() => started(c).includes('c1'));
  });

  it('stops counting a child that has closed', async () => {
    const { child } = await tree(1);
    const a = child('a', [task('a1', 1)]);
    const b = child('b', [task('b1', 1)]);
    await run(a);
    await until(() => started(a).includes('a1'));
    await run(b);
    await settled();
    a.session.destroy();
    await until(() => started(b).includes('b1'));
  });
});

describe('a subplanner\'s turn (ADR-0055 D18)', () => {
  it('opens while a task holds the only slot, and leaves that slot to tasks', async () => {
    const { child } = await tree(1);
    const a = child('a', [task('a1', 1)]);
    const b = child('b', [task('b1', 1)]);
    void b.session.continueConversation('Go on').catch(() => undefined);
    await until(() => b.planner.calls.length === 1);

    await run(a);
    await until(() => started(a).includes('a1'));

    const c = child('c', []);
    void c.session.continueConversation('Go on').catch(() => undefined);
    await until(() => c.planner.calls.length === 1);
  });

  it('all open when every slot is a task waiting on its planner: no answer waits for the slot it would free', async () => {
    const { child } = await tree(2);
    const nodes = [child('a', [task('a1', 1)]), child('b', [task('b1', 1)])];
    for (const [i, node] of nodes.entries()) {
      const id = ['a1', 'b1'][i];
      await run(node);
      await until(() => started(node).includes(id));
      void node.run.of(id).callCheckpoint('Which way?').catch(() => undefined);
    }
    await settled();

    for (const node of nodes) void node.session.continueConversation('Answer it').catch(() => undefined);

    await until(() => nodes.every((node) => node.planner.calls.length === 1));
  });

  it('is parked between turns: its process goes as the turn ends', async () => {
    const { child } = await tree(1);
    const a = child('a', []);
    void a.session.continueConversation('Think').catch(() => undefined);
    await until(() => a.planner.calls.length === 1);
    expect(a.planner.aiService.restart).not.toHaveBeenCalled();

    a.planner.calls[0].finish(prose('Thought.'));
    await until(() => !a.session.isPlannerBusy);

    expect(a.planner.aiService.restart).toHaveBeenCalledTimes(1);
  });

  it('asks again from where it stopped: the next turn is the same conversation', async () => {
    const { child } = await tree(1);
    const a = child('a', []);
    void a.session.continueConversation('Think').catch(() => undefined);
    await until(() => a.planner.calls.length === 1);
    a.planner.calls[0].finish(prose('Thought.'));
    await until(() => !a.session.isPlannerBusy);

    void a.session.continueConversation('Think again').catch(() => undefined);

    await until(() => a.planner.calls.length === 2);
    expect(a.planner.aiService.startConversation).toHaveBeenCalledTimes(1);
    expect(a.planner.aiService.continueConversation).toHaveBeenCalledTimes(1);
  });

  /** Every place for a turn taken by siblings, each still in its own. */
  const crowd = async (child: Awaited<ReturnType<typeof tree>>['child']) => {
    const taken = Array.from({ length: MAX_TURNS_AT_ONCE }, (_, i) => child(`full${i}`, []));
    for (const node of taken) void node.session.continueConversation('Think').catch(() => undefined);
    await until(() => taken.every((node) => node.planner.calls.length === 1));
    return { endOne: () => taken[0].planner.calls[0].finish(prose('Thought.')) };
  };

  it('waits for a place past the most at once, an opening as a later turn does', async () => {
    const { child } = await tree(1);
    const { endOne } = await crowd(child);
    const b = child('b', []);
    const opening = b.session.startPlanning('Plan a subtree').catch(() => undefined);
    await settled();
    expect(b.planner.calls).toHaveLength(0);

    endOne();

    await until(() => b.planner.calls.length === 1);
    b.planner.calls[0].finish(prose('A plan.'));
    await opening;
  });

  it('reaches a planner with a question before new openings', async () => {
    const { child } = await tree(1);
    const asked = child('asked', [task('q1', 1)]);
    await run(asked);
    await until(() => started(asked).includes('q1'));
    const { endOne } = await crowd(child);
    const opening = child('opening', []);
    void opening.session.startPlanning('Plan a subtree').catch(() => undefined);
    await settled();
    void asked.run.of('q1').callCheckpoint('Which way?').catch(() => undefined);
    await settled();
    void asked.session.continueConversation('Answer it').catch(() => undefined);
    await settled();

    endOne();

    await until(() => asked.planner.calls.length === 1);
    expect(opening.planner.calls).toHaveLength(0);
  });

  it('two turns waiting for one place both hear when it frees: a compaction behind an opening does not strand it', async () => {
    const { child } = await tree(1);
    const { endOne } = await crowd(child);
    const b = child('b', [task('b1', 1)]);

    const opening = b.session.startPlanning('Plan a subtree').catch((err: unknown) => err);
    const compaction = b.session.compactConversation().catch((err: unknown) => err);
    await settled();
    expect(b.planner.calls).toHaveLength(0);

    endOne();

    // The opening takes the conversation; the compaction admitted beside it meets the conversation's refusal.
    expect(await compaction).toBeInstanceOf(Error);
    await until(() => b.planner.calls.length === 1);
    b.planner.calls[0].finish(prose('A plan.'));
    expect(await opening).not.toBeInstanceOf(Error);
    await until(() => !b.session.isPlannerBusy);
  });

  it('an opening stopped while it waits never opens', async () => {
    const { child } = await tree(1);
    const { endOne } = await crowd(child);
    const b = child('b', []);
    const stop = new AbortController();

    const opening = b.session.startPlanning('Plan a subtree', undefined, { signal: stop.signal });
    await settled();
    stop.abort();

    await expect(opening).rejects.toThrow();
    endOne();
    await settled();
    expect(b.planner.calls).toHaveLength(0);
  });

  it('a Stop reaches a turn waiting for a place, as it reaches one at the gate: what was stopped does not open when one frees', async () => {
    const { child } = await tree(1);
    const { endOne } = await crowd(child);
    const b = child('b', []);
    const message = b.session.continueConversation('Go on');
    await settled();

    expect(b.session.abortPlannerTurn()).toBe(true);

    await expect(message).rejects.toThrow();
    endOne();
    await settled();
    expect(b.planner.calls).toHaveLength(0);
  });

  it('runs only so many of its own commands at once, whatever it asks for, and the slots stay with the tasks', async () => {
    const { child } = await tree(1);
    const ends: (() => void)[] = [];
    const bash = vi.fn(() => new Promise<{ success: boolean; output: string; truncated: boolean }>((resolve) => { ends.push(() => resolve({ success: true, output: 'ok', truncated: false })); }));
    const planner = scriptedPlanner([async (tools) => {
      await Promise.all(Array.from({ length: MAX_COMMANDS_AT_ONCE + 2 }, (_, i) => tools.runCommand!({ command: `git log -${i + 1}` }, { signal: new AbortController().signal })));
    }]);
    const a = child('a', [], { aiService: { reset: vi.fn(), ...planner.service } as unknown as IAiService, fsAdapter: { ...fakeFs(), bash } });
    const b = child('b', [task('b1', 1)]);
    void a.session.continueConversation('Look').catch(() => undefined);
    await until(() => bash.mock.calls.length === MAX_COMMANDS_AT_ONCE);
    await settled();
    expect(bash).toHaveBeenCalledTimes(MAX_COMMANDS_AT_ONCE);
    await run(b);
    await until(() => started(b).includes('b1'));

    ends[0]();
    await until(() => bash.mock.calls.length === MAX_COMMANDS_AT_ONCE + 1);
  });

  it('the root\'s turn is never held', async () => {
    const { root, rootPlanner, child } = await tree(1);
    const a = child('a', [task('a1', 1)]);
    await run(a);
    await until(() => started(a).includes('a1'));

    void root.continueConversation('And the next thing?').catch(() => undefined);

    await until(() => rootPlanner.calls.length === 1);
  });
});

describe('a resume at a limit\'s reset the pool refuses (ADR-0055 D18)', () => {
  it('starts when a slot frees, in a run still held', async () => {
    const { child, seat } = await tree(1);
    const a = child('a', [task('a1', 1)]);
    await run(a);
    await until(() => started(a).includes('a1'));
    hitLimit(a.run.of('a1'));
    await until(() => taskOf(a.session, 'a1')!.resumeAt === RESUME_AT);

    // No attempt can hold the slot, the runner being on its limit, so a sibling's is taken by hand.
    const slot = seat.pool.take({ tick: async () => undefined, openTurn: () => undefined, asked: () => false, limitFound: () => undefined }, { role: 'task', taskId: 'theirs' });
    if ('refused' in slot) throw new Error(slot.refused);

    await vi.advanceTimersByTimeAsync(Date.parse(RESUME_AT) - Date.now());
    await settled();

    // Kept past its time, where a flat run drops it to the user.
    expect(taskOf(a.session, 'a1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'usage-limit', resumeAt: RESUME_AT });
    expect(a.notices.join('\n')).not.toContain('did not resume');
    expect(a.run.runner.spawn).toHaveBeenCalledTimes(1);

    slot.free();

    await until(() => a.run.runner.spawn.mock.calls.length === 2);
    expect(a.run.runner.spawn.mock.calls[1][0].taskId).toBe('a1');
  });
});

describe('a usage limit found by one node (ADR-0055 D18)', () => {
  it('holds a sibling\'s work on that runner until the reset, and nothing waits on a user meanwhile', async () => {
    const { child } = await tree(3);
    const a = child('a', [task('a1', 1)]);
    const b = child('b', [task('b1', 1)]);
    await run(a);
    await until(() => started(a).includes('a1'));
    hitLimit(a.run.of('a1'));
    await until(() => taskOf(a.session, 'a1')!.resumeAt === RESUME_AT);

    await run(b);
    await settled();

    expect(started(b)).toEqual([]);
    expect(b.notices.join('\n')).not.toMatch(/require user action/);

    await vi.advanceTimersByTimeAsync(Date.parse(RESUME_AT) - Date.now());
    await until(() => started(b).includes('b1'));
    await until(() => a.run.runner.spawn.mock.calls.length === 2);
  });

  it('moves a sibling\'s resume to the later reset: a runner is usable once every limit it hit has reset', async () => {
    const { child } = await tree(3);
    const a = child('a', [task('a1', 1)]);
    const b = child('b', [task('b1', 1)]);
    await run(a);
    await run(b);
    await until(() => started(a).includes('a1') && started(b).includes('b1'));
    hitLimit(a.run.of('a1'));
    await until(() => taskOf(a.session, 'a1')!.resumeAt === RESUME_AT);

    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
    const later = "You've hit your session limit · resets 9:10pm (UTC)";
    const session: FakeRunnerSession = b.run.of('b1');
    session.emitEvent({ type: 'error', message: later });
    session.emitOutput(`${later}\n`);
    session.emitTurnEnd('failed');

    const laterResume = '2026-10-11T21:11:00.000Z';
    await until(() => taskOf(b.session, 'b1')!.resumeAt === laterResume);
    await until(() => taskOf(a.session, 'a1')!.resumeAt === laterResume);
  });

  it('is what a plan stands still on whose next task only waits to start on it, with the reset its sibling was told', async () => {
    const { child } = await tree(3);
    const a = child('a', [task('a1', 1)]);
    const b = child('b', [task('b1', 1), task('b2', 2, { dependencies: ['b1'] })]);
    await run(a);
    await run(b);
    await until(() => started(a).includes('a1') && started(b).includes('b1'));
    hitLimit(a.run.of('a1'));
    await until(() => taskOf(a.session, 'a1')!.resumeAt === RESUME_AT);
    expect(b.session.limited).toBeUndefined();

    b.run.of('b1').reportComplete({ status: 'done', summary: 'done' });
    await until(() => taskOf(b.session, 'b1')!.status === 'completed');
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
    expect(taskOf(b.session, 'b2')!.status).toBe('approved');
    expect(b.session.limited).toEqual({ resetsAt: '2026-10-11T20:10:00.000Z', runners: [{ runner: 'claude-code', resetsAt: '2026-10-11T20:10:00.000Z' }] });
  });
});

describe('what waits for a slot another Session holds is a wait, not a failure (ADR-0055 D18)', () => {
  const words = (mock: unknown) => vi.mocked(mock as (message: string) => void).mock.calls.flat().join('\n');

  /** One Session on a pool it shares with a sibling, whose slots the test takes and frees by hand. */
  function shared(limit: { value: number }, isolation = new FakeWorktreeIsolation()) {
    const pool = new SlotPool(() => limit.value);
    const sibling: PoolNode = { tick: async () => undefined, openTurn: () => undefined, asked: () => false, limitFound: () => undefined };
    pool.join(sibling);
    const run = recordingRunner();
    const childPlans = recordingRunner();
    const notifications = fakeNotification();
    const orchestrator = TaskOrchestrator.compose({
      config: fakeConfig({ maxParallelSessions: 8, conflictRepairAttempts: 1 }),
      notifications,
      runner: run.runner,
      childPlanRunner: childPlans.runner,
      output: new BufferedTaskOutputSource(),
      registry: new RunnerRegistry(),
      isolation,
      workspaceRoot: () => '/repo',
      workspaceEnv: async () => ({ env: {}, blockedEnvrc: null, refused: [], trackedEnvFile: null }),
      pool,
    });
    const held = () => {
      const slot = pool.take(sibling, { role: 'task', taskId: 'theirs' });
      if ('refused' in slot) throw new Error(slot.refused);
      return slot;
    };
    return { pool, orchestrator, run, childPlans, notifications, held, isolation };
  }

  it('a queued start holds its run open: nothing here will tick for it, and what frees the slot does', async () => {
    const limit = { value: 2 };
    const env = shared(limit);
    const slot = env.held();
    const completed = vi.fn();
    env.orchestrator.subscribe({ onExecutionComplete: completed });
    env.orchestrator.loadPlan([task('a', 1), task('b', 2)]);
    await env.orchestrator.forceStartTask('a');
    env.orchestrator.startWhenAllowed('b');
    // The tree narrows under the run, so the slot `a` frees is not there for `b`.
    limit.value = 1;

    env.run.of('a').reportComplete({ status: 'done', summary: '' });
    await settled();

    expect(env.run.spawnedIds()).toEqual(['a']);
    expect(completed).not.toHaveBeenCalled();

    limit.value = 2;
    slot.free();
    await until(() => env.run.spawnedIds().includes('b'));
  });

  it('a queued start a sibling\'s slot holds reads as live work, so its parent does not end the Session for nothing running', async () => {
    const limit = { value: 2 };
    const env = shared(limit);
    env.held();
    env.orchestrator.loadPlan([task('a', 1), task('b', 2)]);
    await env.orchestrator.forceStartTask('a');
    env.orchestrator.startWhenAllowed('b');
    limit.value = 1;

    env.run.of('a').reportComplete({ status: 'done', summary: '' });
    await settled();

    expect(env.orchestrator.activeTaskIds).toEqual([]);
    expect(env.orchestrator.movesUnasked).toBe(true);
  });

  it('a queued delegated start waits for no slot: it takes none', async () => {
    const limit = { value: 2 };
    const env = shared(limit);
    env.held();
    env.orchestrator.loadPlan([task('a', 1), task('d', 2, { type: 'delegated', goal: 'do d', dependencies: ['a'] })]);
    await env.orchestrator.forceStartTask('a');
    env.orchestrator.startWhenAllowed('d');
    limit.value = 1;

    env.run.of('a').reportComplete({ status: 'done', summary: '' });
    await settled();

    expect(env.childPlans.spawnedIds()).toEqual(['d']);
  });

  describe('a delegated task whose work conflicts', () => {
    /** `d` landed on a conflict its repair is owed for. */
    async function conflicted(limit: number) {
      const isolation = new FakeWorktreeIsolation();
      isolation.outcomes.set('d', 'conflict');
      const env = shared({ value: limit }, isolation);
      const children: FakeRunnerSession[] = [];
      env.childPlans.runner.spawn.mockImplementation(async ({ taskId }) => {
        const session = new FakeRunnerSession(`child-${children.length}`, taskId, 'child-session');
        children.push(session);
        return session;
      });
      env.orchestrator.loadPlan([task('d', 1, { type: 'delegated', goal: 'do d', budget: { tokens: 3_000_000 }, protectedPaths: ['tests/'] })]);
      // It opens with the only slot taken.
      const slot = env.held();
      await env.orchestrator.approveReview();
      await until(() => children.length === 1);
      return { ...env, children, slot, lands: () => children[0].reportComplete({ status: 'done', summary: 'Done.' }) };
    }

    it('has its repair, a runner\'s work, wait for a slot and hold it', async () => {
      const { run, slot, lands, held } = await conflicted(1);
      lands();
      await settled();
      expect(run.spawnedIds()).toEqual([]);
      slot.free();
      await until(() => run.spawnedIds().includes('d'));
      expect(held).toThrow('already running');
    });

    it('goes on in its child plan when continued, on no slot, a repair left or not', async () => {
      const { orchestrator, children, slot, lands, held } = await conflicted(1);
      const release = orchestrator.holdStarts();
      lands();
      await settled();

      await orchestrator.continueTask('d', 'Go on.');
      release();
      await settled();

      expect(children).toHaveLength(2);
      slot.free();
      expect(held().holdsSlot).toBe(true);
    });
  });

  it('a repair owed stays owed, and starts when the sibling\'s slot frees', async () => {
    const isolation = new FakeWorktreeIsolation();
    isolation.outcomes.set('a', 'conflict');
    const env = shared({ value: 2 }, isolation);
    env.orchestrator.loadPlan([task('a', 1), task('b', 2)]);
    await env.orchestrator.forceStartTask('a');
    await env.orchestrator.forceStartTask('b');
    env.run.of('a').emitExit(1);
    await until(() => env.orchestrator.storeInstance.get('a')?.status === 'failed');
    const slot = env.held();

    await env.orchestrator.markTaskComplete('a');

    expect(words(env.notifications.info)).toContain('Task "Task a" is repaired once a slot is free.');
    expect(env.orchestrator.activeTaskIds).toEqual(['b']);
    expect(env.orchestrator.storeInstance.get('a')?.status).toBe('pending');

    slot.free();
    await until(() => env.orchestrator.activeTaskIds.includes('a'));
  });

  it('an explicit start answers its caller with the refusal: only what nobody asked for waits', async () => {
    const env = shared({ value: 1 });
    env.held();
    env.orchestrator.loadPlan([task('a', 1)]);
    await expect(env.orchestrator.forceStartTask('a')).rejects.toThrow('the most this tree runs at once');
  });

  it('counts its own attempts for readiness: a task the pool refused is still ready', async () => {
    const env = shared({ value: 1 });
    env.held();
    env.orchestrator.loadPlan([task('a', 1), task('b', 2)]);
    await env.orchestrator.approveReview();
    await settled();
    expect(env.orchestrator.getReadyTasks().map((t) => t.id)).toEqual(['a', 'b']);
    expect(words(env.notifications.info)).not.toContain('require user action');
  });

  it('kept resumes do not outlive what they wait for: a resume cancelled meanwhile does not start', async () => {
    const env = shared({ value: 1 });
    env.orchestrator.loadPlan([{ ...task('a', 1), status: 'awaiting_user', awaitingReason: 'usage-limit', resumeAt: RESUME_AT, runnerSessionId: 'native-a' }]);
    const slot = env.held();
    await vi.advanceTimersByTimeAsync(Date.parse(RESUME_AT) - Date.now());
    await settled();
    expect(env.orchestrator.storeInstance.get('a')?.resumeAt).toBe(RESUME_AT);

    await env.orchestrator.cancelScheduledResume('a');
    slot.free();
    await settled();

    expect(env.run.spawnedIds()).toEqual([]);
  });
});
