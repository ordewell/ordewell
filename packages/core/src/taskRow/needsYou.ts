import type { SessionNeedsYou } from '../daemonContract';
import type { Escalation, EscalationKind } from '../services/escalations';

const FAILURES: ReadonlySet<EscalationKind> = new Set<EscalationKind>(['failed', 'out-of-rounds', 'blocked-run']);

/**
 * How much waits on the user, and whether a failure is among it: the one count
 * behind every "needs you", read off the list the Needs you guide explains
 * (ADR-0053). Null when nothing waits, or an older daemon sends no list.
 */
export function needsYou(waits: readonly Pick<Escalation, 'kind'>[] | undefined): SessionNeedsYou | null {
  if (!waits?.length) return null;
  return { count: waits.length, ...(waits.some(({ kind }) => FAILURES.has(kind)) ? { failed: true as const } : {}) };
}
