import type { ChildPlanEntry, RunTask, RunView } from '../services/SessionMessage';
import type { TreePlanRow } from '../models/TreeOverview';
import { afterAllReader } from '../services/AfterAll';
import { taskRefsOf } from '../services/TaskRefs';
import { walkPlan } from '../services/PlanTree';
import { NOT_STARTED, type TaskStatusKind } from './status';
import { taskRowView, type TaskRowSubject, type TaskRowView } from './view';

/**
 * How a plan's list reads on every surface: four groups, a person's turn
 * first, then what works, what comes next and what is over. A task, or the
 * subplanner of a delegated one, stands in exactly one of them, so a heading,
 * a filter and a count never disagree.
 */
export type PlanGroupId = 'needs-you' | 'running' | 'next' | 'done';

/** What the list can be narrowed to: a group, or the delegated tasks of all four. */
export type PlanListFilter = PlanGroupId | 'subplanners';

export const PLAN_GROUPS: readonly PlanGroupId[] = ['needs-you', 'running', 'next', 'done'];

export const PLAN_FILTER_LABELS: Readonly<Record<PlanListFilter, string>> = {
  'needs-you': 'Needs you', running: 'Running', next: 'Next', done: 'Done', subplanners: 'Subplanners',
};

/** What an empty choice says. */
export const PLAN_FILTER_EMPTY: Readonly<Record<PlanListFilter, string>> = {
  'needs-you': 'Nothing needs you.', running: 'Nothing is running.', next: 'Nothing is next.', done: 'Nothing is done yet.', subplanners: 'No subplanners.',
};

export function isPlanListFilter(value: unknown): value is PlanListFilter {
  return typeof value === 'string' && Object.hasOwn(PLAN_FILTER_LABELS, value);
}

/**
 * Why a row stands where it does, most urgent first; each belongs to one
 * group. `stuck` failed, or cannot go on until the person does something other
 * than answer it. `quiet` has printed nothing for a while, which is most often
 * long work, so it runs on and alarms nobody.
 */
const STANDINGS = {
  asks: 'needs-you', stuck: 'needs-you',
  runs: 'running', 'with-planner': 'running', quiet: 'running',
  waits: 'next',
  over: 'done',
} as const satisfies Record<string, PlanGroupId>;

export type PlanStanding = keyof typeof STANDINGS;

const ORDER = Object.keys(STANDINGS) as PlanStanding[];
const rankOf = (standing: PlanStanding): number => ORDER.indexOf(standing);

export function groupOf(standing: PlanStanding): PlanGroupId {
  return STANDINGS[standing];
}

/** What waits on the person below a row: how much, and the plan and task to open for the first of it. */
export interface AsksBelow { count: number; plan: ChildPlanEntry; taskId: string }

export interface PlanListRow<T> {
  task: T;
  row: TaskRowView;
  standing: PlanStanding;
  group: PlanGroupId;
  /** A delegated task: its row is its subplanner's. */
  subplanner: boolean;
  /** Its landed work is not in the user's branch yet. */
  unmerged: boolean;
  /** The unfinished tasks it waits for, by reference; only on a row that has not started. */
  waitsFor: readonly string[];
  /** When it last moved, in epoch milliseconds: 0 where nothing says. */
  since: number;
  /** What a plan below it left to the person. */
  asks?: AsksBelow;
  /** It stands here for one of its subtasks and not for itself, so a surface shows them. */
  forSubtask: boolean;
}

export interface PlanListGroup<T> { id: PlanGroupId; rows: readonly PlanListRow<T>[] }

export interface PlanList<T> {
  /** A plan nothing of has started is read by its stages, not by these groups. */
  started: boolean;
  /** All four, in order, empty ones too. */
  groups: readonly PlanListGroup<T>[];
  counts: Readonly<Record<PlanListFilter | 'all', number>>;
}

type PlanListTask<T> = TaskRowSubject & { title: string; subtasks?: readonly T[] };

