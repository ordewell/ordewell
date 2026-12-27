import { uiText } from '@ordewell/core/plan-utils';
import type { TaskRowView } from '@ordewell/core';
import { taskScreenActions, type TaskScreenAction } from '@ordewell/ui';
import { signInMessage, type SignInView } from '../../signIn';

/** One thing the task tab's header can ask, as the message the session host answers. */
export type TaskTabAction = TaskScreenAction;

/**
 * What the task tab's header offers (docs/desktop/design.md, W6), most
 * pressing first: the first is the header's button and the rest go under ⋯.
 * The same rules as the plan panel's card: core's row actions, Run only while
 * nothing executes, and Remove only then too.
 */
export function taskTabActions(
  task: { id: string; type: string; status: string },
  row: Pick<TaskRowView, 'actions' | 'revertible' | 'status'>,
  executing: boolean,
  /** The task's runner when its own status command says it is signed out (ADR-0052). */
  signIn?: SignInView,
): TaskTabAction[] {
  const actions: TaskTabAction[] = [];
  // A failed task's way back can be its agent's sign-in, before a same-failure retry.
  if (task.status === 'failed' && signIn) {
    actions.push({ label: signIn.action === 'key' ? uiText('Set API key…') : uiText('Log in'), message: signInMessage(signIn) });
  }
  actions.push(...taskScreenActions(task, row, executing));
  if (!executing) actions.push({ label: uiText('Remove…'), message: { type: 'removeTask', taskId: task.id } });
  return actions;
}
