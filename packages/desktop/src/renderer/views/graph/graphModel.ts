import type { RunTask, RunView, SurfacePlan, TaskRowAction, TaskRowSubject, TaskRowView, TaskType } from '@ordewell/core';
import {
  EMPTY_RUN, afterAllReader, waitsOnAll, holdLabel, loopRowParts, loopRoundOf, reduceRun, scriptTaskLine, taskRowView, taskStatusKind,
  type TaskStatusKind,
} from '@ordewell/core/plan-utils';
import { effortLabel, modelLabel, runnerName, statusLineOf, statusOf, type StatusLook } from '@ordewell/ui/design';
import type { SignInView } from '../../signIn';

/**
 * What the Plan graph draws, read once and purely (design W5): who waits for
 * whom ({@link planShape}), and what each card says ({@link graphNodes}).
 * Where a card sits is read from the shape, so a status change restyles a card
 * without moving anything.
 */

/** What kind of work a task is, past who does it. The card's description says it. */
export type BadgeKind = 'read-only' | 'research' | 'ops' | 'hitl' | 'delegated';
export type FlagKind = 'approval' | 'waits-for-approval' | 'conflict' | 'repair' | 'merge-gate' | 'usage-limit' | 'hold' | 'checkpoint';

export interface NodeBadge { kind: BadgeKind; label: string }
export interface NodeFlag { kind: FlagKind; label: string; title: string }

export interface LoopBadgeView {
  role: 'check' | 'body';
  /** "2/3" on a check; "#1" on a body task, for the check it runs for. The card draws the loop glyph before it. */
  label: string;
  title: string;
  /** The words a screen reader gets in place of the glyph. */
  spoken: string;
}

/**
 * Who does the task, for a card's foot.
 */
export type LaneView =
  | { kind: 'ai'; runner: string | null; model: string }
  | { kind: 'script'; command: string }
  | { kind: 'user' }
  | { kind: 'delegated'; counts: string | null };

export interface GraphNode {
  id: string;
  task: RunTask;
  row: TaskRowView;
  status: StatusLook;
  orderLabel: string;
  title: string;
  /** "Codex · gpt-5 · medium", for an AI task; null for any other. */
  assignment: string | null;
  lane: LaneView;
  /** The runner's own sign-in verdict, when it is signed out (ADR-0052). */
  signIn?: SignInView;
  badges: NodeBadge[];
  flags: NodeFlag[];
  loop: LoopBadgeView | null;
  /** The status line: the status word, then what qualifies it. */
  statusLine: string;
  /** The verdict's reason, for the status line's tooltip; null before there is one. */
  verdictReason: string | null;
  /** When the attempt that runs now started. */
  since: string | null;
  /** "3 subtasks", "Child plan · 2 of 4 done": what it holds, which the List shows. */
  holds: string | null;
  actions: readonly TaskRowAction[];
  /** Ids of the nodes this one depends on, and of those that depend on it. */
  dependsOn: string[];
  dependents: string[];
  /** Its column in the whole plan, from 1: one past the latest of its dependencies (design W5). */
  stage: number;
  /** The accessible name and the description of its edges. */
  label: string;
  description: string;
  /** Changes exactly when what the node draws changes, so a memoized node re-renders no more often. */
  viewKey: string;
}

export interface GraphContext {
  /** Mode lists by runner, for the row view's autonomy reading and a read-only mode's badge. */
  modesByRunner?: Record<string, readonly { id: string; autonomous?: boolean; readOnly?: boolean }[]>;
  /** Each signed-out agent, by runner id, so its card can name the way in. */
  signInByRunner?: Readonly<Record<string, SignInView>>;
  /** How the window names a runner, where it knows more than its id says: an account's name (ADR-0082). */
  nameOfRunner?: (id: string) => string;
  /** A handoff waits for Merge all, so a landed task is not yet merged into the user's branch. */
  handoffPending: boolean;
  now?: Date;
}

function assignmentOf(task: RunTask, nameOf: (id: string) => string): string | null {
  if (task.type !== 'ai') return null;
  const runner = task.assignedRunner ? nameOf(task.assignedRunner) : null;
  const effort = task.assignedModel?.thinkingEffort;
  return [runner, modelLabel(task.assignedModel), effort && effortLabel(effort)].filter(Boolean).join(' · ');
}

