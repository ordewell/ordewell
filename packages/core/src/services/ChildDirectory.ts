import { ambiguousPath, childPath, isWithin, ROOT_NODE, parentPath, type NodePath } from '../models/TreeEvent';
import { endNews, planCounts, planNews, refFromRoot, taskRows, TREE_LIMITS, treeWords, type TreeOverview, type TreeOverviewRefused, type TreePlanRow } from '../models/TreeOverview';
import { flattenTasks, type LegacyPlanState, type Task } from '../models/Task';
import { createHash } from 'crypto';
import { REPLY, type Escalation } from './escalations';
import type { TaskLogLocation } from '../utils/taskLogStore';
import type { TreeLedger, TreeNode } from './TreeLedger';
import { CHILD_PLAN_ENDED } from './childPlanText';
import { surfacePlan, type ChildControlOutcome, type ChildMessageOutcome, type ChildPlanEntry, type ChildPlanView, type ChildTaskControl, type LimitReset, type SessionMessage, type SessionNotice } from './SessionMessage';
import { nodeText, parsePlanPath } from '../models/Handoff';
import { EMPTY_RUN, reduceRun } from './runView';
import { goneTaskText, type TaskNumbers } from './TaskNumbers';
import { resolveTaskRef } from './TaskRefs';

export const CHILD_ENDED = { ok: false, code: 'view_only', message: `${CHILD_PLAN_ENDED} Continue its task to speak to it.` } as const;

/** A fresh retry let this one go or its task left the plan, so a Continue would not reach it. */
const CHILD_LET_GO = { ok: false, code: 'view_only', message: 'This child plan has ended and its task no longer leads to it, so it only reads.' } as const;

/** What became of a stop of a task below: `ref` is the task as the root names it. */
export type BelowStop = { ok: true; message: string; ref: string; task: Task } | { ok: false; message: string };

export type ChildFrame = SessionMessage | SessionNotice;
type ChildListener = (frame: ChildFrame) => void;

/** A child with a live Session, as it seats itself on opening. */
export interface SeatedChild {
  sessionId: string;
  taskId: string;
  title: string;
  /** Its subplanner is in a turn, or one holds the conversation. */
  working(): boolean;
  /** Why a person's message would be refused now. */
  refusal(): Extract<ChildMessageOutcome, { ok: false }> | null;
  view(): Omit<ChildPlanView, 'child'>;
  hear(text: string): ChildMessageOutcome;
  /** Its plan's tasks as they stand. */
  tasks(): readonly Task[];
  /** The numbers its plan gave. */
  numbers?(): TaskNumbers;
  /** What it cannot go on without that its own plan shows, in a few words. */
  waitsFor(): string | undefined;
  /** What a task of its plan asks at a checkpoint now. */
  question(taskId: string): string | undefined;
  /** The usage limits its plan stands still on, those of the plans below it too; null while something of it is at work. */
  limits(): readonly LimitReset[] | null;
  /** Its tasks waiting at a checkpoint now, each one {@link ChildPlanHandle.control} can answer. */
  checkpoints(): string[];
  /** Those its own planner leaves to a person (ADR-0053). */
  leftToPerson(): string[];
  node(): NodePath;
  /** `by`: a person, unless a planner over it asks, which only stops. */
  control(taskId: string, control: ChildTaskControl, by?: 'person' | 'above'): Promise<ChildControlOutcome>;
}

/** The root, as the directory reads it. */
export interface ChildDirectoryHost {
  rootSessionId(): string;
  /** The tree's ledger, or null for a session that has never delegated: a flat run opens none. */
  ledger(): Promise<TreeLedger | null>;
  rootTask(taskId: string): Task | undefined;
  /** The root's own plan, as {@link SeatedChild} says it of a child's. */
  root(): { goal: string; tasks: readonly Task[]; question(taskId: string): string | undefined };
  /** A child's saved file: called only with an id the ledger names. */
  saved(sessionId: string): { meta: { goal: string }; plan: LegacyPlanState } | null;
  logLocation(sessionId: string): TaskLogLocation;
}

/** A plan the tree stands on, and the task of the plan above that leads to it. */
interface StandingPlan {
  entry: ChildPlanEntry;
  task: Task;
  /** The plan that holds `task`. */
  tasks: readonly Task[];
}

/** The plans one plan's tasks lead to, by session. */
type LedPlans = ReadonlyMap<string, Pick<StandingPlan, 'task' | 'tasks'>>;

