import type { AnswerEscalationRequest, CommandOutcome, CommandPayload } from '@ordewell/core';
import { DaemonRefusal } from '@ordewell/core/plan-utils';
import type { DaemonCall } from './daemonTransport';
import type { WebviewSession } from './WebviewHandler';

/** {@link WebviewSession} over a daemon's routes, for the one session `id` names. */
export function daemonWebviewSession(call: DaemonCall, { id, workspace }: { id: string; workspace: string }): WebviewSession {
  const sessionId = id;
  const madeOn = (revision: string | undefined): Record<string, string> => (revision === undefined ? {} : { revision });
  return {
    id,
    // A frame may trail the daemon's session, so its route judges the answer.
    awaitsCheckpoint: () => undefined,
    execute: (command) => {
      // Its own routes, which say what a checkpoint nobody waits at is refused with.
      if (command.command === 'answer_checkpoint') {
        const { task: taskId, answer, reason, raiseTokens } = command;
        return outcomeOf(call(
          answer === 'approve' ? 'plans.checkpointApprove' : 'plans.checkpointReject',
          { sessionId, taskId },
          { ...(reason ? { reason } : {}), ...(raiseTokens !== undefined ? { raiseTokens } : {}) },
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