function laneOf(task: RunTask, row: TaskRowView): LaneView {
  if (row.kind === 'script') return { kind: 'script', command: scriptTaskLine(subjectOf(task)) };
  if (row.kind === 'delegated') return { kind: 'delegated', counts: row.delegated?.counts ?? null };
  if (task.type !== 'ai') return { kind: 'user' };
  return { kind: 'ai', runner: task.assignedRunner || null, model: modelLabel(task.assignedModel) };
}

type Modes = readonly { id: string; readOnly?: boolean }[];

function badgesOf(task: RunTask, row: TaskRowView, modes: Modes): NodeBadge[] {
  const badges: NodeBadge[] = [];
  // A run task says read-only only by its mode (ADR-0031); a research task is read-only by definition, so its own badge says both.
  const readOnly = task.type === 'ai' && modes.some((m) => m.readOnly && m.id === task.taskMode);
  if (readOnly && !row.research) badges.push({ kind: 'read-only', label: 'Read-only' });
  if (row.research) badges.push({ kind: 'research', label: 'Research' });
  if (row.kind === 'ops') badges.push({ kind: 'ops', label: 'Ops' });
  if (row.kind === 'delegated') badges.push({ kind: 'delegated', label: 'Delegated' });
  // A manual task is the user's whole, so only an AI task's human touchpoints are news.
  if (task.type === 'ai' && (task.autonomy === 'HITL' || task.sliceType === 'HITL')) {
    badges.push({ kind: 'hitl', label: 'HITL' });
  }
  return badges;
}

function laneWords(node: GraphNode): string {
  switch (node.lane.kind) {
    case 'ai': return [node.assignment ?? '', node.signIn ? 'signed out' : ''].filter(Boolean).join(', ');
    case 'script': return node.lane.command ? `script: ${node.lane.command}` : 'script';
    case 'user': return 'you do it';
    case 'delegated': return ['child plan', node.lane.counts].filter(Boolean).join(', ');
  }
}

function flagsOf(task: RunTask, row: TaskRowView): NodeFlag[] {
  const flags: NodeFlag[] = [];
  if (row.approvals) flags.push({ kind: 'approval', label: 'Approval', title: row.approvals });
  if (row.waitsForApproval) flags.push({ kind: 'waits-for-approval', label: 'Needs approval', title: row.waitsForApproval });
  if (task.awaitingReason === 'checkpoint') flags.push({ kind: 'checkpoint', label: 'Checkpoint', title: row.awaiting ?? 'Checkpoint' });
  if (row.conflict) flags.push({ kind: 'conflict', label: 'Conflict', title: ['Merge conflict', row.conflict.files].filter(Boolean).join(': ') });
  if (row.repairing) flags.push({ kind: 'repair', label: 'Repairing', title: 'A conflict repair is running' });
  if (row.mergeGate) flags.push({ kind: 'merge-gate', label: 'Merge gate', title: `Not merged into your branch yet: ${row.mergeGate.join(', ')}` });
  if (task.awaitingReason === 'usage-limit') flags.push({ kind: 'usage-limit', label: 'Usage limit', title: row.resumes ?? row.awaiting ?? 'Paused on a usage limit' });
  if (row.holdReason) flags.push({ kind: 'hold', label: 'On hold', title: holdLabel(row.holdReason) });
  if (row.roomWait) flags.push({ kind: 'hold', label: row.roomWait, title: row.roomWait });
  return flags;
}

function loopOf(task: RunTask, row: TaskRowView): LoopBadgeView | null {
  if (!row.loop) return null;
  const title = loopRowParts(row.loop).join('. ');
  if (row.loop.role === 'check') {
    if (!task.loop) return null;
    const round = Math.min(loopRoundOf(task), task.loop.maxRounds);
    return { role: 'check', label: `${round}/${task.loop.maxRounds}`, title, spoken: `loop round ${round} of ${task.loop.maxRounds}` };
  }
  return { role: 'body', label: row.loop.check, title, spoken: title };
}

/** The run folds a task's type as a string; the plan it was folded from only ever holds a TaskType. */
function subjectOf(task: RunTask): TaskRowSubject {
  return { ...task, type: task.type as TaskType, assignedModel: task.assignedModel ?? undefined };
}

function holdsOf(task: RunTask, row: TaskRowView): string | null {
  const count = task.subtasks.length;
  return [
    count > 0 && `${count} ${count === 1 ? 'subtask' : 'subtasks'}`,
    row.delegated && ['Child plan', row.delegated.counts].filter(Boolean).join(' · '),
  ].filter(Boolean).join(' · ') || null;
}

