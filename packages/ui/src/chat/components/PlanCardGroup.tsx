import React, { useCallback, useMemo, useRef, useState } from 'react';
import TaskCard from './TaskCard';
import PlanHeader from './PlanHeader';
import { planLookOf, usePlanFilter } from '../planFilter';
import { useTouch } from '../touch';
import { useBoxWords, useWordsCameBack } from '../boxWords';
import GroupedRows from './GroupedRows';
import { BranchProvider } from './PlanBranch';
import NewTaskCard from './NewTaskCard';
import type { TaskDraft } from './NewTaskCard';
import type { RunnerMode, RunnerOption, RunnerSignInView } from './TaskCard';
import type { ChildPlanEntry, PlanListRow, Task, DiscoveredModel, TaskModelAssignment, RunTask, RunView, AssignmentScope } from '@ordewell/core';
import { planList, plansUnder, tasksTotalText } from '@ordewell/core/plan-utils';

/** What each level allows, in the picker's tooltip: Act's risk is said where it is chosen (ADR-0029). */
interface PlanCardGroupProps {
  tasks: Task[];
  /** The run the host folded: each card's status badges read their own task entry. */
  run: RunView;
  models: DiscoveredModel[];
  modelsByRunner?: Partial<Record<string, DiscoveredModel[]>>;
  modesByRunner?: Record<string, RunnerMode[]>;
  /** Installed runners, in registry order — the per-task runner picker's options. */
  runners?: RunnerOption[];
  /** The enabled runners and allowlist each task is flagged against; absent until the host has sent them. */
  runnerScope?: AssignmentScope;
  isExecuting?: boolean;
  /** A whole-plan start is on its way: show it, and refuse a second one. */
  isStarting?: boolean;
  /** Anything that could still move a task on without being asked (core's `advancesOnItsOwn`): a queued start or usage-limit hold too, so Stop stays reachable and Mark waits. */
  runActive?: boolean;
  runnerLabels?: Record<string, string>;
  /** Tail of each running task's runner output, keyed by task id. */
  taskOutput?: Record<string, string>;
  /** Opt in to resolving a conflicted task's merge as a new AI task. */
  onResolveConflict?: (taskId: string) => void;
  onRunnerChange?: (taskId: string, runner: string) => void;
  onDependenciesChange?: (taskId: string, dependencies: string[]) => void;
  onAddTask?: (draft: TaskDraft) => void;
  onModelChange?: (taskId: string, assignment: TaskModelAssignment) => void;
  onModelsRefreshNeeded?: () => void;
  onModeChange?: (taskId: string, mode: string) => void;
  /** Change versus ops (ADR-0020). */
  onOpsChange?: (taskId: string, ops: boolean) => void;
  /** The `applies-to: task` catalog the skill chips attach from. */
  taskSkills?: { name: string; description: string }[];
  onSkillsChange?: (taskId: string, skills: string[]) => void;
  onRemoveTask?: (taskId: string) => void;
  onPromptChange?: (taskId: string, prompt: string, revision?: string) => void;
  onRetry?: (taskId: string) => void;
  /** Each signed-out agent's way in, keyed by runner id, for the cards whose task failed on it. */
  runnerSignIn?: Readonly<Record<string, RunnerSignInView>>;
  onSkip?: (taskId: string) => void;
  onCancel?: (taskId: string) => void;
  onCancelResume?: (taskId: string) => void;
  onResumeNow?: (taskId: string) => void;
  onForceStart?: (taskId: string) => void;
  onMarkComplete?: (taskId: string) => void;
  onMarkIncomplete?: (taskId: string) => void;
  onRevert?: (taskId: string) => void;
  onExecutePlan?: () => void;
  onStopExecution?: () => void;
  /** Approve every task that waits for approval: each starts once its dependencies finish (ADR-0035). */
  onApproveAll?: () => void;
  onRunTask?: (taskId: string) => void;
  /** Message a running or waiting task from its card (ADR-0018, M1; ADR-0023, F1). */
  onSendMessage?: (taskId: string, text: string) => void;
  onSendMessageNow?: (taskId: string, text: string) => void;
  /** Open (or focus) a structured task's log tab (ADR-0018, V1). */
  onOpenLog?: (taskId: string) => void;
  onOpenChild?: (taskId: string) => void;
  /** Owned by the host surface when it must close the open card itself (Esc). */
  expandedTaskId?: string | null;
  onExpandedTaskChange?: (taskId: string | null) => void;
  /**
   * Draw the plan for a tall, narrow panel (docs/desktop/design.md, W4): a
   * header with its progress, tasks grouped by stage, compact rows
   * that open into the full card when selected.
   */
  rows?: boolean;
  /** Every plan of the tree, for the rows of the tasks it was given; absent where delegation is not offered. */
  tree?: readonly ChildPlanEntry[];
  /** Open a plan of the tree, at any depth. */
  onOpenPlan?: (planId: string, taskId?: string) => void;
  /** Execute and Stop, where the host has no run controls of its own (the desktop's title bar has them). */
  runControls?: boolean;
}

