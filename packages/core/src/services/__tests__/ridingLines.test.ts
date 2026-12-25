import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunSettings } from '../../models/Execution';
import { createTask, type PendingPlanTurn } from '../../models/Task';
import { RunSupervision, type RunSupervisionHost } from '../RunSupervision';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';

/*
 * A line that rides on a planner's next turn opens none (ADR-0057 R4), so it is
 * no reason to think one is coming: an idle run still wakes its planner.
 */

const line: PendingPlanTurn = { id: 'x', source: 'supervisor', rides: true, text: 'A person stopped #3 "C".', timestamp: '2026-10-13T00:00:00Z' };

/** An idle run at Act: #1 was stopped by a call, and holds #2 back. */
function idleRun(pendingTurns: PendingPlanTurn[]) {
  const tasks = [createTask({ id: 't1', order: 1, title: 'One' }), createTask({ id: 't2', order: 2, title: 'Two', dependencies: ['t1'] })];
  const plan = { runSettings: { supervisorLevel: 'act' } as RunSettings, pendingTurns };
  const deliver = vi.fn(async (..._delivered: unknown[]): Promise<unknown> => undefined);
  const host = {
    subplanner: () => false, plan: () => plan, wakeUpsParked: () => false,
    userSettings: () => ({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' as const }),
    tasks: () => tasks, checkpointQuestion: () => undefined, landedWork: () => null, recentOutput: () => undefined, reportTail: () => undefined,
    reported: vi.fn(), reportOwed: vi.fn(), checksOf: () => [], systemNote: vi.fn(), supervisorNote: vi.fn(), changed: vi.fn(), save: vi.fn(), notice: vi.fn(),
    resendHandoff: vi.fn(), runConcluded: vi.fn(), deliver, pump: vi.fn(), restartPlanner: vi.fn(), abandonTurn: vi.fn(),
    startWaits: () => new Map([['t1', [{ kind: 'on-hold', reason: 'cancelled' }]], ['t2', [{ kind: 'dependencies', on: ['t1'] }]]]),
    plannerCache: () => ({ requestAt: null }), notify: vi.fn(),
  } as unknown as RunSupervisionHost;
  const supervision = new RunSupervision(host, { debounceMs: 10 });
  supervision.executed({ command: 'stop_task', actor: 'supervisor', level: 'act', outcome: 'done', task: { id: 't1', ref: '#1', title: 'One' }, at: '2026-10-13T00:00:00Z' });
  supervision.runStarted('user');
  supervision.runIdle();
  return deliver;
}

describe('a line waiting to ride on the next turn', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not keep an idle run from waking its planner', async () => {
    const deliver = idleRun([line]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(deliver.mock.calls.map(([text]) => String(text)).join('\n')).toContain('the run is idle');
  });

  it('is told apart from an update that opens a turn, which sees the holds itself', async () => {
    const { rides: _rides, ...update } = line;
    const deliver = idleRun([update]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(deliver).not.toHaveBeenCalled();
  });
});
