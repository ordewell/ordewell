import { describe, expect, it } from 'vitest';
import { taskRowView, type TaskType } from '@ordewell/core';
import { taskTabActions } from '../taskActions';

const ai = { id: 't1', type: 'ai', status: 'pending' };
const labels = (...args: Parameters<typeof taskTabActions>) => taskTabActions(...args).map((a) => a.label);

describe('taskTabActions', () => {
  /** The row core gives a lone task, as the tab reads it. */
  const rowOf = (task: { id: string; type: string; status: string }) => taskRowView({ ...task, order: 1, type: task.type as TaskType, dependencies: [] });

  it('offers Run first on a task that has not run, then Skip, and Remove while nothing executes', () => {
    expect(labels(ai, rowOf(ai), false)).toEqual(['Run', 'Skip', 'Remove…']);
    expect(taskTabActions(ai, { actions: [], revertible: false, status: 'todo' }, false)[0]!.message)
      .toEqual({ type: 'sendSystemCommand', command: 'runTask', taskId: 't1' });
  });

  it('lets a running plan start the task only past its gate, and never remove it', () => {
    expect(labels(ai, rowOf(ai), true)).toEqual(['Start now', 'Skip']);
  });

  it('marks a manual task not started first, and offers its Skip after', () => {
    const manual = { ...ai, type: 'user' };
    expect(labels(manual, rowOf(manual), true)).toEqual(['Mark complete', 'Skip']);
  });

  it('puts a failed task\'s retry ahead of everything, and its revert after the row\'s own', () => {
    const failed = { ...ai, status: 'failed' };
    expect(labels(failed, { ...rowOf(failed), revertible: true }, false))
      .toEqual(['Retry', 'Skip', 'Revert…', 'Remove…']);
  });

  it('stops a running task, and has no Run or Retry for it', () => {
    expect(labels({ ...ai, status: 'in_progress' }, { actions: ['cancel'], revertible: false, status: 'running' }, true)).toEqual(['Stop']);
  });

  it('never runs or retries a task of yours', () => {
    const manual = { ...ai, type: 'user', status: 'failed' };
    expect(labels(manual, rowOf(manual), false)).toEqual(['Skip', 'Mark complete', 'Remove…']);
  });

  it('puts a signed-out agent\'s Log in before a same-failure Retry', () => {
    const signIn = { runner: 'codex', label: 'Codex', hint: 'Codex is not signed in.', action: 'login' as const };
    const actions = taskTabActions({ ...ai, status: 'failed' }, rowOf({ ...ai, status: 'failed' }), false, signIn);
    expect(actions[0]).toEqual({ label: 'Log in', message: { type: 'loginPlanner', runner: 'codex' } });
    expect(actions[1]!.label).toBe('Retry');

    const key = taskTabActions(
      { ...ai, status: 'failed' },
      { actions: [], revertible: false, status: 'failed' },
      false,
      { runner: 'gemini-cli', label: 'Gemini CLI', hint: 'Run /key-set.', action: 'key', provider: 'google' },
    );
    expect(key[0]).toEqual({ label: 'Set API key…', message: { type: 'sendMessage', text: '/key-set google' } });
  });
});