/**
 * Each top-level task's stage: 1 with no dependencies, else one past the
 * latest stage it waits on. A dependency on a subtask counts as one on the
 * task that holds it, as the graph draws it; a loop falls back to stage 1.
 */
export function stagesOf(tasks: readonly Task[]): Map<string, number> {
  const owner = new Map<string, string>();
  for (const task of tasks) {
    const visit = (subs: readonly Task[]): void => subs.forEach((s) => { owner.set(s.id, task.id); visit(s.subtasks ?? []); });
    owner.set(task.id, task.id);
    visit(task.subtasks ?? []);
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const stages = new Map<string, number>();
  const visiting = new Set<string>();
  const stageOf = (id: string): number => {
    const known = stages.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let stage = 1;
    for (const dep of byId.get(id)?.dependencies ?? []) {
      const holder = owner.get(dep);
      if (holder && holder !== id) stage = Math.max(stage, stageOf(holder) + 1);
    }
    visiting.delete(id);
    stages.set(id, stage);
    return stage;
  };
  for (const task of tasks) stageOf(task.id);
  return stages;
}

/** Every stop of the arrow keys, in the order they are drawn: a row, a subtask shown under it, the fold of what is over, and a plan under a row. */
const STOPS = '.task-row-item > .task-row-card > .task-summary-row .task-heading, .task-row-subtask > .task-summary-row .task-heading, .plan-group-fold, .plan-branch-open';

/**
 * The plan panel's keys on a row heading (design.md, Keyboard): ↑ ↓ move to
 * the row above or below; → opens a row that holds subtasks or unfolds the
 * plans below a subplanner's, and ← folds them away again, from the row or
 * from one of those under it.
 */
export function rowKeys(e: React.KeyboardEvent<HTMLElement>, tasks: readonly Task[], fold: (taskId: string, open: boolean) => void): void {
  const target = e.target as HTMLElement;
  if (!target.matches('.task-heading, .plan-group-fold, .plan-branch-open')) return;
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const open = e.key === 'ArrowRight';
    const row = target.closest<HTMLElement>('[data-task-id], [data-child-task]');
    const item = target.closest<HTMLElement>('.plan-branch-row') ?? row;
    const own = item?.querySelector<HTMLElement>('.plan-branch-open, .task-heading');
    const toggle = own === target ? item?.querySelector<HTMLElement>('[data-branch-toggle]') : null;
    // The row's own toggle stands before any of those under it.
    if (toggle && toggle.closest('.plan-branch-row') === target.closest('.plan-branch-row') && (toggle.getAttribute('aria-expanded') === 'true') !== open) {
      e.preventDefault();
      toggle.click();
      return;
    }
    if (target.matches('.plan-branch-open')) {
      if (open) return;
      e.preventDefault();
      const above = target.closest('.plan-branch')?.parentElement;
      above?.querySelector<HTMLElement>('.plan-branch-open, .task-heading')?.focus();
      return;
    }
    const task = tasks.find((t) => t.id === row?.dataset.taskId);
    if (!task || !row || task.subtasks.length === 0) return;
    const heading = row.querySelector<HTMLElement>('.task-heading');
    // From a subtask, → has nothing more to open.
    if (open && target !== heading) return;
    e.preventDefault();
    fold(task.id, open);
    if (!open) heading?.focus();
    return;
  }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const stops = [...e.currentTarget.querySelectorAll<HTMLElement>(STOPS)];
  const at = stops.indexOf(target);
  const next = at < 0 ? undefined : stops[at + (e.key === 'ArrowDown' ? 1 : -1)];
  if (!next) return;
  e.preventDefault();
  next.focus();
}

