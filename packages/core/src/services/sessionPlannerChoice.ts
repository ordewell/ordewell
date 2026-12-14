import type { SessionPlannerChoice } from '../models/Task';
import { isPlannerBackend } from './ProviderRegistry';

/**
 * A planner choice as a session file or a request holds it (ADR-0085), or
 * undefined for one that names no planner Ordewell knows: a hand-edited file
 * or an older client's body then opens with the default rather than failing.
 */
export function sessionPlannerChoiceOf(raw: unknown): SessionPlannerChoice | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { provider, model, effort } = raw as Record<string, unknown>;
  if (typeof provider !== 'string' || !isPlannerBackend(provider)) return undefined;
  return {
    provider,
    ...(typeof model === 'string' ? { model } : {}),
    ...(typeof effort === 'string' ? { effort } : {}),
  };
}

/** Whether two choices plan alike: a blank model or effort is the same as none. */
export function samePlannerChoice(a: SessionPlannerChoice, b: SessionPlannerChoice): boolean {
  return a.provider === b.provider && (a.model ?? '') === (b.model ?? '') && (a.effort ?? '') === (b.effort ?? '');
}
