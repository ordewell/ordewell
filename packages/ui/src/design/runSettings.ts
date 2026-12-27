import { uiText } from '@ordewell/core/plan-utils';
import type { SupervisorLevel } from '@ordewell/core';

/*
 * The words of the run settings, which the Settings tab, the chat's Run block
 * and the phone each draw in their own controls.
 */

export const AUTONOMY = [
  { label: 'Full', value: true, hint: uiText('Agents run with no permission prompts.') },
  { label: 'Guarded', value: false, hint: uiText('Agents ask before risky actions.') },
] as const;

export const SUPERVISOR_LEVELS: readonly SupervisorLevel[] = ['off', 'watch', 'act'];

export const SUPERVISOR_HINT: Record<SupervisorLevel, string> = {
  off: uiText('The planner does nothing while a run is going.'),
  watch: uiText('The planner leaves you notes and changes nothing.'),
  act: uiText('The planner runs, stops and retries tasks and edits the plan for you.'),
};

export const MERGE_AT_GATES_LABEL = uiText('Merge at gates automatically');
export const MERGE_AT_GATES_HINT = uiText('Merge at merge gates and at the end of a run without asking.');
export const AUTORUN_HINT = uiText('A plan the planner submits starts at once.');
export const PLANNER_HINT = uiText('Writes the plan. Most coding agents use their own subscription; some need an API key.');
export const RUNNERS_HINT = uiText('The planner assigns tasks only to the ones switched on.');

export const SUBPLANNERS_HINT = uiText('A plan\'s task may be handed to a subplanner, which plans and runs a child plan of its own.');

export const depthHint = (n: number, hard: number): string => `Child plans may open up to ${n} level${n === 1 ? '' : 's'} below your plan, at most ${hard}.`;

export const retriesHint = (n: number): string => (n === 0 ? uiText("Never retry a task.") : uiText("Limit per task."));
