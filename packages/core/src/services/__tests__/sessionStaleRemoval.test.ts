import { describe, expect, it, vi } from 'vitest';
import { makeSession, FakeRunnerSession, fakeConfig, taskOf, testWorkspace } from './sessionTestKit';
import { FakeWorktreeIsolation } from '../../testing';
import { createTask, type LegacyPlanState, type Task } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import { PlanOutdatedError } from '../PlanEditError';
import { planRevision } from '../planRevision';

const STOPPED_NOT_REMOVED = 'Not removed: the plan changed while the task\'s runner was being stopped. The runner stays stopped and its work is kept. Here is the newer plan.';

const task = (id: string, order: number, over: Partial<Task> = {}) =>
  createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', ...over });

function plan(tasks: Task[]): LegacyPlanState {
  const now = '2026-01-01T00:00:00Z';
  return { tasks, generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now };
}

/** A run of the plan, whose worktree releases can be held until the test says so. */
async function running({ tasks = [task('t1', 1), task('t2', 2)], conflicts = [] as string[] } = {}) {
  const sessions: FakeRunnerSession[] = [];
  const spawn = vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => {
    const session = new FakeRunnerSession(`s${sessions.length + 1}`, taskId);
    sessions.push(session);
    return session;
  });
  const runner: IRunner = { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 };
  const isolation = new FakeWorktreeIsolation();
  for (const id of conflicts) isolation.outcomes.set(id, 'conflict');
  const session = makeSession({ runner, isolation, config: fakeConfig({ conflictRepairAttempts: 0 }) });
  session.loadPlan(plan(tasks), 'goal', testWorkspace, { persist: false });
  await session.execute({ command: 'run_plan' }, { kind: 'user' });
  const spawned = () => spawn.mock.calls.map(([o]) => o.taskId);
  await vi.waitFor(() => expect(spawned()).toEqual(tasks.map((t) => t.id)));
  const pass = (taskId: string) => sessions.filter((s) => s.taskId === taskId).at(-1)!.reportComplete({ status: 'done', summary: '' });
  const released = () => isolation.calls.flatMap((c) => (c.op === 'release' ? [`${c.taskId} ${c.keep ? 'kept' : 'removed'}`] : []));
  const holdReleases = () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const release = isolation.release.bind(isolation);
    const asked = vi.spyOn(isolation, 'release').mockImplementation(async (...args) => { await gate; return release(...args); });
    return { asked, finish };
  };
  return { session, spawned, pass, released, holdReleases };
}

describe('a removal of a task that is not running', () => {
  it('is out of the plan before its kept work is deleted, so no later edit refuses it', async () => {
    const { session, released, holdReleases } = await running();
    await session.execute({ command: 'stop_task', task: 't1' }, { kind: 'user' });
    const { asked, finish } = holdReleases();
    const seen = planRevision(session.planTasks);

    const removal = session.removeTask('t1', { baseRevision: seen });
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    const other = session.updateTask('t2', { prompt: 'from the other client' }, { baseRevision: seen });
    const refused = expect(other).rejects.toThrow(PlanOutdatedError);
    finish();

    await refused;
    await removal;
    expect(session.planTasks.map((t) => t.id)).toEqual(['t2']);
    expect(released()).toEqual(['t1 kept', 't1 removed']);
  });
});

describe('a removal another client overtook while the task\'s runner was being stopped', () => {
  it('is refused, and the stopped task stays in the plan with its work, not started again unasked', async () => {
    const { session, spawned, released, holdReleases } = await running();
    const { asked, finish } = holdReleases();
    const seen = planRevision(session.planTasks);

    const removal = session.removeTask('t1', { baseRevision: seen });
    const refused = expect(removal).rejects.toThrow(STOPPED_NOT_REMOVED);
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    await session.updateTask('t1', { prompt: 'from the other client' }, { baseRevision: seen });
    finish();

    await refused;
    await expect(removal).rejects.toThrow(PlanOutdatedError);
    expect(released()).toEqual(['t1 kept']);
    // Any later edit reschedules the armed run: the stopped task must not come back with it.
    await session.updateTask('t1', { title: 'Setup again' });
    expect(taskOf(session, 't1')).toMatchObject({ prompt: 'from the other client', status: 'pending' });
    expect(spawned()).toEqual(['t1', 't2']);
  });
});

describe('a removal of a conflicted task whose resolver runs', () => {
  /** t1's landing conflicted, and the resolver added for it is at work. */
  async function resolving() {
    const env = await running({ conflicts: ['t1'] });
    env.pass('t1');
    await vi.waitFor(() => expect(taskOf(env.session, 't1')?.status).toBe('awaiting_user'));
    await env.session.resolveConflictAsTask('t1');
    const resolver = env.session.planTasks.find((t) => t.title.startsWith('Resolve merge conflict'))!;
    await vi.waitFor(() => expect(env.spawned()).toContain(resolver.id));
    return { ...env, resolverId: resolver.id };
  }

  it('deletes nothing when overtaken while the resolver was being stopped', async () => {
    const { session, resolverId, released, holdReleases } = await resolving();
    const { asked, finish } = holdReleases();
    const seen = planRevision(session.planTasks);

    const removal = session.removeTask('t1', { baseRevision: seen });
    const refused = expect(removal).rejects.toThrow(STOPPED_NOT_REMOVED);
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    await session.updateTask('t2', { prompt: 'from the other client' }, { baseRevision: seen });
    finish();

    await refused;
    expect(released()).toEqual([`${resolverId} kept`]);
    expect(taskOf(session, 't1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'conflict' });
    expect(taskOf(session, resolverId)?.status).toBe('pending');
  });

  it('deletes both worktrees when nothing overtakes it, and the resolver is not needed', async () => {
    const { session, resolverId, released } = await resolving();

    await session.removeTask('t1', { baseRevision: planRevision(session.planTasks) });

    expect(taskOf(session, 't1')).toBeUndefined();
    expect(released().filter((line) => line.endsWith('removed')).sort()).toEqual([`${resolverId} removed`, 't1 removed'].sort());
    expect(taskOf(session, resolverId)?.status).toBe('skipped');
  });
});
