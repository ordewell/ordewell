import { childPath, isWithin, parentPath, ROOT_NODE, SESSION_RESERVE_CAP_TOKENS, SESSION_RESERVE_TOKENS, type NodePath, type TreeFact } from '../models/TreeEvent';
import type { TokenLimit } from '../models/TokenLimit';
import { BOARD_LIMITS, type BoardDraft, type BoardEntry } from '../models/Board';
import { spentTokens, type UsageRecord } from '../models/Usage';
import type { ScriptBody } from '../models/ScriptTask';
import type { EventStore } from './eventStore';
import { narrow, type Mandate, type MandateRefusal, type MandateRequest } from './Mandate';

export { SESSION_RESERVE_CAP_TOKENS, SESSION_RESERVE_TOKENS };

/** The calls a subplanner is kept to read what finished and write its report (ADR-0056 M5): the last two stay in flight as it stops. */
const REPORT_CALLS = 8;
/** The most of a node's limit its report is kept, so a small budget still pays for work. */
const REPORT_SHARE = 1 / 5;
/** Where a main subplanner stands with the person's limit: it waits for their answer, or had it. */
export type LimitState = 'asked' | 'continued' | 'stopped';

/** One node as the log leaves it. */
export interface TreeNode {
  path: NodePath;
  sessionId: string;
  taskId?: string;
  /** What this opening may spend of a budget its planner wrote, raises with it; null shares what is above it. */
  limit: TokenLimit;
  /** Its own, and what its closed children spent. */
  spent: number;
  /** Of `spent`, what no agent reported and Ordewell estimated; absent for none. */
  estimated?: number;
  /** What raises gave it: a grant to its task, which outlives this node (M5). */
  raised: number;
  /** What the person gave past their limit, each Continue: a grant to its task too. */
  given: number;
  /** How long it waited for the person at their limit, which is on no clock (M3). */
  waitedMs: number;
  limitState?: LimitState;
  open: boolean;
  /** Children it has ever opened: the next one's id. */
  opened: number;
  /** What was posted on its board, oldest first; absent on a node nothing was (ADR-0057 R8). */
  board?: BoardEntry[];
  /** The pins above it its planner was told, by reference (ADR-0057 R12). */
  told?: Set<string>;
}

/** Which of a node's sums is asked for: all it spent, or the part of it that is an estimate. */
type Spending = 'spent' | 'estimated';

export type TreeState = Map<NodePath, TreeNode>;

function parentOf(tree: TreeState, node: NodePath): TreeNode | undefined {
  const parent = parentPath(node);
  return parent === null ? undefined : tree.get(parent);
}

function addEstimate(node: TreeNode, tokens = 0): void {
  const estimated = (node.estimated ?? 0) + tokens;
  if (estimated > 0) node.estimated = estimated;
  else delete node.estimated;
}

/** The person answered: every plan that waited under `main` waited as long. */
function answered(tree: TreeState, main: TreeNode, state: LimitState, waitedMs = 0): void {
  main.limitState = state;
  if (waitedMs > 0) for (const node of tree.values()) if (node.open && isWithin(node.path, main.path)) node.waitedMs += waitedMs;
}

/** One fact on `tree`. It only does arithmetic: what to take from whom was decided as the fact was written. */
function applyFact(tree: TreeState, fact: TreeFact): void {
  const node = tree.get(fact.node);
  const parent = parentOf(tree, fact.node);
  switch (fact.kind) {
    case 'node_opened':
      tree.set(fact.node, { path: fact.node, sessionId: fact.sessionId, ...(fact.taskId !== undefined ? { taskId: fact.taskId } : {}), limit: parent ? fact.limit : null, spent: 0, raised: 0, given: 0, waitedMs: 0, open: true, opened: 0 });
      if (parent) parent.opened += 1;
      return;
    case 'node_closed':
      if (!node) return;
      node.open = false;
      if (parent) {
        parent.spent += node.spent;
        addEstimate(parent, node.estimated);
      }
      return;
    case 'tokens_spent':
      if (!node) return;
      node.spent += fact.tokens;
      addEstimate(node, fact.estimated);
      return;
    case 'budget_raised':
      if (!node) return;
      node.raised += fact.tokens;
      // Raised after it closed: granted to its task, whose next child is carved from it.
      if (node.open && node.limit !== null) node.limit += fact.tokens;
      return;
    case 'limit_reached':
      if (node) node.limitState = 'asked';
      return;
    case 'limit_continued':
      if (!node) return;
      node.given += fact.tokens;
      answered(tree, node, 'continued', fact.waitedMs);
      return;
    case 'limit_stopped':
      if (node) answered(tree, node, 'stopped', fact.waitedMs);
      return;
    // An older log's, from when a budget was held back from the plan above: a cap holds nothing back.
    case 'budget_taken':
    case 'reserve_kept':
    case 'limit_set':
      return;
    case 'board_posted':
      if (node) (node.board ??= []).push(fact.entry);
      return;
    case 'pins_told':
      if (node) for (const ref of fact.refs) (node.told ??= new Set()).add(ref);
  }
}

/** The tree a log holds (ADR-0058 S3). The live ledger is this same fold, so a restart cannot read otherwise. */
export function foldTree(facts: readonly TreeFact[]): TreeState {
  const tree: TreeState = new Map();
  for (const fact of facts) applyFact(tree, fact);
  return tree;
}

/** A budget as a surface shows it: what its task has spent, every child it has had counted, of the least that holds it. */
export interface BudgetReading {
  spent: number;
  limit: number;
}

