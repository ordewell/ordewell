import type { ChildPlanEntry, RunTask, RunView } from '../services/SessionMessage';
import { isInterrupted, isInterruptedWait } from '../models/cutReasons';
import type { TreePlanRow } from '../models/TreeOverview';
import { afterAllReader } from '../services/AfterAll';
import { taskRefsOf } from '../services/TaskRefs';
import { walkPlan } from '../services/PlanTree';
import { endedShort, NOT_STARTED, resumeTime, type TaskStatusKind } from './status';
import { taskRowView, type TaskRowSubject, type TaskRowView } from './view';
import { onPerson } from './needsYou';
import { planProgressCount } from './progress';
import type { Escalation, EscalationKind } from '../services/escalations';

/**
 * How a plan's list reads on every surface: four groups, a person's turn
 * first, then what works, what comes next and what is over. A task, or the
 * subplanner of a delegated one, stands in exactly one of them, with its
 * subtasks; one that runs there still counts as running. What needs the person is the run's own list of it (ADR-0053) and
 * nothing else, so every number for it on a screen is the same one.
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

/** What waits on the person in the plans below a row: how much, and the plan and task to open for the first of it. */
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
  /** How much of what waits on the person is here: its own, its subtasks' and what the plans below it left. */
  waits: number;
  /** "2 questions", where more than one waits; of one, what nothing else on its row says: "yours to do". */
  waitsText: string | null;
  /** What a plan below it left to the person. */
  asks?: AsksBelow;
  /** Of a question its planner has and no person needs to answer, who answers it: "Its planner answers, paused until 10:12am". */
  answeredBy?: string;
  /** It stands here for one of its subtasks and not for itself. */
  forSubtask: boolean;
  /** How many run here: the task itself and its subtasks, also where the row stands under what needs the person. */
  runs: number;
  /** Its unfinished subtasks that belong to this group too or run, at any depth: a surface shows them under the row. */
  within: readonly string[];
  /** How many below it failed: in its subplanner's plan, or of its subtasks. */
  failedInside: number;
  /** How many of its subtasks a restart cut off (ADR-0081). A subplanner's plan is told only as counts, which say failed. */
  interruptedInside: number;
  /** "2 of 4": how far its subtasks are, or its subplanner's plan; null where it has neither. */
  progress: string | null;
}

export interface PlanListGroup<T> { id: PlanGroupId; rows: readonly PlanListRow<T>[] }

export interface PlanList<T> {
  /** A plan nothing of has started is read by its stages, not by these groups. */
  started: boolean;
  /** All four, in order, empty ones too. */
  groups: readonly PlanListGroup<T>[];
  /** What waits on the person and belongs to no row: the merge, the planner's own question. A surface draws each as a line of the first group. */
  waits: readonly Escalation[];
  /**
   * What each heading and filter says. `needs-you` is how much waits, so a row
   * with two questions is two; `running` is every task and subtask that runs,
   * wherever its row stands;
   * `all` is every task and subtask, as the plan's "n of m" is
   * ({@link planProgressCount}); `subplanners` those of every level.
   */
  counts: Readonly<Record<PlanListFilter | 'all', number>>;
}

type PlanListTask<T> = TaskRowSubject & { title: string; subtasks?: readonly T[] };

