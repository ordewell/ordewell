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

interface ReplayEntry {
  user: boolean;
  text: string;
}

/**
 * The entries of a replay, all of them within the limit. Past it, the first,
 * which is the goal or the last summary, and the newest stay whole; of what
 * is between, the user's own messages stay, cut short, newest first while
 * they fit, and a line says how many entries were left out.
 */
export function boundedReplay(entries: readonly ReplayEntry[], { maxChars, userShare, userMessageChars }: typeof REPLAY_LIMITS = REPLAY_LIMITS): string[] {
  const total = entries.reduce((n, { text }) => n + text.length, 0);
  if (total <= maxChars) return entries.map(({ text }) => text);
  const wordsMax = Math.floor(maxChars * userShare);
  const [first, ...rest] = entries;
  const opening = cut(first.text, wordsMax);
  let room = maxChars - wordsMax - opening.length;
  let from = rest.length;
  while (from > 0 && rest[from - 1].text.length <= room) room -= rest[--from].text.length;
  // The newest alone may be past the limit: its start is kept rather than nothing.
  const newest = from === rest.length && rest.length > 0 ? [cut(rest[--from].text, room)] : [];
  let words = wordsMax;
  const between: string[] = [];
  for (const { user, text } of rest.slice(0, from).reverse()) {
    const said = cut(text, userMessageChars);
    if (!user || said.length > words) continue;
    words -= said.length;
    between.unshift(said);
  }
  const left = from - between.length;
  return [
    opening,
    `[Ordewell left ${left} earlier message${left === 1 ? '' : 's'} out here to keep this replay within your context, and cut long ones short. ${between.length > 0 ? 'The user\'s own words from that part follow. ' : ''}The current plan and the decision record are given whole; ask the user about anything else you miss.]`,
    ...between,
    ...newest,
    ...rest.slice(from + newest.length).map(({ text }) => text),
  ];
}

function cut(text: string, max: number): string {
  return text.length > max ? `${textHead(text, Math.max(0, max - 1))}…` : text;
}
