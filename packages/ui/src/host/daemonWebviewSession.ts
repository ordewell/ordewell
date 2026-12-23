import type { AnswerEscalationRequest, CommandOutcome, ExecuteCommandResponse, OkResponse } from '@ordewell/core';
import { DaemonRefusal } from '@ordewell/core/plan-utils';
import type { DaemonCall } from './daemonTransport';
import type { WebviewSession } from './WebviewHandler';

/** {@link WebviewSession} over a daemon's routes, for the session `sessionId` names at each call. */
export function daemonWebviewSession(call: DaemonCall, sessionId: () => string): WebviewSession {
  return {
    // A frame may trail the daemon's session, so its route judges the answer.
    awaitsCheckpoint: () => undefined,
    execute: ({ task, answer, reason, raiseTokens }) => outcomeOf(call(
      answer === 'approve' ? 'plans.checkpointApprove' : 'plans.checkpointReject',
      { sessionId: sessionId(), taskId: task },
      { ...(reason ? { reason } : {}), ...(raiseTokens !== undefined ? { raiseTokens } : {}) },
    )),
    answerEscalation: (id, option, note, confirmed) => {
      const answer: AnswerEscalationRequest = { id, option, ...(note !== undefined ? { note } : {}), ...(confirmed ? { confirmed: true } : {}) };
      return outcomeOf(call('plans.answerEscalation', { sessionId: sessionId() }, answer));
    },
  };
}

/** A route's answer as the Session's outcome: a refusal is one, with what the act it stopped came to. */
async function outcomeOf(answer: Promise<OkResponse | ExecuteCommandResponse>): Promise<CommandOutcome> {
  try {
    const { message, ...rest } = await answer;
    return { ok: true, message: message ?? '', ...('payload' in rest && rest.payload ? { payload: rest.payload } : {}) };
  } catch (error) {
    if (!(error instanceof DaemonRefusal)) throw error;
    return { ok: false, outcome: 'refused', message: error.message, ...(error.payload ? { payload: error.payload } : {}) };
  }
}
