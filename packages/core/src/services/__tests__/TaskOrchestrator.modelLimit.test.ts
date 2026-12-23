import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { createTask, type Task } from '../../models/Task';
import { fakeConfig, FakeRunnerSession, flushMicrotasks } from '../../testing';
import type { IRunner, IRunnerSession } from '../../interfaces/IRunner';
import type { RunnerSpawnOptions } from '../AbstractRunner';
import type { UsageLimitSignal } from '../harness/AgentAdapter';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { waitOf } from '../readiness';
import { serializeTask, serializeTaskStatus } from '../SessionMessage';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { fakeNotification } from './sessionTestKit';

const NOW = new Date('2026-10-11T17:00:00Z');
const RESETS = '2026-10-11T20:10:00.000Z';
const RESUME_AT = '2026-10-11T20:11:00.000Z';
const A = 'opencode/glm-5.3';
const B = 'opencode/kimi-k3';
const MODEL_LIMIT = "You've reached the spend limit for this model. Switch models to keep going. (HTTP 429)";

function setup({ maxParallelSessions = 1, actsForUser = false } = {}) {
  const sessions: FakeRunnerSession[] = [];
  const runner = {
    spawn: vi.fn(async (o: RunnerSpawnOptions): Promise<IRunnerSession> => {
      const session = new FakeRunnerSession(`s${sessions.length + 1}`, o.taskId, `native-${sessions.length + 1}`);
      sessions.push(session);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  } satisfies IRunner;
  const notifications = fakeNotification();
  const orchestrator = TaskOrchestrator.compose({
    config: fakeConfig({ maxParallelSessions }),
    notifications,
    runner,
    output: new BufferedTaskOutputSource(),
    registry: new RunnerRegistry(),
    workspaceRoot: () => '/repo',
    workspaceEnv: async () => ({ env: {}, blockedEnvrc: null, refused: [], trackedEnvFile: null }),
    actsForUser: () => actsForUser,
  });
  const waits: unknown[] = [];
  const ends: string[] = [];
  orchestrator.subscribe({ onUsageLimitWait: (data) => waits.push(data), onExecutionComplete: () => ends.push('complete'), onWaitingOnUser: () => ends.push('waiting') });
  const task = (id: string): Readonly<Task> => orchestrator.storeInstance.get(id)!;
  const started = () => runner.spawn.mock.calls.map(([o]) => o.taskId);
  const hits = (id: string, usageLimit?: UsageLimitSignal, message = MODEL_LIMIT) => {
    const session = sessions[started().lastIndexOf(id)];
    session.emitEvent({ type: 'error', message, ...(usageLimit ? { usageLimit } : {}) });
    session.emitTurnEnd('failed');
  };
  const passes = async (id: string) => {
    sessions[started().lastIndexOf(id)].reportComplete({ status: 'done', summary: '' });
    await until(() => task(id).status === 'completed');
  };
  return { orchestrator, sessions, spawn: runner.spawn, notifications, waits, ends, task, started, hits, passes };
}

const on = (id: string, order: number, modelId: string, over: Partial<Task> = {}): Task =>
  ({ ...createTask({ id, order, title: `Task ${id}`, prompt: 'do it', assignedRunner: 'opencode', assignedModel: { modelId, modelLabel: modelId } }), ...over });

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !condition(); i += 1) await flushMicrotasks();
  expect(condition()).toBe(true);
}

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

