import { toApprovalDecision, type ApprovalAnswer } from '../interfaces/IApproval';
import type { ExecutionCommand } from './ExecutionCommands';
import type { PendingApproval } from './PendingApprovals';

export type ApprovalCommand = Extract<ExecutionCommand, { command: 'answer_approval' }>;

/**
 * The command a runner request's answer is, for every surface that answers
 * one: it goes through the seam as the user's, so the timeline keeps it
 * (ADR-0029). Null for the planner's own prompt, which is no execution action
 * and is answered directly, and for one nothing waits on.
 */
export function approvalCommand(pending: PendingApproval | undefined, answer: ApprovalAnswer): ApprovalCommand | null {
  if (!pending?.request.taskId) return null;
  const decided = toApprovalDecision(answer);
  return {
    command: 'answer_approval', task: pending.request.taskId, approval: pending.id, answer: decided.decision,
    ...(decided.decision === 'deny' && decided.note ? { note: decided.note } : {}),
  };
}

/** Why an answer nothing waits for is refused. */
export const APPROVAL_NOT_OUTSTANDING = 'Approval is no longer outstanding: it timed out or was already answered.';
