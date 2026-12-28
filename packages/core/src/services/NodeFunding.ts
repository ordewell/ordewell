import type { TokensUsed } from '../models/Delegation';
import type { Task } from '../models/Task';
import { ROOT_NODE, type NodePath } from '../models/TreeEvent';
import type { EventStore } from './eventStore';
import { mintSessionId } from '../utils/sessionId';
import type { IsolationRunController } from './IsolationRunController';
import { delegatedRequest, narrow, type Mandate, type MandateRequest } from './Mandate';
import type { TokenLimit } from '../models/TokenLimit';
import { TreeLedger, type BudgetReading, type Carved, type LimitAnswer, type NodeBudget, type WorkStop } from './TreeLedger';

/**
 * A node's side of the tree's budget ledger (ADR-0056 M5), as its Session asks
 * for it: the carve and raise of its children, the person's answers at their
 * limit, and its own budget's turns and stops. One kind of node at every depth (ADR-0055 D4), so a
 * Session holds one of these and never asks which depth it is at: a
 * {@link RootFunding} opens the tree's log and is charged nothing, a
 * {@link ChildFunding} spends under what its parent carved.
 */
export interface NodeFunding {
  /** This node's place in the ledger. */
  readonly path: NodePath;
  /** The tree as this process holds it, without waiting: null at a root nothing has opened one for yet, which a flat run never does (ADR-0058 S3). */
  readonly tree: TreeLedger | null;
  /** The tree, opened from the log at a root if nothing has yet. */
  ledger(): Promise<TreeLedger>;
  /** The session's tree is let go: a root's goes with its session, a child's stays its root's. */
  letGo(): void;
  /** A child's mandate, and its place under what caps it (ADR-0056 M4, M5). */
  carve(taskId: string, request: Omit<MandateRequest, 'level'>, reopening?: string): Promise<Carved>;
  /** The carve a delegated task's child starts with: what its task has left of a budget of its own, after closing what a crash or an edit left open (M10). Throws once nothing is. */
  carveFor(task: Task, reopening?: string): Promise<Carved>;
  /** A raise for the child in `taskId`; `person`: their own word, which lifts their limit where the task has no budget of its own. Null when it took; otherwise why not. */
  raise(task: Task, tokens: number, person?: boolean): Promise<string | null>;
  /** The same for a task whose child has ended, which its Continue then carves. */
  raiseEnded(task: Task, tokens: number, person?: boolean): Promise<string | null>;
  /** The person's answer for a main subplanner at their limit. Null when it took; otherwise why not. */
  answerLimit(taskId: string, answer: LimitAnswer): Promise<string | null>;
  /** The person moved their limit: one that waits at the old goes on where the new has room. */
  limitChanged(): void;
  /** The child `sessionId` is gone. */
  closeChild(sessionId: string): Promise<void>;
  /** A delegated task's tokens as its row shows them, read afresh (ADR-0055 D20). */
  rowUsed(task: Readonly<Task>): TokensUsed | undefined;
  /** What a delegated task's children have spent of the budget its planner wrote, past it too; undefined with no tree or no such budget. */
  childSpend(task: Readonly<Task>): (BudgetReading & { estimated: boolean }) | undefined;
  /** Why this node's next planner turn may not start, or null. */
  turnRefusal(): string | null;
  /** The same of a turn that is to start now, which reaches a cap that has no room for it (M5). */
  admitTurn(): string | null;
  /** What is ready cannot start and nothing here is live. */
  outOfRoom(): void;
  /** The person has not answered at their limit, so nothing starts here. */
  paused(): boolean;
  /** How much of the time since `since` it waited so, which is on no clock (M3). */
  pausedSince(since: number): number;
  /** Nothing here can go on, for this reason. */
  stop(why: string): void;
  /** Why this node stopped for its budget, or null. */
  stoppedFor(): string | null;
  /** Why its tasks may spend nothing more, with a turn still kept for its report, or null (ADR-0056 M5). */
  workStopped(): WorkStop | null;
  /** This node itself closed. */
  closeOwn(): void;
}

/** What a node's funding reads of its Session, afresh each time it asks. */
export interface FundingHost {
  /** This node's mandate as it stands, which a carve narrows. */
  mandate(): Mandate;
  /** This node's level, which a refusal of its carve names. */
  readonly level: number;
  /** Its run's worktree seats, which a child is carved into (ADR-0055 D12, D17). */
  seats(): Pick<IsolationRunController, 'requireChildSeat' | 'childSession' | 'hostChild'>;
  /** Whether the plan still holds the task. */
  planHas(taskId: string): boolean;
}

