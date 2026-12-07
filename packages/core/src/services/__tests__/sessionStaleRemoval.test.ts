import { describe, expect, it, vi } from 'vitest';
import { makeSession, FakeRunnerSession, taskOf, testWorkspace } from './sessionTestKit';
import { FakeWorktreeIsolation } from '../../testing';
import { createTask, type LegacyPlanState } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import { PlanOutdatedError } from '../PlanEditError';
import { planRevision } from '../planRevision';

function plan(): LegacyPlanState {
  const now = '2026-01-01T00:00:00Z';
  return {
    tasks: [
      createTask({ id: 't1', order: 1, title: 'Setup', prompt: 'setup', assignedRunner: 'claude-code' }),
      createTask({ id: 't2', order: 2, title: 'Build', prompt: 'build', assignedRunner: 'claude-code' }),
    ],
    generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now,
  };
}

/** A run of two tasks, whose worktree of t1 is not let go until the test says so. */
async function runningWithSlowRelease() {
  const spawned: string[] = [];
  const runner: IRunner = {
    spawn: vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => {
      spawned.push(taskId);
      return new FakeRunnerSession(`s-${taskId}`, taskId);
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  };
  const isolation = new FakeWorktreeIsolation();
  let finishRelease!: () => void;
  const gate = new Promise<void>((resolve) => { finishRelease = resolve; });
  const release = isolation.release.bind(isolation);
  const releasing = vi.spyOn(isolation, 'release').mockImplementation(async (...args) => { await gate; return release(...args); });
  const session = makeSession({ runner, isolation });
  session.loadPlan(plan(), 'goal', testWorkspace, { persist: false });
  await session.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(spawned).toEqual(['t1', 't2']));
  return { session, spawned, releasing, finishRelease };
}

describe('a removal another client overtook while the task\'s runner was being stopped', () => {
  it('is refused, and the stopped task stays in the plan, not started again unasked', async () => {
    const { session, spawned, releasing, finishRelease } = await runningWithSlowRelease();
    const seen = planRevision(session.planTasks);

    const removal = session.removeTask('t1', { baseRevision: seen });
    const refused = expect(removal).rejects.toThrow(
      'Not removed: the plan changed while the task\'s runner was being stopped. The runner stays stopped and its unmerged work was discarded. Here is the newer plan.',
    );
    await vi.waitFor(() => expect(releasing).toHaveBeenCalled());
    await session.updateTask('t1', { prompt: 'from the other client' }, { baseRevision: seen });
    finishRelease();

    await refused;
    await expect(removal).rejects.toThrow(PlanOutdatedError);
    // Any later edit reschedules the armed run: the stopped task must not come back with it.
    await session.updateTask('t1', { title: 'Setup again' });
    expect(taskOf(session, 't1')).toMatchObject({ prompt: 'from the other client', status: 'pending' });
    expect(spawned).toEqual(['t1', 't2']);
  });
});
