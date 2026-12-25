import { describe, expect, it } from 'vitest';
import { createTask, EMPTY_RUN, type RunTask, type RunView } from '@ordewell/core';
import { planFilters, planStatusCounts, statusLookOf } from '../planFilter';

const task = (id: string, order: number, over: object = {}) => ({ ...createTask({ id, order, title: id }), subtasks: [], ...over }) as unknown as RunTask;

describe('the plan\'s filter, one for the rail of the desktop and the chips of the phone', () => {
  it('offers the statuses there are, what wants the person first, in the words of the rows', () => {
    const tasks = [task('a', 1, { status: 'completed' }), task('b', 2, { status: 'in_progress' }), task('c', 3, { status: 'awaiting_user' }), task('d', 4), task('e', 5, { status: 'completed' })];
    expect(planFilters(planStatusCounts(tasks))).toEqual([
      { status: 'needs-you', label: 'Needs you', count: 1 },
      { status: 'running', label: 'Running', count: 1 },
      { status: 'not-started', label: 'Not started', count: 1 },
      { status: 'passed', label: 'Passed', count: 2 },
    ]);
  });

  it('counts a task inside a task, which its row is found by', () => {
    const tasks = [task('a', 1, { status: 'in_progress', subtasks: [task('a1', 1, { status: 'failed' })] })];
    expect(planStatusCounts(tasks)).toEqual({ running: 1, failed: 1 });
  });

  it('keeps the filter that is on, at none, once nothing is in it any more', () => {
    expect(planFilters({ passed: 3 }, 'running')).toEqual([{ status: 'running', label: 'Running', count: 0 }, { status: 'passed', label: 'Passed', count: 3 }]);
  });

  it('says a finished task waits for its merge, as its row does, while the run has work to merge', () => {
    const done = task('a', 1, { status: 'completed', isolation: { state: 'integrated' } });
    const open: RunView = { ...EMPTY_RUN, tasks: [done], runMerge: { landed: ['a'] } } as unknown as RunView;
    expect(statusLookOf('done', done, open).id).toBe('waiting-for-merge');
    expect(statusLookOf('done', done, EMPTY_RUN).id).toBe('passed');
    expect(planStatusCounts([done], open)).toEqual({ 'waiting-for-merge': 1 });
  });
});
