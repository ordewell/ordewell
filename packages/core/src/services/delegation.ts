import type { ExecutionActor, SupervisorLevel } from '../models/Execution';
import { allowsCommand, type Mandate } from './Mandate';

/**
 * Whether the run's supervisor acts for the user: its level is Act, the one
 * dial the user turns to delegate. Below it the supervisor reads and suggests.
 * Takes the level alone, which every part of a run that asks it has.
 */
export function actsForUser(level: SupervisorLevel): level is 'act' {
  return level === 'act';
}

/**
 * The same question read off a mandate: Act is the level whose grants include
 * `control`. At the root the two answer alike, which delegation.test.ts holds.
 * Below the root a mandate ignores the level it is read at, so this is the one
 * to use where a mandate is what answers for the actor.
 */
export function mandateActsForUser(mandate: Mandate): boolean {
  return allowsCommand(mandate, 'run_plan');
}

/**
 * With autorun on and Full, nobody is asked: a planner turn, or a supervisor
 * that acts for the user, may start anything, on a first plan as on an
 * approved one (ADR-0030). `approve` is autorun's grant and `autonomy` is Full,
 * both read from `mandate`, which is the one that answers for `actor` now. A
 * subplanner has nobody to ask, so `approve` alone says it: its `autonomy`
 * says what its runners may do, not whether a person is asked (ADR-0056 M7).
 */
export function startsUnattended(actor: ExecutionActor, mandate: Mandate): boolean {
  if (actor.kind === 'subplanner') return mandate.grants.has('approve');
  const acts = actor.kind === 'planner-turn' || (actor.kind === 'supervisor' && mandateActsForUser(mandate));
  return acts && mandate.grants.has('approve') && mandate.autonomy === 'full';
}

/**
 * Guarded means "ask the user first": a planner start in the user's own turn
 * asks, so tasks they have not approved go into the question rather than
 * refusing it. The supervisor's starts stay within what the user approved
 * (ADR-0029). `startConsent` is what the seam answers that actor for a start, read only for a planner turn.
 */
export function asksToApprove(actor: ExecutionActor, startConsent: () => { kind: 'allow' | 'ask' | 'refuse' }): boolean {
  return actor.kind === 'planner-turn' && startConsent().kind === 'ask';
}
