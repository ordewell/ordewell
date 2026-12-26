import {
  doneNote, filterPlanList, planList, plansUnder, runningNote, taskPlacement, PLAN_FILTER_LABELS,
  type ChildPlanEntry, type Escalation, type PlanGroupId, type PlanList, type PlanListFilter, type PlanListRow, type TreePlanRow,
} from '@ordewell/core';
import type { TaskView, TuiState } from './state';

/**
 * The plan pane's rows: core's one list (four groups, their order and their
 * numbers) as a terminal walks it with a cursor. Nothing is ranked or counted
 * here. A plan of which nothing has started stays in its own order.
 */

/** Whether a row has others inside it, and whether they are drawn. */
export type Fold = 'none' | 'closed' | 'open';

export type PlanRow =
  /** A task, or a subtask shown under it; `entry` is what the list says of a top-level one. */
  | { kind: 'task'; key: string; fold: Fold; task: TaskView; parent: TaskView | null; entry?: PlanListRow<TaskView> }
  /** A subplanner inside another: `depth` 1 stands right under a task's row. */
  | { kind: 'plan'; key: string; fold: Fold; plan: ChildPlanEntry; depth: number; read?: TreePlanRow }
  /** What waits on the person and is no task's: the merge, the planner's own question. */
  | { kind: 'wait'; key: string; wait: Escalation }
  /** The heading of what is over, which folds it. */
  | { kind: 'fold'; key: string; open: boolean; label: string };

export type TaskPlanRow = Extract<PlanRow, { kind: 'task' }>;

export interface PlanSection {
  /** "NEEDS YOU 3"; null where the pane's header, or a fold row, has said it. */
  heading: string | null;
  rows: PlanRow[];
}

export interface PlanView {
  /** The rows stand in the four groups: something of the plan has started. */
  grouped: boolean;
  list: PlanList<TaskView>;
  sections: readonly PlanSection[];
  /** Every row the cursor walks, in display order: `selectedTask` indexes this. */
  rows: readonly PlanRow[];
}

/** What the list itself is read from. */
const LIST_INPUTS = ['tasks', 'run', 'childTree', 'child', 'delegationOffered'] as const;
/** What decides which of its rows are drawn. */
const ROW_INPUTS = ['planFilter', 'doneOpen', 'heldTask', 'expandedTaskId', 'treeRows'] as const;

/** Every field of the state the rows are read from. */
export const PLAN_VIEW_INPUTS = [...LIST_INPUTS, ...ROW_INPUTS] as const;
export type PlanViewInputs = Pick<TuiState, (typeof PLAN_VIEW_INPUTS)[number]>;

/** The last few results by the identity of what they were read from: a key asks for the rows several times over, and the frame it paints again. */
function memo<V>(size: number): (key: readonly unknown[], make: () => V) => V {
  const held: { key: readonly unknown[]; value: V }[] = [];
  return (key, make) => {
    const at = held.findIndex((entry) => entry.key.every((value, i) => value === key[i]));
    if (at >= 0) return held[at]!.value;
    const value = make();
    held.unshift({ key, value });
    held.length = Math.min(held.length, size);
    return value;
  };
}

const lists = memo<PlanList<TaskView>>(4);
const views = memo<PlanView>(4);

/** Whose rows these are changes nothing of the list but where the child stands, so the frame above it is no key. */
function listOf({ tasks, run, childTree, child, delegationOffered }: Pick<TuiState, (typeof LIST_INPUTS)[number]>): PlanList<TaskView> {
  const entry = child?.entry;
  return lists([tasks, run, childTree, entry, delegationOffered], () => planList<TaskView>({
    tasks, run, ...(delegationOffered ? { plans: childTree } : {}), ...(entry ? { child: entry } : {}),
  }));
}

export function planView(state: PlanViewInputs): PlanView {
  return views([...LIST_INPUTS, ...ROW_INPUTS].map((field) => (field === 'child' ? state.child?.entry : state[field])), () => layRows(state));
}

/** The filter as it applies: a plan that has not started has nothing to narrow. */
export const filterOf = (state: PlanViewInputs): PlanListFilter | null => (planView(state).list.started ? state.planFilter : null);

const foldOf = (inside: boolean, open: boolean): Fold => (inside ? (open ? 'open' : 'closed') : 'none');

/** What the pane's header says of the choice: "All", or "Running 5". */
export const filterLabel = (filter: PlanListFilter | null, counts: PlanList<TaskView>['counts']): string => (filter === null ? 'All' : `${PLAN_FILTER_LABELS[filter]} ${counts[filter]}`);

/** Whether a task is this one or holds it, at any depth. */
const holds = (task: TaskView, id: string): boolean => task.id === id || (task.subtasks ?? []).some((sub) => holds(sub, id));

const heading = (id: PlanGroupId, count: number): string => `${PLAN_FILTER_LABELS[id].toUpperCase()} ${count}`;

/** The plan a delegated task's row stands for. */
export function planOfTask({ childTree, child }: Pick<TuiState, 'childTree' | 'child'>, taskId: string): ChildPlanEntry | undefined {
  const top = child?.entry.sessionId ?? childTree.find(({ depth }) => depth === 1)?.parent;
  return top === undefined ? undefined : plansUnder(top, childTree).find((plan) => plan.taskId === taskId);
}

