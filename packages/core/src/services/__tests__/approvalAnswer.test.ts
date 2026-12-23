import { describe, expect, it } from 'vitest';
import type { PendingApproval } from '../PendingApprovals';
import { approvalCommand } from '../approvalAnswer';

const runner: PendingApproval = { id: 'ap-1', createdAt: '', request: { kind: 'runner_tool', subject: 'Bash(npm test)', scope: 'Bash', taskId: 't1' } };
const planner: PendingApproval = { id: 'ap-2', createdAt: '', request: { kind: 'shell_command', subject: 'npm test', scope: 'npm' } };

describe('an answer to an approval', () => {
  it('is a command on the task whose runner asked, whatever form the answer came in', () => {
    expect(approvalCommand(runner, true)).toEqual({ command: 'answer_approval', task: 't1', approval: 'ap-1', answer: 'allow' });
    expect(approvalCommand(runner, false)).toEqual({ command: 'answer_approval', task: 't1', approval: 'ap-1', answer: 'deny' });
    expect(approvalCommand(runner, { decision: 'allowForTask' })).toEqual({ command: 'answer_approval', task: 't1', approval: 'ap-1', answer: 'allowForTask' });
    expect(approvalCommand(runner, { decision: 'deny', note: 'Use the script.' })).toEqual({ command: 'answer_approval', task: 't1', approval: 'ap-1', answer: 'deny', note: 'Use the script.' });
  });

  it('is no command for the planner\'s own prompt, nor for a request nothing waits on', () => {
    expect(approvalCommand(planner, true)).toBeNull();
    expect(approvalCommand(undefined, true)).toBeNull();
  });
});