/** One cap over a node: a budget its planner wrote for `node`, or the person's limit, which every main subplanner has whole. */
interface Cap {
  node: TreeNode;
  tokens: number;
  person: boolean;
}

/** The person's answer at their limit. `tokens` is an amount they typed in place of the same again. */
export type LimitAnswer = { go: true; tokens?: number } | { go: false };

/** What a claim holds until its attempt ends. */
export interface BudgetHold {
  /** Idempotent. */
  release(): void;
}

export type Carved = { ok: true; mandate: Mandate; budget: NodeBudget } | { ok: false; refusal: MandateRefusal };

/** One node's side of the ledger, as a Session spends it. */
export interface NodeBudget {
  readonly path: NodePath;
  readonly sessionId: string;
  readonly tree: TreeLedger;
  /** Why a new session may not start here, or null. Changes nothing: a claim's refusal is also asked with no claim to follow. */
  refusal(): string | null;
  /** What refuses a start is only what others under the same cap have in flight, so it is a wait: their end offers it again. */
  waitsForRoom(): boolean;
  /** In the claim's synchronous step, so concurrent claims each see the last one's. */
  hold(): BudgetHold;
  spent(record: UsageRecord, on: { taskId: string; attempt: number }): void;
  /** Why a subplanner's turn may not start, or null. One the person's limit leaves no room waits for them, and is not refused. */
  turnRefusal(): string | null;
  /** A turn is to start now: a cap with no room for it is reached. */
  turnAsked(): void;
  turnSpent(record: UsageRecord): void;
  /** What is ready cannot start and nothing here is live: wait for others' room, or the cap that refused it is reached. */
  outOfRoom(): void;
  /** Nothing here can go on, for this reason. Said once, until a raise. */
  stop(why: string): void;
  /** Why it stopped, or null: what a parent reads to end it `blocked`. */
  stoppedFor(): string | null;
  /** Why its tasks may spend nothing more though its subplanner still has a turn for its report, or null; `person` where the person stopped it at their limit. */
  workStopped(): WorkStop | null;
  /** The person has not answered at their limit: nothing starts in this whole subtree, and what ran is saved. */
  paused(): boolean;
  /** Tell `listener` what stopped, once until a raise, when its tasks have spent all but what is kept for the report. */
  onWorkStop(listener: (stop: WorkStop) => void): void;
  /** Tell `listener` each time the person's limit pauses this node, and each time their answer lets it go on. */
  onPause(listener: (paused: boolean) => void): void;
  /** Tell `listener` when what others held is free again and a start here waited for it. */
  onRoom(listener: () => void): void;
  /** Tell `listener` why, each time this node stops. Returns how to stop being told. */
  onStop(listener: (why: string) => void): () => void;
  /** Tell `listener` each time a raise takes: it only moves numbers, so what the node's Session starts again is its own. */
  onRaised(listener: () => void): void;
}

/** Its tasks may spend nothing more. */
export interface WorkStop {
  why: string;
  /** The person said to stop at their limit, so nothing but they can give it more. */
  person: boolean;
}

export interface TreeLedgerOptions {
  /** The floor of a session's reserve: {@link SESSION_RESERVE_TOKENS} unless a test works with smaller numbers. Its cap is five times it, {@link SESSION_RESERVE_CAP_TOKENS}. */
  sessionReserve?: number;
  /** The log refused a write. What it refused waits and goes with the next. */
  failed?: (err: unknown) => void;
}

const NOT_A_RAISE = 'A raise is a whole number of tokens, 1 or more.';
/** A task with none shares what the main subplanner above it has, which is the person's to give. */
const NO_BUDGET_TO_RAISE = 'That task has no token budget of its own to raise: it goes on inside the user\'s limit, which only they can lift.';

/** What a node is told when the person said to stop it at their limit. No number: a model cuts good work short, or fills the room, by one (ADR-0055 D19). */
const STOPPED_BY_PERSON = 'The person this run is for stopped it at the token limit they set for one subplanner.';

/** Why nothing starts while the person has not answered. */
export const WAITS_AT_THE_LIMIT = 'It waits for the user at their token limit for one subplanner: what ran is saved, and goes on once they say so.';

const taskKey = (parentSession: string, taskId: string): string => `${parentSession}\n${taskId}`;

function append<K, V>(index: Map<K, V[]>, key: K, value: V): void {
  const held = index.get(key);
  if (held) held.push(value);
  else index.set(key, [value]);
}

/** A node's level, as a refusal names it (ADR-0056 M4). */
const levelOf = (node: NodePath): number => node.split('/').length - 1;

/**
 * The budget ledger (ADR-0056 M5), the root's and shared down its tree. Every
 * read and decision is synchronous, as a claim is (ADR-0029); what is decided
 * goes to the log behind it, whole, in the order it was decided. Only budgets
 * are here: a child's mandate and what to spend it on are its Session's.
 *
 * A budget is a cap on what a node and everything below it spend, and holds
 * nothing back from the plans beside it. Each main subplanner, a child of the
 * root, is under the person's limit, whole for each, and only they lift it;
 * any node may be under one its planner wrote.
 *
 * What is live is held here and never logged: nothing is live after a restart.
 */
