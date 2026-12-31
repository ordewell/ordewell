import type { ExecutionCommand } from './ExecutionCommands';

/** What a person gives a checkpoint: a yes, a no, or their own words, which are neither. */
export type CheckpointAnswerKind = 'approve' | 'reject' | 'reply';

/** Words marked as neither a yes nor a no, sent as a yes. */
export const REPLY_IS_NO_YES = 'An answer in words is neither a yes nor a no: send the words alone, or approve it.';

export type CheckpointCommand = Extract<ExecutionCommand, { command: 'answer_checkpoint' }>;

/**
 * The one form of an answer to a checkpoint, for every surface that sends one.
 * Empty words are none. A reply travels as a rejection marked as one, so a
 * daemon from before it reads a no with those words, never a yes.
 */
export function checkpointCommand(
  task: string,
  answer: CheckpointAnswerKind,
  { reason, raiseTokens, question }: Pick<CheckpointCommand, 'reason' | 'raiseTokens' | 'question'> = {},
): CheckpointCommand {
  return {
    command: 'answer_checkpoint', task, answer: answer === 'approve' ? 'approve' : 'reject',
    ...(answer === 'reply' ? { reply: true } : {}),
    ...(reason ? { reason } : {}),
    ...(raiseTokens !== undefined ? { raiseTokens } : {}),
    ...(question ? { question } : {}),
  };
}

/** Why an answer to a checkpoint nobody waits at is refused. The seam names the task; a surface that asks first has only its id. */
export function checkpointNotWaiting(subject = 'The task'): string {
  return `${subject} is not waiting at a checkpoint: it was answered already, withdrawn, or has no runner left to hear it.`;
}
