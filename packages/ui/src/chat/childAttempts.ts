import type { ChildPlanEntry, RunTask } from '@ordewell/core';

/** What is read of the delegated task that opened them; absent where the plan is not to hand. */
export type ChildOwner = Pick<RunTask, 'attemptUsage' | 'status'> | undefined;

/**
 * The child plans of one delegated task by name, in the order given. A fresh
 * retry leaves the earlier child beside the new one under the same title, so
 * with several each says which attempt it was and how that ended. A Continue
 * goes on in the same child, which is then named by its latest attempt.
 */
export function childNames(entries: readonly ChildPlanEntry[], owner: ChildOwner): string[] {
  if (entries.length < 2) return entries.map((entry) => `${entry.title} · ${entry.state}`);
  const attempts = owner?.attemptUsage ?? [];
  const latest = attempts.at(-1);
  return entries.map((entry, index) => {
    const ended = entry.state === 'ended';
    // An attempt names its session only as it ends, so a child still open is the latest one's.
    const own = attempts.filter((attempt) => attempt.sessionId === entry.sessionId).at(-1);
    const attempt = ended ? own : latest;
    const how = !ended ? entry.state : own?.outcome ?? (own && own === latest && owner?.status === 'completed' ? 'completed' : 'ended');
    return `${entry.title} · attempt ${attempt?.attempt ?? index + 1}, ${how}`;
  });
}