export class TreeLedger {
  /** A session's reserve before its node has seen a call, and never less. */
  private readonly reserveFloor: number;
  private readonly reserveCap: number;
  /** The largest call each node's own sessions reported, its subplanner's among them, from the log as the rest is: what sizes a session's reserve. */
  private readonly largestCall = new Map<NodePath, number>();
  /** The largest its subplanner's turns reported alone: what sizes a turn's. */
  private readonly largestTurnCall = new Map<NodePath, number>();
  private readonly failed: (err: unknown) => void;
  /** The last call each node's sessions reported: what is on its way is about as large. */
  private readonly lastCall = new Map<NodePath, number>();
  /** Sessions holding an allowance, by node. */
  private readonly live = new Map<NodePath, number>();
  private readonly listeners = new Map<NodePath, Set<(why: string) => void>>();
  private readonly raiseListeners = new Map<NodePath, () => void>();
  private readonly workStopListeners = new Map<NodePath, (stop: WorkStop) => void>();
  private readonly pauseListeners = new Map<NodePath, (paused: boolean) => void>();
  private readonly roomListeners = new Map<NodePath, () => void>();
  /** The nodes with something ready that only what others have in flight holds back. */
  private readonly waitingForRoom = new Set<NodePath>();
  /** Why each node's tasks may spend nothing more, and what its last turn may: `from` what it had spent as they stopped. A raise clears it. */
  private readonly workStops = new Map<NodePath, WorkStop & { from: number; allowance: number }>();
  /** When each main subplanner was paused, and until when: what no clock below it counts (M3). */
  private readonly pauses = new Map<NodePath, { from: number; to?: number }[]>();
  /** Tasks the person stopped with no process left to report: their next child opens for its report alone. By {@link taskKey}. */
  private readonly owedReport = new Set<string>();
  /** Why each stopped node did, which a raise clears (M5). */
  private readonly stopped = new Map<NodePath, string>();
  /** Open children by parent, oldest first. The tree only grows, by thousands over a run's life, and a usage record asks this. */
  private readonly openUnder = new Map<NodePath, Map<NodePath, TreeNode>>();
  /** Every opening of a session, oldest first: a Continue opens a new node for the same child (ADR-0055 D17). */
  private readonly openings = new Map<string, TreeNode[]>();
  /** Every child a parent's session opened for a task, in any of its openings, oldest first, by {@link taskKey}. */
  private readonly forTask = new Map<string, TreeNode[]>();
  private pending: TreeFact[] = [];
  private writing: Promise<void> | null = null;
  private failureSaid = false;

  private readonly tree: TreeState = new Map();

  private constructor(private readonly store: EventStore, private readonly limit: () => TokenLimit, options: TreeLedgerOptions) {
    this.reserveFloor = options.sessionReserve ?? SESSION_RESERVE_TOKENS;
    this.reserveCap = this.reserveFloor * (SESSION_RESERVE_CAP_TOKENS / SESSION_RESERVE_TOKENS);
    this.failed = options.failed ?? (() => undefined);
  }

  /**
   * Rebuild from the log, and from nothing else (ADR-0058 S3). A log with no
   * root gets one: this is the first carve of a tree. `limit` is the person's
   * for each main subplanner, read afresh each time, so a change of it holds
   * for those at work.
   */
  static async open(store: EventStore, root: { sessionId: string; limit: () => TokenLimit }, options: TreeLedgerOptions = {}): Promise<TreeLedger> {
    const ledger = new TreeLedger(store, root.limit, options);
    for await (const event of store.read(0)) ledger.apply(event);
    if (!ledger.tree.has(ROOT_NODE)) ledger.write({ kind: 'node_opened', node: ROOT_NODE, sessionId: root.sessionId, limit: null });
    return ledger;
  }

  /** One fact on the tree and on what answers for walking it. */
  private apply(fact: TreeFact): void {
    applyFact(this.tree, fact);
    if (fact.kind === 'tokens_spent' && fact.call) {
      for (const largest of fact.turn ? [this.largestCall, this.largestTurnCall] : [this.largestCall]) {
        if (fact.tokens > (largest.get(fact.node) ?? 0)) largest.set(fact.node, fact.tokens);
      }
    }
    const parent = parentPath(fact.node);
    if (fact.kind === 'node_closed' && parent !== null) this.openUnder.get(parent)?.delete(fact.node);
    if (fact.kind !== 'node_opened') return;
    const node = this.at(fact.node);
    append(this.openings, node.sessionId, node);
    if (parent === null) return;
    const above = this.tree.get(parent);
    if (above && node.taskId !== undefined) append(this.forTask, taskKey(above.sessionId, node.taskId), node);
    const open = this.openUnder.get(parent) ?? new Map<NodePath, TreeNode>();
    this.openUnder.set(parent, open);
    open.set(fact.node, node);
  }

  private write(fact: DistributiveOmit<TreeFact, 'at'>): void {
    const stamped = { ...fact, at: new Date().toISOString() } as TreeFact;
    this.apply(stamped);
    this.pending.push(stamped);
    this.flush();
  }

  /** What one step decides lands as one batch: the first await lets the step finish. */
  private flush(): void {
    this.writing ??= (async () => {
      await Promise.resolve();
      while (this.pending.length > 0) {
        const batch = this.pending;
        this.pending = [];
        try {
          await this.store.append(batch);
          this.failureSaid = false;
        } catch (err) {
          this.pending = [...batch, ...this.pending];
          if (!this.failureSaid) this.failed(err);
          this.failureSaid = true;
          break;
        }
      }
      this.writing = null;
    })();
  }

  /** The person's limit for each main subplanner, as it stands. */
  get personLimit(): TokenLimit {
    return this.limit();
  }

