import {
  EMPTY_RUN, isAwaitingReason, isSupervisorLevel, reduceRun,
  type PlanSnapshot, type RunInput, type RunTask, type RunView, type SessionMessage, type SettingsResponse, type SurfacePlan, type SurfacePlanState,
} from '@ordewell/core';
import { sanitize } from '../ansi';
import { clampSelection } from './shared';
import { SESSION_KEYS, initialState, planRows, type SessionKey, type TaskView, type TuiState } from '../state';
import { hear } from '../transcript';
import { dropApproval, enqueueApproval } from './approvals';
import { refillInbox } from './inbox';

/**
 * A plan's text, safe to lay out. Every field here was written by a model, so
 * it gets the same treatment a planner turn does — see `sanitize`.
 */
const planText = (value: unknown, fallback = ''): string => sanitize(String(value ?? fallback));

/**
 * The same, for a field the pane paints on one row. A newline surviving into
 * one of these would be written into the middle of a row rather than wrapped,
 * which moves the terminal's cursor down a line and shoves the rest of the
 * frame with it — the plan pane's meta rows are `truncate`d, not wrapped, so
 * nothing downstream would split it.
 */
const planLabel = (value: unknown, fallback = ''): string => planText(value, fallback).replace(/\n+/g, ' ');

/** A wire value as a record to read fields off, or an empty one when it is not an object at all. */
const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/**
 * A plan the TUI read whole — a route's answer, a loaded session — as the run
 * input that folds it. Live from the planner it is one flat `tasks` array; a
 * persisted session is phase-tagged, its finished tasks in `executionLog` and
 * the rest in `pendingTasks`. Both reach `reduceRun` through here.
 */
export function planSnapshot(plan: unknown): PlanSnapshot {
  const record = asRecord(plan);
  if (Array.isArray(record.tasks)) return { type: 'plan_snapshot', plan: record as unknown as SurfacePlan };
  return {
    type: 'plan_snapshot',
    plan: {
      ...record,
      phase: record.phase ?? 'executing',
      pendingTasks: Array.isArray(record.pendingTasks) ? record.pendingTasks : [],
      executionLog: Array.isArray(record.executionLog) ? record.executionLog : [],
    } as unknown as SurfacePlanState,
  };
}

/**
 * A script task's body, as it arrived. Not through `sanitize`: that would drop
 * a control character a reader should see, and the pane spells it out instead
 * (ADR-0035).
 */
const scriptBodyFields = (t: RunTask): Pick<TaskView, 'commands' | 'script' | 'timeoutMs'> => ({
  ...(Array.isArray(t.commands) ? { commands: t.commands.map((argv) => [...argv]) } : {}),
  ...(typeof t.script === 'string' ? { script: t.script } : {}),
  ...(typeof t.timeoutMs === 'number' ? { timeoutMs: t.timeoutMs } : {}),
});

/** A loop's check (ADR-0045), with the verdict that tells it between rounds from a failure; nothing on any other task. */
const loopFields = (t: RunTask): Pick<TaskView, 'loop' | 'loopRound' | 'verdict'> => {
  if (!t.loop || !Array.isArray(t.loop.body)) return {};
  return {
    loop: { body: t.loop.body.map((id) => planLabel(id)), maxRounds: t.loop.maxRounds },
    ...(typeof t.loopRound === 'number' ? { loopRound: t.loopRound } : {}),
    ...(t.verdict ? { verdict: { outcome: t.verdict.outcome, ...(t.verdict.reported ? { reported: t.verdict.reported } : {}) } } : {}),
  };
};

/**
 * One run-view task as the pane's `TaskView`, its subtasks already made: every
 * field read here is the task's own, so a task equal to the last one folded
 * makes the same view (`taskView`).
 */