export interface PlanListInput<T> {
  /** The plan, in its own order. */
  tasks: readonly T[];
  run: Pick<RunView, 'tasks' | 'escalations' | 'handoff' | 'runMerge'>;
  /** Every plan of the tree, as the surface was last told; absent where delegation is not offered, and then no row is a subplanner's. */
  plans?: readonly ChildPlanEntry[];
  /** The child plan `tasks` is of; absent for the session's own. */
  child?: ChildPlanEntry;
  context?: Pick<Parameters<typeof taskRowView>[1] & object, 'modes' | 'runnerScope'>;
}

/** What a run says of a task, past the plan. */
export type RunFacts = Partial<Pick<TaskRowSubject, 'status' | 'handoff' | 'idleSince' | 'completionReceived' | 'attaching' | 'runningLong' | 'awaitingApproval' | 'isolation' | 'mergeGate' | 'holdReason' | 'roomWait' | 'loopStranded' | 'continuable' | 'waitsForApproval' | 'attempted' | 'attemptUsage' | 'delegation' | 'verdict' | 'loopRound'>>;

/**
 * The plan's task with the run's word on everything status-only: a host sends
 * the plan when the plan changed, not on a status tick.
 */
export function withRunFacts<T extends TaskRowSubject>(task: T, run: RunFacts | undefined): T {
  return {
    ...task,
    status: run?.status ?? task.status,
    handoff: run ? run.handoff : task.handoff,
    idleSince: run?.idleSince ?? null,
    completionReceived: run?.completionReceived,
    attaching: run?.attaching,
    runningLong: run?.runningLong ?? null,
    awaitingApproval: run?.awaitingApproval ?? 0,
    isolation: run?.isolation ?? null,
    mergeGate: run?.mergeGate,
    holdReason: run?.holdReason,
    roomWait: run?.roomWait,
    loopStranded: run?.loopStranded === true,
    continuable: run?.continuable === true,
    waitsForApproval: run?.waitsForApproval === true,
    attempted: run?.attempted ?? task.attempted,
    ...(run?.attemptUsage ? { attemptUsage: run.attemptUsage } : {}),
    ...(run?.delegation ? { delegation: run.delegation } : {}),
    ...(run ? { verdict: run.verdict ?? task.verdict, loopRound: run.loopRound } : {}),
  };
}

/** The plans hanging from one plan, the one that stands for each task: a retried task's earlier ones lead nowhere. */
export function plansUnder(parent: string, plans: readonly ChildPlanEntry[]): ChildPlanEntry[] {
  const standing = new Map<string, ChildPlanEntry>();
  for (const plan of plans) {
    if (plan.parent !== parent) continue;
    const key = plan.taskId ?? plan.sessionId;
    const held = standing.get(key);
    if (!held || held.state === 'ended' || plan.state !== 'ended') standing.set(key, plan);
  }
  return [...standing.values()];
}

/** What a plan and every plan below it left to the person. */
export function asksBelow(plan: ChildPlanEntry, plans: readonly ChildPlanEntry[]): AsksBelow | undefined {
  const own = plan.leftToPerson ?? [];
  let found: AsksBelow | undefined = own[0] !== undefined ? { count: own.length, plan, taskId: own[0] } : undefined;
  for (const below of plansUnder(plan.sessionId, plans)) {
    const more = asksBelow(below, plans);
    if (more) found = { ...(found ?? more), count: (found?.count ?? 0) + more.count };
  }
  return found;
}

/** An awaiting task's reasons that are a question to the person; any other is work of theirs. */
const QUESTIONS: ReadonlySet<string | undefined> = new Set(['input', 'checkpoint', undefined]);

/** Where one task stands by its own word, its subtasks and any plan below it aside. */
function standingOf(task: TaskRowSubject, row: TaskRowView, facts: { listed: boolean; withPlanner: boolean; childOver: boolean }): PlanStanding {
  if (row.status === 'done' || row.status === 'skipped') return 'over';
  if (row.approvals) return 'asks';
  // Being redone by another task, or resuming by itself: a wait, and nobody's to end.
  if (row.redoneBy || row.resumes) return 'waits';
  if (row.status === 'failed' || row.status === 'awaiting') {
    // A plan that is over has nobody left to answer it: its own task above says what became of it.
    if (facts.childOver) return 'over';
    if (facts.withPlanner) return 'with-planner';
    return row.status === 'awaiting' && QUESTIONS.has(task.awaitingReason) ? 'asks' : 'stuck';
  }
  if (row.status === 'quiet') return 'quiet';
  if (row.status === 'running') return 'runs';
  if (facts.listed) return row.waitsForApproval ? 'asks' : 'stuck';
  return 'waits';
}