  /** Everything decided so far has been offered to the log. */
  async flushed(): Promise<void> {
    while (this.writing) await this.writing;
  }

  /** The Session holding the tree is closing. */
  async shutdown(): Promise<void> {
    await this.flushed();
    this.flush();
    await this.flushed();
    await this.store.close();
  }

  private at(node: NodePath): TreeNode {
    const found = this.tree.get(node);
    if (!found) throw new Error(`The tree has no node ${node}.`);
    return found;
  }

  /**
   * What one session at `node` holds for what it has in flight (M5): the call
   * on its way and the one after, each sized as the largest call this node has
   * seen, since a long context only grows. Never under the floor, which holds a
   * node that has seen none, nor over the cap, which keeps one outsized call from
   * holding a parent's whole budget.
   */
  private reserve(node: NodePath): number {
    return this.reserveOf(this.largestCall.get(node));
  }

  /**
   * What its subplanner's turn needs, sized by that planner's own calls: a
   * task's context is not the planner's, and one large call of a task that has
   * since passed must not refuse the turn that would report it.
   */
  private turnReserve(node: NodePath): number {
    return this.reserveOf(this.largestTurnCall.get(node));
  }

  /**
   * What tasks never spend of a cap: enough for the subplanner it is on to read
   * what finished and report it, sized by that planner's own calls, and at
   * least a turn.
   */
  private reportReserve({ node, tokens }: Cap): number {
    const calls = REPORT_CALLS * (this.largestTurnCall.get(node.path) ?? 0);
    return Math.max(this.turnReserve(node.path), Math.min(calls, Math.floor(tokens * REPORT_SHARE)));
  }

  private reserveOf(largest = 0): number {
    return Math.min(this.reserveCap, Math.max(this.reserveFloor, 2 * largest));
  }

  /** The main subplanner `path` is or is under; null at the root. */
  private mainOf(path: NodePath): TreeNode | null {
    const [root, main] = path.split('/');
    return main === undefined ? null : this.at(childPath(root, main));
  }

  /** What the person's limit leaves this opening of a main subplanner: their limit and every Continue, less what its task spent in the openings before. */
  private personCap(main: TreeNode): Cap | null {
    const limit = this.limit();
    if (limit === null) return null;
    const openings = main.taskId === undefined ? [main] : this.childrenFor(ROOT_NODE, main.taskId);
    const given = openings.reduce((total, node) => total + node.given, 0);
    const before = openings.reduce((total, node) => total + (node === main ? 0 : node.spent), 0);
    return { node: main, tokens: limit + given - before, person: true };
  }

  /** Every cap over `path`, its own first. */
  private capsOver(path: NodePath): Cap[] {
    const caps: Cap[] = [];
    for (let at: NodePath | null = path; at !== null && at !== ROOT_NODE; at = parentPath(at)) {
      const node = this.at(at);
      if (node.limit !== null) caps.push({ node, tokens: node.limit, person: false });
    }
    const main = this.mainOf(path);
    const person = main && this.personCap(main);
    return person ? [...caps, person] : caps;
  }

  private free({ node, tokens }: Cap): number {
    return tokens - this.subtreeSpent(node.path);
  }

  /** What the live sessions at `path` and below hold, each `each` of its node. */
  private inFlight(path: NodePath, each: (node: NodePath) => number): number {
    return [...this.live].reduce((total, [node, count]) => (count > 0 && isWithin(node, path) ? total + count * each(node) : total), 0);
  }

  /** The first cap over `path` with no room left for a session here beside the report's share, and what is live where `beside`. */
  private short(path: NodePath, beside: boolean): Cap | undefined {
    return this.capsOver(path).find((cap) => this.free(cap) - this.reportReserve(cap) - (beside ? this.inFlight(cap.node.path, (node) => this.reserve(node)) : 0) < this.reserve(path));
  }

  /** The cap that leaves no turn of `path`'s subplanner room; its own cap is what its report is kept from, so that share is no reason. */
  private shortOfTurn(path: NodePath): Cap | undefined {
    return this.capsOver(path).find((cap) => this.free(cap) - (cap.node.path === path ? 0 : this.reportReserve(cap)) < this.turnReserve(path));
  }

  /** The nearest node at `path` or above it whose tasks were stopped, and why. */
  private workStopOver(path: NodePath): WorkStop | undefined {
    for (let at: NodePath | null = path; at !== null; at = parentPath(at)) {
      const stop = this.workStops.get(at);
      if (stop) return stop;
    }
    return undefined;
  }

  private paused(path: NodePath): boolean {
    const main = this.mainOf(path);
    return main?.open === true && main.limitState === 'asked';
  }

