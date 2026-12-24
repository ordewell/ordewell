import type { HostState } from './hostState';

/**
 * The session's run actions, each the chat's own message for it. A draft is
 * started with Run too: running a plan is what approves it (ADR-0035), and an
 * Approve beside Run read as two gates.
 */
export type RunAction = 'run' | 'stop' | 'merge';

const SETTLED: ReadonlySet<string> = new Set(['completed', 'skipped']);

interface StatusTree { status: string; subtasks?: readonly StatusTree[] }

function unfinished(tasks: readonly StatusTree[]): boolean {
  return tasks.some((task) => !SETTLED.has(task.status) || unfinished(task.subtasks ?? []));
}

/**
 * Which run actions the session offers now. The plan dock's own rules
 * (PlanCardGroup): Stop is owed to anything that could still move a task on,
 * even with nothing executing, and a start is offered only when nothing could.
 */
export function runActions(state: HostState): ReadonlySet<RunAction> {
  const actions = new Set<RunAction>();
  const plan = state.plan;
  if (!plan || plan.tasks.length === 0) return actions;
  const advancing = state.isExecuting || state.activity.advancesOnItsOwn || state.run.activity?.advancesOnItsOwn === true;
  const idle = !advancing && !state.starting;
  const drafted = plan.status === 'draft' || plan.status === 'rejected';
  if (idle && (drafted || unfinished(state.run.tasks.length > 0 ? state.run.tasks : plan.tasks))) actions.add('run');
  if (advancing) actions.add('stop');
  if (state.run.handoff || (state.run.runMerge && state.run.runMerge.landed.length > 0)) actions.add('merge');
  return actions;
}