export interface RootFundingHost extends FundingHost {
  /** The session the tree is the root of; a new one reads its own log. */
  sessionId(): string;
  /** The tree's log for that session. */
  openLog(sessionId: string): EventStore;
  /** The person's limit for each main subplanner, where they keep it, read afresh each time. */
  limit(): TokenLimit;
  warn(message: string): void;
  /** Every child plan stopped: a tree let go writes what they still spend first. */
  childrenStopped(): Promise<unknown>;
}

export interface ChildFundingHost extends FundingHost {
  /** What its parent's carve gave it; a child seated before any carve has none. */
  budget: NodeBudget | undefined;
  /** Its budget stopped it, as a Stop does: nothing can recall what is in flight, so this is what bounds it. */
  stopped(why: string): void;
  /** Its tasks spent all but what its report is kept, or the person said to stop: they stop, and its subplanner does not. */
  workStopped(stop: WorkStop): void;
  /** The person's limit is reached, so what runs here is saved and stops; or they answered, and it goes on. */
  pause(paused: boolean): void;
  /** What others had in flight is free, and a start here waited for it. */
  room(): void;
  /** A raise took: it only moves numbers, so what starts again is the Session's to start. */
  raised(): void;
}

/** What a task's attempts have left of its time, `waitedMs` of theirs spent waiting for the person at their limit; undefined where it states none. */
function timeLeft({ budget, attemptUsage }: Task, waitedMs: number): number | undefined {
  if (budget?.wallClockMs === undefined) return undefined;
  const took = (attemptUsage ?? []).reduce((total, attempt) => total + attempt.wallTimeMs, 0);
  return budget.wallClockMs - Math.max(0, took - waitedMs);
}

abstract class Funding implements NodeFunding {
  abstract readonly path: NodePath;
  abstract readonly tree: TreeLedger | null;

  constructor(private readonly host: FundingHost) {}

  abstract ledger(): Promise<TreeLedger>;
  abstract letGo(): void;
  abstract turnRefusal(): string | null;
  abstract admitTurn(): string | null;
  abstract stop(why: string): void;
  abstract stoppedFor(): string | null;
  abstract outOfRoom(): void;
  abstract paused(): boolean;
  abstract pausedSince(since: number): number;
  abstract workStopped(): WorkStop | null;
  abstract closeOwn(): void;
  /** What can never pass, refused before the ledger is asked for. */
  protected abstract refusedFirst(asked: MandateRequest): Carved | null;

  /**
   * The task's record names the child only once the carve took, so a refused one
   * leaves no name of a child that never existed.
   */
  async carve(taskId: string, request: Omit<MandateRequest, 'level'>, reopening?: string): Promise<Carved> {
    const asked = { ...request, level: this.host.level };
    const never = this.refusedFirst(asked);
    if (never) return never;
    this.host.seats().requireChildSeat(taskId);
    const tree = await this.ledger();
    // Again in the step that carves: the worktree may have gone meanwhile, and a carve with nowhere to seat its child leaves a node for nothing.
    const seats = this.host.seats();
    seats.requireChildSeat(taskId);
    const carved = tree.carve(this.path, this.host.mandate(), asked, { sessionId: seats.childSession(taskId) ?? reopening ?? mintSessionId(), taskId });
    if (carved.ok) seats.hostChild(taskId, () => carved.budget.sessionId);
    return carved;
  }

  async carveFor(task: Task, reopening?: string): Promise<Carved> {
    const tree = await this.ledger();
    tree.closeChildren(this.path, (taskId) => taskId === task.id || !taskId || !this.host.planHas(taskId));
    return this.carve(task.id, { ...delegatedRequest(task, this.host.level), ...this.budgetLeft(task, tree) }, reopening);
  }