  node(path: NodePath): NodeBudget {
    const { sessionId } = this.at(path);
    return {
      path,
      sessionId,
      tree: this,
      refusal: () => {
        if (this.paused(path)) return WAITS_AT_THE_LIMIT;
        const stop = this.workStopOver(path);
        if (stop) return stop.why;
        const cap = this.short(path, true);
        return cap ? `${this.whose(cap)} has no room for another task beside what is running and what is kept for the report.` : null;
      },
      waitsForRoom: () => !this.paused(path) && !this.workStopOver(path) && this.short(path, true) !== undefined && this.short(path, false) === undefined,
      hold: () => this.hold(path),
      spent: (record, { taskId, attempt }) => this.spend(path, record, { taskId, attempt }),
      turnRefusal: () => {
        if (this.paused(path)) return null;
        const last = this.workStops.get(path);
        if (last) return this.subtreeSpent(path) - last.from < last.allowance ? null : last.why;
        const cap = this.shortOfTurn(path);
        if (cap && !cap.person) return `${this.whose(cap)} has no room for another turn.`;
        // What is kept above is for the report of the plan stopped there, not for a turn below it.
        return this.workStopOver(path)?.why ?? null;
      },
      turnAsked: () => {
        if (this.paused(path)) return;
        const last = this.workStops.get(path);
        if (last) {
          if (this.subtreeSpent(path) - last.from >= last.allowance) this.spentOut(path);
          return;
        }
        const cap = this.workStopOver(path) ? undefined : this.shortOfTurn(path);
        if (cap) this.reached(cap);
      },
      turnSpent: (record) => this.spend(path, record, { turn: true }),
      outOfRoom: () => this.outOfRoom(path),
      stop: (why) => this.stopNode(path, why),
      stoppedFor: () => this.stopped.get(path) ?? null,
      onStop: (listener) => {
        const listeners = this.listeners.get(path) ?? new Set();
        this.listeners.set(path, listeners);
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      workStopped: () => this.workStops.get(path) ?? null,
      paused: () => this.paused(path),
      onWorkStop: (listener) => { this.workStopListeners.set(path, listener); },
      onPause: (listener) => { this.pauseListeners.set(path, listener); },
      onRoom: (listener) => { this.roomListeners.set(path, listener); },
      onRaised: (listener) => { this.raiseListeners.set(path, listener); },
    };
  }

  /** Whose room ran out, in words with no number: a model reads them (ADR-0055 D19). */
  private whose({ node, person }: Cap): string {
    return person ? 'The user\'s token limit for one subplanner' : `The token budget of level ${levelOf(node.path)}`;
  }

  /** Every node ever opened under `path`, closed ones too, nearest first: a reference outlives the child it names (ADR-0057 R1). */
  below(path: NodePath): TreeNode[] {
    return [...this.tree.values()].filter((node) => node.path !== path && isWithin(node.path, path));
  }

  /**
   * A node's board, every opening of one child's together: a Continue opens a
   * new node for the same child and its one plan (ADR-0055 D17).
   */
  board(path: NodePath): readonly BoardEntry[] {
    return this.boardOf(this.at(path).sessionId);
  }

  /** One child's board, closed or not: a fresh retry is a new child with a board of its own (ADR-0055 D15). */
  boardOf(sessionId: string): readonly BoardEntry[] {
    return (this.openings.get(sessionId) ?? []).flatMap((node) => node.board ?? []);
  }

  /** Keep what a script of `path`'s plan was started to do outside the repository, and at which depth (ADR-0056 M9). */
  effectStarted(path: NodePath, { taskId, title, body }: { taskId: string; title: string; body: ScriptBody }): void {
    this.write({ kind: 'effect_started', node: path, taskId, title, depth: path.split('/').length - 1, body });
  }

  /** Put an entry on `path`'s board, or null where that board is full. */
  post(path: NodePath, draft: BoardDraft): BoardEntry | null {
    // The user's words are never what a full board turns away: their number is the decision record's to limit.
    if (!draft.said && !draft.ends && this.board(path).filter((entry) => !entry.said && !entry.ends).length >= BOARD_LIMITS.entries) return null;
    const at = this.at(path);
    const entry: BoardEntry = { ...draft, node: path, id: (at.board?.length ?? 0) + 1, at: new Date().toISOString() };
    this.write({ kind: 'board_posted', node: path, entry });
    return entry;
  }

  has(path: NodePath): boolean {
    return this.tree.has(path);
  }

  /** The session `path` opened. */
  sessionOf(path: NodePath): string {
    return this.at(path).sessionId;
  }

  /** Every node the session at `path` has had, oldest first. */
  openingsOf(path: NodePath): NodePath[] {
    return (this.openings.get(this.sessionOf(path)) ?? []).map((node) => node.path);
  }

  /** The pins `path`'s planner was told, in any opening of its child (ADR-0057 R12). */
  pinsTold(path: NodePath): ReadonlySet<string> {
    return new Set((this.openings.get(this.at(path).sessionId) ?? []).flatMap((node) => [...node.told ?? []]));
  }

  /** `path`'s planner read these pins; one it had read already writes nothing. */
  tellPins(path: NodePath, refs: readonly string[]): void {
    const told = this.pinsTold(path);
    const news = refs.filter((ref) => !told.has(ref));
    if (news.length > 0) this.write({ kind: 'pins_told', node: path, refs: news });
  }

  /** What `path` and everything under it spent: a closed child is in its parent's `spent`, an open one still its own (M5). */
  subtreeSpent(path: NodePath, of: Spending = 'spent'): number {
    return (this.at(path)[of] ?? 0) + this.openChildren(path).reduce((sum, child) => sum + this.subtreeSpent(child.path, of), 0);
  }

  /** What a node's task has cost so far: this opening's subtree and every opening before it, since a report of the last alone reads as the whole (ADR-0056 M10). */
  taskSpent(path: NodePath, of: Spending = 'spent'): number {
    const node = this.at(path);
    const parent = parentPath(path);
    const earlier = parent === null || node.taskId === undefined ? 0 : this.spentOn(parent, node.taskId, of) - (node[of] ?? 0);
    return earlier + this.subtreeSpent(path, of);
  }

  /** The open node `sessionId` is, if any: what a reopen finds. */
  nodeOf(sessionId: string): NodeBudget | undefined {
    const found = this.openings.get(sessionId)?.find((node) => node.open);
    return found && this.node(found.path);
  }

  /** What every child `parent` opened for `taskId` has spent, closed ones included: a retry's budget is what they left (ADR-0056 M10). */
  spentOn(parent: NodePath, taskId: string, of: Spending = 'spent'): number {
    return this.childrenFor(parent, taskId).reduce((total, node) => total + (node[of] ?? 0), 0);
  }

  /** What raises gave every child `parent` opened for `taskId`: the tree granted it to the task, on top of its stated budget (ADR-0056 M5, M10). */
  raisedOn(parent: NodePath, taskId: string): number {
    return this.childrenFor(parent, taskId).reduce((total, node) => total + node.raised, 0);
  }

  /** What a task has spent of the least that caps it, every child it has had counted; undefined where nothing does. `stated` is its planner's budget. */
  reading(parent: NodePath, taskId: string, stated: number | undefined): BudgetReading | undefined {
    const children = this.childrenFor(parent, taskId);
    const limit = parent === ROOT_NODE ? this.limit() : null;
    const caps = [
      ...(stated !== undefined ? [stated + this.raisedOn(parent, taskId)] : []),
      ...(limit !== null ? [limit + children.reduce((total, node) => total + node.given, 0)] : []),
    ];
    return caps.length === 0 ? undefined : { spent: this.spentByTask(parent, taskId), limit: Math.min(...caps) };
  }

  /** What every child of a task has spent, with what is open below the one at work. */
  spentByTask(parent: NodePath, taskId: string, of: Spending = 'spent'): number {
    return this.childrenFor(parent, taskId).reduce((total, node) => total + (node.open ? this.subtreeSpent(node.path, of) : node[of] ?? 0), 0);
  }

  /** How long a task's children waited for the person at their limit (M3). */
  waitedOn(parent: NodePath, taskId: string): number {
    return this.childrenFor(parent, taskId).reduce((total, node) => total + node.waitedMs, 0);
  }

  /** How much of the time since `since` this node waited for the person at their limit, the wait under way with it (M3). */
  pausedSince(path: NodePath, since: number): number {
    const main = this.mainOf(path);
    return (main ? this.pauses.get(main.path) ?? [] : []).reduce((total, { from, to = Date.now() }) => total + Math.max(0, to - Math.max(from, since)), 0);
  }

  /** Under every opening of `parent`'s session: a Continue opens a new node for the same child, and what its tasks spent before stays spent (ADR-0055 D17, ADR-0056 M10). */
  private childrenFor(parent: NodePath, taskId: string): TreeNode[] {
    return this.forTask.get(taskKey(this.at(parent).sessionId, taskId)) ?? [];
  }

  /** Close the children of `parent` that `gone` picks by their task: no session is live in them, so what they hold would stay committed for good. */
  closeChildren(parent: NodePath, gone: (taskId: string | undefined) => boolean): void {
    for (const child of this.openChildren(parent)) if (gone(child.taskId)) this.close(child.path);
  }

  private hold(path: NodePath): BudgetHold {
    this.live.set(path, (this.live.get(path) ?? 0) + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const live = this.live.get(path) ?? 0;
        if (live > 0) this.live.set(path, live - 1);
        this.offerRoom(path);
      },
    };
  }