/** What starts the id of an escalation below the root, whose task is no task of the root's. */
export const BELOW_WAIT = 'below:';

/** One wait of one task: a later question, or the same one asked again, is another. */
function waitId(sessionId: string, task: Readonly<Task>, question: string): string {
  return `${BELOW_WAIT}${sessionId}:${task.id}:${task.waitsEnded ?? 0}:${createHash('sha256').update(question).digest('hex').slice(0, 12)}`;
}

/** How many plans hang below each, by session. */
function plansBelow(plans: readonly StandingPlan[]): Map<string, number> {
  const above = new Map(plans.map(({ entry }) => [entry.sessionId, entry.parent]));
  const hanging = new Map<string, number>();
  for (const { entry } of plans) for (let up = above.get(entry.sessionId); up !== undefined; up = above.get(up)) hanging.set(up, (hanging.get(up) ?? 0) + 1);
  return hanging;
}

/** One child plan, once the directory has found it in this tree. */
export interface ChildPlanHandle {
  entry(): ChildPlanEntry;
  view(): ChildPlanView;
  /** Every frame of its stream from now on, across a Continue that reseats the same id. */
  watch(listener: ChildListener): () => void;
  message(text: string): ChildMessageOutcome;
  /** On this plan's own task, as its subplanner: never its parent's, whatever the id names there. */
  control(taskId: string, control: ChildTaskControl): Promise<ChildControlOutcome>;
  logLocation(): TaskLogLocation;
}

// Nobody can answer these from a child's stream: its subplanner's approvals go by its allowlist (ADR-0056 M8).
const ROOT_ONLY: ReadonlySet<ChildFrame['type']> = new Set(['approval_request', 'approval_settled', 'approval_decided']);

/**
 * Every plan below one root, for a surface (ADR-0055 D20): the one place a
 * client's id is checked, against the tree's ledger, before anything is read
 * under it. Seating decides what a child is now; the ledger, what the tree
 * holds; a child's own file, what one with no Session left says.
 */
export class ChildDirectory {
  private readonly seats = new Map<string, SeatedChild>();
  private readonly watchers = new Map<string, Set<ChildListener>>();
  private readonly listeners = new Set<() => void>();
  // What an ended plan leads to stays as its file has it until a Continue seats it again.
  private readonly endedLinks = new Map<string, LedPlans>();
  // A file is only read for what no longer has a Session, and an ended child's title stays.
  private readonly titles = new Map<string, string>();
  private told = '';
  private telling = false;

  constructor(private readonly host: ChildDirectoryHost) {}

  /** The child is there until the returned call: a later opening of its id has seated its own by then. */
  seat(child: SeatedChild): () => void {
    this.seats.set(child.sessionId, child);
    this.endedLinks.delete(child.sessionId);
    this.titles.set(child.sessionId, child.title);
    this.changed();
    return () => {
      if (this.seats.get(child.sessionId) !== child) return;
      this.seats.delete(child.sessionId);
      this.changed();
    };
  }

  publish(sessionId: string, frame: ChildFrame): void {
    if (ROOT_ONLY.has(frame.type)) return;
    for (const listener of this.watchers.get(sessionId) ?? []) listener(frame);
    this.changed();
  }

  /** A frame can come per token, so what changed is read once a tick, and only said when it did. */
  private changed(): void {
    if (this.telling || this.listeners.size === 0) return;
    this.telling = true;
    setImmediate(() => {
      this.telling = false;
      const now = JSON.stringify([...this.seats.values()].map((child) => [child.sessionId, child.working(), child.refusal(), child.checkpoints(), child.leftToPerson(), child.limits()]));
      if (now === this.told) return;
      this.told = now;
      for (const listener of [...this.listeners]) listener();
    });
  }

  /** See {@link SeatedChild.limits}; null for a child with no Session, which none of this holds up. */
  limitsOf(sessionId: string): readonly LimitReset[] | null {
    return this.seats.get(sessionId)?.limits() ?? null;
  }

