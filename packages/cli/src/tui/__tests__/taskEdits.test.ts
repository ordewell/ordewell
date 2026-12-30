import { describe, it, expect } from 'vitest';
import { initialState, reduce, type Step } from '../reducer';
import { assignTaskEffort, assignTaskMode, assignTaskModel, assignTaskRunner, assignTaskSkills } from '../reducers/taskEdits';
import { messagesOf } from './chat';
import { onRow } from './onRow';
import type { TaskView, TuiState } from '../state';

const MODEL = { modelId: 'sonnet', modelLabel: 'Sonnet', thinkingEffort: 'high', availableVariants: ['high'] };
const task = (over: Partial<TaskView>): TaskView => ({ id: 't1', order: 1, title: 'Work', type: 'ai', status: 'pending', dependencies: [], ...over });
const open = (over: Partial<TaskView>): TuiState => onRow(initialState({ sessionId: 's1', rows: 40, cols: 100, focus: 'plan', tasks: [task(over)] }), 't1');
const lastLine = ({ state }: Step): string | undefined => messagesOf(state).at(-1)?.text;

const MANUAL = 'Manual tasks do not run an executor, so they';
const SCRIPT = 'A script task runs no model, so it';

describe('editing a task by hand in the TUI', () => {
  it.each<[TaskView['type'], string, string]>([
    ['user', 'R', `${MANUAL} have no runner.`],
    ['user', 'o', `${MANUAL} have no executor model.`],
    ['user', 'e', `${MANUAL} have no thinking effort.`],
    ['user', 'M', `${MANUAL} have no executor mode.`],
    ['user', 'K', `${MANUAL} take no skills.`],
    ['user', 'O', 'Only an AI task can be an ops task: a manual task already runs outside any worktree.'],
    ['script', 'R', `${SCRIPT} has no runner.`],
    ['script', 'o', `${SCRIPT} has no model.`],
    ['script', 'e', `${SCRIPT} has no thinking effort.`],
    ['script', 'M', `${SCRIPT} has no mode.`],
    ['script', 'K', `${SCRIPT} takes no skills.`],
    ['script', 'O', 'A script task is an ops task already: it runs in your checkout.'],
    ['delegated', 'R', 'A subplanner\'s runner is not set by hand: ask the planner to move this task.'],
    ['delegated', 'o', `${MANUAL} have no executor model.`],
    ['delegated', 'e', `${MANUAL} have no thinking effort.`],
    ['delegated', 'M', `${MANUAL} have no executor mode.`],
    ['delegated', 'K', `${MANUAL} take no skills.`],
    ['delegated', 'O', 'A delegated task is neither a change nor an ops task: the tasks its subplanner plans are.'],
  ])('a %s task refuses %s in its own words', (type, char, text) => {
    const step = reduce(open({ type }), { type: 'key', key: { name: 'char', char } });
    expect(step.effects).toEqual([]);
    expect(step.state.overlay).toBeNull();
    expect(lastLine(step)).toBe(text);
  });

  it('sends one change for each choice and says it', () => {
    const t = task({ assignedModel: MODEL });
    const state = initialState({ sessionId: 's1', tasks: [t] });
    const sent = (step: Step) => step.effects.map((e) => (e.type === 'updateTask' ? [e.changes, e.message] : e));

    expect(sent(assignTaskRunner(state, 's1', t, 'codex', 'Codex'))).toEqual([[{ assignedRunner: 'codex' }, 'Task #1 runner set to Codex.']]);
    expect(sent(assignTaskModel(state, 's1', t, { id: 'haiku', label: 'Haiku', provider: '', variants: [{ id: 'low', label: 'Low' }] })))
      .toEqual([[{ assignedModel: { modelId: 'haiku', modelLabel: 'Haiku', thinkingEffort: 'low', availableVariants: ['low'] } }, 'Task #1 model set to Haiku.']]);
    expect(sent(assignTaskEffort(state, 's1', t, undefined))).toEqual([[{ assignedModel: { ...MODEL, thinkingEffort: undefined } }, 'Task #1 thinking effort set to runner default.']]);
    expect(sent(assignTaskMode(state, 's1', t, 'plan', 'Plan'))).toEqual([[{ taskMode: 'plan' }, 'Task #1 mode set to Plan.']]);
    expect(sent(assignTaskSkills(state, 's1', t, ['a', 'b']))).toEqual([[{ skills: ['a', 'b'] }, 'Task #1 skills set to a, b.']]);
    expect(sent(assignTaskSkills(state, 's1', t, []))).toEqual([[{ skills: [] }, 'Task #1 has no skills attached.']]);
  });
});