export default function PlanCardGroup({
  tasks,
  run,
  models,
  modelsByRunner,
  modesByRunner,
  runners,
  runnerScope,
  isExecuting,
  isStarting,
  runActive: runActiveProp,
  runnerLabels: _runnerLabels,
  taskOutput,
  onResolveConflict,
  onRunnerChange,
  onDependenciesChange,
  onAddTask,
  onModelChange,
  onModelsRefreshNeeded,
  onModeChange,
  onOpsChange,
  taskSkills,
  onSkillsChange,
  onRemoveTask,
  onPromptChange,
  onRetry,
  runnerSignIn,
  onSkip,
  onCancel,
  onCancelResume,
  onResumeNow,
  onForceStart,
  onMarkComplete,
  onMarkIncomplete,
  onRevert,
  onExecutePlan,
  onStopExecution,
  onApproveAll,
  onRunTask,
  onSendMessage,
  onSendMessageNow,
  onOpenLog,
  onOpenChild,
  expandedTaskId: expandedTaskIdProp,
  onExpandedTaskChange,
  rows = false,
  runControls = true,
  tree,
  onOpenPlan,
}: PlanCardGroupProps) {
  // Accordion: at most one top-level task open at a time.
  const [internalExpandedTaskId, setInternalExpandedTaskId] = useState<string | null>(null);
  const expandedTaskId = expandedTaskIdProp !== undefined ? expandedTaskIdProp : internalExpandedTaskId;
  const setExpandedTaskId = onExpandedTaskChange ?? setInternalExpandedTaskId;
  // On a phone it is with the rest of the usage (UsageLine), and the plan keeps the room.
  const totalUsage = useTouch() ? null : tasksTotalText(tasks);
  const stages = useMemo(() => (rows ? stagesOf(tasks) : null), [rows, tasks]);
  // A task that was not added is shown in its form, even where none can be added now.
  const unadded = useWordsCameBack(useBoxWords(), 'newTask');
  // Rows are grouped under one heading per stage: a task ordered after a later stage's still sits in its own.
  const sorted = stages ? [...tasks].sort((a, b) => stages.get(a.id)! - stages.get(b.id)!) : tasks;

  // One lookup for every card's own run entry, keyed by id: the plan draws the
  // card, the run tells it what its status badges say.
  const runByTask = useMemo(() => {
    const byId = new Map<string, RunTask>();
    const index = (entries: readonly RunTask[]): void => entries.forEach((t) => { byId.set(t.id, t); index(t.subtasks); });
    index(run.tasks);
    return byId;
  }, [run]);
  // A body task's card reads its check off the plan tree, and the run holds the check's newest verdict and round (ADR-0045).
  const withLoopState = (task: Task): Task => {
    const entry = task.loop && runByTask.get(task.id);
    if (!entry) return task;
    return { ...task, loopRound: entry.loopRound, verdict: entry.verdict ? { ...entry.verdict, decidedAt: task.verdict?.decidedAt ?? '' } : task.verdict };
  };
  const rowTasks = sorted.map(withLoopState);
  const anyWaitsForApproval = useMemo(() => [...runByTask.values()].some((t) => t.waitsForApproval === true), [runByTask]);
  // The run's own word when the host does not pass one: a card is never
  // offered a mark the core would refuse, even when it is drawn from `run`.
  const runActive = runActiveProp ?? run.activity?.advancesOnItsOwn ?? false;
  // Stop is owed to anything that could still move a task on, even when
  // nothing is executing: a force start queued behind its dependencies, or a
  // task waiting out a usage limit. Execute is offered only when nothing is.
  const stopNow = runControls && !!onStopExecution && (isExecuting || runActive);
  // A finished plan has nothing left to execute: Retry restarts a task on its own.
  const finished = sorted.length > 0 && sorted.every((t) => {
    const status = runByTask.get(t.id)?.status ?? t.status;
    return status === 'completed' || status === 'skipped';
  });
  const showExecute = runControls && !finished && !isStarting && !isExecuting && !runActive && !!onExecutePlan;
  const showApproveAll = !!onApproveAll && anyWaitsForApproval && !isStarting;
  const filter = usePlanFilter();
  const list = useMemo(() => planList<Task>({ tasks, run, plans: tree }), [tasks, run, tree]);
  const looks = list.groups.flatMap((group) => group.rows.map(planLookOf));
  const planOf = useMemo(() => {
    const top = tree?.find(({ depth }) => depth === 1)?.parent;
    return new Map(tree && top !== undefined ? plansUnder(top, tree).map((entry) => [entry.taskId, entry]) : []);
  }, [tree]);
  const openPlan = useRef(onOpenPlan);
  openPlan.current = onOpenPlan;
  const openBelow = useCallback((planId: string, taskId?: string) => openPlan.current?.(planId, taskId), []);

  const dependentCountMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of tasks) {
      for (const depId of t.dependencies) {
        m.set(depId, (m.get(depId) ?? 0) + 1);
      }
    }
    return m;
  }, [tasks]);

  const draw = (place: PlanListRow<Task>): React.ReactNode => {
    const { task } = place;
    // Only what this task's runner can run: another's models would be refused at its start.
    const runner = task.assignedRunner;
    return (
      <div key={task.id} className="task-card-with-actions" data-task-id={task.id}>
        <TaskCard
          task={withLoopState(task)}
          run={runByTask.get(task.id)}
          runsByTask={runByTask}
          models={runner ? modelsByRunner?.[runner] ?? [] : models}
          modes={runner ? modesByRunner?.[runner] ?? [] : []}
          modelsByRunner={modelsByRunner}
          modesByRunner={modesByRunner}
          runners={runners}
          runnerScope={runnerScope}
          effectiveRunner={runner}
          isExecuting={isExecuting}
          runActive={runActive}
          dependentCount={dependentCountMap.get(task.id) ?? 0}
          output={taskOutput?.[task.id]}
          onResolveConflict={onResolveConflict}
          siblings={rowTasks}
          onDependenciesChange={onDependenciesChange}
          onRunnerChange={onRunnerChange}
          onModelChange={onModelChange}
          onModelsRefreshNeeded={onModelsRefreshNeeded}
          onModeChange={onModeChange}
          onOpsChange={onOpsChange}
          taskSkills={taskSkills}
          onSkillsChange={onSkillsChange}
          onRemoveTask={onRemoveTask}
          onPromptChange={onPromptChange}
          onRetry={onRetry}
          runnerSignIn={runnerSignIn}
          onSkip={onSkip}
          onCancel={onCancel}
          onCancelResume={onCancelResume}
          onResumeNow={onResumeNow}
          onForceStart={onForceStart}
          onMarkComplete={onMarkComplete}
          onMarkIncomplete={onMarkIncomplete}
          onRevert={onRevert}
          onRunTask={onRunTask}
          onSendMessage={onSendMessage}
          onSendMessageNow={onSendMessageNow}
          onOpenLog={onOpenLog}
          onOpenChild={onOpenChild}
          expanded={expandedTaskId === task.id}
          // Selecting a row only opens its card: its Open chat button is what opens a tab.
          onExpandedChange={(next) => setExpandedTaskId(next ? task.id : null)}
          variant={rows ? 'row' : 'card'}
          place={list.started ? place : undefined}
          plan={planOf.get(task.id)}
        />
      </div>
    );
  };
  const keys = rows ? (e: React.KeyboardEvent<HTMLElement>): void => rowKeys(e, tasks, (id, open) => setExpandedTaskId(open ? id : null)) : undefined;
  // A plan nothing of has started says what will happen: its order, and on the panel its stages.
  const byStage = useMemo(() => {
    const places = new Map(list.groups.flatMap((group) => group.rows.map((place) => [place.task.id, place] as const)));
    const rowsOf = (of: readonly Task[]): PlanListRow<Task>[] => of.map(({ id }) => places.get(id)!);
    if (!stages) return [{ rows: rowsOf(tasks) }];
    return [...new Set(stages.values())].sort((a, b) => a - b).map((stage) => ({ stage, rows: rowsOf(tasks.filter(({ id }) => stages.get(id) === stage)) }));
  }, [list, stages, tasks]);

  return (
    <div className="plan-card-group">
      {totalUsage && <div className="plan-usage">{totalUsage}</div>}
      {rows && <PlanHeader looks={looks} />}
      {(showExecute || stopNow || (runControls && isStarting) || showApproveAll) && (
        <div className="plan-action-bar">
          {runControls && isStarting && (
            <button className="plan-action-btn starting" type="button" disabled aria-busy="true">
              <span className="plan-action-spinner" /> Starting&hellip;
            </button>
          )}
          {stopNow && (
            <button className="plan-action-btn stop" onClick={onStopExecution}>Stop</button>
          )}
          {showExecute && (
            <button className="plan-action-btn execute" onClick={onExecutePlan}>Execute Plan</button>
          )}
          {showApproveAll && (
            <button className="plan-action-btn approve" onClick={onApproveAll}
              title="Approve every task that waits for your approval: each starts once its dependencies finish">
              Approve all
            </button>
          )}
        </div>
      )}
      <BranchProvider tree={tree} onOpen={openBelow}>
        <GroupedRows list={list} rows={rows} stages={byStage} open={expandedTaskId} onLeaveOpen={() => setExpandedTaskId(null)} onKeyDown={keys} draw={draw} />
      </BranchProvider>
      {onAddTask && (unadded || (!isExecuting && !(list.started && filter))) && (
        <NewTaskCard tasks={sorted} runners={runners} models={models}
          modelsByRunner={modelsByRunner} modesByRunner={modesByRunner}
          onAdd={onAddTask} />
      )}
    </div>
  );
}