/** Each task's stage, from 1: one past the latest of its dependencies, so every line points right. */
function stagesOf(order: readonly string[], dependsOn: ReadonlyMap<string, readonly string[]>): Map<string, number> {
  const stage = new Map<string, number>();
  for (const id of order) stage.set(id, 1 + Math.max(0, ...dependsOn.get(id)!.map((dep) => stage.get(dep)!)));
  return stage;
}

/** Kahn's algorithm; the ids that remain are in, or behind, a cycle. */
function topologicalOrder(ids: readonly string[], deps: ReadonlyMap<string, readonly string[]>): { order: string[]; stuck: string[] } {
  const remaining = new Map(ids.map((id) => [id, deps.get(id)!.length]));
  const dependents = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of ids) for (const dep of deps.get(id)!) dependents.get(dep)!.push(id);
  const queue = ids.filter((id) => remaining.get(id) === 0);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of dependents.get(id)!) {
      const left = remaining.get(next)! - 1;
      remaining.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  return { order, stuck: order.length === ids.length ? [] : ids.filter((id) => !order.includes(id)) };
}

/**
 * The tasks to draw: the run's entry where it has one (the status stream is the
 * newer word), else the plan's own. A plan that has not started has no run
 * entries yet, and the List draws it from the plan alone, so the graph must too.
 */
export function graphTasks(plan: SurfacePlan | null, run: RunView): RunTask[] {
  if (!plan) return run.tasks;
  const held = new Map(run.tasks.map((t) => [t.id, t]));
  return reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan }).tasks.map((t) => held.get(t.id) ?? t);
}

/** Who waits for whom, and nothing of how any of it stands: a status change leaves it as it is. */
export interface PlanShape {
  /** Every task, dependencies first. */
  order: readonly string[];
  dependsOn: ReadonlyMap<string, readonly string[]>;
  dependents: ReadonlyMap<string, readonly string[]>;
  /** Each task's stage, from 1. */
  stage: ReadonlyMap<string, number>;
  /** The tasks that wait for all the others (ADR-0077). */
  afterAll: ReadonlySet<string>;
  /** A loop's body tasks, each with the check it runs for: they belong together, with no line back. */
  loopOf: ReadonlyMap<string, string>;
  /** Changes exactly when any of the above does. */
  key: string;
}

export function planShape(tasks: readonly RunTask[]): { ok: true; shape: PlanShape } | { ok: false; reason: string } {
  const top = tasks;
  const topIds = new Set(top.map((t) => t.id));
  // A dependency on a subtask is drawn on the top-level task that holds it: subtasks fold into their parent.
  const owner = new Map<string, string>();
  for (const task of top) {
    owner.set(task.id, task.id);
    const visit = (subs: readonly RunTask[]): void => subs.forEach((s) => { owner.set(s.id, task.id); visit(s.subtasks); });
    visit(task.subtasks);
  }
  const depsOf = new Map<string, string[]>();
  // "*" is drawn as the edges it stands for, as the scheduler reads it (ADR-0077).
  const read = afterAllReader(top);
  for (const task of top) {
    const deps = new Set<string>();
    for (const dep of read(task)) {
      const holder = owner.get(dep);
      if (holder && holder !== task.id && topIds.has(holder)) deps.add(holder);
    }
    depsOf.set(task.id, [...deps]);
  }
  const afterAll = new Set(top.filter(waitsOnAll).map((t) => t.id));
  const loopOf = new Map(top.flatMap((t) => (t.loop?.body ?? []).filter((id) => topIds.has(id)).map((id) => [id, t.id] as const)));
  const { order, stuck } = topologicalOrder(top.map((t) => t.id), depsOf);
  if (stuck.length > 0) {
    const refs = stuck.map((id) => `#${top.find((t) => t.id === id)!.order}`);
    return { ok: false, reason: `Tasks ${refs.join(', ')} depend on each other in a loop, so the graph cannot lay them out.` };
  }

  const stages = stagesOf(order, depsOf);
  const dependentsOf = new Map<string, string[]>(top.map((t) => [t.id, []]));
  for (const [id, deps] of depsOf) for (const dep of deps) dependentsOf.get(dep)!.push(id);

  return {
    ok: true,
    shape: {
      order, dependsOn: depsOf, dependents: dependentsOf, stage: stages, afterAll, loopOf,
      key: JSON.stringify([[...depsOf], [...loopOf], [...afterAll]]),
    },
  };
}