  /** Called as what {@link list} would answer may have moved. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * The questions below the root that only a person will answer now, for the
   * root's one list (ADR-0053): each its subplanner read and left. One a
   * subplanner took to the plan above in its own words waits there instead.
   */
  waitsOnPerson(): Escalation[] {
    return [...this.seats.values()].flatMap((seat) => {
      if (seat.refusal()?.code === 'view_only') return [];
      const node = seat.node();
      return this.leftIn(seat).flatMap((taskId): Escalation[] => {
        const task = flattenTasks([...seat.tasks()]).find((one) => one.id === taskId);
        const question = seat.question(taskId);
        if (!task || question === undefined) return [];
        const ref = refFromRoot(node, seat.tasks(), taskId);
        const delegated = task.type === 'delegated';
        return [{
          id: waitId(seat.sessionId, task, question),
          kind: 'checkpoint',
          task: { id: taskId, ref, title: task.title },
          plan: { sessionId: seat.sessionId, node: nodeText(node), titles: this.titlesTo(node) },
          reason: `${delegated ? `The child plan of ${ref} asks` : 'Checkpoint'}: ${question} Its subplanner has not answered it.`,
          // A subplanner's yes takes the words itself.
          options: [{ id: 'approve', label: 'Approve', ...(delegated ? { note: 'optional' as const } : {}) }, ...(delegated ? [] : [REPLY]), { id: 'reject', label: 'Reject', note: 'required' }],
        }];
      });
    });
  }

  /**
   * A person's answer to one of {@link waitsOnPerson}, on the plan that holds
   * it and under what its subplanner may do. Taken while the task still waits
   * at that very question, on the list or not: a planner may have taken it up
   * since the person read it, and they may still come first.
   */
  async answerWait(id: string, answer: string, reason?: string): Promise<{ ok: boolean; message: string }> {
    if (answer !== 'approve' && answer !== 'reject' && answer !== 'reply') return { ok: false, message: `"${answer}" is not an answer to this: use "approve", "reply" or "reject". Nothing was changed.` };
    for (const seat of this.seats.values()) {
      for (const taskId of seat.checkpoints()) {
        const task = flattenTasks([...seat.tasks()]).find((one) => one.id === taskId);
        const question = seat.question(taskId);
        if (!task || question === undefined || waitId(seat.sessionId, task, question) !== id) continue;
        const { ok, message } = await seat.control(taskId, { kind: 'checkpoint', answer, question, ...(reason ? { reason } : {}) });
        return { ok, message };
      }
    }
    return { ok: false, message: 'That question is not waiting any more. Nothing was changed.' };
  }

  private leftIn(seat: SeatedChild): string[] {
    const over = parentPath(seat.node());
    const above = over === ROOT_NODE ? this.host.root() : [...this.seats.values()].find((one) => one.node() === over);
    return above?.question(seat.taskId) === undefined ? seat.leftToPerson() : [];
  }

  private titlesTo(node: NodePath): string[] {
    const seats = [...this.seats.values()];
    return seats.filter((seat) => isWithin(node, seat.node())).sort((a, b) => a.node().length - b.node().length).map(({ title }) => title);
  }

  async list(): Promise<ChildPlanEntry[]> {
    const tree = await this.host.ledger();
    return tree ? this.entries(tree) : [];
  }

  /**
   * How the plans below `here` are doing, one page of them, nearest first; with
   * `under`, how that one is, with its tasks and the plans below it. An ended
   * plan's file is opened for its row, and once more for the plans it leads to.
   * A plan no task of the tree leads to any more is left out: {@link list} keeps
   * it. Below the root every reference is written whole, `root/1/2:#3`, since a
   * short one there can also be read from the reader's own plan.
   */
  async overview({ here = ROOT_NODE, under, from = 1 }: { here?: NodePath; under?: string; from?: number } = {}): Promise<TreeOverview | TreeOverviewRefused> {
    const tree = await this.host.ledger();
    const plans = tree ? this.standing(tree) : [];
    const none = { refused: `${JSON.stringify(under)} names no plan below this one: read "tree" for those there are.` };
    if (!tree) return under === undefined ? { plans: [], from, total: 0, states: { working: 0, parked: 0, ended: 0 } } : none;
    const found = under === undefined ? undefined : this.sessionAt(tree, under, here);
    if (found && 'refused' in found) return found;
    const at = found && plans.find(({ entry }) => entry.sessionId === found.sessionId);
    if (under !== undefined && !at) return none;
    const reader = this.sessionOf(tree, here);
    const whole = here !== ROOT_NODE;
    const top = at?.entry.sessionId ?? reader;
    const above = new Map(plans.map(({ entry }) => [entry.sessionId, entry.parent]));
    const inside = (session: string, over: string): boolean => {
      for (let up = above.get(session); up !== undefined; up = above.get(up)) if (up === over) return true;
      return false;
    };
    const below = plans.filter(({ entry }) => inside(entry.sessionId, top)).sort((a, b) => a.entry.depth - b.entry.depth);
    const hanging = plansBelow(plans);
    const row = (plan: StandingPlan): TreePlanRow => this.planRow(tree, plan, hanging.get(plan.entry.sessionId) ?? 0, reader, whole);
    const page = below.slice(from - 1, from - 1 + TREE_LIMITS.plans);
    const next = from + page.length;
    const states = { working: 0, parked: 0, ended: 0 };
    for (const { entry } of below) states[entry.state] += 1;
    const nodes = new Map(plans.map(({ entry }) => [entry.sessionId, entry.node]));
    return {
      ...(whole ? { whole: true as const } : {}),
      ...(at ? { at: row(at), ...taskRows(at.entry.node, whole, this.tasksIn(at.entry.sessionId) ?? [], (task) => (task.type === 'delegated' && task.runnerSessionId ? nodes.get(task.runnerSessionId) : undefined)) } : {}),
      plans: page.map(row),
      from,
      total: below.length,
      ...(page.length > 0 && next <= below.length ? { next } : {}),
      states,
    };
  }

