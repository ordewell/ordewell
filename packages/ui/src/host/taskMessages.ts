import type { ExecutionCommand, RunTask } from '@ordewell/core';
import { checkpointCommand } from '@ordewell/core/plan-utils';

/** What a task's composer sends, from its card in the chat or from its own log. */
export type TaskComposerAction =
  /** `question`: the checkpoint the box showed, which the words then answer. */
  | { type: 'sendTaskMessage'; text: string; question?: string }
  | { type: 'sendTaskMessageNow'; text: string }
  | { type: 'removeQueuedTaskMessage' | 'sendQueuedTaskMessageNow'; id: string }
  | { type: 'interruptTask' };

/**
 * The checkpoint a task's box answers. A subplanner's box speaks to it with its
 * question open, and one at the person's limit takes no words.
 */
export function questionForBox(task: Pick<RunTask, 'type' | 'status' | 'awaitingReason' | 'checkpoint' | 'atLimit'> | undefined): string | undefined {
  return task?.status === 'awaiting_user' && task.awaitingReason === 'checkpoint' && task.type !== 'delegated' && !task.atLimit ? task.checkpoint : undefined;
}

/** Talking to a task is a command at the seam (ADR-0018 M1, ADR-0029), the same one from either composer. */
export function taskMessageCommand(task: string, action: TaskComposerAction): ExecutionCommand {
  switch (action.type) {
    case 'sendTaskMessage': return action.question !== undefined ? checkpointCommand(task, 'reply', { reason: action.text, question: action.question }) : { command: 'message_task', task, text: action.text };
    case 'sendTaskMessageNow': return { command: 'message_task', task, text: action.text, force: true };
    case 'removeQueuedTaskMessage': return { command: 'remove_queued', task, id: action.id };
    case 'sendQueuedTaskMessageNow': return { command: 'force_send_queued', task, id: action.id };
    case 'interruptTask': return { command: 'interrupt_task', task };
  }
}