  /** Something in flight ended: what waited for its room looks again. */
  private offerRoom(path: NodePath): void {
    const main = this.mainOf(path);
    if (!main) return;
    for (const node of [...this.waitingForRoom]) {
      if (!isWithin(node, main.path)) continue;
      this.waitingForRoom.delete(node);
      const listener = this.roomListeners.get(node);
      if (listener) queueMicrotask(listener);
    }
  }

  private outOfRoom(path: NodePath): void {
    if (this.paused(path) || this.workStopOver(path)) return;
    const cap = this.short(path, false);
    if (cap) this.reached(cap);
    else this.waitingForRoom.add(path);
  }

  private openChildren(path: NodePath): TreeNode[] {
    return [...(this.openUnder.get(path)?.values() ?? [])];
  }

  /**
   * A child's mandate, and its place under what caps it (ADR-0056 M4, M5). One
   * synchronous step, so no session of a task can be opened twice.
   */
  carve(parent: NodePath, mandate: Mandate, request: MandateRequest, child: { sessionId: string; taskId: string }): Carved {
    const narrowed = narrow(mandate, request);
    if (!narrowed.ok) return narrowed;
    if (this.nodeOf(child.sessionId)) {
      return { ok: false, refusal: { level: request.level, field: 'limits.tokens', asked: 'a second start', there: 'a child already at work on it' } };
    }
    const path = childPath(parent, String(this.at(parent).opened + 1));
    this.write({ kind: 'node_opened', node: path, sessionId: child.sessionId, taskId: child.taskId, limit: request.tokens ?? null });
    if (this.owedReport.delete(taskKey(this.sessionOf(parent), child.taskId))) this.stopWork(path, { why: STOPPED_BY_PERSON, person: true });
    return { ok: true, mandate: narrowed.mandate, budget: this.node(path) };
  }

