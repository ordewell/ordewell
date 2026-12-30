import { describe, expect, it } from 'vitest';
import { checkpointCommand, checkpointNotWaiting } from '../checkpointAnswer';

describe('an answer to a checkpoint', () => {
  it('carries its words and its raise only where it has them', () => {
    expect(checkpointCommand('t1', 'approve', { reason: 'Half up.', raiseTokens: 5 })).toEqual({ command: 'answer_checkpoint', task: 't1', answer: 'approve', reason: 'Half up.', raiseTokens: 5 });
    expect(Object.keys(checkpointCommand('t1', 'reject', { reason: '' }))).toEqual(['command', 'task', 'answer']);
    expect(Object.keys(checkpointCommand('t1', 'approve'))).toEqual(['command', 'task', 'answer']);
  });

  it('sends a reply as a rejection marked as one, which a daemon from before it reads as a no', () => {
    expect(checkpointCommand('t1', 'reply', { reason: 'Maria', question: 'Who?' })).toEqual({ command: 'answer_checkpoint', task: 't1', answer: 'reject', reply: true, reason: 'Maria', question: 'Who?' });
  });

  it('is refused in one sentence, naming the task where the caller can', () => {
    const rest = ' is not waiting at a checkpoint: it was answered already, withdrawn, or has no runner left to hear it.';
    expect(checkpointNotWaiting()).toBe(`The task${rest}`);
    expect(checkpointNotWaiting('Task #1 "Parse"')).toBe(`Task #1 "Parse"${rest}`);
  });
});
