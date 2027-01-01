import { describe, expect, it } from 'vitest';
import { createTask, type Task } from '../../models/Task';
import { INTERRUPTED_REASON } from '../../models/cutReasons';
import { readTask } from '../TaskQuery';
import { taskReport } from '../taskReport';

const task = (reason: string): Task => ({
  ...createTask({ id: 't1', order: 1, title: 'Cut', prompt: 'do it' }),
  status: 'failed', verdict: { outcome: 'fail', reason, checks: [], decidedAt: '2026-10-01T00:00:00Z' },
});

// The planner repeats what it is told to the person, so it is told the same word.
describe('what the planner reads of a task a restart cut off (ADR-0081)', () => {
  it('reads interrupted where it reads a task\'s status', () => {
    const cut = task(INTERRUPTED_REASON);
    expect(readTask([cut], cut, []).status).toBe('interrupted');
    const broke = task('The tests failed.');
    expect(readTask([broke], broke, []).status).toBe('failed');
  });

  it('is told it was interrupted, not that it failed', () => {
    expect(taskReport(task(INTERRUPTED_REASON), undefined)).toBe(`Interrupted: ${INTERRUPTED_REASON}`);
    expect(taskReport(task('The tests failed.'), undefined)).toBe('It failed: The tests failed.');
  });
});
