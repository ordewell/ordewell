import type { RunAction } from '@ordewell/ui';

export { runActions, type RunAction } from '@ordewell/ui';

export const RUN_ACTION_LABEL: Record<RunAction, string> = {
  run: 'Run',
  stop: 'Stop',
  merge: 'Merge all',
};

const PRIORITY: readonly RunAction[] = ['run', 'stop', 'merge'];

/** The one the title bar shows: Run, then Stop, then Merge all. */
export function primaryAction(actions: ReadonlySet<RunAction>): RunAction | undefined {
  return PRIORITY.find((action) => actions.has(action));
}
