import type { TuiState } from '../state';
import { planRows, selectedTaskRow } from '../planView';

/** The plan pane's cursor on a task, wherever its group puts it. */
export function onRow(state: TuiState, taskId: string): TuiState {
  const selectedTask = planRows(state).findIndex(({ key }) => key === taskId);
  if (selectedTask < 0) throw new Error(`no row for ${taskId}`);
  return { ...state, selectedTask, cursorLost: false };
}

/** The task under the plan pane's cursor. */
export const taskAt = (state: TuiState): string | undefined => selectedTaskRow(state)?.task.id;
