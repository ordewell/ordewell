import type { LimitMessages } from './limitMessages';
import { hour24, lastMatch, month, placeWallTime, type WallTime } from '../../utils/wallTime';

const CLAUDE_RESET_RE = /You['’]ve hit your [^\n]*?· (?:your [^·\n]*? )?resets (?:([A-Z][a-z]{2}) (\d{1,2}), (?:(\d{4}), )?)?(\d{1,2})(?::(\d{2}))?([ap]m) \(([A-Za-z0-9_+\-/]+)\)/g;

/**
 * When Claude Code's usage limit resets: "You've hit your session limit ·
 * resets 8:10pm (Europe/Rome)", or "· resets Oct 14, 8:10pm (Europe/Rome)"
 * beyond a day, with the year only when it differs; the time zone is always
 * named. Throws on a zone name the runtime does not know.
 */
export function claudeUsageLimitReset(text: string, now: Date): Date | null {
  const m = lastMatch(CLAUDE_RESET_RE, text);
  if (!m) return null;
  const [, mon, day, year, hour, minute, meridiem, zone] = m;
  const wall: WallTime = { hour: hour24(hour, meridiem), minute: Number(minute ?? 0) };
  if (mon) {
    const at = month(mon);
    if (at === undefined) return null;
    Object.assign(wall, { month: at, day: Number(day), ...(year ? { year: Number(year) } : {}) });
  }
  return placeWallTime(wall, zone, now);
}

/** Claude Code composes the limit's name into "You've hit your … limit", so every name is taken. */
export const CLAUDE_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'plan',
      example: "you don't have access to the model with the specified model id",
      says: /you don['’]t have access to the model with the specified model id/i,
      source: 'the claude binary, 2.1.358',
    },
    {
      means: 'funds',
      example: "You're out of usage credits. Run /usage-credits to keep using",
      says: /\bYou['’]re out of (?:extra usage|usage credits)\b/,
      source: 'the claude binary, 2.1.358',
    },
    {
      means: 'usage-limit',
      example: "You've hit your session limit · resets 8:10pm (Europe/Rome)",
      says: /\bYou['’]ve hit your (?:[\w'’-]+ ){0,3}?limit\b/,
      source: 'the claude binary, 2.1.358, and the stops recorded for #84',
    },
  ],
};
