import { describe, expect, it, vi } from 'vitest';
import { PlannerNotReadyError } from '@ordewell/core';
import { OrchestratorPool } from '../orchestratorPool';

/** `startUnattendedPlanning` (ADR-0083): it answers at the goal's admission, never at the turn's end. */

type Start = OrchestratorPool['startPlanning'];

function poolStarting(start: Start): OrchestratorPool {
  const pool = Object.create(OrchestratorPool.prototype) as OrchestratorPool;
  pool.startPlanning = start;
  return pool;
}

describe('startUnattendedPlanning', () => {
  it('resolves once the goal is admitted, while the turn runs on unattended', async () => {
    const start = vi.fn<Start>((_id, _goal, _runners, _ws, _model, options) => {
      options?.admitted?.();
      return new Promise(() => undefined);
    });
    await poolStarting(start).startUnattendedPlanning('session-1', 'Add a CSV export', ['codex'], '/work/app');
    expect(start).toHaveBeenCalledWith('session-1', 'Add a CSV export', ['codex'], '/work/app', undefined, expect.objectContaining({ surface: 'cli', unattended: true }));
  });

  it('rejects with a refusal reached before admission', async () => {
    const refusal = new PlannerNotReadyError({ code: 'no_model', provider: 'anthropic', label: 'Anthropic' });
    await expect(poolStarting(async () => { throw refusal; }).startUnattendedPlanning('session-1', 'goal', undefined, '/work/app')).rejects.toBe(refusal);
  });

  it('leaves a failure after admission to the session, and no rejection unhandled', async () => {
    const start = vi.fn<Start>(async (_id, _goal, _runners, _ws, _model, options) => {
      options?.admitted?.();
      await Promise.resolve();
      throw new Error('the planner exited');
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await poolStarting(start).startUnattendedPlanning('session-1', 'goal', undefined, '/work/app');
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
