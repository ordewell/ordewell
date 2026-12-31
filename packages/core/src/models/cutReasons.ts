/*
 * What a restart that cut a task off leaves as its reason, apart from the
 * verdicts that carry it: Resume run tells such a task by it, in a browser too.
 */

/** The reason of an interrupted verdict, by which Resume run tells a task the restart cut from one that failed (ADR-0081). */
export const INTERRUPTED_REASON = 'It was interrupted when Ordewell stopped, and nothing is running it now.';

/** Whether a task's "failed" is a restart's doing: it was cut off, and every surface says so instead. */
export function isInterrupted(task: { status: string; verdict?: { reason?: string } | null }): boolean {
  return task.status === 'failed' && task.verdict?.reason === INTERRUPTED_REASON;
}

/** Why a passed ops attempt goes to its user: the check that it changed nothing tracked never ran. */
export const UNCHECKED_REASON = 'It passed, but Ordewell stopped before it checked what it changed in your checkout: look at the checkout, then mark it complete or retry it.';