  /**
   * A raise of a budget a planner wrote (M5). It moves that budget alone: the
   * person's limit holds over it as it did, so a planner may give what it likes
   * inside it, with nobody asked. Null when it took; otherwise why not.
   */
  raise(path: NodePath, tokens: number): string | null {
    if (path === ROOT_NODE) return 'Only the user sets the limit of a subplanner.';
    if (!Number.isSafeInteger(tokens) || tokens < 1) return NOT_A_RAISE;
    const node = this.at(path);
    if (!node.open) return 'That child has closed, so nothing can raise its budget.';
    if (node.limit === null) return NO_BUDGET_TO_RAISE;
    if (this.workStops.get(path)?.person) return STOPPED_BY_PERSON;
    this.write({ kind: 'budget_raised', node: path, tokens });
    this.stopped.delete(path);
    this.workStops.delete(path);
    this.raiseListeners.get(path)?.();
    return null;
  }

  /**
   * More for a task whose child has closed, stating `stated`: a raise as an
   * open child's is, which the next carve of the task takes. Null when it took;
   * otherwise why not.
   */
  grant(parent: NodePath, taskId: string, tokens: number, stated: number | undefined): string | null {
    if (!Number.isSafeInteger(tokens) || tokens < 1) return NOT_A_RAISE;
    const last = this.childrenFor(parent, taskId).at(-1);
    if (!last) return 'That task has had no child, so its budget is what its task states: change that instead.';
    if (stated === undefined) return NO_BUDGET_TO_RAISE;
    const asks = stated + this.raisedOn(parent, taskId) + tokens - this.spentOn(parent, taskId);
    if (asks <= 0) return 'That raise leaves the task nothing to go on with: it has already spent more than it would then have been given.';
    this.write({ kind: 'budget_raised', node: last.path, tokens });
    return null;
  }

  /**
   * The person's word on a main subplanner's limit: `tokens` more for `taskId`,
   * or its report and no more. A Continue gives the same amount again from where
   * the task stands, whatever it ran past, so it always has the whole of it to go
   * on with. Kept on the task, so a restart between the question and the answer
   * loses neither. Null when it took; otherwise why not.
   */
  answerLimit(taskId: string, answer: LimitAnswer): string | null {
    const main = this.childrenFor(ROOT_NODE, taskId).at(-1);
    if (!main) return 'That task has had no subplanner, so it has reached no limit.';
    const waits = this.paused(main.path);
    const waitedMs = waits ? this.endPause(main.path) : 0;
    const alive = this.pauseListeners.has(main.path);
    if (!answer.go) {
      this.write({ kind: 'limit_stopped', node: main.path, waitedMs });
      if (alive) this.stopWork(main.path, { why: STOPPED_BY_PERSON, person: true });
      else this.owedReport.add(taskKey(this.sessionOf(ROOT_NODE), taskId));
      this.tellPause(main.path, false);
      return null;
    }
    // Given already, by an answer a crash cut short of the start it was for.
    this.letGoOn(main, main.limitState === 'continued' ? null : answer.tokens ?? this.limit() ?? 0, waitedMs);
    return null;
  }

  /** The person gives `taskId` more of their own accord, waiting at their limit or not: each time they say so counts. Null when it took; otherwise why not. */
  giveMore(taskId: string, tokens: number): string | null {
    if (!Number.isSafeInteger(tokens) || tokens < 1) return NOT_A_RAISE;
    const main = this.childrenFor(ROOT_NODE, taskId).at(-1);
    if (!main) return 'That task has had no subplanner, so it has reached no limit.';
    this.letGoOn(main, tokens, this.paused(main.path) ? this.endPause(main.path) : 0);
    return null;
  }

  /** `tokens` more from where the task stands, whatever it ran past; null gives nothing new. */
  private letGoOn(main: TreeNode, tokens: number | null, waitedMs: number): void {
    // A Stop whose report never opened is taken back by a later word.
    if (main.taskId !== undefined) this.owedReport.delete(taskKey(this.sessionOf(ROOT_NODE), main.taskId));
    const cap = this.personCap(main);
    const given = tokens === null || cap === null ? 0 : tokens + Math.max(0, -this.free(cap));
    this.write({ kind: 'limit_continued', node: main.path, tokens: given, waitedMs });
    this.tellPause(main.path, false);
  }

  /** The person's limit moved: a subplanner waiting at the old one goes on by itself where the new one has room, since that is their word too. */
  limitChanged(): void {
    for (const main of this.openChildren(ROOT_NODE)) if (this.paused(main.path)) this.lift(main);
  }

  private lift(main: TreeNode): void {
    const cap = this.personCap(main);
    if (cap && this.free(cap) - this.reportReserve(cap) < this.reserve(main.path)) return;
    this.write({ kind: 'limit_continued', node: main.path, tokens: 0, waitedMs: this.endPause(main.path) });
    this.tellPause(main.path, false);
  }

  private endPause(main: NodePath): number {
    const pause = this.pauses.get(main)?.at(-1);
    if (!pause || pause.to !== undefined) return 0;
    pause.to = Date.now();
    return pause.to - pause.from;
  }

  private tellPause(main: NodePath, paused: boolean): void {
    for (const [path, listener] of this.pauseListeners) if (isWithin(path, main)) queueMicrotask(() => listener(paused));
  }

  /**
   * A child ended, on confirmed close: what it spent is its parent's too (M5).
   * What is still open under it closes first, in the same step.
   */
  close(path: NodePath): void {
    if (!this.at(path).open) return;
    this.closeUnder(path);
    this.offerRoom(path);
  }

  private closeUnder(path: NodePath): void {
    for (const child of this.openChildren(path)) this.closeUnder(child.path);
    this.write({ kind: 'node_closed', node: path });
    this.live.delete(path);
    this.waitingForRoom.delete(path);
    for (const told of [this.listeners, this.raiseListeners, this.workStopListeners, this.pauseListeners, this.roomListeners]) told.delete(path);
  }