  /**
   * Stop the task `written` names in a plan below `here`, `1/2:#3`: its own plan
   * carries it out and its subplanner is told (ADR-0055 D20). A delegated task
   * takes the plan below it along. Null where nothing was ever below: there a
   * path is only a reference that names no task.
   */
  async stopTask(written: string, here: NodePath, by: 'person' | 'above'): Promise<BelowStop | null> {
    const across = parsePlanPath(written);
    const tree = await this.host.ledger();
    if (!across || !tree) return null;
    const found = this.sessionAt(tree, across.path, here);
    if (!found) return { ok: false, message: `${JSON.stringify(written)} names no plan below this one: read "tree" for those there are.` };
    if ('refused' in found) return { ok: false, message: found.refused };
    const { sessionId } = found;
    const node = this.nodeNow(tree, sessionId)!;
    const tasks = this.tasksIn(sessionId) ?? [];
    const task = resolveTaskRef(tasks, across.rest);
    const whole = here !== ROOT_NODE;
    const shown = whole ? node : nodeText(node);
    const gone = task ? undefined : goneTaskText(this.numbersIn(sessionId), tasks, across.rest);
    if (gone) return { ok: false, message: `In the plan ${shown}, ${gone}` };
    if (!task) return { ok: false, message: `The plan ${shown} has no task ${JSON.stringify(across.rest)}: read "tree:${shown}" for those it has.` };
    const ref = refFromRoot(node, tasks, task.id, whole);
    const outcome = await this.seats.get(sessionId)?.control(task.id, { kind: 'stop' }, by) ?? CHILD_ENDED;
    if (!outcome.ok) return { ok: false, message: outcome.message };
    return { ok: true, ref, task, message: `Stopped ${ref} ${JSON.stringify(treeWords(task.title, TREE_LIMITS.goal))}${task.type === 'delegated' ? ' and the plan below it' : ''}. Its plan was told, and its subplanner decides what follows.` };
  }

  /**
   * The child a written path names to a reader at `here`, or why it names none,
   * or not one. From the root it may be under any opening of the reader, since
   * a Continue moves the reader and leaves its earlier children where they were;
   * the reader itself counts, so that a path naming both it and a child of its
   * own reaches neither.
   */
  private sessionAt(tree: TreeLedger, written: string, here: NodePath): { sessionId: string } | TreeOverviewRefused | undefined {
    const all = tree.below(ROOT_NODE);
    const reader = this.sessionOf(tree, here);
    const openings = here === ROOT_NODE ? [ROOT_NODE] : all.filter((node) => node.sessionId === reader).map((node) => node.path);
    const nodes = new Map(all.map((node) => [node.path, node]));
    const paths = isWithin(written, ROOT_NODE) ? [written] : [childPath(ROOT_NODE, written), childPath(here, written)];
    const named = [...new Set(paths)].filter((path) => openings.some((opening) => isWithin(path, opening))).flatMap((path) => nodes.get(path) ?? []);
    if (new Set(named.map(({ sessionId }) => sessionId)).size > 1) return { refused: ambiguousPath(written, named.map(({ path }) => path)) };
    if (named[0]?.sessionId === reader) return { refused: `${JSON.stringify(written)} is this plan itself: name its own tasks without a path.` };
    return named[0];
  }

  private sessionOf(tree: TreeLedger, node: NodePath): string {
    return node === ROOT_NODE ? this.host.rootSessionId() : tree.sessionOf(node);
  }

