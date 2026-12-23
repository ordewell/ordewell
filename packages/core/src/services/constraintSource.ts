import type { ConstraintSource, DecisionRecordEntry } from '../models/Task';
import { fingerprint } from './planRevision';

/**
 * Which of the user's messages a constraint came from, and so which came
 * later (ADR-0067). The source is known as the constraint is recorded and
 * marked on its entry then: afterwards its message may be dropped by a failed
 * turn, sent again in another place, or joined with others, and no place or
 * wording in the transcript tells it any more.
 */

/** One of the user's messages. */
export interface UserWords {
  /** Where its turn starts in the transcript, as an entry recorded in that turn carries it. */
  at: number;
  text: string;
  /** When it was sent. */
  timestamp: string;
  /** The messages it joins, where it is several that waited and went as one. */
  messages?: readonly string[];
}

export const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The mark of the message a constraint came from: the last to hold its words, as it is recorded. */
export function sourceOf(constraint: string, said: readonly UserWords[]): ConstraintSource | undefined {
  const words = squeeze(constraint);
  const from = said.filter(({ text }) => squeeze(text).includes(words)).at(-1);
  if (!from) return undefined;
  const messages = (from.messages ?? [from.text]).map(squeeze).filter(Boolean);
  return { at: from.at, messages: messages.map((text) => ({ chars: text.length, hash: fingerprint(text) })) };
}

/** Whether the user said `quote` after the message a constraint came from: only such words can replace it. */
export function saidLater(quote: string, constraint: DecisionRecordEntry, said: readonly UserWords[], redact: (text: string) => string): boolean {
  const { source } = constraint;
  if (!source) return unmarkedLater(constraint, said, redact).some((words) => words.includes(quote));
  // Another message in the source's own place took it from one its turn dropped.
  return said.some(({ at, text }) => at >= source.at && holdsAnew(quote, text, source));
}

/**
 * Whether a message holds the quote other than wholly within the source sent
 * again in it: alone, or joined with what else waited. Messages are joined by
 * line breaks, whose number may differ from one sending to the next, so whole
 * lines are compared.
 */
function holdsAnew(quote: string, text: string, { messages }: ConstraintSource): boolean {
  const lines = text.split('\n').map(squeeze).filter(Boolean);
  const again = new Set<number>();
  for (const message of messages) {
    for (let from = 0; from < lines.length; from++) {
      const end = endOf(message, lines, from) ?? from;
      for (let line = from; line < end; line++) again.add(line);
    }
  }
  const words = lines.join(' ');
  // One character for each of `words`: '+' where a line says something new.
  const anew = lines.map((line, i) => (again.has(i) ? '-' : '+').repeat(line.length)).join('-');
  for (let start = words.indexOf(quote); start !== -1; start = words.indexOf(quote, start + 1)) {
    if (anew.slice(start, start + quote.length).includes('+')) return true;
  }
  return false;
}

/** The line after the message, where it starts at line `from`. */
function endOf({ chars, hash }: ConstraintSource['messages'][number], lines: readonly string[], from: number): number | undefined {
  let length = -1;
  let end = from;
  while (end < lines.length && length < chars) length += lines[end++].length + 1;
  return length === chars && fingerprint(lines.slice(from, end).join(' ')) === hash ? end : undefined;
}

/**
 * The rule for an entry saved before its source was marked. It came from the
 * last message that holds its words, as said or as redacted, by the turn that
 * recorded it. Where none does any more, a message is later by its place or by
 * its time: a turn that threw keeps what it recorded and drops its message, so
 * the next one lands in that place.
 */
function unmarkedLater(constraint: DecisionRecordEntry, said: readonly UserWords[], redact: (text: string) => string): string[] {
  const kept = squeeze(constraint.text);
  const source = said.filter(({ at, text }) => at <= constraint.at && (squeeze(text).includes(kept) || squeeze(redact(text)).includes(kept))).at(-1);
  return said
    .filter(({ at, timestamp }) => (source ? at > source.at : at > constraint.at || timestamp > constraint.timestamp))
    .map(({ text }) => squeeze(text));
}