function runTaskToView(t: RunTask, subtasks: TaskView[] | undefined): TaskView {
  const model = t.assignedModel;
  return {
    id: String(t.id),
    order: typeof t.order === 'number' ? t.order : 0,
    title: planLabel(t.title, 'Untitled task'),
    description: planText(t.description ?? t.title),
    prompt: typeof t.prompt === 'string' ? sanitize(t.prompt) : undefined,
    type: t.type === 'user' || t.type === 'script' || t.type === 'delegated' ? t.type : 'ai',
    ...(t.type === 'delegated' && typeof t.goal === 'string' ? { goal: sanitize(t.goal) } : {}),
    ...(t.type === 'delegated' && t.delegation ? { delegation: t.delegation } : {}),
    ...(t.attempted === true ? { attempted: true } : {}),
    attemptUsage: Array.isArray(t.attemptUsage) ? t.attemptUsage : undefined,
    status: planLabel(t.status, 'pending'),
    idleSince: t.idleSince ?? null,
    ...(t.completionReceived === 'done' || t.completionReceived === 'failed' || t.completionReceived === 'blocked' ? { completionReceived: t.completionReceived } : {}),
    ...(t.attaching === 1 || t.attaching === 2 ? { attaching: t.attaching } : {}),
    ...(t.runningLong && typeof t.runningLong.compactions === 'number' ? { runningLong: t.runningLong } : {}),
    dependencies: Array.isArray(t.dependencies) ? t.dependencies.map((id) => planLabel(id)) : [],
    assignedRunner: typeof t.assignedRunner === 'string' ? planLabel(t.assignedRunner) : undefined,
    taskMode: typeof t.taskMode === 'string' ? planLabel(t.taskMode) : undefined,
    assignedModel: model
      ? {
          modelId: planLabel(model.modelId),
          modelLabel: planLabel(model.modelLabel ?? model.modelId),
          ...(typeof model.thinkingEffort === 'string' ? { thinkingEffort: planLabel(model.thinkingEffort) } : {}),
          ...(Array.isArray(model.availableVariants) ? { availableVariants: model.availableVariants.map((variant) => planLabel(variant)) } : {}),
        }
      : undefined,
    isolation: t.isolation,
    awaitingReason: t.status === 'awaiting_user' && isAwaitingReason(t.awaitingReason) ? t.awaitingReason : undefined,
    ...(t.status === 'awaiting_user' && (t.awaitingReason === 'usage-limit' || t.awaitingReason === 'turn-failed') && typeof t.resumeAt === 'string' ? { resumeAt: t.resumeAt } : {}),
    ...(t.status === 'skipped' && typeof t.skipReason === 'string' ? { skipReason: sanitize(t.skipReason) } : {}),
    ...(t.status === 'skipped' && t.skipOrigin ? { skipOrigin: t.skipOrigin } : {}),
    ...(Array.isArray(t.replaces) && t.replaces.length > 0 ? { replaces: t.replaces.map((id) => planLabel(id)) } : {}),
    ...(t.reverted === true ? { reverted: true as const } : {}),
    checkpoint: typeof t.checkpoint === 'string' ? sanitize(t.checkpoint) : undefined,
    continuable: t.continuable === true,
    awaitingApproval: t.awaitingApproval,
    ...(t.waitsForApproval === true ? { waitsForApproval: true } : {}),
    ...(typeof t.holdReason === 'string' && t.holdReason.trim() ? { holdReason: sanitize(t.holdReason) } : {}),
    ...(t.roomWait === 'budget' || t.roomWait === 'place' ? { roomWait: t.roomWait } : {}),
    ...(t.loopStranded === true ? { loopStranded: true } : {}),
    ...(t.ops === true ? { ops: true } : {}),
    ...(t.research === true ? { research: true } : {}),
    // Drawn through the same sanitize/wrap as any other plan text; keeping the
    // digest whole means a task view can show its findings without a log read.
    ...(t.handoff ? { handoff: t.handoff } : {}),
    ...scriptBodyFields(t),
    ...loopFields(t),
    ...(Array.isArray(t.skills) && t.skills.length > 0 ? { skills: t.skills.map((name) => planLabel(name)) } : {}),
    ...(t.addedBy ? { addedBy: t.addedBy } : {}),
    ...(Array.isArray(t.mergeGate) && t.mergeGate.length > 0 ? { mergeGate: t.mergeGate.map((title) => planLabel(title)) } : {}),
    ...(Array.isArray(t.forcedPastGate) && t.forcedPastGate.length > 0 ? { forcedPastGate: t.forcedPastGate.map((title) => planLabel(title)) } : {}),
    subtasks,
  };
}

/**
 * Two wire values with the same content: plain data only, as a parsed message
 * holds. A field set to `undefined` reads as one left out, as it does to
 * every reader of a task: core's own fold writes absent status fields so.
 */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!same(a[i], b[i])) return false;
    return true;
  }
  return !Array.isArray(b) && sameFields(a as Record<string, unknown>, b as Record<string, unknown>, '');
}

