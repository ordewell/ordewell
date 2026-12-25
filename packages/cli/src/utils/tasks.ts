import { goneTaskText, rejoinPlanTree, resolveUserTaskRef, type TaskNumbers } from '@ordewell/core';

/** The plan tree, whatever shape the plan arrived in: a saved one keeps finished tasks in a flat execution log. */
export function allTasksOf(plan: Record<string, unknown>): Array<import("@ordewell/core").Task> {
  // A plan sent whole stands in its own order, which its numbers do not say.
  if (!plan?.pendingTasks && plan?.taskNumbers && Array.isArray(plan.tasks)) return plan.tasks as Array<import("@ordewell/core").Task>;
  const tasks = (plan?.pendingTasks || plan?.tasks || []) as Array<import("@ordewell/core").Task>;
  const executionLog = (plan?.executionLog || []) as Array<import("@ordewell/core").Task>;
  return rejoinPlanTree(tasks, executionLog);
}

/** Resolve a user-supplied identifier — a task reference or a unique ID prefix (see `resolveUserTaskRef`). */
export function resolveTaskId(plan: Record<string, unknown>, identifier: string): string | undefined {
  return resolveUserTaskRef(allTasksOf(plan), identifier, numbersOf(plan))?.id;
}

/** The numbers a plan gave, whatever shape it arrived in; an older daemon sends none. */
export function numbersOf(plan: unknown): TaskNumbers | undefined {
  return (plan as { taskNumbers?: TaskNumbers } | null | undefined)?.taskNumbers;
}

/** What became of the task `ref` named, where it left the plan. */
export function goneText(plan: unknown, ref: string): string | undefined {
  return goneTaskText(numbersOf(plan), allTasksOf(plan as Record<string, unknown>), ref);
}
