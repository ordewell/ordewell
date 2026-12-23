import { approvalCommand, APPROVAL_NOT_OUTSTANDING, type Session } from '@ordewell/core';
import type { WebviewSession } from '@ordewell/ui/host';

const USER = { kind: 'user' } as const;

/** {@link WebviewSession} over the Session this window runs itself (ADR-0063 H1): each call is the Session's own, as the user. */
export function inProcessWebviewSession(session: Session): WebviewSession {
  return {
    id: session.sessionId,
    awaitsCheckpoint: (taskId) => session.awaitsCheckpoint(taskId),
    execute: (command) => session.execute(command, USER),
    answerEscalation: (id, option, note, confirmed) => session.answerEscalation(id, option, note, confirmed),
    decideApproval: async (id, granted) => {
      const command = approvalCommand(session.outstandingApprovals().find((pending) => pending.id === id), granted);
      if (command) return session.execute(command, USER);
      return session.resolveApproval(id, granted)
        ? { ok: true, message: '' }
        : { ok: false, outcome: 'refused', message: APPROVAL_NOT_OUTSTANDING };
    },
    invokeTaskCommand: async (taskId, name, args) => { session.invokeTaskCommand(taskId, name, args); },
    taskLogAttempts: async (taskId) => session.taskLogAttempts(taskId),
    taskLog: async (taskId, attempt) => session.taskLog(taskId, attempt),
  };
}