/**
 * Every field of the two but `skip` the same, an absent one and an `undefined`
 * one alike. Run over every task of a status update each second, so it counts
 * the fields rather than listing them.
 */
function sameFields(a: Record<string, unknown>, b: Record<string, unknown>, skip: string): boolean {
  let fields = 0;
  for (const key in a) {
    const value = a[key];
    if (key === skip || value === undefined) continue;
    if (!same(value, b[key])) return false;
    fields += 1;
  }
  for (const key in b) {
    if (key !== skip && b[key] !== undefined) fields -= 1;
  }
  return fields === 0;
}

/** Every field but the subtasks, which `taskView` matches one by one. */
const sameTask = (a: RunTask, b: RunTask): boolean =>
  a === b || sameFields(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>, 'subtasks');

/**
 * The task each view was made from. A status update arrives once a second with
 * every task in it, parsed afresh, and a plan arrives whole: remaking every
 * view sanitises every prompt again, which in a long plan is most of a fold.
 * A view whose task is unchanged is handed back instead, so the panes' own
 * caches keep it too. Keyed by the view, so a view a reducer replaced (an
 * edit) has no entry and is made again.
 */
const madeFrom = new WeakMap<TaskView, RunTask>();

const byOrder = (a: RunTask, b: RunTask): number => (a.order ?? 0) - (b.order ?? 0);

/** `views` itself when every one of `next` is the same view, in the same place. */
function sameViews(views: readonly TaskView[] | undefined, next: readonly TaskView[]): boolean {
  return views !== undefined && views.length === next.length && next.every((view, i) => view === views[i]);
}

function taskViews(tasks: readonly RunTask[], was: readonly TaskView[] | undefined): TaskView[] {
  const earlier = new Map((was ?? []).map((view) => [view.id, view]));
  const views = tasks.map((task) => taskView(task, earlier.get(String(task.id))));
  return was && sameViews(was, views) ? (was as TaskView[]) : views;
}

function taskView(task: RunTask, was: TaskView | undefined): TaskView {
  const subtasks = task.subtasks.length > 0 ? taskViews([...task.subtasks].sort(byOrder), was?.subtasks) : undefined;
  const source = was ? madeFrom.get(was) : undefined;
  if (was && source && was.subtasks === subtasks && sameTask(source, task)) {
    madeFrom.set(was, task);
    return was;
  }
  const view = runTaskToView(task, subtasks);
  madeFrom.set(view, task);
  return view;
}

/** The run's own supervisor level, read off the run settings a run carries. */
function supervisorOfRun(runSettings: RunView['runSettings']): Pick<TuiState, 'runSupervisor'> {
  if (!runSettings) return { runSupervisor: null };
  const unsupervised = typeof runSettings.unsupervised === 'string' ? runSettings.unsupervised : undefined;
  return {
    runSupervisor: {
      level: isSupervisorLevel(runSettings.supervisorLevel) ? runSettings.supervisorLevel : 'off',
      ...(unsupervised ? { unsupervised } : {}),
    },
  };
}

/** The pane's fields, all derived from the run view the surface folds. */
export function withRun(state: TuiState, run: RunView): TuiState {
  const tasks = taskViews(run.tasks, state.tasks);
  // An open inbox follows the list as core sends it, with no polling (ADR-0053).
  return refillInbox({
    ...state,
    run,
    tasks,
    selectedTask: keptRow(state, { tasks, expandedTaskId: state.expandedTaskId }),
    handoff: run.handoff ?? null,
    runMerge: run.runMerge
      ? { waitingAtGate: run.runMerge.waitingAtGate, paused: run.runMerge.paused, handoff: { repos: run.runMerge.repos, landed: run.runMerge.landed } }
      : null,
    runAutoMerge: run.runSettings?.mergeAtGatesAutomatically ?? null,
    ...supervisorOfRun(run.runSettings),
  });
}

/**
 * Where the cursor goes when the plan under it is replaced: with its task,
 * which a planner may have moved, since the pane's keys act on whatever the
 * cursor is on. A task that is gone leaves it on the nearest row.
 */
