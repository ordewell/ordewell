import type { SessionNeedsYou } from '../daemonContract';
import { isInterruptedWait } from '../models/cutReasons';
import type { Escalation, EscalationKind } from '../services/escalations';

const FAILURES: ReadonlySet<EscalationKind> = new Set<EscalationKind>(['failed', 'out-of-rounds', 'blocked-run']);

/** What waits on a person now: a failure the planner is on is listed too, and asks for nothing (ADR-0053). */
export function onPerson<T extends Pick<Escalation, 'withPlanner'>>(waits: readonly T[] | undefined): T[] {
  return (waits ?? []).filter((wait) => !wait.withPlanner);
}

/**
 * A wait as a surface says it at rest: `line` always, and `more` behind its
 * Details. What a runner asks to do and what a task asks are read whole before
 * they are answered, so theirs is the reason itself; any other wait is its
 * guide's one line, and `more` what that line leaves out of the reason. A
 * question, or the step of a person's own task, stands for all of it, and
 * `more` is then its whole text. An older daemon's guide does not stand for it, or is not there, and the reason is all.
 */
export function waitWords({ kind, options, reason, guide, question }: Pick<Escalation, 'kind' | 'options' | 'reason' | 'guide' | 'question'>): { line: string; more?: string } {
  if (question) return { line: question.ask, ...(question.whole ? { more: question.whole } : {}) };
  const asks = kind === 'approval' || kind === 'checkpoint' || options.some(({ id }) => id === 'reply');
  if (!guide?.brief || asks) return { line: reason };
  const more = reason.slice(shared(guide.why, reason)).trim();
  return { line: guide.why, ...(more ? { more } : {}) };
}

/** How much of `reason` is whole sentences `line` opens with too: the details do not say them again. */
function shared(line: string, reason: string): number {
  let same = 0;
  while (same < reason.length && line[same] === reason[same]) same++;
  if (same === reason.length) return same;
  return /^[\s\S]*[.!?](?=\s)/.exec(reason.slice(0, same + 1))?.[0].length ?? 0;
}

/**
 * How much waits on the user, and whether a failure is among it: the one count
 * behind every "needs you", read off the list the Needs you guide explains
 * (ADR-0053). Null when nothing waits, or an older daemon sends no list.
 */
export function needsYou(waits: readonly (Pick<Escalation, 'kind' | 'withPlanner'> & Partial<Pick<Escalation, 'reason'>>)[] | undefined): SessionNeedsYou | null {
  const theirs = onPerson(waits);
  if (theirs.length === 0) return null;
  return { count: theirs.length, ...(theirs.some((wait) => FAILURES.has(wait.kind) && !isInterruptedWait(wait)) ? { failed: true as const } : {}) };
}