function layRows(state: PlanViewInputs): PlanView {
  const list = listOf(state);
  const { childTree, expandedTaskId } = state;
  const filter = list.started ? state.planFilter : null;

  const planHolds = (plan: ChildPlanEntry): boolean => plan.sessionId === expandedTaskId || plansUnder(plan.sessionId, childTree).some(planHolds);
  const plansIn = (plan: ChildPlanEntry, depth: number): PlanRow[] => plansUnder(plan.sessionId, childTree).flatMap((below): PlanRow[] => {
    const read = state.treeRows[below.sessionId];
    const inside = plansUnder(below.sessionId, childTree).length > 0;
    const open = inside && (filter === 'subplanners' || planHolds(below));
    return [
      { kind: 'plan', key: `plan:${below.sessionId}`, fold: foldOf(inside, open), plan: below, depth, ...(read ? { read } : {}) },
      ...(open ? plansIn(below, depth + 1) : []),
    ];
  });

  // A parent stays open while a task anywhere under it is itself expanded, or
  // the row under the cursor (and its prompt editor) would vanish the moment
  // right opens it. A subtask opens onto its own children the same way:
  // running the plan approves a script at any depth, so its row has to be
  // reachable (ADR-0035).
  const open = (task: TaskView): boolean => task.id === expandedTaskId || (task.subtasks ?? []).some(open);
  const taskRows = (task: TaskView, parent: TaskView | null, entry?: PlanListRow<TaskView>, shown: readonly string[] = entry?.within ?? []): PlanRow[] => {
    const plan = state.delegationOffered && task.type === 'delegated' ? planOfTask(state, task.id) : undefined;
    const hasPlans = plan !== undefined && plansUnder(plan.sessionId, childTree).length > 0;
    const plans = hasPlans && (filter === 'subplanners' || task.id === expandedTaskId || planHolds(plan)) ? plansIn(plan, 1) : [];
    const subsOpen = (task.subtasks?.length ?? 0) > 0 && open(task);
    const own: PlanRow = { kind: 'task', key: task.id, fold: foldOf(hasPlans || (task.subtasks?.length ?? 0) > 0, plans.length > 0 || subsOpen), task, parent, ...(entry ? { entry } : {}) };
    if (task.subtasks?.length && subsOpen) return [own, ...plans, ...task.subtasks.flatMap((sub) => taskRows(sub, task, undefined, shown))];
    // The ones its group is about are shown under it, folded as it is, and the one the cursor is on.
    const held = state.heldTask !== null && !shown.includes(state.heldTask) && holds(task, state.heldTask) && task.id !== state.heldTask ? [state.heldTask] : [];
    const within = [...shown, ...held].flatMap((id): PlanRow[] => {
      const at = taskPlacement(task.subtasks ?? [], id);
      return at ? [{ kind: 'task', key: id, fold: foldOf((at.task.subtasks?.length ?? 0) > 0, false), task: at.task, parent: at.parent ?? task }] : [];
    });
    return [own, ...plans, ...within];
  };
  const done = (sections: PlanSection[]): PlanView => ({ grouped: list.started, list, sections, rows: sections.flatMap(({ rows }) => rows) });

  if (!list.started) return done([{ heading: null, rows: state.tasks.flatMap((task) => taskRows(task, null)) }]);

  const every = list.groups.flatMap(({ rows }) => rows);
  // The cursor's own task is drawn wherever it moved, since the next key acts on it, and so is what is open: it is being read.
  const kept = every.filter(({ task }) => (state.heldTask !== null && holds(task, state.heldTask)) || open(task));
  const drawn = new Set<string>();
  const put = (rows: readonly PlanListRow<TaskView>[]): PlanRow[] => rows.flatMap((entry) => { drawn.add(entry.task.id); return taskRows(entry.task, null, entry); });
  const waits = list.waits.map((wait): PlanRow => ({ kind: 'wait', key: `wait:${wait.id}`, wait }));
  // A plan that is all over has nothing but that to show.
  const doneOpen = state.doneOpen ?? !(list.counts['needs-you'] || list.counts.running || list.counts.next);

  const left = filterPlanList(list, filter ?? undefined);
  const above = runningNote({ groups: left });
  const sections = left.map(({ id, rows, count }): PlanSection => {
    const loose = id === 'needs-you' && filter !== 'subplanners' ? waits : [];
    if (filter !== null && filter !== 'subplanners') return { heading: null, rows: [...put(rows), ...loose] };
    if (id !== 'done' || filter !== null) return { heading: `${heading(id, count)}${id === 'running' && above ? ` · ${above}` : ''}`, rows: [...put(rows), ...loose] };
    const note = doneNote(list);
    const fold: PlanRow = { kind: 'fold', key: 'group:done', open: doneOpen, label: `${heading(id, count)}${note ? ` · ${note}` : ''}` };
    return { heading: null, rows: [fold, ...put(doneOpen ? rows : kept.filter((entry) => rows.includes(entry)))] };
  });
  const out = kept.filter(({ task }) => !drawn.has(task.id));
  if (out.length > 0) sections.push({ heading: null, rows: put(out) });
  return done(sections);
}

