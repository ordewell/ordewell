import { AnswerNotes, AnswersInFlight, type SharedTold } from '@ordewell/ui';
import type { DaemonHost } from '../../session/DaemonHost';

export interface HeldAnswers {
  flight: AnswersInFlight;
  notes: AnswerNotes;
  /** One for all sessions: a list stays drawn as it goes from one to another. */
  told: SharedTold;
}

const held = new WeakMap<DaemonHost, { sessions: Map<string, HeldAnswers>; told: SharedTold }>();

/**
 * What is being answered in one session, shared by the sidebar's list and the
 * title bar's popover. Held by the host, not the list: the popover is unmounted
 * by a click outside it, and a refusal may come after that.
 */
export function heldAnswers(host: DaemonHost, sessionId: string): HeldAnswers {
  let ofHost = held.get(host);
  if (!ofHost) {
    const made = new Map<string, HeldAnswers>();
    host.port('needs-you').subscribe((msg) => { for (const { flight } of made.values()) flight.receive(msg); });
    ofHost = { sessions: made, told: { by: new Map(), lists: [] } };
    held.set(host, ofHost);
  }
  const { sessions, told } = ofHost;
  let own = sessions.get(sessionId);
  if (!own) {
    const notes = new AnswerNotes();
    // A later question of the same attempt has the same id, and must not open on the last one's note.
    own = { notes, told, flight: new AnswersInFlight(notes.forget) };
    sessions.set(sessionId, own);
  }
  return own;
}
