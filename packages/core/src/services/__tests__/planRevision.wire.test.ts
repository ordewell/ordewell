import { describe, expect, it } from 'vitest';
import { createTask, migratePlanState, type LegacyPlanState } from '../../models/Task';
import { planRevision } from '../planRevision';
import { EMPTY_RUN, reduceRun } from '../runView';
import { serializePlan, surfacePlan, surfacePlanState } from '../SessionMessage';

function plan(): LegacyPlanState {
  const now = '2026-01-01T00:00:00Z';
  return {
    tasks: [
      createTask({ id: 'a', order: 1, title: 'A', prompt: 'a', status: 'completed' }),
      createTask({ id: 'b', order: 2, title: 'B', prompt: 'b' }),
    ],
    generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now,
  };
}

describe('the revision a client reads off a plan', () => {
  it('is the same however the plan reaches it', () => {
    const expected = planRevision(plan().tasks);
    expect(serializePlan(plan()).revision).toBe(expected);
    expect(surfacePlan(plan()).revision).toBe(expected);
    expect(surfacePlanState(migratePlanState(plan())).revision).toBe(expected);
  });

  it('follows the run view through a plan refresh and a task patch', () => {
    const whole = reduceRun(EMPTY_RUN, { type: 'plan_generated', plan: serializePlan(plan()), goal: 'g', runners: ['claude-code'] });
    expect(whole.revision).toBe(planRevision(plan().tasks));

    const patched = reduceRun(whole, { type: 'task_updated', taskId: 'b', changes: { title: 'B2' }, revision: 'next' });
    expect(patched.revision).toBe('next');

    const reread = reduceRun(patched, { type: 'plan_snapshot', plan: surfacePlan(plan()) });
    expect(reread.revision).toBe(planRevision(plan().tasks));
  });

  it('is kept from before when a plan says none, as an older daemon\'s does', () => {
    const older = { ...serializePlan(plan()), revision: undefined };
    const view = reduceRun({ ...EMPTY_RUN, revision: 'seen' }, { type: 'plan_generated', plan: older, goal: 'g', runners: ['claude-code'] });
    expect(view.revision).toBe('seen');
  });
});