/** How a task stands, in one word. One that is done and landed still waits for Merge all. A card knows from its row that it is blocked; a line in a list goes by the task alone. */
export function statusOfTask(task: RunTask, handoffPending: boolean, kind: TaskStatusKind = taskStatusKind(task)): StatusLook {
  return statusOf(kind, { unmerged: kind === 'done' && handoffPending && task.isolation?.state === 'integrated' });
}

/** What each of `ids` draws. Only these are read in full, so a plan of hundreds costs what it shows. */
export function graphNodes(tasks: readonly RunTask[], shape: PlanShape, ids: readonly string[], ctx: GraphContext): GraphNode[] {
  const now = ctx.now ?? new Date();
  const taskOf = new Map(tasks.map((t) => [t.id, t]));
  const modes = (runner: string | undefined): readonly { id: string; autonomous?: boolean; readOnly?: boolean }[] =>
    (runner && ctx.modesByRunner?.[runner]) || [];

  return ids.flatMap((id) => {
    const task = taskOf.get(id);
    if (!task) return [];
    const runnerModes = modes(task.assignedRunner);
    const row = taskRowView(subjectOf(task), { tasks, modes: runnerModes });
    const status = statusOfTask(task, ctx.handoffPending, row.status);
    const orderLabel = row.orderLabel;
    const node: GraphNode = {
      id: task.id,
      task,
      row,
      status,
      orderLabel,
      title: task.title,
      assignment: assignmentOf(task, ctx.nameOfRunner ?? runnerName),
      lane: laneOf(task, row),
      ...(task.assignedRunner && ctx.signInByRunner?.[task.assignedRunner] ? { signIn: ctx.signInByRunner[task.assignedRunner] } : {}),
      badges: badgesOf(task, row, runnerModes),
      flags: flagsOf(task, row),
      loop: loopOf(task, row),
      statusLine: statusLineOf(row, status, task.idleSince, now),
      verdictReason: task.verdict?.reason || null,
      since: (row.running && task.attemptUsage?.at(-1)?.endedAt === undefined && task.attemptUsage?.at(-1)?.startedAt) || null,
      holds: holdsOf(task, row),
      actions: row.actions,
      dependsOn: [...shape.dependsOn.get(id)!],
      dependents: [...shape.dependents.get(id)!],
      stage: shape.stage.get(id)!,
      label: '',
      description: '',
      viewKey: '',
    };
    describe(node, (of) => `#${taskOf.get(of)!.order}`);
    return [node];
  });
}

/** A node's words for a screen reader, and the key of all it draws. */
function describe(node: GraphNode, refOf: (id: string) => string): void {
  node.label = `#${node.orderLabel} ${node.title}, ${node.statusLine.charAt(0).toLowerCase()}${node.statusLine.slice(1)}`;
  // The name is what the card is about; the description is what else it, or the List, says of the task.
  node.description = [
    `stage ${node.stage}`, describeEdges(node.dependsOn.map(refOf), node.dependents.map(refOf)),
    laneWords(node), node.signIn?.hint, ...node.badges.map((b) => b.label.toLowerCase()), node.loop?.spoken,
  ].filter(Boolean).join('; ');
  node.viewKey = JSON.stringify([
    node.status.id, node.statusLine, node.orderLabel, node.title, node.lane, node.description, node.badges.map((b) => b.label),
    node.verdictReason, node.since,
    node.flags.map((f) => [f.label, f.title]), node.loop?.label, node.stage, node.holds, node.actions,
  ]);
}

/** Past this many, a task's edges are counted and not named: nobody listens to seven hundred numbers. */
const MOST_NAMED = 8;

/** "depends on #1; #3 and #4 depend on it", or "no dependencies". */
export function describeEdges(dependsOn: readonly string[], dependents: readonly string[]): string {
  const named = (refs: readonly string[]): readonly string[] => (refs.length > MOST_NAMED ? [`${refs.length} tasks`] : refs);
  const list = (refs: readonly string[]): string =>
    refs.length <= 2 ? refs.join(' and ') : `${refs.slice(0, -1).join(', ')} and ${refs[refs.length - 1]}`;
  const parts = [
    dependsOn.length > 0 ? `depends on ${named(dependsOn).join(', ')}` : null,
    dependents.length > 0 ? `${list(named(dependents))} ${dependents.length === 1 ? 'depends' : 'depend'} on it` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join('; ') : 'no dependencies';
}