  private nearestOpen(path: NodePath): NodePath {
    for (let node: NodePath | null = path; node !== null; node = parentPath(node)) {
      if (this.at(node).open) return node;
    }
    return ROOT_NODE;
  }

  private spend(path: NodePath, record: UsageRecord, tag: { taskId?: string; attempt?: number; turn?: true }): void {
    const tokens = spentTokens(record);
    // One model call, not a sum across several, so it can size its node's reserve.
    const oneCall = record.aggregate !== true;
    if (tokens < 0 && record.estimate) {
      this.refund(path, -tokens);
      return;
    }
    if (tokens <= 0) return;
    // A runner winds down after its attempt: what it reports still has to be paid for.
    const node = this.nearestOpen(path);
    const { turn, ...on } = tag;
    const own = node === path;
    this.write({ kind: 'tokens_spent', node, tokens, ...(record.estimate ? { estimated: record.estimate.tokens } : {}), ...on, ...(turn && own ? { turn } : {}), ...(oneCall && own ? { call: true as const } : {}) });
    if (own) this.lastCall.set(node, tokens);
    this.stopShort(node, turn === true && own);
  }

  /**
   * An estimate taken back, from `path` and from each node its spending has
   * passed on to since it closed, and from none more than it was charged of
   * estimates. A stop of the tasks that only the estimate had called for ends.
   */
  private refund(path: NodePath, tokens: number): void {
    const open = this.nearestOpen(path);
    for (let node: NodePath | null = path; node !== null; node = node === open ? null : parentPath(node)) {
      const back = Math.min(tokens, this.at(node).estimated ?? 0);
      if (back > 0) this.write({ kind: 'tokens_spent', node, tokens: -back, estimated: -back });
    }
    const main = this.mainOf(open);
    if (main && this.paused(open)) this.lift(main);
    const stop = this.workStops.get(open);
    const own = this.capsOver(open).find((cap) => cap.node.path === open && !cap.person);
    if (stop && !stop.person && own && !this.stopped.has(open) && this.free(own) - this.reportReserve(own) > this.reserve(open)) this.workStops.delete(open);
  }

  /**
   * A call's usage arrives with the next already sent, and nothing recalls a
   * request, so work that stopped at its cap would always pass it, by a call
   * or more. It stops while what is left beside the report's share still pays
   * for what is on its way: the next call of each live session under that cap
   * and the one after, each the size of the last its node reported, which a long
   * context only grows from. An estimate, never more than the reserve held for
   * it. No live session means a runner winding down, with no call to follow.
   *
   * The last turn of a subplanner whose tasks have stopped may spend all it was
   * kept, and nothing past it.
   */
  private stopShort(path: NodePath, turn: boolean): void {
    const last = this.workStops.get(path);
    if (last) {
      if (turn && this.subtreeSpent(path) - last.from >= last.allowance) this.spentOut(path);
      return;
    }
    if (this.paused(path)) return;
    const next = (node: NodePath) => Math.min(2 * (this.lastCall.get(node) ?? Infinity), this.reserve(node));
    for (const cap of this.capsOver(path)) {
      if (this.workStops.has(cap.node.path)) continue;
      const ahead = this.inFlight(cap.node.path, next) + (turn ? next(path) : 0);
      if (this.free(cap) - this.reportReserve(cap) <= ahead) {
        this.reached(cap);
        return;
      }
    }
  }

  /** A cap is reached: a planner's ends in its subplanner's report, and the person's waits for them. */
  private reached(cap: Cap): void {
    if (cap.person) this.pause(cap.node);
    else this.stopWork(cap.node.path, { why: `Level ${levelOf(cap.node.path)} is out of budget for its tasks: what is left of its token budget is kept for its report.`, person: false });
  }

  /** Everything under this main subplanner stops where it is, saved, until the person answers: one question, whichever level met the limit. */
  private pause(main: TreeNode): void {
    if (this.paused(main.path)) return;
    this.write({ kind: 'limit_reached', node: main.path });
    this.pauses.set(main.path, [...this.pauses.get(main.path) ?? [], { from: Date.now() }]);
    this.tellPause(main.path, true);
  }

  /** Its tasks may spend nothing more: they stop, and its subplanner has one turn left, for which at least a turn's worth is paid even past the cap. */
  private stopWork(path: NodePath, stop: WorkStop): void {
    const before = this.workStops.get(path);
    // The person's word stands over a planner's budget reached before it: no raise may undo it.
    if (this.stopped.has(path) || (before && (before.person || !stop.person))) return;
    const left = this.capsOver(path).filter((cap) => cap.node.path === path && cap.person === stop.person).map((cap) => this.free(cap));
    this.workStops.set(path, { ...stop, from: this.subtreeSpent(path), allowance: Math.max(this.turnReserve(path), ...left) });
    const listener = this.workStopListeners.get(path);
    if (listener) queueMicrotask(() => listener(stop));
  }

  private spentOut(path: NodePath): void {
    this.stopNode(path, `Level ${levelOf(path)} is out of budget: what was kept for its report is spent too.`);
  }

  private stopNode(path: NodePath, why: string): void {
    if (this.stopped.has(path)) return;
    this.stopped.set(path, why);
    // Not inside the usage event that brought it: stopping ends the session reporting it.
    for (const listener of this.listeners.get(path) ?? []) queueMicrotask(() => listener(why));
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
