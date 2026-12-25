import type { SupervisorLevel } from '@ordewell/core';

/*
 * The words of the run settings, which the Settings tab, the chat's Run block
 * and the phone each draw in their own controls.
 */

export const AUTONOMY = [
  { label: 'Full', value: true, hint: 'Agents run in their autonomous mode, with no permission prompts.' },
  { label: 'Guarded', value: false, hint: 'Agents run in their safe mode and ask before risky actions.' },
] as const;

export const SUPERVISOR_LEVELS: readonly SupervisorLevel[] = ['off', 'watch', 'act'];

export const SUPERVISOR_HINT: Record<SupervisorLevel, string> = {
  off: 'The planner does nothing while a run is going.',
  watch: 'The planner reads the run and leaves you notes; it changes nothing.',
  act: 'The planner runs, stops and retries tasks and edits the plan for you.',
};

export const MERGE_AT_GATES_LABEL = 'Merge at gates automatically';
export const MERGE_AT_GATES_HINT = 'Merge at merge gates and at the end of a run without asking.';
export const AUTORUN_HINT = 'A plan the planner submits starts at once.';
export const PLANNER_HINT = 'Who turns a goal into a plan. An agent plans with its own models.';
export const RUNNERS_HINT = "Which runners this session's tasks may run on: the coding agents, and the built-in runner on each provider whose API key is set.";

export const SUBPLANNERS_HINT = "A plan's task may be handed to a subplanner, which plans and runs a child plan of its own.";

export const depthHint = (n: number, hard: number): string => `Child plans may open up to ${n} level${n === 1 ? '' : 's'} below your plan, at most ${hard}.`;
export const delegatedTasksHint = (n: number, hard: number): string => `Any one plan may hand up to ${n} task${n === 1 ? '' : 's'} to subplanners, at most ${hard}.`;
export const childTasksHint = (n: number, hard: number): string => `A child plan may hold up to ${n} task${n === 1 ? '' : 's'}, at most ${hard}. Your own plan has no such limit.`;

export const retriesHint = (n: number): string => (n === 0 ? 'Never retry a task.' : `Retry one task up to ${n} time${n === 1 ? '' : 's'}.`);
