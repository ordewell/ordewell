import type { RunEvent, RunEventKind } from './WakePolicy';

/**
 * The waits that end by themselves, with nobody asked, by the kind of run
 * event that tells the supervisor of one. A wake-up for such a wait alone is
 * no sign the supervisor spins, so the wake-up rate guard does not count it:
 * a healthy run that waits long would otherwise trip it. A new kind of
 * bounded wait is one line here.
 */
const SELF_RESOLVING: { readonly [K in RunEventKind]?: (event: Pick<RunEvent, 'kind' | 'resumeAt'>) => boolean } = {
  // Resumed at the reset its runner announced, or at Act on the retry delay (TurnRetries); one with neither waits for a manual retry.
  usage_limit: (event) => typeof event.resumeAt === 'string',
  // A runner's request a person may answer, which RunnerApprovals denies by itself at its deadline.
  waiting_approval: () => true,
  // A gate's merge behind work in the checkout, which Ordewell makes itself once that work ends (ADR-0020).
  auto_merge_held: () => true,
  // A failed turn's task, tried again from its saved session on the retry delay at Act (TurnRetries).
  turn_retry: (event) => typeof event.resumeAt === 'string',
  // A plan below whose planner its own wake-up guard paused, which goes on by itself; its ceiling on all turns counts it all the same (ADR-0029).
  plan_paused: () => true,
};

/** Whether this event tells of a wait that ends by itself: see {@link SELF_RESOLVING}. */
export function isSelfResolvingWait(event: Pick<RunEvent, 'kind' | 'resumeAt'>): boolean {
  return SELF_RESOLVING[event.kind]?.(event) ?? false;
}
