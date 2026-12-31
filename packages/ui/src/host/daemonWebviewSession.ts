import type { AnswerEscalationRequest, CommandOutcome, CommandPayload } from '@ordewell/core';
import { DaemonRefusal } from '@ordewell/core/plan-utils';
import type { DaemonCall } from './daemonTransport';
import type { WebviewSession } from './WebviewHandler';

export interface DaemonSessionScope {
  id: string;
  workspace: string;
  /** This window, among the session's clients: its Stop gives back only what it queued (ADR-0084 M8). */
  client: string;
  /** False while no message has gone: the daemon holds no session of this id. */
  started: boolean;
}

/** {@link WebviewSession} over a daemon's routes, for the one session `id` names. */
export function daemonWebviewSession(call: DaemonCall, { id, workspace, client, started }: DaemonSessionScope): WebviewSession {
  const sessionId = id;
  const madeOn = (revision: string | undefined): Record<string, string> => (revision === undefined ? {} : { revision });
  return {
    id,
    // A frame may trail the daemon's session, so its route judges the answer.
    awaitsCheckpoint: () => undefined,
    execute: (command) => {
      // Its own routes, which say what a checkpoint nobody waits at is refused with.
      if (command.command === 'answer_checkpoint') {
        const { task: taskId, answer, reply, reason, raiseTokens, question } = command;
        return outcomeOf(call(
          answer === 'approve' ? 'plans.checkpointApprove' : 'plans.checkpointReject',
          { sessionId, taskId },
          { ...(reason ? { reason } : {}), ...(raiseTokens !== undefined ? { raiseTokens } : {}), ...(question ? { question } : {}), ...(reply ? { reply } : {}) },
        ));
      }
      return outcomeOf(call('plans.executeCommand', { sessionId }, command));
    },
    answerEscalation: (escalation, option, note, confirmed) => {
      const answer: AnswerEscalationRequest = { id: escalation, option, ...(note !== undefined ? { note } : {}), ...(confirmed ? { confirmed: true } : {}) };
      return outcomeOf(call('plans.answerEscalation', { sessionId }, answer));
    },
    decideApproval: (approvalId, granted) => outcomeOf(call('approvals.decide', { sessionId, approvalId }, { granted })),
    invokeTaskCommand: async (taskId, name, args) => { await call('plans.taskCommands', { sessionId, taskId }, { name, args }); },
    cardEdit: (taskId, edit, revision) => call('plans.cardEdit', { sessionId, taskId, ...madeOn(revision) }, edit),
    addTask: (task, revision) => call('plans.addTask', { sessionId, ...madeOn(revision) }, task),
    removeTask: (taskId, revision) => call('plans.deleteTask', { sessionId, taskId, ...madeOn(revision) }),
    reviewRunDiff: async () => (await call('plans.isolationDiff', { sessionId })).diff,
    discardRun: async () => { await call('plans.isolationDiscard', { sessionId }); },
    cleanupRun: async () => { await call('plans.isolationCleanup', { sessionId }); },
    resolveConflict: async (taskId) => { await call('plans.resolveConflict', { sessionId, taskId }); },
    removeAttachments: async () => (await call('sessions.removeAttachments', { id, workspace })).plan,
    stopPlanner: async () => {
      if (!started) return { texts: [] };
      try {
        const { returned, returnedAttachments } = await call('plans.stopPlanning', { sessionId }, { client });
        return { texts: returned ?? [], ...(returnedAttachments ? { attachments: returnedAttachments } : {}) };
      } catch (error) {
        // The goal never reached the daemon, so there is nothing to stop.
        if (error instanceof DaemonRefusal && error.code === 'session_not_found') return { texts: [] };
        throw error;
      }
    },
    taskLogAttempts: async (taskId) => (await call('sessions.taskLog', { id, workspace, taskId })).attempts,
    taskLog: async (taskId, attempt) => (await call('sessions.taskLogAttempt', { id, workspace, taskId, attempt: String(attempt) })).events,
  };
}

/** A route's answer as the Session's outcome: a refusal is one, with what the act it stopped came to. */
async function outcomeOf(answer: Promise<{ message?: string; payload?: CommandPayload }>): Promise<CommandOutcome> {
  try {
    const { message, payload } = await answer;
    return { ok: true, message: message ?? '', ...(payload ? { payload } : {}) };
  } catch (error) {
    if (!(error instanceof DaemonRefusal)) throw error;
    return { ok: false, outcome: 'refused', message: error.message, ...(error.payload ? { payload: error.payload } : {}) };
  }
}