const millis = (at: string | undefined): number => (at ? Date.parse(at) || 0 : 0);

/** When its latest attempt ended or, while it is not over, began. */
function lastMoved(task: Pick<TaskRowSubject, 'attemptUsage'> & { verdict?: { decidedAt?: string } | null }): number {
  const attempt = task.attemptUsage?.at(-1);
  return millis(attempt?.endedAt ?? task.verdict?.decidedAt ?? attempt?.startedAt);
}

/** Two rows of one group; what this leaves equal stays in the plan's own order. */
function compare<T extends { order: number }>(a: PlanListRow<T>, b: PlanListRow<T>): number {
  switch (a.group) {
    case 'needs-you':
      if (a.standing !== b.standing) return rankOf(a.standing) - rankOf(b.standing);
      // Longest waiting first; one with no time known goes after those that have waited a known while.
      return a.since === b.since ? 0 : !a.since ? 1 : !b.since ? -1 : a.since - b.since;
    case 'running':
      return Number(a.standing === 'quiet') - Number(b.standing === 'quiet') || Number(b.subplanner) - Number(a.subplanner);
    case 'next': return 0;
    case 'done': return b.since - a.since || b.task.order - a.task.order;
  }
}

/** Only a delegated task's question goes to a planner first, and only the run's own list says who has it now. */
const planned = (task: TaskRowSubject): boolean => task.type === 'delegated' && task.status === 'awaiting_user' && task.awaitingReason === 'checkpoint';

/**
 * A plan's list. Pure: what waits on the person is read off the run's own list
 * of it (ADR-0053) and off what each plan below left to them (ADR-0056 M8), so
 * a question a planner still has is that planner's work and nobody's alarm.
 */
export function planList<T extends PlanListTask<T>>({ tasks, run, plans: tree, child, context = {} }: PlanListInput<T>): PlanList<T> {
  const plans = tree ?? [];
  const live = new Map([...walkPlan<RunTask>(run.tasks)].map(({ task }) => [task.id, task]));
  // Read with the run's statuses, since what is blocked or still waited for follows from them.
  const current = (level: readonly T[]): T[] => level.map((task) => ({ ...withRunFacts(task, live.get(task.id)), subtasks: current(task.subtasks ?? []) }));
  const plan = current(tasks);
  const every = [...walkPlan<T>(plan)].map(({ task }) => task);

  const own = (run.escalations ?? []).filter((wait) => !wait.plan);
  const idsOf = (mine: boolean): Set<string> => new Set(own.flatMap(({ withPlanner, task }) => (task && !withPlanner === mine ? [task.id] : [])));
  const listed = idsOf(true);
  const planners = idsOf(false);
  const childOver = child?.state === 'ended';
  const withPlanner = (task: TaskRowSubject): boolean => {
    // Below the root a failure is the subplanner's to deal with, and so is a question until it leaves it.
    if (child) return child.leftToPerson?.includes(task.id) !== true && (task.status === 'failed' || child.checkpoints?.includes(task.id) === true);
    return !listed.has(task.id) && (planners.has(task.id) || (run.escalations !== undefined && planned(task)));
  };
  const read = (task: T, parent?: T): { row: TaskRowView; standing: PlanStanding } => {
    const row = taskRowView(task, { ...context, tasks: plan, ...(parent ? { parent } : {}) });
    return { row, standing: standingOf(task, row, { listed: listed.has(task.id), withPlanner: withPlanner(task), childOver }) };
  };

  const over = new Set(every.filter(({ status }) => status === 'completed' || status === 'skipped').map(({ id }) => id));
  const refs = taskRefsOf(plan);
  const depsOf = afterAllReader(plan);
  // A child's work lands in its parent's by itself (ADR-0055), so that merge is not the person's to make.
  const merges = !child && (!!run.handoff || (run.runMerge?.landed.length ?? 0) > 0);
  const top = child?.sessionId ?? plans.find(({ depth }) => depth === 1)?.parent;
  const hanging = new Map(top === undefined ? [] : plansUnder(top, plans).map((entry) => [entry.taskId, entry]));

  const rows = plan.map((task, i): PlanListRow<T> => {
    const { row, standing: mine } = read(task);
    const subs = mine === 'over' ? [] : [...walkPlan<T>(task.subtasks ?? [])].map(({ task: sub }) => read(sub, task).standing).filter((of) => of !== 'over');
    const urgent = byStanding([mine, ...subs], (of) => of)[0]!;
    const subplanner = tree !== undefined && task.type === 'delegated';
    const below = subplanner && mine !== 'over' ? hanging.get(task.id) : undefined;
    const asks = below && asksBelow(below, plans);
    const standing = asks ? 'asks' : urgent;
    return {
      task: tasks[i]!, row, standing, group: groupOf(standing), subplanner, since: lastMoved(task),
      unmerged: merges && row.status === 'done' && task.isolation?.state === 'integrated',
      waitsFor: row.status === 'todo' ? depsOf(task).filter((id) => !over.has(id)).flatMap((id) => refs.get(id) ?? []) : [],
      forSubtask: standing !== mine && !asks,
      ...(asks ? { asks } : {}),
    };
  });

  const groups = PLAN_GROUPS.map((id): PlanListGroup<T> => ({ id, rows: rows.filter(({ group }) => group === id).sort(compare) }));
  const countOf = (id: PlanGroupId): number => rows.filter(({ group }) => group === id).length;
  return {
    started: every.some(({ status, attempted }) => attempted === true || !NOT_STARTED.has(status)),
    groups,
    counts: { all: rows.length, 'needs-you': countOf('needs-you'), running: countOf('running'), next: countOf('next'), done: countOf('done'), subplanners: rows.filter(({ subplanner }) => subplanner).length },
  };
}

