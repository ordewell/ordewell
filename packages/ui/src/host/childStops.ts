import type { ChildPlanEntry } from '@ordewell/core';
import { stopPlanConfirmation, type ConfirmationRequest } from './confirmations';

export interface StopAsk {
  /** Every plan below the root as the tree has them now, parents before their children. */
  plans(): Promise<readonly ChildPlanEntry[]>;
  ask<C extends string>(request: ConfirmationRequest<C>): Promise<C | null | undefined>;
}

/** The plan still open that carries out `taskId` of the child plan `holder`, or of the root with none given. */
export function livePlanOf(plans: readonly ChildPlanEntry[], holder: string | undefined, taskId: string): ChildPlanEntry | undefined {
  return plans.find((plan) => plan.taskId === taskId && plan.state !== 'ended' && (holder === undefined ? plan.depth <= 1 : plan.parent === holder));
}

/** How many plans still open hang below `plan`, at any depth. */
export function livePlansUnder(plan: ChildPlanEntry, plans: readonly ChildPlanEntry[]): number {
  const under = new Set([plan.sessionId]);
  let live = 0;
  for (const one of plans) {
    if (!under.has(one.parent) || under.has(one.sessionId)) continue;
    under.add(one.sessionId);
    if (one.state !== 'ended') live += 1;
  }
  return live;
}

/**
 * A person's yes to ending `plan`, which carries out `taskId` of `holder`. The
 * yes is for that plan alone: one that ended while it was asked leaves its
 * task to a later attempt, which nobody was asked about, so that is refused.
 */
export async function agreedToEnd(port: StopAsk, plan: ChildPlanEntry, plans: readonly ChildPlanEntry[], holder: string | undefined, taskId: string): Promise<boolean> {
  if (await port.ask(stopPlanConfirmation(plan.title, livePlansUnder(plan, plans))) !== 'stop') return false;
  const now = livePlanOf(await port.plans(), holder, taskId);
  if (!now) throw new Error(`"${plan.title}" ended while you were asked, so there was nothing left to stop.`);
  // A Continue goes on in the same session under a new place in the tree.
  if (now.sessionId !== plan.sessionId || now.node !== plan.node) throw new Error(`"${plan.title}" was started again while you were asked. The new attempt goes on: stop it if you mean that one.`);
  return true;
}
