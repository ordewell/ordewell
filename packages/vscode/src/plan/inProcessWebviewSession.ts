import { approvalCommand, APPROVAL_NOT_OUTSTANDING, flattenTasks, surfacePlan, type Session } from '@ordewell/core';
import type { WebviewSession } from '@ordewell/ui/host';

const USER = { kind: 'user' } as const;

/**
 * {@link WebviewSession} over the Session this window runs itself (ADR-0063 H1):
 * each call is the Session's own, as the user. `refuseBlockedRunner` refuses a
 * new pick of a runner whose readiness blocks one, as the daemon's route does
 * (ADR-0052); absent, every pick is let through.
 */
export function inProcessWebviewSession(session: Session, refuseBlockedRunner?: (runner: string) => Promise<void>): WebviewSession {
  return {
    // Not `session.sessionId`: a goal's start mints a new one, and the window still shows this same Session.
    id: 'in-process',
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
    // An edit's revision is not passed on: no other client edits this session (ADR-0084 M8).
    cardEdit: async (taskId, edit) => {
      // Moving a task onto another runner is a new pick; its own runner is kept.
      if (edit.kind === 'runner' && refuseBlockedRunner) {
        const task = flattenTasks(session.planTasks).find((t) => t.id === taskId);
        if (task && task.assignedRunner !== edit.runner) await refuseBlockedRunner(edit.runner);
      }
      await session.cardEdit(taskId, edit);
      return {};
    },
    addTask: async (task) => { await session.addTask(task); return {}; },
    removeTask: async (taskId) => { await session.removeTask(taskId); return {}; },
    reviewRunDiff: () => session.reviewRunDiff(),
    discardRun: () => session.discardRun(),
    cleanupRun: () => session.cleanupRun(),
    resolveConflict: async (taskId) => { await session.resolveConflictAsTask(taskId); },
    removeAttachments: async () => surfacePlan(session.removeAttachments()),
    // What waits behind a turn waits in this window's chat, not in the session, so nothing comes back.
    stopPlanner: async () => {
      session.abortPlannerTurn();
      return { texts: [] };
    },
    taskLogAttempts: async (taskId) => session.taskLogAttempts(taskId),
    taskLog: async (taskId, attempt) => session.taskLog(taskId, attempt),
  };
}
