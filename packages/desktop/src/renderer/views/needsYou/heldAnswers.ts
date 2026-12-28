import { AnswerNotes, AnswersInFlight } from '@ordewell/ui';
import type { DaemonHost } from '../../session/DaemonHost';

export interface HeldAnswers {
  flight: AnswersInFlight;
  notes: AnswerNotes;
}

const held = new WeakMap<DaemonHost, Map<string, HeldAnswers>>();

/**
 * What is being answered in one session, shared by the sidebar's list and the
 * title bar's popover. Held by the host, not the list: the popover is unmounted
 * by a click outside it, and a refusal may come after that.
 */
export function heldAnswers(host: DaemonHost, sessionId: string): HeldAnswers {
  let sessions = held.get(host);
  if (!sessions) {
    const made = new Map<string, HeldAnswers>();
    host.port('needs-you').subscribe((msg) => { for (const { flight } of made.values()) flight.receive(msg); });
    held.set(host, made);
    sessions = made;
  }
  let own = sessions.get(sessionId);
  if (!own) {
    const notes = new AnswerNotes();
    // A later question of the same attempt has the same id, and must not open on the last one's note.
    own = { notes, flight: new AnswersInFlight(notes.forget) };
    sessions.set(sessionId, own);
  }
  return own;
}