  /** What is left of a budget a delegated task states, with every raise, across every child it has had (ADR-0055 D15, ADR-0056 M5, M10), and of its time. A task with no budget has the whole of what is above it. */
  private budgetLeft(task: Task, tree: TreeLedger): Pick<MandateRequest, 'tokens' | 'wallClockMs'> {
    const stated = task.budget?.tokens;
    const tokens = stated === undefined ? undefined : stated + tree.raisedOn(this.path, task.id) - tree.spentOn(this.path, task.id);
    if (tokens !== undefined && tokens <= 0) throw new Error(`Task "${task.title}" has spent its token budget, so no child can start on it.`);
    const refused = this.timeRefusal(task, tree);
    if (refused) throw new Error(refused);
    const wallClockMs = timeLeft(task, tree.waitedOn(this.path, task.id));
    return { ...(tokens !== undefined ? { tokens } : {}), ...(wallClockMs !== undefined ? { wallClockMs } : {}) };
  }

  private timeRefusal(task: Task, tree: TreeLedger): string | null {
    const left = timeLeft(task, tree.waitedOn(this.path, task.id));
    return left !== undefined && left <= 0 ? `Task "${task.title}" has spent its time of ${task.budget?.wallClockMs} ms, so no child can start on it.` : null;
  }

  async raise(task: Task, tokens: number, person = false): Promise<string | null> {
    const node = (await this.ledger()).nodeOf(this.host.seats().childSession(task.id) ?? '');
    if (!node) return 'That task has no child to raise.';
    return person && task.budget?.tokens === undefined ? this.giveMore(node.tree, task.id, tokens) : node.tree.raise(node.path, tokens);
  }

  async raiseEnded(task: Task, tokens: number, person = false): Promise<string | null> {
    const tree = await this.ledger();
    const spentTime = this.timeRefusal(task, tree);
    if (spentTime) return spentTime;
    // What a crash left open is closed as its next carve would.
    tree.closeChildren(this.path, (taskId) => taskId === task.id);
    return person && task.budget?.tokens === undefined ? this.giveMore(tree, task.id, tokens) : tree.grant(this.path, task.id, tokens, task.budget?.tokens);
  }

  /** The person's own raise of a main subplanner's task that states no budget: what holds it is their limit. */
  private giveMore(tree: TreeLedger, taskId: string, tokens: number): string | null {
    if (this.path !== ROOT_NODE) return 'It shares the limit of the subplanner above it: raise that one.';
    return tree.answerLimit(taskId, { go: true, tokens });
  }

  async answerLimit(taskId: string, answer: LimitAnswer): Promise<string | null> {
    return (await this.ledger()).answerLimit(taskId, answer);
  }

  limitChanged(): void {
    this.tree?.limitChanged();
  }

  async closeChild(sessionId: string): Promise<void> {
    const node = (await this.ledger()).nodeOf(sessionId);
    if (node) node.tree.close(node.path);
  }

  childSpend(task: Readonly<Task>): (BudgetReading & { estimated: boolean }) | undefined {
    const { tree, path } = this;
    const stated = task.budget?.tokens;
    if (tree === null || stated === undefined) return undefined;
    return { spent: tree.spentByTask(path, task.id), limit: stated + tree.raisedOn(path, task.id), estimated: tree.spentByTask(path, task.id, 'estimated') > 0 };
  }

  /** The least that caps this task alone, before the ledger is read. */
  protected abstract statedLimit(task: Readonly<Task>): number | undefined;

  rowUsed(task: Readonly<Task>): TokensUsed | undefined {
    const { tree, path } = this;
    // Spending is the log's, read when something first asks: before that a task that ran would read as untouched.
    if (!tree) {
      const limit = this.statedLimit(task);
      return limit === undefined || task.attempted ? undefined : { tokens: 0, limit };
    }
    const tokens = tree.spentByTask(path, task.id);
    const limit = tree.reading(path, task.id, task.budget?.tokens)?.limit;
    if (tokens === 0 && limit === undefined) return undefined;
    return { tokens, ...(limit !== undefined ? { limit } : {}), ...(tree.spentByTask(path, task.id, 'estimated') > 0 ? { estimated: true as const } : {}) };
  }
}

/** The root's funding: it opens the tree's log at the first ask, and is charged nothing (ADR-0056 M5). */
export class RootFunding extends Funding {
  readonly path = ROOT_NODE;
  private opened: TreeLedger | null = null;
  /** The opening behind {@link opened}, and the session it opened for. */
  private opening: { sessionId: string; ledger: Promise<TreeLedger> } | null = null;
  /** The ledger let go, which the next opening reads after. */
  private closing: Promise<void> = Promise.resolve();