export function keptRow(before: Pick<TuiState, 'tasks' | 'expandedTaskId' | 'selectedTask'>, after: Pick<TuiState, 'tasks' | 'expandedTaskId'>): number {
  if (before.tasks === after.tasks && before.expandedTaskId === after.expandedTaskId) return before.selectedTask;
  const id = planRows(before)[before.selectedTask]?.task.id;
  const rows = planRows(after);
  if (id === undefined || rows[before.selectedTask]?.task.id === id) return before.selectedTask;
  const row = rows.findIndex(({ task }) => task.id === id);
  return row < 0 ? clampSelection(before.selectedTask, rows.length) : row;
}

const FRESH = initialState();

/**
 * The state with its session left (ADR-0006 R1): every field `STATE_SCOPE`
 * calls session-scoped goes back to a fresh start's value, so a field added
 * later is reset by every way out of a session without a list to edit. `keep`
 * names what the leaving step is deliberately carrying over; the run view
 * never survives. An approval prompt on screen was the session's, and goes.
 */
export function leaveSession(state: TuiState, keep: readonly SessionKey[] = []): TuiState {
  const fresh: Record<string, unknown> = {};
  for (const key of SESSION_KEYS) {
    if (!keep.includes(key)) fresh[key] = FRESH[key];
  }
  return withRun({
    ...state,
    ...(fresh as Partial<TuiState>),
    overlay: state.overlay?.kind === 'approval' ? null : state.overlay,
  }, EMPTY_RUN);
}

/** One run input into the surface's view; a fold that changes nothing returns the state unchanged. */
export function foldRun(state: TuiState, input: RunInput): TuiState {
  const run = reduceRun(state.run, input);
  return run === state.run ? state : withRun(state, run);
}

export function applySettings(state: TuiState, settings: Partial<SettingsResponse>, applyRun = true): TuiState {
  return {
    ...state,
    orchestratorModel:
      typeof settings.orchestratorModel === 'string' ? settings.orchestratorModel : state.orchestratorModel,
    plannerProvider:
      typeof settings.aiProvider === 'string' ? settings.aiProvider : state.plannerProvider,
    plannerKnown: state.plannerKnown || typeof settings.aiProvider === 'string',
    plannerEffort:
      typeof settings.plannerThinkingEffort === 'string' ? settings.plannerThinkingEffort : state.plannerEffort,
    // Every settings answer says who plans, so one without the field means no key is passed over.
    unusedPlanningKey: typeof settings.aiProvider === 'string' ? settings.unusedPlanningKey ?? '' : state.unusedPlanningKey,
    plannerModels:
      settings.plannerModels && typeof settings.plannerModels === 'object' ? settings.plannerModels : state.plannerModels,
    maxParallel: typeof settings.maxParallel === 'number' ? settings.maxParallel : state.maxParallel,
    allowlist:
      settings.modelAllowlist && typeof settings.modelAllowlist === 'object'
        ? (settings.modelAllowlist as Record<string, string[]>)
        : state.allowlist,
    runSettings: applyRun && settings.run ? settings.run : state.runSettings,
    runSettingsKnown: state.runSettingsKnown || (applyRun && settings.run !== undefined),
    delegationPending: applyRun && settings.run ? settings.delegationPending === true : state.delegationPending,
    // An answer without the field is a daemon older than it, which offered nothing outside a checkout.
    delegationOffered: settings.delegationOffered ?? (settings.run !== undefined ? false : state.delegationOffered),
  };
}

/**
 * One planner message into the TUI. The conversation view takes all of it; an
 * approval request also queues its modal, since the planner waits on the answer.
 */
export function followSession(state: TuiState, message: SessionMessage): TuiState {
  const heard = hear(state, message);
  // An open turn has passed the planner gate, whatever of the answer a dropped socket lost.
  if (message.type === 'planner_turn_started') return { ...heard, plannerDetecting: false };
  if (message.type === 'approval_request') {
    const { id, kind, subject, scope, detail, body } = message;
    // A task runner's request is answered in its task view, never in the planner's modal.
    if (kind === 'runner_tool') return heard;
    return enqueueApproval(heard, { id, kind, subject, scope, ...(detail ? { detail } : {}), ...(body ? { body } : {}) });
  }
  return message.type === 'approval_settled' ? dropApproval(heard, message.id) : heard;
}