describe('a usage limit of one OpenCode model (#402)', () => {
  const plan = () => [on('a1', 1, A), on('a2', 2, A), on('b1', 3, B), on('c1', 4, 'sonnet', { assignedRunner: 'claude-code' })];

  it('holds only the tasks on that model, and the run goes on with the rest', async () => {
    const run = setup();
    run.orchestrator.loadPlan(plan(), ['opencode', 'claude-code']);
    await run.orchestrator.approveReview();
    run.hits('a1', { model: A, resetsAt: RESETS });
    await until(() => run.started().length === 2);

    expect(run.started()).toEqual(['a1', 'b1']);
    expect(run.orchestrator.status).toBe('running');
    expect(run.task('a1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'usage-limit', limitedModel: A, resumeAt: RESUME_AT });
    expect(waitOf(run.orchestrator.startWaits(run.task('a2')), 'usage-limit')).toEqual({ kind: 'usage-limit', runner: 'opencode', model: A });
    expect(waitOf(run.orchestrator.startWaits(run.task('b1')), 'usage-limit')).toBeUndefined();
    expect(run.waits).toEqual([{ taskId: 'a1', runner: 'opencode', model: A, resumeAt: RESUME_AT }]);
    expect(vi.mocked(run.notifications.info).mock.calls.flat().join('\n')).toContain(`${A} on OpenCode hit its usage limit`);
    expect(serializeTaskStatus(run.task('a1') as Task)).toMatchObject({ limitedModel: A });
    expect(serializeTask(run.task('a1') as Task)).toMatchObject({ limitedModel: A });

    await run.passes('b1');
    await until(() => run.started().length === 3);
    expect(run.started()[2]).toBe('c1');
  });

  it('keeps the run open for the reset, then resumes the paused task and starts what waited on its model', async () => {
    const run = setup({ maxParallelSessions: 2 });
    run.orchestrator.loadPlan([on('a1', 1, A), on('a2', 2, A, { dependencies: [] }), on('b1', 3, B)], ['opencode']);
    run.orchestrator.storeInstance.update('a2', { dependencies: ['b1'] });
    await run.orchestrator.approveReview();
    await until(() => run.started().length === 2);
    run.hits('a1', { model: A, resetsAt: RESETS });
    await until(() => run.task('a1').status === 'awaiting_user');
    await run.passes('b1');
    await flushMicrotasks();
    expect(run.started()).toEqual(['a1', 'b1']);
    expect(run.ends).toEqual([]);

    await vi.advanceTimersByTimeAsync(Date.parse(RESUME_AT) - Date.now());
    await until(() => run.started().length === 4);
    expect(run.started().slice(2).sort()).toEqual(['a1', 'a2']);
    expect(run.spawn.mock.calls.find(([o], i) => i > 1 && o.taskId === 'a1')![0]).toMatchObject({ resumeSessionId: 'native-1' });
    expect(run.task('a1').limitedModel).toBeUndefined();
    await run.passes('a1');
    await run.passes('a2');
    await until(() => run.ends.length > 0);
    expect(run.ends).toEqual(['complete']);
  });

  it('leaves the other model\'s tasks free when no reset is known', async () => {
    const run = setup();
    run.orchestrator.loadPlan(plan(), ['opencode', 'claude-code']);
    await run.orchestrator.approveReview();
    run.hits('a1', { model: A });
    await until(() => run.started().length === 2);

    expect(run.started()).toEqual(['a1', 'b1']);
    expect(run.task('a1')).toMatchObject({ limitedModel: A });
    expect(run.task('a1').resumeAt).toBeUndefined();
    expect(vi.mocked(run.notifications.warn).mock.calls.flat().join('\n')).toContain(`${A} on OpenCode hit its usage limit`);
  });

  it('an account limit found beside it still holds the whole runner', async () => {
    const run = setup({ maxParallelSessions: 2 });
    run.orchestrator.loadPlan([on('a1', 1, A), on('b1', 2, B), on('b2', 3, B)], ['opencode']);
    await run.orchestrator.approveReview();
    await until(() => run.started().length === 2);
    run.hits('a1', { model: A, resetsAt: RESETS });
    run.hits('b1', undefined, 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models. (HTTP 429)');
    await until(() => run.task('b1').status === 'awaiting_user' && run.task('a1').status === 'awaiting_user');
    await flushMicrotasks();

    expect(run.task('b1').limitedModel).toBeUndefined();
    expect(run.started()).not.toContain('b2');
    expect(waitOf(run.orchestrator.startWaits(run.task('b2')), 'usage-limit')).toEqual({ kind: 'usage-limit', runner: 'opencode' });
  });

  it('resumes one task moved to another model at once, in its session, and leaves the others waiting', async () => {
    const run = setup({ maxParallelSessions: 2 });
    run.orchestrator.loadPlan([on('a1', 1, A), on('a2', 2, A)], ['opencode']);
    await run.orchestrator.approveReview();
    await until(() => run.started().length === 2);
    run.hits('a1', { model: A, resetsAt: RESETS });
    run.hits('a2', { model: A, resetsAt: RESETS });
    await until(() => run.task('a1').status === 'awaiting_user' && run.task('a2').status === 'awaiting_user');

    // What a model edit lands: the released changes written, then a tick.
    run.orchestrator.storeInstance.update('a1', run.orchestrator.releaseMovedResume('a1', { assignedModel: { modelId: B, modelLabel: B } }));
    await run.orchestrator.tick();
    await until(() => run.started().length === 3);

    expect(run.spawn.mock.calls[2][0]).toMatchObject({ taskId: 'a1', resumeSessionId: 'native-1', modelId: B });
    expect(run.spawn.mock.calls[2][0].prompt).not.toContain('has reset');
    expect(run.task('a2')).toMatchObject({ status: 'awaiting_user', resumeAt: RESUME_AT });
  });

  it('starts a task that ran alone again, alone, once it moves to another runner', async () => {
    const run = setup();
    run.orchestrator.loadPlan([on('a1', 1, A), on('b1', 2, B)], ['opencode', 'codex']);
    await run.orchestrator.forceStartTask('a1');
    run.hits('a1', { model: A, resetsAt: RESETS });
    await until(() => run.task('a1').status === 'awaiting_user');

    run.orchestrator.storeInstance.update('a1', run.orchestrator.releaseMovedResume('a1', { assignedRunner: 'codex' }));
    await run.orchestrator.tick();
    await until(() => run.started().length === 2);

    expect(run.spawn.mock.calls[1][0]).toMatchObject({ taskId: 'a1', runner: 'codex' });
    expect(run.task('a1').limitedModel).toBeUndefined();
    expect(run.orchestrator.isScheduling).toBe(false);
  });

  it('a limit with no model named holds every model of its runner, on every runner, as before', async () => {
    for (const [runner, message] of [
      ['claude-code', "You've hit your session limit · resets 8:10pm (UTC)"],
      ['codex', "You've hit your usage limit."],
      ['opencode', 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models. (HTTP 429)'],
    ] as const) {
      const run = setup();
      run.orchestrator.loadPlan([on('x1', 1, 'one', { assignedRunner: runner }), on('x2', 2, 'two', { assignedRunner: runner })], [runner]);
      await run.orchestrator.approveReview();
      run.hits('x1', undefined, message);
      await until(() => run.task('x1').status === 'awaiting_user');
      await flushMicrotasks();

      expect(run.started()).toEqual(['x1']);
      expect(run.task('x1')).not.toHaveProperty('limitedModel');
      expect(waitOf(run.orchestrator.startWaits(run.task('x2')), 'usage-limit')).toEqual({ kind: 'usage-limit', runner });
      expect(run.waits).toEqual([{ taskId: 'x1', runner, resumeAt: runner === 'claude-code' ? RESUME_AT : null }]);
      // Only a limit whose reset is known holds the run, as before.
      expect(run.orchestrator.runHeld).toBe(runner === 'claude-code');
    }
  });
});