  constructor(private readonly root: RootFundingHost) {
    super(root);
  }

  get tree(): TreeLedger | null {
    return this.opened;
  }

  /** A Continue asks before a child's seat is handed out, whose placement names its node only once this has answered. */
  ledger(): Promise<TreeLedger> {
    const sessionId = this.root.sessionId();
    if (this.opening?.sessionId === sessionId) return this.opening.ledger;
    this.letGo();
    const ledger = this.closing.then(() => TreeLedger.open(this.root.openLog(sessionId), { sessionId, limit: () => this.root.limit() }, {
      failed: (err) => this.root.warn(`The tree's event log could not be written, so a restart would not know of its latest spending: ${err instanceof Error ? err.message : String(err)}`),
    }));
    const opening = {
      sessionId,
      ledger: ledger.then((tree) => {
        if (this.opening === opening) this.opened = tree;
        return tree;
      }, (err: unknown) => {
        if (this.opening === opening) this.opening = null;
        throw err;
      }),
    };
    this.opening = opening;
    return opening.ledger;
  }

  letGo(): void {
    const opening = this.opening;
    this.opening = null;
    this.opened = null;
    // What a child winding down still spends, and its close, are written first (ADR-0056 M5).
    if (opening) this.closing = Promise.all([opening.ledger, this.root.childrenStopped()]).then(([tree]) => tree.shutdown()).catch(() => undefined);
  }

  protected statedLimit(task: Readonly<Task>): number | undefined {
    const caps = [task.budget?.tokens, this.root.limit()].filter((cap) => typeof cap === 'number');
    return caps.length > 0 ? Math.min(...caps) : undefined;
  }

  /** The first carve is what makes a run a tree, so what can never pass opens no log. */
  protected refusedFirst(asked: MandateRequest): Carved | null {
    const never = narrow(this.root.mandate(), asked);
    return never.ok ? null : never;
  }

  turnRefusal(): string | null { return null; }
  admitTurn(): string | null { return null; }
  stop(): void {}
  stoppedFor(): string | null { return null; }
  outOfRoom(): void {}
  paused(): boolean { return false; }
  pausedSince(): number { return 0; }
  workStopped(): WorkStop | null { return null; }
  closeOwn(): void {}
}

/** A child's funding: what its parent carved, on its root's tree, which it never opens or lets go of. */
export class ChildFunding extends Funding {
  private readonly budget: NodeBudget | undefined;

  constructor(host: ChildFundingHost) {
    super(host);
    this.budget = host.budget;
    this.budget?.onStop((why) => host.stopped(why));
    this.budget?.onWorkStop((stop) => host.workStopped(stop));
    this.budget?.onPause((paused) => host.pause(paused));
    this.budget?.onRoom(() => host.room());
    this.budget?.onRaised(() => host.raised());
  }

  get path(): NodePath {
    return this.budget?.path ?? ROOT_NODE;
  }

  get tree(): TreeLedger | null {
    return this.budget?.tree ?? null;
  }

  ledger(): Promise<TreeLedger> {
    return this.budget ? Promise.resolve(this.budget.tree) : Promise.reject(new Error('This child holds no budget, so it has no tree to read.'));
  }

  letGo(): void {}

  protected statedLimit({ budget }: Readonly<Task>): number | undefined {
    return budget?.tokens;
  }

  /** Its parent's carve already narrowed what it holds, and its tree is open. */
  protected refusedFirst(): Carved | null {
    return null;
  }

  turnRefusal(): string | null {
    return this.budget?.turnRefusal() ?? null;
  }

  admitTurn(): string | null {
    const refused = this.turnRefusal();
    this.budget?.turnAsked();
    return refused;
  }

  outOfRoom(): void {
    this.budget?.outOfRoom();
  }

  paused(): boolean {
    return this.budget?.paused() ?? false;
  }

  pausedSince(since: number): number {
    return this.budget?.tree.pausedSince(this.budget.path, since) ?? 0;
  }

  stop(why: string): void {
    this.budget?.stop(why);
  }

  stoppedFor(): string | null {
    return this.budget?.stoppedFor() ?? null;
  }

  workStopped(): WorkStop | null {
    return this.budget?.workStopped() ?? null;
  }

  closeOwn(): void {
    this.budget?.tree.close(this.budget.path);
  }
}
