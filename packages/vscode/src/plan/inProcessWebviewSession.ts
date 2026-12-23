import type { Session } from '@ordewell/core';
import type { WebviewSession } from '@ordewell/ui/host';

/** {@link WebviewSession} over the Session this window runs itself (ADR-0063 H1): each call is the Session's own, as the user. */
export function inProcessWebviewSession(session: Pick<Session, 'awaitsCheckpoint' | 'execute' | 'answerEscalation'>): WebviewSession {
  return {
    awaitsCheckpoint: (taskId) => session.awaitsCheckpoint(taskId),
    execute: (command) => session.execute(command, { kind: 'user' }),
    answerEscalation: (id, option, note, confirmed) => session.answerEscalation(id, option, note, confirmed),
  };
}
