import type { Escalation } from '@ordewell/core';
import type { DaemonHost } from '../../session/DaemonHost';

/** A wait opened where it is answered: one below the root in the plan that holds its task, whose id means nothing in the session's own. */
export function showEscalation(host: DaemonHost, { task, plan, kind }: Pick<Escalation, 'task' | 'plan' | 'kind'>): void {
  if (!task) return;
  if (plan) void host.handle({ type: 'openChild', childId: plan.sessionId, taskId: task.id });
  else showEscalatedTask(host, task.id, kind);
}

/**
 * Where a wait is answered: an answer or a question in the task's chat, where
 * its own card is; a verdict, a failure or a merge gate on the task's card in
 * the plan list.
 */
export function showEscalatedTask(host: DaemonHost, taskId: string, kind: Escalation['kind'] | undefined): void {
  switch (kind) {
    case 'approval':
    case 'checkpoint':
    case 'input':
      host.openTask(taskId, 'chat');
      return;
    default:
      host.revealTask(taskId);
  }
}