export const planRows = (state: PlanViewInputs): readonly PlanRow[] => planView(state).rows;

type Cursor = PlanViewInputs & Pick<TuiState, 'selectedTask' | 'cursorLost'>;

/** The row the plan pane's cursor is on: none in an empty plan, or once the row it was on is gone. */
export function selectedPlanRow(state: Cursor): PlanRow | null {
  return state.cursorLost ? null : planRows(state)[state.selectedTask] ?? null;
}

/** Where a cursor that has not been anywhere starts: on the first task, not on a heading over open rows. */
export function firstRow(state: PlanViewInputs): number {
  const [first, next] = planRows(state);
  return first?.kind === 'fold' && first.open && next ? 1 : 0;
}

/** The task under the cursor; none on a heading, a wait of the run or a plan further down. */
export function selectedTaskRow(state: Cursor): TaskPlanRow | null {
  const row = selectedPlanRow(state);
  return row?.kind === 'task' ? row : null;
}

/** The top-level task a row stands under. */
function topTaskOf(rows: readonly PlanRow[], index: number): string | null {
  for (let i = index; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === 'task' && row.parent === null) return row.task.id;
    if (row.kind === 'fold' || row.kind === 'wait') return null;
  }
  return null;
}

/** The cursor on the row of this key, drawn for it where the list by itself would not; `top` is the task it stands under. */
function cursorOnKey(state: TuiState, key: string, top: string | null): TuiState | null {
  const task = state.tasks.some((one) => holds(one, key)) ? key : top;
  for (const heldTask of task === null ? [null] : [null, task]) {
    const tried = { ...state, heldTask, cursorLost: false };
    const index = planRows(tried).findIndex((row) => row.key === key);
    if (index >= 0) return { ...tried, selectedTask: index };
  }
  return null;
}

/** The cursor on none: the row that took its place is not the one the person chose, so no key acts on it. */
export const cursorOnNone = (state: TuiState, index: number): TuiState => {
  const loose = { ...state, heldTask: null, cursorLost: true };
  return { ...loose, selectedTask: Math.max(0, Math.min(index, planRows(loose).length - 1)) };
};

/** The cursor on one row. A task that was only drawn because the cursor stood on it goes where it belongs as the cursor leaves. */
export function cursorAt(state: TuiState, index: number): TuiState {
  const rows = planRows(state);
  const at = Math.max(0, Math.min(index, rows.length - 1));
  const key = rows[at]?.key;
  return (key === undefined ? null : cursorOnKey(state, key, topTaskOf(rows, at))) ?? { ...state, selectedTask: at };
}

/** One row up or down: from none, to the row on that side of where the cursor stood. */
export const cursorBy = (state: TuiState, by: 1 | -1): TuiState => cursorAt(state, state.selectedTask + (state.cursorLost && by > 0 ? 0 : by));

/** The cursor on a task, wherever it stands: one that is folded away or filtered out is drawn for it. */
export function cursorOnTask(state: TuiState, taskId: string): TuiState | null {
  return state.tasks.some((task) => holds(task, taskId)) ? cursorOnKey(state, taskId, null) : null;
}

/**
 * Where the cursor goes when the rows under it change: with its row, whatever
 * group that moved to, since the pane's keys act on whatever the cursor is on.
 * Once its row is gone it is on none, for a key that stops, skips or removes
 * must never reach a task the person did not put it on.
 */
export function keepCursor(before: TuiState, after: TuiState): TuiState {
  const was = planRows(before);
  const now = planRows(after);
  if (now === was) return after;
  const row = before.cursorLost ? undefined : was[before.selectedTask];
  const unused = !before.planUsed && before.focus !== 'plan' && before.selectedTask === firstRow(before);
  if (unused || (row === undefined && !before.planUsed)) return after.selectedTask === before.selectedTask && (unused || before.selectedTask === 0) ? { ...after, selectedTask: firstRow(after) } : after;
  if (row === undefined) return cursorOnNone(after, before.selectedTask);
  return cursorOnKey(after, row.key, topTaskOf(was, before.selectedTask)) ?? cursorOnNone(after, before.selectedTask);
}

/** What was open closed by the person: a cursor inside it goes to the row it was opened from. */
export function closeRow(before: TuiState, after: TuiState): TuiState {
  const rows = planRows(before);
  const key = selectedPlanRow(before)?.key;
  const top = key === undefined ? null : topTaskOf(rows, before.selectedTask);
  const open = before.expandedTaskId;
  // One of another family is not folded away: it stays where it is.
  const inside = top !== null && open !== null && (before.tasks.some((task) => task.id === top && holds(task, open)) || planOfTask(before, top)?.sessionId === open || before.childTree.some(({ sessionId }) => sessionId === open));
  const index = planRows({ ...after, heldTask: null }).findIndex((row) => row.key === key);
  return index >= 0 || !inside ? keepCursor(before, after) : cursorOnTask(after, top) ?? keepCursor(before, after);
}
