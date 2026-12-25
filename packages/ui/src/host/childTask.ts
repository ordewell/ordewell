import type { ChildPlanEntry } from '@ordewell/core';
import { CHILD_PLAN_ENDED } from '@ordewell/core/plan-utils';

/** Why the runner of a child plan's task takes no message now, so its log says so before anyone types one. */
export function childTaskSilence(child: Pick<ChildPlanEntry, 'state' | 'refused'>, task: { status: string; awaitingReason?: string } | undefined): string | undefined {
  if (child.state === 'ended') return CHILD_PLAN_ENDED;
  if (child.refused) return child.refused;
  if (task?.status === 'awaiting_user' && task.awaitingReason === 'checkpoint') return 'This task is waiting at a checkpoint: answer it in the chat, on this subplanner.';
  return task?.status === 'in_progress' || task?.status === 'awaiting_user' ? undefined : 'This task is not running, so it takes no message.';
}

/** Said in place of a Stop on a task that waits for its own resume, which only the root's user can cancel. */
export const RESUMES_ITSELF = 'It resumes by itself. Stopping this plan ends it.';

/** A task of a plan below the root as the tree names it: `1/2:#3 Write it` from the plan's node and its own `#3 Write it`. */
export function taskRefBelow(node: string, ref: string): string {
  return `${node.split('/').slice(1).join('/')}:${ref}`;
}
