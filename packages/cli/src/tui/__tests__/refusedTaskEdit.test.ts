import { describe, it, expect, vi } from 'vitest';
import { DaemonRefusal } from '@ordewell/core';
import { runEffect, type EffectDeps } from '../effects';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import type { TaskView, TuiState } from '../state';

/**
 * Words the daemon refused are the person's again: a task's rewritten prompt
 * goes back to the composer, beside the error, since its editor closed on Enter.
 */

const REFUSAL = 'Task "A" has already started, so it cannot be edited.';
const key = (name: string) => ({ type: 'key' as const, key: { name } });
const task = (id: string, order: number): TaskView => ({
  id, order, title: 'A', type: 'ai', status: 'approved', prompt: 'old', dependencies: [], assignedRunner: 'claude-code',
});
const withText = (state: TuiState, text: string): TuiState => ({ ...state, editor: { ...state.editor, text, cursor: text.length } });

/** The task's editor opened from the plan pane, rewritten and entered. */
function edited(draft: string): { state: TuiState; effects: Effect[] } {
  const start = initialState({ sessionId: 's1', focus: 'plan', rows: 40, cols: 160, tasks: [task('t1', 1)] });
  const open = reduce(start, key('right')).state;
  expect(open.taskEditor).not.toBeNull();
  return reduce({ ...open, taskEditor: { ...open.taskEditor!, text: draft, cursor: draft.length } }, key('enter'));
}

async function answered(effects: Effect[], api: Record<string, unknown>): Promise<Action[]> {
  const actions: Action[] = [];
  const deps = {
    api: { getSession: vi.fn().mockResolvedValue({ plan: { tasks: [] } }), ...api },
    dispatch: (action: Action) => actions.push(action),
  } as unknown as EffectDeps;
  for (const effect of effects) await runEffect(effect, deps);
  return actions;
}

const apply = (state: TuiState, actions: Action[]): TuiState => actions.reduce((s, a) => reduce(s, a).state, state);
const refusing = () => ({ updateTask: vi.fn().mockRejectedValue(new DaemonRefusal(REFUSAL, 409)) });

describe('a task edit the daemon refuses', () => {
  it('puts the rewritten prompt in the composer beside the error', async () => {
    const sent = edited('Rewrite the parser');

    const s = apply(sent.state, await answered(sent.effects, refusing()));

    expect(s.editor.text).toBe('Rewrite the parser');
    expect(JSON.stringify(s)).toContain('has already started');
  });

  it('goes above what was typed since, and overwrites none of it', async () => {
    const sent = edited('Rewrite the parser');

    const s = apply(withText(sent.state, 'and also this'), await answered(sent.effects, refusing()));

    expect(s.editor.text).toBe('Rewrite the parser\nand also this');
  });

  it('stays out of another session', async () => {
    const sent = edited('Rewrite the parser');
    const elsewhere = withText(initialState({ sessionId: 's2' }), 'mine');

    const s = apply(elsewhere, await answered(sent.effects, refusing()));

    expect(s.editor.text).toBe('mine');
    expect(s.editor.history).toEqual([]);
  });

  it('stays out of another task\'s composer, where history recalls it', async () => {
    const sent = edited('Rewrite the parser');
    const viewing: TuiState = { ...withText(sent.state, 'for B'), tasks: [task('t1', 1), task('t2', 2)], taskView: { taskId: 't2' } as TuiState['taskView'] };

    const s = apply(viewing, await answered(sent.effects, refusing()).then((actions) => actions.filter((a) => a.type === 'wordsRefused')));

    expect(s.editor.text).toBe('for B');
    expect(s.editor.history.at(-1)).toBe('Rewrite the parser');
    expect(s.editor.historyIndex).toBe(s.editor.history.length);
  });

  it('a successful edit leaves the composer alone', async () => {
    const sent = edited('Rewrite the parser');

    const s = apply(sent.state, await answered(sent.effects, { updateTask: vi.fn().mockResolvedValue({}) }));

    expect(s.editor.text).toBe('');
    expect(s.editor.history).toEqual([]);
  });
});

describe('an inbox note the daemon refuses', () => {
  it('is back in the composer', async () => {
    const effect: Effect = { type: 'answerEscalation', sessionId: 's1', id: 'e1', option: 'retry', note: 'Use the other branch' };

    const s = apply(initialState({ sessionId: 's1' }), await answered([effect], {
      answerEscalation: vi.fn().mockRejectedValue(new DaemonRefusal('That is no longer waiting.', 409)),
    }));

    expect(s.editor.text).toBe('Use the other branch');
  });
});
