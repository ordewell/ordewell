import { lastMatch } from '../../utils/wallTime';
import type { UsageLimitField } from './AgentAdapter';

/**
 * What one of a runner's messages means for the task it stopped. Only
 * `usage-limit` pauses it (ADR-0018 U1): the account's quota, which comes back
 * by itself. `throttle` passes in seconds and is retried, `funds` is a balance
 * no waiting refills, and `plan` is a model or feature the account's plan does
 * not include, which no wait changes either.
 */
export type LimitMeaning = 'usage-limit' | 'throttle' | 'funds' | 'plan';

export interface LimitMessage {
  means: LimitMeaning;
  /** The runner's own words, whole: the test of every declaration reads this one. */
  example: string;
  /** What tells the message from the runner's others, whatever numbers, names or times it carries. */
  says: RegExp;
  /** Where the words come from: the release, file, issue or page they were read in. Never a guess. */
  source: string;
}

/**
 * The messages a runner is known to stop with when a limit does it, declared
 * by its profile or connector, so one runner's words are never read into
 * another's. The first that matches decides, so the narrower goes first.
 */
export interface LimitMessages {
  messages: readonly LimitMessage[];
  /** Why no `usage-limit` message is declared, for a runner without one. */
  none?: string;
  /**
   * For a runner that sends its limit as the last line of a reply and then
   * ends the turn as completed: what the runner puts around the message on
   * that line. Such a line fails the turn; absent, a reply is never read.
   * `after` ends in `$`: an answer can open its last line with the same words.
   */
  inReply?: { before: RegExp; after: RegExp };
}

/** What a declaration needs of the profile or connector that carries it. */
export interface DeclaresLimits {
  limits: LimitMessages;
  usageLimitReset?(tail: string, now: Date): Date | null;
}

/**
 * A limit over this soon is a throttle: the turn's own retries
 * (`PROVIDER_RETRY_DELAYS_MS`) outlast it, and nobody needs to be told.
 */
const PASSES_WITHIN_MS = 2 * 60_000;

/** What `words` say of a limit, as the runner's own field would; undefined where they match nothing it declares. */
export function declaredLimit(runner: DeclaresLimits, words: string, now: Date): UsageLimitField | undefined {
  const message = runner.limits.messages.find((m) => m.says.test(words));
  switch (message?.means) {
    case undefined: return undefined;
    case 'throttle': return 'throttle';
    case 'funds': return 'funds';
    case 'plan': return false;
    case 'usage-limit': {
      const reset = resetOf(runner, words, now);
      return reset ? limitUntil(reset, now) : {};
    }
  }
}

/** A usage limit that ends at `reset`: a throttle where that is about to happen. */
export function limitUntil(reset: Date, now: Date): UsageLimitField {
  const wait = reset.getTime() - now.getTime();
  return wait >= 0 && wait <= PASSES_WITHIN_MS ? 'throttle' : { resetsAt: reset.toISOString() };
}

function resetOf(runner: DeclaresLimits, words: string, now: Date): Date | null {
  try {
    return runner.usageLimitReset?.(words, now) ?? null;
  } catch {
    // A time zone the runtime does not know: the time cannot be placed, so it is not guessed.
    return null;
  }
}

/**
 * The limit message a reply ends with, or null. The whole last line must be
 * the message, with what the runner puts around it: an answer that quotes or explains a
 * limit is an answer.
 */
export function limitInReply(limits: LimitMessages, reply: string): string | null {
  if (!limits.inReply) return null;
  const { before, after } = limits.inReply;
  const line = reply.trimEnd().split('\n').at(-1)?.trim() ?? '';
  const lead = before.exec(line);
  if (lead?.index !== 0) return null;
  const said = line.slice(lead[0].length);
  return limits.messages.some((m) => {
    const words = m.says.exec(said);
    return words?.index === 0 && after.test(said.slice(words[0].length));
  }) ? said : null;
}

const UNIT_MS: Readonly<Record<string, number>> = { d: 24 * 60 * 60_000, h: 60 * 60_000, m: 60_000, s: 1000, ms: 1 };
const DURATION_RE = /(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:ours?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?|ms)(?![a-z])/gi;

/** "3 hours 49 minutes", "14h31m7s", "7d", "under a minute"; undefined where no length is named. */
function durationMs(text: string): number | undefined {
  if (/\bunder a minute\b/i.test(text)) return UNIT_MS.m;
  const parts = [...text.matchAll(DURATION_RE)];
  if (parts.length === 0) return undefined;
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * (UNIT_MS[unit.toLowerCase()] ?? UNIT_MS[unit[0].toLowerCase()]), 0);
}

/** A reset reader for a runner that says how long is left: `re` is global, its first group the length. */
export function resetAfter(re: RegExp): (tail: string, now: Date) => Date | null {
  return (tail, now) => {
    const left = durationMs(lastMatch(re, tail)?.[1] ?? '');
    return left === undefined ? null : new Date(now.getTime() + left);
  };
}
