import { describe, it, expect, beforeAll } from 'vitest';
import { initialState, reduce } from '../reducer';
import { render } from '../render';
import { style } from '../ansi';
import type { TaskView, TuiState } from '../state';

beforeAll(() => { style.enabled = false; });

const press = (state: TuiState, name: string): TuiState => reduce(state, { type: 'key', key: { name } }).state;
/** The plan pane's rows alone: the chat pane shares each screen row. */
const rows = (state: TuiState): string[] => render(state).map((line) => line.slice(line.indexOf('│') + 1).trim());

const script = (id: string, title: string, word: string, subtasks?: TaskView[]): TaskView =>
  ({ id, order: 1, title, type: 'script', status: 'pending', dependencies: [], commands: [['echo', word]], ...(subtasks ? { subtasks } : {}) });

describe('a script task under another task in the plan pane (ADR-0035)', () => {
  const deep = script('deep', 'Announce', 'DEEP');
  const tasks: TaskView[] = [{
    id: 'top', order: 2, title: 'Parent', type: 'ai', status: 'pending', dependencies: [], subtasks: [
      { id: 'mid', order: 1, title: 'Middle', type: 'ai', status: 'pending', dependencies: [], subtasks: [deep] },
      { ...script('sub', 'Publish', 'NESTED'), order: 2 },
    ],
  }];
  const start = initialState({ sessionId: 's1', rows: 40, cols: 100, focus: 'plan', tasks });

  it('shows a subtask\'s commands once its row is opened', () => {
    const opened = press(press(press(press(start, 'right'), 'down'), 'down'), 'right');

    expect(rows(opened).some((r) => r.includes('2.2 SCR Publish'))).toBe(true);
    expect(rows(opened)).toContain('echo NESTED');
  });

  it('reaches one below a subtask, numbered by its whole path', () => {
    const middle = press(press(press(start, 'right'), 'down'), 'right');
    expect(rows(middle).some((r) => r.includes('2.1.1 SCR Announce'))).toBe(true);

    const opened = press(press(middle, 'down'), 'right');
    expect(opened.expandedTaskId).toBe('deep');
    expect(rows(opened)).toContain('echo DEEP');
  });
});
