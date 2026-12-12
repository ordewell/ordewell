import { describe, expect, it, vi } from 'vitest';
import { DaemonRefusal, type SurfacePlan } from '@ordewell/core';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import type { TaskView, TuiState } from '../state';

/*
 * Two clients on one session (ADR-0084 M8): this terminal edits a plan another
 * client has changed, and is refused in plain words with the newer plan shown.
 */
const task: TaskView = { id: 'task-1', order: 1, title: 'Do the thing', type: 'ai', status: 'pending', dependencies: [], prompt: 'old words' };
const planOf = (title: string, revision: string): SurfacePlan => ({ tasks: [{ ...task, title, description: '', subtasks: [] }], revision } as unknown as SurfacePlan);

const opened = (): TuiState => reduce(initialState({ sessionId: 's1' }), { type: 'planRefreshed', sessionId: 's1', plan: planOf('Do the thing', 'r1') }).state;
const press = (state: TuiState, name: string, char?: string) => reduce(state, { type: 'key', key: { name, ...(char ? { char } : {}) } });

/** The prompt editor open on the task, with words typed into it. */
function editingPrompt(): TuiState {
  const onPlan = press(opened(), 'tab').state;
  const editor = press(onPlan, 'right').state;
  expect(editor.taskEditor).not.toBeNull();
  return press(editor, 'char', '!').state;
}

describe('a plan edit from this terminal', () => {
  it('names the plan its editor was opened on, even once another client has changed it', () => {
    const meanwhile = reduce(editingPrompt(), { type: 'planRefreshed', sessionId: 's1', plan: planOf('Renamed elsewhere', 'r2') }).state;

    const { effects } = press(meanwhile, 'enter');

    expect(effects).toEqual([expect.objectContaining({ type: 'updateTask', revision: 'r1' })]);
  });

  it('says why a stale edit was refused and shows the newer plan', async () => {
    let state = opened();
    const dispatch = (action: Action) => { state = reduce(state, action).state; };
    const refusal = 'Not saved: the plan changed since you opened it. Here is the newer plan.';
    const api = {
      updateTask: vi.fn().mockRejectedValue(new DaemonRefusal(refusal, 409, { code: 'plan_outdated', plan: planOf('Renamed elsewhere', 'r2') })),
      followSession: vi.fn(),
    } as unknown as OrdewellApi;

    await runEffect({ type: 'updateTask', sessionId: 's1', taskId: 'task-1', changes: { prompt: 'mine' }, message: 'Prompt updated.', revision: 'r1' } satisfies Effect, { api, dispatch } as unknown as EffectDeps);

    expect(state.tasks[0].title).toBe('Renamed elsewhere');
    expect(state.run.revision).toBe('r2');
    expect(JSON.stringify(state.conversation)).toContain(refusal);
    expect(JSON.stringify(state.conversation)).not.toContain('Prompt updated.');
  });
});
