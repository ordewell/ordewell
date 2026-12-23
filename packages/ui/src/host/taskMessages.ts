import type { ExecutionCommand } from '@ordewell/core';

/** What a task's composer sends, from its card in the chat or from its own log. */
export type TaskComposerAction =
  | { type: 'sendTaskMessage' | 'sendTaskMessageNow'; text: string }
  | { type: 'removeQueuedTaskMessage' | 'sendQueuedTaskMessageNow'; id: string }
  | { type: 'interruptTask' };

/** Talking to a task is a command at the seam (ADR-0018 M1, ADR-0029), the same one from either composer. */
export function taskMessageCommand(task: string, action: TaskComposerAction): ExecutionCommand {
  switch (action.type) {
    case 'sendTaskMessage': return { command: 'message_task', task, text: action.text };
    case 'sendTaskMessageNow': return { command: 'message_task', task, text: action.text, force: true };
    case 'removeQueuedTaskMessage': return { command: 'remove_queued', task, id: action.id };
    case 'sendQueuedTaskMessageNow': return { command: 'force_send_queued', task, id: action.id };
    case 'interruptTask': return { command: 'interrupt_task', task };
  }
}
