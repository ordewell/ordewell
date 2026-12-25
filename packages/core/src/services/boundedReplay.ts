import { isUserMessage, type ConversationMessage } from '../models/Task';
import { textHead } from '../utils/textCut';

/**
 * The most of a transcript a coding agent's new session is sent in its one
 * opening message. An agent's own compaction leaves no checkpoint in the
 * transcript (ADR-0002), so a session it kept within its window for days can
 * replay as many times that window. About 80,000 tokens at three characters
 * to one: under half of the smallest window a planner is run on today.
 */
export const REPLAY_LIMITS = {
  maxChars: 240_000,
  /** Of that, what the user's own words before the kept part may take. */
  userShare: 0.25,
  /** What one of those messages is cut to. */
  userMessageChars: 1_000,
};

const sizeOf = ({ content, skill }: ConversationMessage): number => content.length + (skill?.content.length ?? 0);

/**
 * A replay within the limit: all of it where it fits. Past it, the first
 * entry, which is the goal or the last summary, and the newest stay whole; of
 * what is between, the user's own messages stay, cut short, newest first while
 * they fit, and a line says how many entries were left out. A skill between
 * goes whole or not at all, for the caller to name.
 */
export function boundedReplay(entries: ConversationMessage[], { maxChars, userShare, userMessageChars }: typeof REPLAY_LIMITS = REPLAY_LIMITS): ConversationMessage[] {
  if (entries.reduce((n, entry) => n + sizeOf(entry), 0) <= maxChars) return entries;
  const wordsMax = Math.floor(maxChars * userShare);
  const [first, ...rest] = entries;
  const opening = cut(first, wordsMax);
  let room = maxChars - wordsMax - sizeOf(opening);
  let from = rest.length;
  while (from > 0 && sizeOf(rest[from - 1]) <= room) room -= sizeOf(rest[--from]);
  // The newest alone may be past the limit: its start is kept rather than nothing.
  const newest = from === rest.length && rest.length > 0 && !rest[from - 1].skill ? [cut(rest[--from], room)] : [];
  let words = wordsMax;
  const between: ConversationMessage[] = [];
  for (const entry of rest.slice(0, from).reverse()) {
    if (!isUserMessage(entry)) continue;
    const said = cut(entry, userMessageChars);
    if (said.content.length > words) break;
    words -= said.content.length;
    between.unshift(said);
  }
  const left = from - between.length;
  const note = `[Ordewell left ${left} earlier message${left === 1 ? '' : 's'} out here to keep this replay within the context, and cut long ones short. ${between.length > 0 ? 'The user\'s own words from that part follow. ' : ''}The current plan and the decision record are given whole; ask the user about anything else that is missing.]`;
  return [opening, { role: 'assistant', content: note, timestamp: first.timestamp }, ...between, ...newest, ...rest.slice(from + newest.length)];
}

function cut(entry: ConversationMessage, max: number): ConversationMessage {
  return entry.content.length > max ? { ...entry, content: `${textHead(entry.content, Math.max(0, max - 1))}…` } : entry;
}
