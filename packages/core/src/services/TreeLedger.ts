import { childPath, isWithin, parentPath, ROOT_NODE, SESSION_RESERVE_CAP_TOKENS, SESSION_RESERVE_TOKENS, type NodePath, type TreeFact } from '../models/TreeEvent';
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
/** What is left for work, as a part of the limit, when its subplanner is told: early enough to leave something out. */
const LOW_SHARE = 1 / 3;

/** One node as the log leaves it. */
export interface TreeNode {
  path: NodePath;
  sessionId: string;
  taskId?: string;
  limit: number;
  /** What its open children hold. */
  committed: number;
  /** Its own, and what its closed children spent. */
  spent: number;
  /** Of `spent`, what no agent reported and Ordewell estimated; absent for none. */
  estimated?: number;
  /** The subplanner's share of `reserve`, held for its next turn. */
  kept: number;
  /** What raises gave it: a grant to its task, which outlives this node, so what a parent's turn takes back comes off `limit` and not off this (M5). */
  raised: number;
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

/** One fact on `tree`. It only does arithmetic: what to take from whom was decided as the fact was written. */
function applyFact(tree: TreeState, fact: TreeFact): void {
  const node = tree.get(fact.node);
  const parent = parentOf(tree, fact.node);
  switch (fact.kind) {
    case 'node_opened':
      tree.set(fact.node, { path: fact.node, sessionId: fact.sessionId, ...(fact.taskId !== undefined ? { taskId: fact.taskId } : {}), limit: fact.limit, committed: 0, spent: 0, kept: fact.kept, raised: 0, open: true, opened: 0 });
      if (parent) {
        parent.committed += fact.limit;
        parent.opened += 1;
      }
      return;
    case 'node_closed':
      if (!node) return;
      node.open = false;
      if (parent) {
        parent.committed -= node.limit;
        parent.spent += node.spent;
        addEstimate(parent, node.estimated);
      }
      return;
    case 'tokens_spent':
      if (!node) return;
      node.spent += fact.tokens;
      addEstimate(node, fact.estimated);
      if (fact.turn) node.kept = Math.max(0, node.kept - fact.tokens);
      return;
    case 'budget_raised':
      if (!node) return;
      node.raised += fact.tokens;
      // Raised after it closed: granted to its task, whose next child is carved from it.
      if (!node.open) return;
      node.limit += fact.tokens;
      if (parent) parent.committed += fact.tokens;
      return;
    case 'budget_taken':
      if (node) node.limit -= fact.tokens;
      if (parent) parent.committed -= fact.tokens;
      return;
    case 'reserve_kept':
      if (node) node.kept += fact.tokens;
      return;
    case 'limit_set':
      if (node) node.limit = fact.limit;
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

/** A node's four numbers (ADR-0056 M5). `spent + committed + reserve ≤ limit`, unless `spent` overshot, as nothing can recall a request. */
export interface BudgetNumbers {
  limit: number;
  committed: number;
  spent: number;
  reserve: number;
}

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
  /** In the claim's synchronous step, so concurrent claims each see the last one's. */
  hold(): BudgetHold;
  spent(record: UsageRecord, on: { taskId: string; attempt: number }): void;
  /** Why a subplanner's turn may not start, or null: that share, room and its children's room must come to one session. */
  turnRefusal(): string | null;
  turnSpent(record: UsageRecord): void;
  /** `child` asked this turn: it pays first for what the turn cannot (M5). */
  woken(child: NodePath): void;
  /** The turn ended: keep one session again, from room, then from the children's. */
  parked(): void;
  /** Nothing here can go on, for this reason. Said once, until a raise. */
  stop(why: string): void;
  /** Why it stopped, or null: what a parent reads to end it `blocked`. */
  stoppedFor(): string | null;
  /** Why its tasks may spend nothing more though its subplanner still has a turn for its report, or null. */
  workStoppedFor(): string | null;
  /** What its next turn can spend. */
  reportTokens(): number;
  /** Tell `listener` why, once until a raise, when its tasks have spent all but what is kept for the report. */
  onWorkStop(listener: (why: string) => void): void;
  /** Tell `listener`, once until a raise, when little is left for its tasks. */
  onLow(listener: (left: string) => void): void;
  /** Tell `listener` why, each time this node stops. Returns how to stop being told. */
  onStop(listener: (why: string) => void): () => void;
  /** Tell `listener` each time a raise takes: it only moves numbers, so what the node's Session starts again is its own. */
  onRaised(listener: () => void): void;
}

export interface TreeLedgerOptions {
  /** The floor of a session's reserve: {@link SESSION_RESERVE_TOKENS} unless a test works with smaller numbers. Its cap is five times it, {@link SESSION_RESERVE_CAP_TOKENS}. */
  sessionReserve?: number;
  /** The log refused a write. What it refused waits and goes with the next. */
  failed?: (err: unknown) => void;
}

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
  /** Sessions holding an allowance, by node. */
  private readonly live = new Map<NodePath, number>();
  /** Who pays first for the turn under way, by node. */
  private readonly wakers = new Map<NodePath, NodePath>();
  private readonly listeners = new Map<NodePath, Set<(why: string) => void>>();
  private readonly raiseListeners = new Map<NodePath, () => void>();
  private readonly workStopListeners = new Map<NodePath, (why: string) => void>();
  private readonly lowListeners = new Map<NodePath, (left: string) => void>();
  /** Why each node's tasks may spend nothing more, which a raise clears. */
  private readonly workStopped = new Map<NodePath, string>();
  /** The nodes told that little is left, which a raise clears. */
  private readonly toldLow = new Set<NodePath>();
  /** The nodes whose last turn has been paid for past their limit: once a stop, or a turn after it would be paid for as well. */
  private readonly lastTurnKept = new Set<NodePath>();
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

  private constructor(private readonly store: EventStore, options: TreeLedgerOptions) {
    this.reserveFloor = options.sessionReserve ?? SESSION_RESERVE_TOKENS;
    this.reserveCap = this.reserveFloor * (SESSION_RESERVE_CAP_TOKENS / SESSION_RESERVE_TOKENS);
    this.failed = options.failed ?? (() => undefined);
  }

  /** Rebuild from the log, and from nothing else (ADR-0058 S3). A log with no root gets one: this is the first carve of a tree. */
  static async open(store: EventStore, root: { sessionId: string; limit: number }, options: TreeLedgerOptions = {}): Promise<TreeLedger> {
    const ledger = new TreeLedger(store, options);
    for await (const event of store.read(0)) ledger.apply(event);
    if (!ledger.tree.has(ROOT_NODE)) ledger.write({ kind: 'node_opened', node: ROOT_NODE, sessionId: root.sessionId, limit: root.limit, kept: 0 });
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
   * What a node's tasks never spend: enough for its subplanner to read what
   * finished and report it, sized by that planner's own calls, and at least a turn.
   */
  private reportReserve(node: TreeNode): number {
    const calls = REPORT_CALLS * (this.largestTurnCall.get(node.path) ?? 0);
    return Math.max(node.kept, this.turnReserve(node.path), Math.min(calls, Math.floor(node.limit * REPORT_SHARE)));
  }

  private reserveOf(largest = 0): number {
    return Math.min(this.reserveCap, Math.max(this.reserveFloor, 2 * largest));
  }

  private liveReserve(node: NodePath): number {
    return (this.live.get(node) ?? 0) * this.reserve(node);
  }

  /** What `limit` leaves once its node's spending and children are paid: its reserve and room. */
  private free({ limit, spent, committed }: TreeNode): number {
    return limit - spent - committed;
  }

  private room(node: TreeNode): number {
    return node.open ? Math.max(0, this.free(node) - node.kept - this.liveReserve(node.path)) : 0;
  }

  /**
   * What a claim can take. A turn spends its subplanner's share down until it
   * parks, and a claim comes at that turn's end: read as it stands, the share
   * would pay for the claim, and the turn that follows the work would find
   * nothing and could not report it.
   */
  private claimRoom(path: NodePath): number {
    const node = this.at(path);
    return node.open ? Math.max(0, this.free(node) - this.reportReserve(node) - this.liveReserve(path)) : 0;
  }

  /** What a node's tasks can still reach before the report's share: its own, then its children's room. Below 0 where they went past it. */
  private workReach(node: TreeNode): number {
    return this.openChildren(node.path).reduce((total, child) => total + this.room(child), this.free(node) - this.reportReserve(node));
  }

  numbers(path: NodePath): BudgetNumbers {
    const node = this.at(path);
    const { limit, committed, spent, kept } = node;
    return { limit, committed, spent, reserve: Math.min(kept + this.liveReserve(path), Math.max(0, this.free(node))) };
  }

  /** What a node can still carve or claim: `limit` less the other three. What `narrow` is handed as the parent's tokens (M4). */
  left(path: NodePath): number {
    return this.room(this.at(path));
  }

  node(path: NodePath): NodeBudget {
    const { sessionId } = this.at(path);
    return {
      path,
      sessionId,
      tree: this,
      refusal: () => {
        const stopped = this.workStopped.get(path);
        if (stopped) return stopped;
        const left = this.claimRoom(path);
        const needs = this.reserve(path);
        return left >= needs ? null : `Level ${levelOf(path)} refused this start: a session here needs ${needs} tokens to start, and ${left} of its ${this.at(path).limit} are left.`;
      },
      hold: () => this.hold(path),
      spent: (record, { taskId, attempt }) => this.spend(path, record, { taskId, attempt }),
      turnRefusal: () => {
        const left = this.turnCover(path);
        const needs = this.turnReserve(path);
        return left >= needs ? null : `Level ${levelOf(path)} refused this turn: a turn here needs ${needs} tokens to start, and ${left} are left across this node and its children.`;
      },
      turnSpent: (record) => this.spend(path, record, { turn: true }),
      woken: (child) => { this.wakers.set(path, child); },
      parked: () => this.park(path),
      stop: (why) => this.stopNode(path, why),
      stoppedFor: () => this.stopped.get(path) ?? null,
      onStop: (listener) => {
        const listeners = this.listeners.get(path) ?? new Set();
        this.listeners.set(path, listeners);
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      workStoppedFor: () => this.workStopped.get(path) ?? null,
      reportTokens: () => this.turnCover(path),
      onWorkStop: (listener) => { this.workStopListeners.set(path, listener); },
      onLow: (listener) => { this.lowListeners.set(path, listener); },
      onRaised: (listener) => { this.raiseListeners.set(path, listener); },
    };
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

  /** What a task stating `stated` can still draw on `parent`: nothing while a child holds its limit in `committed`, else what the tree granted it less what it spent (ADR-0056 M5, M10). */
  stillAsks(parent: NodePath, taskId: string, stated: number): number {
    if (this.childrenFor(parent, taskId).some((child) => child.open)) return 0;
    return Math.max(0, stated + this.raisedOn(parent, taskId) - this.spentOn(parent, taskId));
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
      },
    };
  }

  private openChildren(path: NodePath): TreeNode[] {
    return [...(this.openUnder.get(path)?.values() ?? [])];
  }

  /** What a turn can reach: its own share, or what its node has beside its live sessions where that is more, and its children's room. */
  private turnCover(path: NodePath): number {
    const node = this.at(path);
    const own = Math.max(node.kept, this.free(node) - this.liveReserve(path));
    return this.openChildren(path).reduce((total, child) => total + this.room(child), own);
  }

  /**
   * A child's mandate, carved from what `parent` has left (ADR-0056 M4, M5). One
   * synchronous step, so no second carve can read the same room.
   */
  carve(parent: NodePath, mandate: Mandate, request: MandateRequest, child: { sessionId: string; taskId: string }): Carved {
    const left = this.left(parent);
    const narrowed = narrow({ ...mandate, limits: { ...mandate.limits, tokens: left } }, request);
    if (!narrowed.ok) return narrowed;
    if (this.nodeOf(child.sessionId)) {
      return { ok: false, refusal: { level: request.level, field: 'limits.tokens', asked: String(request.tokens), there: 'a budget this child already holds' } };
    }
    const limit = narrowed.mandate.limits.tokens;
    const path = childPath(parent, String(this.at(parent).opened + 1));
    this.write({ kind: 'node_opened', node: path, sessionId: child.sessionId, taskId: child.taskId, limit, kept: Math.min(limit, this.reserveFloor) });
    return { ok: true, mandate: narrowed.mandate, budget: this.node(path) };
  }

  /**
   * A raise, for the parent's answer to a checkpoint to apply (M5): from what
   * the parent has left, the child's limit and the parent's `committed` rising
   * together. Null when it took; otherwise why not.
   */
  raise(path: NodePath, tokens: number): string | null {
    const parent = parentPath(path);
    if (parent === null) return 'Only the user raises the tree\'s budget.';
    if (!Number.isSafeInteger(tokens) || tokens < 1) return 'A raise is a whole number of tokens, 1 or more.';
    if (!this.at(path).open) return 'That child has closed, so nothing can raise its budget.';
    const left = this.left(parent);
    if (tokens > left) return `Level ${levelOf(parent)} refused this raise: it asks ${tokens} tokens, and ${left} are left.`;
    this.write({ kind: 'budget_raised', node: path, tokens });
    this.stopped.delete(path);
    this.workStopped.delete(path);
    this.toldLow.delete(path);
    this.lastTurnKept.delete(path);
    this.raiseListeners.get(path)?.();
    return null;
  }

  /**
   * More for a task whose child has closed, stating `stated`: a raise as an
   * open child's is, but the next carve of the task takes it, so what the task
   * could then draw must be there now. Null when it took; otherwise why not.
   */
  grant(parent: NodePath, taskId: string, tokens: number, stated: number): string | null {
    if (!Number.isSafeInteger(tokens) || tokens < 1) return 'A raise is a whole number of tokens, 1 or more.';
    const last = this.childrenFor(parent, taskId).at(-1);
    if (!last) return 'That task has had no child, so its budget is what its task states: change that instead.';
    const spent = this.spentOn(parent, taskId);
    const asks = stated + this.raisedOn(parent, taskId) + tokens - spent;
    if (asks <= 0) return `That raise leaves the task nothing to go on with: it has spent ${spent} tokens, ${1 - asks} more than it would then have been given.`;
    const left = this.left(parent);
    if (asks > left) return `Level ${levelOf(parent)} refused this raise: the task would go on with ${asks} tokens, and ${left} are left.`;
    this.write({ kind: 'budget_raised', node: last.path, tokens });
    return null;
  }

  /** Where the user keeps the tree's budget (ADR-0056 M5), read as a carve or a raise is asked for. */
  setRootLimit(limit: number): void {
    if (this.at(ROOT_NODE).limit !== limit) this.write({ kind: 'limit_set', node: ROOT_NODE, limit });
  }

  /**
   * A child ended, on confirmed close: what it did not spend returns to its
   * parent and goes no further (M5), so a sibling gets it only by the parent's
   * next carve. What is still open under it closes first, in the same step.
   */
  close(path: NodePath): void {
    if (!this.at(path).open) return;
    this.closeUnder(path);
    const parent = parentPath(path);
    if (parent !== null) this.settle(parent);
  }

  private closeUnder(path: NodePath): void {
    for (const child of this.openChildren(path)) this.closeUnder(child.path);
    this.write({ kind: 'node_closed', node: path });
    this.live.delete(path);
    this.wakers.delete(path);
    this.listeners.delete(path);
    this.raiseListeners.delete(path);
    this.workStopListeners.delete(path);
    this.lowListeners.delete(path);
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
    // A runner winds down after its attempt: what it reports still has to be paid for, and not from a turn's share.
    const node = this.nearestOpen(path);
    const { turn, ...on } = tag;
    const own = node === path;
    this.write({ kind: 'tokens_spent', node, tokens, ...(record.estimate ? { estimated: record.estimate.tokens } : {}), ...on, ...(turn && own ? { turn } : {}), ...(oneCall && own ? { call: true as const } : {}) });
    this.settle(node, turn === true);
    this.stopShortOfLimit(node, tokens, turn === true);
    this.sayLow(node);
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
    if (this.workStopped.has(open) && !this.stopped.has(open) && this.workReach(this.at(open)) > this.reserve(open)) {
      this.workStopped.delete(open);
      this.toldLow.delete(open);
      this.lastTurnKept.delete(open);
    }
  }

  /**
   * A call's usage arrives with the next already sent, and nothing recalls a
   * request, so a node that stopped at its limit would always pass it, by a call
   * or more. It stops while what it can reach still pays for what is on its way:
   * the next call of each live session and the one after, each the size of the
   * one just reported, which a long context only grows from. An estimate, never
   * more than the reserve that is held for it, which twice the largest call
   * sizes. A sum across calls says only that none of them was larger, so its
   * estimate is the smaller of twice it and that reserve too. No live session
   * means a runner winding down, with no call to follow.
   *
   * Its tasks stop first, short of what is kept for the report, and only its
   * subplanner's own turn can stop the node.
   */
  private stopShortOfLimit(path: NodePath, call: number, turn: boolean): void {
    const node = this.at(path);
    const estimate = Math.min(2 * call, this.reserve(path));
    const live = this.live.get(path) ?? 0;
    if (live > 0 && this.workReach(node) <= live * estimate) this.stopWork(path);
    // The last turn may spend all it was kept: stopped two calls short, a small share was over before the report.
    if (!turn || this.workStopped.has(path)) return;
    const reach = this.openChildren(path).reduce((total, child) => total + this.room(child), Math.max(node.kept, this.free(node)));
    if (reach <= estimate) this.spentOut(path);
  }

  /** Little is left for work and there is still some: said once, while the subplanner can choose what to leave out. */
  private sayLow(path: NodePath): void {
    const node = this.at(path);
    const left = this.workReach(node);
    if (!node.open || this.toldLow.has(path) || this.workStopped.has(path) || this.stopped.has(path)) return;
    if (left <= 0 || left > node.limit * LOW_SHARE) return;
    this.toldLow.add(path);
    const listener = this.lowListeners.get(path);
    if (listener) queueMicrotask(() => listener(`${node.estimated ? 'about ' : ''}${left} of its ${node.limit} tokens are left for tasks`));
  }

  /** Its tasks have spent all but what its report is kept: they stop, and its subplanner has one turn left. */
  private stopWork(path: NodePath): void {
    if (this.workStopped.has(path) || this.stopped.has(path)) return;
    const { limit } = this.at(path);
    const why = `Level ${levelOf(path)} is out of budget for its tasks: ${this.spentWords(path)} of its ${limit} tokens are spent, and what is left is kept for its report.`;
    this.workStopped.set(path, why);
    // Now, and not only as a turn parks: one parked while its live sessions held all the room had nothing to keep.
    this.topUpTurn(path);
    const listener = this.workStopListeners.get(path);
    if (listener) queueMicrotask(() => listener(why));
  }

  /**
   * Past what it can pay, a node's spending takes its children's room; with
   * none left its tasks are out, and the node too once a turn of its own has
   * spent what its report was kept.
   */
  private settle(path: NodePath, turn = false): void {
    const node = this.at(path);
    const short = -this.free(node);
    if (short > 0) this.takeFromChildren(path, short);
    if (this.free(node) > 0) return;
    if (turn && node.kept <= 0) this.spentOut(path);
    else this.stopWork(path);
  }

  /** Take up to `short` of the children's room, the child that woke the turn first and then the oldest. Returns what it took. */
  private takeFromChildren(path: NodePath, short: number): number {
    const waker = this.wakers.get(path);
    const children = this.openChildren(path).sort((a, b) => Number(b.path === waker) - Number(a.path === waker));
    let taken = 0;
    for (const child of children) {
      const tokens = Math.min(short - taken, this.room(child));
      if (tokens <= 0) continue;
      this.write({ kind: 'budget_taken', node: child.path, tokens });
      taken += tokens;
      if (this.free(child) <= 0) this.stopWork(child.path);
    }
    return taken;
  }

  /**
   * A task's usage can arrive as one total, past the limit and past what a turn
   * under way had spent of its share: the report is still kept its turn, over
   * the limit, once.
   */
  private keepLastTurn(path: NodePath): void {
    if (!this.workStopped.has(path) || this.lastTurnKept.has(path)) return;
    this.lastTurnKept.add(path);
    this.topUpTurn(path);
  }

  private topUpTurn(path: NodePath): void {
    const tokens = this.turnReserve(path) - this.at(path).kept;
    if (tokens > 0) this.write({ kind: 'reserve_kept', node: path, tokens });
  }

  private park(path: NodePath): void {
    const node = this.at(path);
    if (node.open) {
      const want = this.reportReserve(node) - node.kept;
      if (want > 0) {
        const fromRoom = Math.min(want, this.room(node));
        // Its children give up room for one turn, not for the whole of its report's share.
        const forTurn = Math.max(0, this.turnReserve(path) - node.kept - fromRoom);
        const tokens = fromRoom + this.takeFromChildren(path, forTurn);
        if (tokens > 0) this.write({ kind: 'reserve_kept', node: path, tokens });
      }
      this.keepLastTurn(path);
    }
    this.wakers.delete(path);
  }

  /** A person reads this too, so what is not the agents' own count says so. */
  private spentWords(path: NodePath): string {
    const { spent, estimated } = this.at(path);
    return estimated ? `about ${spent} (${estimated} of it estimated)` : String(spent);
  }

  private spentOut(path: NodePath): void {
    const node = this.at(path);
    const { limit } = node;
    const left = this.free(node) > 0 ? 'what it holds would not pay for its next model calls' : 'nothing it holds is left to spend';
    this.stopNode(path, `Level ${levelOf(path)} is out of budget: it has spent ${this.spentWords(path)} of its ${limit} tokens, and ${left}.`);
  }

  private stopNode(path: NodePath, why: string): void {
    if (this.stopped.has(path)) return;
    this.stopped.set(path, why);
    // Not inside the usage event that brought it: stopping ends the session reporting it.
    for (const listener of this.listeners.get(path) ?? []) queueMicrotask(() => listener(why));
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