  /** A plan's tasks: a live one's as they stand, an ended one's from its file. */
  private tasksIn(sessionId: string): readonly Task[] | undefined {
    if (sessionId === this.host.rootSessionId()) return this.host.root().tasks;
    return this.seats.get(sessionId)?.tasks() ?? this.host.saved(sessionId)?.plan.tasks;
  }

  private numbersIn(sessionId: string): TaskNumbers | undefined {
    return this.seats.get(sessionId)?.numbers?.() ?? this.host.saved(sessionId)?.plan.taskNumbers;
  }

  /** Every plan a task still leads to, each with that task, in the order the tree opened them. */
  private standing(tree: TreeLedger): StandingPlan[] {
    const held = new Map<string, LedPlans>();
    const childrenOf = (session: string): LedPlans => {
      const known = held.get(session) ?? this.endedLinks.get(session);
      if (known) return known;
      const tasks = this.tasksIn(session);
      const led: LedPlans = new Map(flattenTasks([...tasks ?? []]).flatMap((task) => (task.type === 'delegated' && task.runnerSessionId ? [[task.runnerSessionId, { task, tasks: tasks ?? [] }] as const] : [])));
      held.set(session, led);
      if (tasks && session !== this.host.rootSessionId() && !this.seats.has(session)) this.endedLinks.set(session, led);
      return led;
    };
    const standing = new Set([this.host.rootSessionId()]);
    return this.entries(tree).flatMap((entry) => {
      const led = standing.has(entry.parent) ? childrenOf(entry.parent).get(entry.sessionId) : undefined;
      if (!led) return [];
      standing.add(entry.sessionId);
      return [{ entry, ...led }];
    });
  }

  private planRow(tree: TreeLedger, { entry, task, tasks: above }: StandingPlan, below: number, reader: string, whole: boolean): TreePlanRow {
    const { sessionId, node, parent, depth, state } = entry;
    const over = parentPath(node) ?? ROOT_NODE;
    const own = this.tasksIn(sessionId);
    const stated = task.budget?.tokens;
    const spent = tree.taskSpent(node);
    const budget = stated === undefined ? undefined : stated + tree.raisedOn(over, task.id);
    const limit = tree.reading(over, task.id, stated)?.limit;
    const estimated = tree.taskSpent(node, 'estimated') > 0 ? { estimated: true as const } : {};
    const waitsFor = state === 'ended' ? undefined : this.waitOf(entry, task.id);
    const news = (state === 'ended' ? endNews(task) : undefined) ?? (own && planNews(own, tree.boardOf(sessionId)));
    return {
      sessionId, node, parent, depth,
      taskId: task.id,
      task: refFromRoot(parent === reader ? ROOT_NODE : this.nodeNow(tree, parent) ?? over, above, task.id, whole),
      title: treeWords(task.title, TREE_LIMITS.goal),
      goal: treeWords(task.goal ?? task.title, TREE_LIMITS.goal),
      state,
      status: task.status,
      ...(own ? { tasks: planCounts(own) } : {}),
      ...(budget !== undefined ? { tokens: { spent, budget, left: Math.max(0, budget - spent), ...estimated } } : {}),
      ...(spent > 0 || limit !== undefined ? { used: { tokens: spent, ...(limit !== undefined ? { limit } : {}), ...estimated } } : {}),
      ...(waitsFor ? { waitsFor } : {}),
      ...(news ? { news } : {}),
      below,
    };
  }

  /** One plan's row as the root's own view has it. */
  private rowOf(tree: TreeLedger, sessionId: string): TreePlanRow | undefined {
    const plans = this.standing(tree);
    const plan = plans.find(({ entry }) => entry.sessionId === sessionId);
    return plan && this.planRow(tree, plan, plansBelow(plans).get(sessionId) ?? 0, this.host.rootSessionId(), false);
  }

  /** Its own question first, since only the plan above can end that wait. */
  private waitOf({ sessionId, parent, refused }: ChildPlanEntry, taskId: string): string | undefined {
    const asked = parent === this.host.rootSessionId() ? this.host.root().question(taskId) : this.seats.get(parent)?.question(taskId);
    if (asked !== undefined) return `the plan above to answer: ${JSON.stringify(treeWords(asked))}`;
    if (refused) return `what stopped it to change: ${JSON.stringify(treeWords(refused))}`;
    return this.seats.get(sessionId)?.waitsFor();
  }