export interface PlanListInput<T> {
  /** The plan, in its own order. */
  tasks: readonly T[];
  run: Pick<RunView, 'tasks' | 'escalations' | 'handoff' | 'runMerge' | 'runSettings'>;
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

/** What waits on a row: an escalation's kind, with a failure a restart caused apart, since that one did not fail (ADR-0081). */
type RowWait = EscalationKind | 'interrupted';
const rowWait = (wait: Pick<Escalation, 'kind' | 'reason'>): RowWait => (isInterruptedWait(wait) ? 'interrupted' : wait.kind);

/** The waits that are a question to the person; any other is work of theirs, or a failure. */
const QUESTIONS: ReadonlySet<RowWait> = new Set<RowWait>(['approval', 'checkpoint', 'input']);
const FAILURES: ReadonlySet<RowWait> = new Set<RowWait>(['failed', 'out-of-rounds']);
/** Answered as a question is, though nothing has asked. */
const ANSWERED: ReadonlySet<RowWait> = new Set<RowWait>([...QUESTIONS, 'unapproved']);

/** What a single wait wants, where neither the task's status nor a button on its row says it. */
const ALONE: Partial<Record<RowWait, string>> = { 'by-hand': 'yours to do', 'no-prompt': 'nothing to run' };

function waitsText(kinds: readonly RowWait[]): string | null {
  if (kinds.length < 2) return (kinds[0] && ALONE[kinds[0]]) ?? null;
  const questions = kinds.filter((kind) => QUESTIONS.has(kind)).length;
  const failures = kinds.filter((kind) => FAILURES.has(kind)).length;
  const cut = kinds.filter((kind) => kind === 'interrupted').length;
  const other = kinds.length - questions - failures - cut;
  return [questions > 0 && `${questions} question${questions === 1 ? '' : 's'}`, failures > 0 && `${failures} failed`, cut > 0 && `${cut} interrupted`, other > 0 && `${other} waiting`].filter(Boolean).join(', ');
}

/** What an older daemon, which sends no list, leaves to be read off the task itself. */
function kindByStatus(task: TaskRowSubject, row: TaskRowView): RowWait | undefined {
  if (row.approvals) return 'approval';
  if (row.redoneBy || row.resumes) return undefined;
  if (row.status === 'failed' || row.status === 'interrupted') return row.status;
  if (row.status !== 'awaiting') return undefined;
  const why = task.awaitingReason;
  return why === undefined || why === 'turn-failed' ? 'input' : why === 'question-lost' ? 'checkpoint' : why;
}

/** Where one task stands by its own word, its subtasks and any plan below it aside. */
function standingOf(row: TaskRowView, facts: { waits: readonly RowWait[]; withPlanner: boolean; planOver: boolean }): PlanStanding {
  if (facts.waits.length > 0) return facts.waits.some((kind) => ANSWERED.has(kind)) ? 'asks' : 'stuck';
  if (row.status === 'done' || row.status === 'skipped') return 'over';
  const works = row.status === 'running' || row.status === 'quiet';
  // A plan that is over has nobody left to answer, mend or start any of it.
  if (facts.planOver && !works) return 'over';
  if (row.redoneBy || row.resumes) return 'waits';
  if (facts.withPlanner) return 'with-planner';
  // Failed or stopped, with nothing asked: another task is on it, and it goes on from there.
  return works ? (row.status === 'quiet' ? 'quiet' : 'runs') : 'waits';
}

/** Nothing but a free place keeps it from starting. */
function startable(task: TaskRowSubject, row: TaskRowView, waitsFor: readonly string[]): boolean {
  return row.status === 'todo' && waitsFor.length === 0 && !row.holdReason && !row.mergeGate && !row.waitsForApproval && !row.redoneBy && task.roomWait !== 'budget';
}

const millis = (at: string | undefined): number => (at ? Date.parse(at) || 0 : 0);

/** When its latest attempt ended or, while it is not over, began. */
function lastMoved(task: Pick<TaskRowSubject, 'attemptUsage'> & { verdict?: { decidedAt?: string } | null }): number {
  const attempt = task.attemptUsage?.at(-1);
  return millis(attempt?.endedAt ?? task.verdict?.decidedAt ?? attempt?.startedAt);
}

/** Two rows of one group; what this leaves equal stays in the plan's own order. */
function compare<T extends { id: string; order: number }>(a: PlanListRow<T>, b: PlanListRow<T>, ready: ReadonlySet<string>): number {
  switch (a.group) {
    case 'needs-you':
      if (a.standing !== b.standing) return rankOf(a.standing) - rankOf(b.standing);
      // Longest waiting first; one with no time known goes after those that have waited a known while.
      return a.since === b.since ? 0 : !a.since ? 1 : !b.since ? -1 : a.since - b.since;
    case 'running':
      // What went wrong first, though a planner has it: the one thing here worth a look.
      return Number(endedShort(b.row.status)) - Number(endedShort(a.row.status)) || Number(a.standing === 'quiet') - Number(b.standing === 'quiet') || Number(b.subplanner) - Number(a.subplanner);
    case 'next': return Number(ready.has(b.task.id)) - Number(ready.has(a.task.id));
    case 'done': return b.since - a.since || b.task.order - a.task.order;
  }
}

/** Only a delegated task's question goes to a planner first, and only the run's own list says who has it now. */
const planned = (task: TaskRowSubject): boolean => task.type === 'delegated' && task.status === 'awaiting_user' && task.awaitingReason === 'checkpoint';

/** Who answers a question that goes to a planner, and until when that one is paused by its wake-up guard (ADR-0029). */
export function plannerAnswers(pausedUntil?: number, now?: Date): string {
  return `Its planner answers${pausedUntil === undefined ? '' : `, paused until ${resumeTime(new Date(pausedUntil), now)}`}`;
}

const asksSomething = ({ awaitingReason }: TaskRowSubject): boolean => awaitingReason === 'checkpoint' || awaitingReason === 'input';

/** Every plan below one, at any level. */
const allUnder = (parent: string, plans: readonly ChildPlanEntry[]): ChildPlanEntry[] => plansUnder(parent, plans).flatMap((plan) => [plan, ...allUnder(plan.sessionId, plans)]);

/**
 * A plan's list. Pure: what waits on the person is read off the run's own list
 * of it (ADR-0053), which both adds a row to the first group and keeps one out
 * of it, and for a plan below the root off what its subplanner left to them
 * (ADR-0056 M8). So a question or a failure a planner still has is that
 * planner's work and nobody's alarm.
 */
export function planList<T extends PlanListTask<T>>({ tasks, run, plans: tree, child, context = {} }: PlanListInput<T>): PlanList<T> {
  const plans = tree ?? [];
  const live = new Map([...walkPlan<RunTask>(run.tasks)].map(({ task }) => [task.id, task]));
  // Read with the run's statuses, since what is blocked or still waited for follows from them.
  const current = (level: readonly T[]): T[] => level.map((task) => ({ ...withRunFacts(task, live.get(task.id)), subtasks: current(task.subtasks ?? []) }));
  const plan = current(tasks);
  const every = [...walkPlan<T>(plan)].map(({ task }) => task);
  const top = child?.sessionId ?? plans.find(({ depth }) => depth === 1)?.parent;
  const hanging = new Map(top === undefined ? [] : plansUnder(top, plans).map((entry) => [entry.taskId, entry]));

  const told = child ? undefined : run.escalations;
  const known = new Map(every.map((task) => [task.id, [] as RowWait[]]));
  const below = new Map<string, { kinds: RowWait[]; asks: AsksBelow }>();
  const loose: Escalation[] = [];
  const byId = new Map(plans.map((entry) => [entry.sessionId, entry]));
  /** The task of this plan a plan of the tree hangs from, however far down. */
  const holderOf = (sessionId: string): string | undefined => {
    const seen = new Set<string>();
    for (let at = byId.get(sessionId); at && !seen.has(at.sessionId); at = byId.get(at.parent)) {
      if (at.parent === top) return at.taskId;
      seen.add(at.sessionId);
    }
    return undefined;
  };
  for (const wait of onPerson(told)) {
    const holder = wait.plan ? holderOf(wait.plan.sessionId) : wait.task?.id;
    const own = holder === undefined ? undefined : known.get(holder);
    if (!own || !wait.task) { loose.push(wait); continue; }
    if (!wait.plan) { own.push(rowWait(wait)); continue; }
    const held = below.get(holder!);
    if (held) { held.kinds.push(rowWait(wait)); held.asks.count += 1; }
    else below.set(holder!, { kinds: [rowWait(wait)], asks: { count: 1, plan: byId.get(wait.plan.sessionId)!, taskId: wait.task.id } });
  }
  if (child?.state !== 'ended') for (const id of child?.leftToPerson ?? []) known.get(id)?.push('checkpoint');

  const planners = new Set((told ?? []).flatMap(({ withPlanner, plan: of, task }) => (withPlanner && task && !of ? [task.id] : [])));
  const planOver = child?.state === 'ended';
  const withPlanner = (task: T, row: TaskRowView): boolean => {
    // Below the root what failed or stopped is the subplanner's to deal with until it leaves it.
    if (child) return endedShort(row.status) || row.status === 'awaiting' || row.approvals !== null;
    return planners.has(task.id) || (told !== undefined && planned(task));
  };
  interface Read { task: T; row: TaskRowView; standing: PlanStanding; kinds: readonly RowWait[] }
  const read = (task: T, parent?: T): Read => {
    const row = taskRowView(task, { ...context, tasks: plan, ...(parent ? { parent } : {}) });
    const guessed = child || told ? undefined : kindByStatus(task, row);
    const kinds = guessed ? [guessed] : known.get(task.id) ?? [];
    return { task, row, kinds, standing: standingOf(row, { waits: kinds, withPlanner: withPlanner(task, row), planOver }) };
  };

  const over = new Set(every.filter(({ status }) => status === 'completed' || status === 'skipped').map(({ id }) => id));
  const refs = taskRefsOf(plan);
  const depsOf = afterAllReader(plan);
  const unfinishedDeps = (task: T): string[] => depsOf(task).filter((id) => !over.has(id)).flatMap((id) => refs.get(id) ?? []);
  // A child's work lands in its parent's by itself (ADR-0055), so that merge is not the person's to make.
  const merges = !child && (!!run.handoff || (run.runMerge?.landed.length ?? 0) > 0);
  const ready = new Set<string>();

  const rows = plan.map((task, i): PlanListRow<T> => {
    const own = read(task);
    const { row, standing: mine } = own;
    const subs = [...walkPlan<T>(task.subtasks ?? [])].map(({ task: sub }) => read(sub, task));
    const urgent = byStanding([own, ...subs.filter(({ standing: of }) => of !== 'over')], ({ standing: of }) => of)[0]!.standing;
    const subplanner = tree !== undefined && task.type === 'delegated';
    const untold = subplanner && told === undefined && mine !== 'over' ? hanging.get(task.id) : undefined;
    const guessed = untold && asksBelow(untold, plans);
    const left = guessed ? { asks: guessed, kinds: Array<RowWait>(guessed.count).fill('checkpoint') } : below.get(task.id);
    const standing = left ? 'asks' : urgent;
    const group = groupOf(standing);
    const works = (of: PlanStanding): boolean => groupOf(of) === 'running';
    const here = subs.filter(({ standing: of }) => of !== 'over' && (groupOf(of) === group || works(of)));
    const kinds = [...own.kinds, ...subs.flatMap((sub) => sub.kinds), ...(left?.kinds ?? [])];
    const waitsFor = row.status === 'todo' && mine !== 'over' ? unfinishedDeps(task) : [];
    if (mine === 'over' ? here.some((sub) => startable(sub.task, sub.row, unfinishedDeps(sub.task))) : startable(task, row, waitsFor)) ready.add(task.id);
    return {
      task: tasks[i]!, row, standing, group, subplanner, since: lastMoved(task), waitsFor,
      unmerged: merges && row.status === 'done' && task.isolation?.state === 'integrated',
      runs: [mine, ...subs.map(({ standing: of }) => of)].filter(works).length,
      waits: kinds.length, waitsText: waitsText(kinds),
      failedInside: row.delegated ? row.delegated.failed ?? 0 : subs.filter(({ row: of }) => of.status === 'failed').length,
      interruptedInside: subs.filter(({ row: of }) => of.status === 'interrupted').length,
      forSubtask: standing !== mine && !left, within: here.map(({ task: sub }) => sub.id),
      progress: row.delegated ? row.delegated.progress : subs.length > 0 ? `${subs.filter(({ row: of }) => of.status === 'done' || of.status === 'skipped').length} of ${subs.length}` : null,
      ...(left ? { asks: left.asks } : {}),
      ...(mine === 'with-planner' && row.status === 'awaiting' && asksSomething(task) ? { answeredBy: plannerAnswers(run.runSettings?.pausedUntil) } : {}),
    };
  });

  const groups = PLAN_GROUPS.map((id): PlanListGroup<T> => ({ id, rows: rows.filter(({ group }) => group === id).sort((a, b) => compare(a, b, ready)) }));
  const countOf = (id: PlanGroupId): number => rows.filter(({ group }) => group === id).length;
  const waits = rows.reduce((sum, { waits: here }) => sum + here, loose.length);
  return {
    // Only a run waits on the person, also one that could not get as far as its first task.
    started: waits > 0 || every.some(({ status, attempted }) => attempted === true || !NOT_STARTED.has(status)),
    groups, waits: loose,
    counts: {
      all: planProgressCount<T>(plan).total,
      'needs-you': waits,
      running: runsIn(rows), next: countOf('next'), done: countOf('done'),
      subplanners: rows.filter(({ subplanner }) => subplanner).length + rows.reduce((sum, { task, subplanner }) => {
        const at = subplanner ? hanging.get(task.id) : undefined;
        return at ? sum + allUnder(at.sessionId, plans).length : sum;
      }, 0),
    },
  };
}

const runsIn = (rows: readonly Pick<PlanListRow<unknown>, 'runs'>[]): number => rows.reduce((sum, { runs }) => sum + runs, 0);

/** What stands beside the heading of what runs: how much of it is drawn above, with the family that needs the person. */
export function runningNote(list: Pick<PlanList<unknown>, 'groups'>): string | null {
  const above = runsIn(list.groups.find(({ id }) => id === 'needs-you')?.rows ?? []);
  if (above === 0) return null;
  const all = runsIn(list.groups.flatMap(({ rows }) => rows)) === above;
  return `${all ? '' : `${above} `}under ${PLAN_FILTER_LABELS['needs-you']}`;
}

/** What stands beside the heading of what is over: the work that waits for merge, and what went wrong or never ran in it; null while there is none. */
export function doneNote(list: Pick<PlanList<unknown>, 'groups'>): string | null {
  const rows = list.groups.find(({ id }) => id === 'done')?.rows ?? [];
  const count = (of: (entry: PlanListRow<unknown>) => boolean): number => rows.filter(of).length;
  const unmerged = count((entry) => entry.unmerged);
  const failed = count(({ row }) => row.status === 'failed');
  const inside = rows.reduce((sum, { failedInside }) => sum + failedInside, 0);
  const cut = count(({ row }) => row.status === 'interrupted');
  const cutInside = rows.reduce((sum, { interruptedInside }) => sum + interruptedInside, 0);
  const notRun = count(({ row }) => !endedShort(row.status) && row.status !== 'done' && row.status !== 'skipped');
  return [
    unmerged > 0 && `${unmerged} wait${unmerged === 1 ? 's' : ''} for merge`, failed > 0 && `${failed} failed`,
    inside > 0 && `${inside} failed inside`, cut > 0 && `${cut} interrupted`, cutInside > 0 && `${cutInside} interrupted inside`, notRun > 0 && `${notRun} not run`,
  ].filter(Boolean).join(', ') || null;
}

/**
 * What a filter leaves, by group, each with the number its heading says; with
 * none, all of them. Running also keeps a row that needs the person while
 * something of it runs. A group with nothing to say is left out.
 */
export function filterPlanList<T>(list: PlanList<T>, filter: PlanListFilter | undefined): (PlanListGroup<T> & { count: number })[] {
  return list.groups
    .filter(({ id }) => filter === undefined || filter === 'subplanners' || filter === id)
    .map(({ id, rows }) => {
      if (filter === 'running') return { id, rows: list.groups.flatMap(({ rows: all }) => all.filter(({ runs }) => runs > 0)), count: list.counts.running };
      if (filter !== 'subplanners') return { id, rows, count: list.counts[id] };
      const left = rows.filter(({ subplanner }) => subplanner);
      if (id === 'running') return { id, rows: left, count: runsIn(list.groups.flatMap(({ rows: all }) => all.filter(({ subplanner }) => subplanner))) };
      return { id, rows: left, count: id === 'needs-you' ? left.reduce((sum, { waits }) => sum + waits, 0) : left.length };
    })
    .filter(({ id, rows, count }) => rows.length > 0 || (id === 'running' && count > 0) || (id === 'needs-you' && filter !== 'subplanners' && list.waits.length > 0));
}

/** The filters a surface offers: always the same four, so none moves as work goes on, and subplanners where there are any. */
export function planListFilters(counts: PlanList<unknown>['counts'], on?: PlanListFilter): PlanListFilter[] {
  return [...PLAN_GROUPS, ...(counts.subplanners > 0 || on === 'subplanners' ? ['subplanners' as const] : [])];
}

/** How a plan below stands in its place under another: what its own row says, where the tree has been read for it, else what the tree told. */
export function planStanding(plan: ChildPlanEntry, row: Pick<TreePlanRow, 'status' | 'state' | 'tasks' | 'waitsFor'> | undefined, asks: boolean, holder?: { status: string; verdict?: { reason?: string } | null }): { standing: PlanStanding; kind: TaskStatusKind; } {
  if (asks) return { standing: 'asks', kind: 'awaiting' };
  const state = row?.state ?? plan.state;
  if (state === 'ended') {
    // Its planner deals with a failure below it, so this asks for no one.
    // The tree's row says only `failed`: the task it carries out, where a surface holds it, says a restart cut it.
    if (row?.status === 'failed') return { standing: 'over', kind: holder && isInterrupted(holder) ? 'interrupted' : 'failed' };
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
