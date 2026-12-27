import { uiText } from '@ordewell/core/plan-utils';
import type { RunAction } from '@ordewell/ui';

export { runActions, type RunAction } from '@ordewell/ui';

export const RUN_ACTION_LABEL: Record<RunAction, string> = {
  run: uiText('Run', undefined, 'verb'),
  stop: uiText('Stop'),
  // The review comes first: the action opens the run's changes, whose Merge all asks the preflight (ADR-0062 G8).
  merge: uiText('Review & Merge all'),
};

const PRIORITY: readonly RunAction[] = ['run', 'stop', 'merge'];

/** The one the title bar shows: Run, then Stop, then Merge all. */
export function primaryAction(actions: ReadonlySet<RunAction>): RunAction | undefined {
  return PRIORITY.find((action) => actions.has(action));
}
