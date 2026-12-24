import type { TaskRowAction, TaskRowView } from '@ordewell/core';
import type { SystemCommand, WebviewToHost } from '../shared/protocol';

/** One thing a task's own screen can ask, as the message the session host answers. */
export interface TaskScreenAction {
  label: string;
  message: WebviewToHost;
}

const ROW_ACTIONS: Record<TaskRowAction, { label: string; command: SystemCommand }> = {
  retry: { label: 'Retry', command: 'retry' },
  cancel: { label: 'Stop', command: 'cancel' },
  'resume-now': { label: 'Resume now', command: 'resumeNow' },
  'cancel-resume': { label: 'Don’t resume', command: 'cancelResume' },
  skip: { label: 'Skip', command: 'skip' },
  'force-start': { label: 'Start now', command: 'forceStart' },
  complete: { label: 'Mark complete', command: 'markComplete' },
  uncomplete: { label: 'Mark not done', command: 'markIncomplete' },
};

/**
 * What a task's header offers (docs/desktop/design.md, W6), most pressing
 * first. The same rules as the plan panel's card: core's row actions, and Run
 * only while nothing executes.
 */
export function taskScreenActions(
  task: { id: string; type: string; status: string },
  row: Pick<TaskRowView, 'actions' | 'revertible' | 'status'>,
  executing: boolean,
): TaskScreenAction[] {
  const system = (label: string, command: SystemCommand): TaskScreenAction => ({ label, message: { type: 'sendSystemCommand', command, taskId: task.id } });
  const actions: TaskScreenAction[] = [];
  const runnable = task.type === 'ai' && task.status !== 'failed' && !['running', 'quiet', 'done', 'skipped'].includes(row.status);
  const run = runnable && !executing;
  if (run) actions.push(system('Run', 'runTask'));
  for (const action of row.actions) {
    // With Run on offer a start past the gate is the same button: Run asks first when the task is gated.
    if (action === 'force-start' && run) continue;
    actions.push(system(ROW_ACTIONS[action].label, ROW_ACTIONS[action].command));
  }
  if (row.revertible) actions.push(system('Revert…', 'revertTask'));
  return actions;
}
