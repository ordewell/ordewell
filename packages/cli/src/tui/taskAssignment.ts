import type { Task, TaskType } from '@ordewell/core';
import { assignedRunnerOf, clampThinkingEffort, noExecutorRefusal } from '@ordewell/core/plan-utils';
import type { ModeView, ModelView, TaskView } from './state';

/**
 * Whether a runner can spawn a model: discovery tagged it for that runner, or
 * it didn't scope the model to one at all.
 *
 * `state.models` is the union of every runner's catalog, so this is the rule
 * that keeps one runner's ids out of another's lists — a Codex model offered
 * for a Claude Code task, or allowlisted for it, is not a degraded choice but
 * an unspawnable one. Keyed on the runner id rather than on a task so the
 * allowlist pickers (which have a runner and no task) share it.
 */
export function runnerServes(runner: string | undefined, model: Pick<ModelView, 'runners'>): boolean {
  return !runner || !model.runners || model.runners.length === 0 || model.runners.includes(runner);
}

export function modelsForRunner(models: ModelView[], runner: string | undefined): ModelView[] {
  return models.filter((model) => runnerServes(runner, model)).map((model) => listedBy(model, runner));
}

/** `model` as `runner` lists it: with that runner's own efforts, where two runners list one id. */
export function listedBy(model: ModelView, runner: string | undefined): ModelView {
  const own = runner ? model.variantsByRunner?.[runner] : undefined;
  return own ? { ...model, variants: own } : model;
}

/** A model is assignable to a task only if the task's runner serves it. */
export function runnerAccepts(task: TaskView, model: Pick<ModelView, 'runners'>): boolean {
  return runnerServes(assignedRunnerOf(task), model);
}

export function modelsForTask(models: ModelView[], task: TaskView): ModelView[] {
  return modelsForRunner(models, assignedRunnerOf(task));
}

export function effortsForTask(models: ModelView[], task: TaskView): { id: string; label: string }[] {
  const found = models.find((candidate) => candidate.id === task.assignedModel?.modelId);
  const model = found && listedBy(found, assignedRunnerOf(task));
  if (model?.variants?.length) return model.variants;
  return (task.assignedModel?.availableVariants ?? []).map((id) => ({
    id,
    label: id.charAt(0).toUpperCase() + id.slice(1),
  }));
}

/**
 * The assignment a picked model makes, carrying the current effort by core's
 * one rule: kept where the new model offers it, else its nearest level, none
 * where it has none — so switching models never leaves a stale effort assigned.
 */
export function assignedModelFor(model: ModelView, currentEffort: string | undefined): NonNullable<TaskView['assignedModel']> {
  const variants = model.variants ?? [];
  const thinkingEffort = clampThinkingEffort(currentEffort, variants);
  return {
    modelId: model.id,
    modelLabel: model.label,
    thinkingEffort,
    availableVariants: variants.map((variant) => variant.id),
  };
}

/** The modes a task may run in — its runner's, since a mode id means nothing outside the runner that declares it. */
export function modesForTask(modesByRunner: Record<string, ModeView[]>, task: TaskView): ModeView[] {
  const runner = assignedRunnerOf(task);
  return runner ? modesByRunner[runner] ?? [] : [];
}

/** The type of a task off the wire, for every surface's `TaskView`: one no surface knows reads as an AI task. */
export function taskTypeOf(type: unknown): TaskType {
  return type === 'user' || type === 'script' || type === 'delegated' ? type : 'ai';
}

/** One edit of a task made by hand: what is sent, and what the user is told once it lands. */
export interface TaskEdit {
  changes: Partial<Pick<Task, 'assignedRunner' | 'assignedModel' | 'taskMode' | 'skills' | 'ops'>>;
  message: string;
}

/** How the refusal ends for each field only an executor has: on a manual task, and on a script task. */
const NO_EXECUTOR = {
  runner: ['they have no runner.', 'it has no runner.'],
  model: ['they have no executor model.', 'it has no model.'],
  effort: ['they have no thinking effort.', 'it has no thinking effort.'],
  mode: ['they have no executor mode.', 'it has no mode.'],
  skills: ['they take no skills.', 'it takes no skills.'],
} as const;

/** The daemon keeps a subplanner's runner against a hand edit: moving it is the planner's. */
export const SUBPLANNER_RUNNER = 'A subplanner\'s runner is not set by hand: ask the planner to move this task.';

/** Why a task that is not an AI task has no such field to edit; asked before a list is offered, so apart from the edits below. */
export function executorRefusal(task: Pick<TaskView, 'type'>, field: keyof typeof NO_EXECUTOR): string | null {
  if (task.type === 'delegated' && field === 'runner') return SUBPLANNER_RUNNER;
  const [manual, script] = NO_EXECUTOR[field];
  return task.type === 'ai' ? null : noExecutorRefusal(task.type, manual, script);
}

/**
 * Sends only the runner. The daemon owns the retarget (`Session.setTaskRunner`):
 * it re-derives model, effort and mode from the new runner's catalog. Naming a
 * model here would race that and could persist one the runner cannot spawn.
 */
export function runnerEdit(ref: string, runner: string, label: string): TaskEdit {
  return { changes: { assignedRunner: runner }, message: `Task ${ref} runner set to ${label}.` };
}

export function modelEdit(ref: string, task: TaskView, model: ModelView): TaskEdit {
  return {
    changes: { assignedModel: assignedModelFor(model, task.assignedModel?.thinkingEffort) },
    message: `Task ${ref} model set to ${model.label}.`,
  };
}

/** `thinkingEffort` undefined leaves the effort to the runner. */
export function effortEdit(ref: string, task: TaskView, thinkingEffort: string | undefined): TaskEdit {
  return {
    changes: { assignedModel: task.assignedModel ? { ...task.assignedModel, thinkingEffort } : undefined },
    message: `Task ${ref} thinking effort set to ${thinkingEffort ?? 'runner default'}.`,
  };
}

export function modeEdit(ref: string, mode: string, label: string): TaskEdit {
  return { changes: { taskMode: mode }, message: `Task ${ref} mode set to ${label}.` };
}

export function skillsEdit(ref: string, skills: string[]): TaskEdit {
  return {
    changes: { skills },
    message: skills.length > 0 ? `Task ${ref} skills set to ${skills.join(', ')}.` : `Task ${ref} has no skills attached.`,
  };
}

export const SCRIPT_IS_OPS = 'A script task is an ops task already: it runs in your checkout.';
export const DELEGATED_IS_NOT_OPS = 'A delegated task is neither a change nor an ops task: the tasks its subplanner plans are.';

/** What a task is, change or ops, and where that has it run (ADR-0020). */
export const opsState = (ops: boolean | undefined): string => ops
  ? 'is an ops task: it runs in your checkout once the work it depends on is merged.'
  : 'is a change task: it runs in its own worktree.';

/**
 * Change versus ops (ADR-0020). The daemon refuses a task that has started;
 * only what is known here is refused first.
 */
export function opsEdit(ref: string, task: Pick<TaskView, 'type'>, subtask: boolean, to: boolean): TaskEdit | { refusal: string } {
  if (task.type === 'script') return { refusal: SCRIPT_IS_OPS };
  if (task.type === 'delegated') return { refusal: DELEGATED_IS_NOT_OPS };
  if (task.type !== 'ai') return { refusal: 'Only an AI task can be an ops task: a manual task already runs outside any worktree.' };
  if (subtask) return { refusal: 'A subtask runs with its parent; make the parent an ops task instead.' };
  return { changes: { ops: to }, message: `Task ${ref} ${opsState(to)}` };
}