  /** A session's node as the tree has it now, which a Continue moves. */
  private nodeNow(tree: TreeLedger, sessionId: string): NodePath | undefined {
    return sessionId === this.host.rootSessionId() ? ROOT_NODE : this.latest(tree).get(sessionId)?.path;
  }

  /** Null for anything the tree does not name, which is how an id from elsewhere, or a path, is refused. */
  async find(sessionId: string): Promise<ChildPlanHandle | null> {
    const tree = await this.host.ledger();
    if (!tree || !this.latest(tree).has(sessionId)) return null;
    const entry = () => this.entries(tree).find((child) => child.sessionId === sessionId)!;
    return {
      entry,
      view: () => {
        const row = this.rowOf(tree, sessionId);
        return { ...this.view(sessionId, entry()), ...(row ? { row } : {}) };
      },
      watch: (listener) => this.watch(sessionId, listener),
      message: (text) => this.seats.get(sessionId)?.hear(text) ?? this.ended(entry()),
      control: async (taskId, control) => (await this.seats.get(sessionId)?.control(taskId, control)) ?? this.ended(entry()),
      logLocation: () => this.host.logLocation(sessionId),
    };
  }

  private ended(child: ChildPlanEntry): typeof CHILD_ENDED | typeof CHILD_LET_GO {
    const task = child.taskId ? this.taskAbove(child.taskId, child.parent) : undefined;
    return task?.runnerSessionId === child.sessionId ? CHILD_ENDED : CHILD_LET_GO;
  }

  private view(sessionId: string, child: ChildPlanEntry): ChildPlanView {
    const seat = this.seats.get(sessionId);
    if (seat) return { child, ...seat.view() };
    const saved = this.host.saved(sessionId);
    if (!saved) return { child, plan: null, run: EMPTY_RUN };
    const plan = surfacePlan(saved.plan);
    return { child, goal: saved.meta.goal, plan, run: reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan }) };
  }

  private watch(sessionId: string, listener: ChildListener): () => void {
    const watching = this.watchers.get(sessionId) ?? new Set();
    this.watchers.set(sessionId, watching);
    watching.add(listener);
    return () => {
      watching.delete(listener);
      if (watching.size === 0 && this.watchers.get(sessionId) === watching) this.watchers.delete(sessionId);
    };
  }

  /** A Continue opens a new node for the same child: its latest opening stands for it. */
  private latest(tree: TreeLedger): Map<string, TreeNode> {
    return new Map(tree.below(ROOT_NODE).map((node) => [node.sessionId, node]));
  }

  private entries(tree: TreeLedger): ChildPlanEntry[] {
    const nodes = this.latest(tree);
    const owners = new Map<NodePath, string>(tree.below(ROOT_NODE).map((node) => [node.path, node.sessionId]));
    return [...nodes.values()].map((node) => {
      const above = parentPath(node.path);
      const parent = (above && owners.get(above)) ?? this.host.rootSessionId();
      const seat = this.seats.get(node.sessionId);
      const refusal = seat?.refusal();
      // Its Session lets go a moment after its attempt ends, and nothing it says then counts.
      const over = refusal?.code === 'view_only';
      const refused = refusal && !over ? refusal.message : undefined;
      const checkpoints = over ? [] : seat?.checkpoints() ?? [];
      const left = seat && !over ? this.leftIn(seat) : [];
      return {
        sessionId: node.sessionId,
        node: node.path,
        parent,
        ...(node.taskId ? { taskId: node.taskId } : {}),
        title: this.title(node, parent),
        depth: node.path.split('/').length - 1,
        state: !seat || over ? 'ended' : seat.working() ? 'working' : 'parked',
        ...(refused ? { refused } : {}),
        ...(checkpoints.length > 0 ? { checkpoints } : {}),
        ...(left.length > 0 ? { leftToPerson: left } : {}),
      };
    });
  }

  private title(node: TreeNode, parent: string): string {
    const known = this.titles.get(node.sessionId);
    if (known) return known;
    const found = node.taskId ? this.taskAbove(node.taskId, parent)?.title : undefined;
    const title = found ?? node.taskId ?? node.sessionId;
    if (found) this.titles.set(node.sessionId, found);
    return title;
  }

  private taskAbove(taskId: string, parent: string): Task | undefined {
    if (parent === this.host.rootSessionId()) return this.host.rootTask(taskId);
    return flattenTasks(this.host.saved(parent)?.plan.tasks ?? []).find((task) => task.id === taskId);
  }
}

