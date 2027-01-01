/*
 * What a restart that cut a task off leaves as its reason, apart from the
 * verdicts that carry it: Resume run tells such a task by it, in a browser too.
 */

/** The reason of an interrupted verdict, by which Resume run tells a task the restart cut from one that failed (ADR-0081). */
export const INTERRUPTED_REASON = 'It was interrupted when Ordewell stopped, and nothing is running it now.';

/** Why a passed ops attempt goes to its user: the check that it changed nothing tracked never ran. */
export const UNCHECKED_REASON = 'It passed, but Ordewell stopped before it checked what it changed in your checkout: look at the checkout, then mark it complete or retry it.';

/**
 * Whether a task's "failed" is a restart's doing: it was cut off, or passed
 * with the check of the checkout it worked in never run. Every surface says
 * so instead, and Resume run takes it up.
 */
export function isInterrupted(task: { readonly status: string; readonly verdict?: { readonly reason?: string } | null }): boolean {
  return task.status === 'failed' && cutByRestart(task.verdict?.reason);
}

/**
 * The same of an escalation, which carries the verdict's reason and no
 * verdict: a failure's reason may go on to say what it waits on.
 */
export function isInterruptedWait(wait: { readonly kind: string; readonly reason?: string }): boolean {
  return wait.kind === 'failed' && cutByRestart(wait.reason);
}

function cutByRestart(reason: string | undefined): boolean {
  return !!reason && (reason.startsWith(INTERRUPTED_REASON) || reason.startsWith(UNCHECKED_REASON));
}

/** A task's stored status as text says it: the one place a restart's "failed" is renamed (ADR-0081). */
export function statusName<S extends string>(task: { readonly status: S; readonly verdict?: { readonly reason?: string } | null }): S | 'interrupted' {
  return isInterrupted(task) ? 'interrupted' : task.status;
}
