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

/** What the user said after the message a constraint came from, which alone can replace it. */
export function laterWords(constraint: DecisionRecordEntry, said: readonly UserWords[], redact: (text: string) => string): string[] {
  const { source } = constraint;
  if (!source) return unmarkedLater(constraint, said, redact);
  // Another message in the source's own place took it from one its turn dropped.
  return said.filter(({ at }) => at >= source.at).flatMap(({ text }) => without(source, text));
}

/**
 * A message's words, less each message of the source sent again in it: alone,
 * or joined with what else waited. Messages are joined by line breaks, whose
 * number may differ from one sending to the next, so whole lines are compared.
 */
function without({ messages }: ConstraintSource, text: string): string[] {
  const lines = text.split('\n').map(squeeze).filter(Boolean);
  const longestFirst = [...messages].sort((a, b) => b.chars - a.chars);
  const kept: string[][] = [[]];
  for (let i = 0; i < lines.length;) {
    const again = longestFirst.map((message) => endOf(message, lines, i)).find((end) => end !== undefined);
    if (again === undefined) kept.at(-1)!.push(lines[i++]);
    else {
      kept.push([]);
      i = again;
    }
  }
  return kept.filter((run) => run.length > 0).map((run) => run.join(' '));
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
