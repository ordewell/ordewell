import type { ExecutionCommand } from './ExecutionCommands';

export type CheckpointCommand = Extract<ExecutionCommand, { command: 'answer_checkpoint' }>;

/** The one form of an answer to a checkpoint, for every surface that sends one. Empty words are none. */
export function checkpointCommand(
  task: string,
  answer: CheckpointCommand['answer'],
  { reason, raiseTokens, question }: Pick<CheckpointCommand, 'reason' | 'raiseTokens' | 'question'> = {},
): CheckpointCommand {
  return {
    command: 'answer_checkpoint', task, answer,
    ...(reason ? { reason } : {}),
    ...(raiseTokens !== undefined ? { raiseTokens } : {}),
    ...(question ? { question } : {}),
  };
}

/** Why an answer to a checkpoint nobody waits at is refused. The seam names the task; a surface that asks first has only its id. */
export function checkpointNotWaiting(subject = 'The task'): string {
  return `${subject} is not waiting at a checkpoint: it was answered already, withdrawn, or has no runner left to hear it.`;
}