/** The rows a filter leaves, by group; with none, all of them. An empty group is left out. */
export function filterPlanList<T>(list: PlanList<T>, filter: PlanListFilter | undefined): PlanListGroup<T>[] {
  return list.groups
    .filter(({ id }) => filter === undefined || filter === 'subplanners' || filter === id)
    .map(({ id, rows }) => ({ id, rows: filter === 'subplanners' ? rows.filter(({ subplanner }) => subplanner) : rows }))
    .filter(({ rows }) => rows.length > 0);
}

/** The filters a surface offers: always the same four, so none moves as work goes on, and subplanners where there are any. */
export function planListFilters(counts: PlanList<unknown>['counts'], on?: PlanListFilter): PlanListFilter[] {
  return [...PLAN_GROUPS, ...(counts.subplanners > 0 || on === 'subplanners' ? ['subplanners' as const] : [])];
}

/** How a plan below stands in its place under another: what its own row says, where the tree has been read for it, else what the tree told. */
export function planStanding(plan: ChildPlanEntry, row: Pick<TreePlanRow, 'status' | 'state' | 'tasks' | 'waitsFor'> | undefined, asks: boolean): { standing: PlanStanding; kind: TaskStatusKind; } {
  if (asks) return { standing: 'asks', kind: 'awaiting' };
  const state = row?.state ?? plan.state;
  if (state === 'ended') {
    // Its planner deals with a failure below it, so this asks for no one.
    if (row?.status === 'failed') return { standing: 'over', kind: 'failed' };
    return { standing: 'over', kind: row?.status === 'skipped' ? 'skipped' : 'done' };
  }
  const works = state === 'working' || (row?.tasks?.running ?? 0) > 0;
  if (row?.waitsFor && !works) return { standing: 'waits', kind: 'todo' };
  return { standing: 'runs', kind: 'running' };
}

/** Most urgent first; what is alike stays as it came. */
export function byStanding<T>(items: readonly T[], of: (item: T) => PlanStanding): T[] {
  return [...items].sort((a, b) => rankOf(of(a)) - rankOf(of(b)));
}

/** "Waits for #3, #7", or the first two and how many more. */
export function waitsForLabel(refs: readonly string[]): string | null {
  if (refs.length === 0) return null;
  return `Waits for ${refs.length > 3 ? `${refs.slice(0, 2).join(', ')} and ${refs.length - 2} more` : refs.join(', ')}`;
}
