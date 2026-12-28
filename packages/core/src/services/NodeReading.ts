import { isBoardRef } from '../models/Board';
import { checkWords } from '../models/Delegation';
import { parsePlanPath, type HandoffCheck } from '../models/Handoff';
import { flattenTasks, type DecisionRecordEntry, type Task } from '../models/Task';
import { ROOT_NODE } from '../models/TreeEvent';
import { parseTreeRef, treeOverviewText } from '../models/TreeOverview';
import type { ChildDirectory } from './ChildDirectory';
import { loadChildSession } from '../utils/sessionStore';
import { listTaskLogAttempts, readTaskLog, type TaskLogLocation } from '../utils/taskLogStore';
import { blobsIn, NodeBoard, type BoardGit } from './Board';
import type { TakenReport } from './ChildPlanRunner';
import type { McpToolReply, PostArgs, ReadTaskArgs } from './mcp';
import type { NodeFunding } from './NodeFunding';
import { readTask, type TaskLogReader } from './readTask';
import { Subtree, takeReport } from './Subtree';
import type { TaskNumbers } from './TaskNumbers';
import { resolveTaskRef } from './TaskRefs';
import type { TreeLedger } from './TreeLedger';

/**
 * What a node reads of its own plan and of the plans below it, and its board
 * (ADR-0057 R1, R8, R11), as its Session asks for them. One kind of node at
 * every depth (ADR-0055 D4), so a Session holds one of these and never asks
 * which depth it is at: a {@link RootReading} reads its tree through the log
 * its first delegated task opens, a {@link ChildReading} reads its root's tree,
 * held since its carve. Each read is made afresh: nothing of a plan below is
 * kept here (ADR-0055 D17).
 */
export interface NodeReading {
  /** This node's board, read through what its tree's log holds; null where it has none. */
  board(): Promise<NodeBoard | null>;
  /** The user's words of this node's decision record, onto its board as they stand (ADR-0057 R12): what that changed, and whom it reaches. Empty with no plan below. */
  holdUserWords(): string[];
  /** The board as a child reads what binds it from above, with nothing to wait for; null at the root, which nothing is above. */
  above(): NodeBoard | null;
  /** A planner's `post`, in its own workspace. */
  post(args: PostArgs): Promise<McpToolReply>;
  /** What `task`'s landing owes the plan it landed in; undefined with no board, so a flat landing waits on nothing. */
  landed(task: Readonly<Task>): Promise<void> | undefined;
  /** What is below this plan; null with nothing delegated, so a flat run opens no ledger. */
  subtree(): Promise<Subtree | null>;
  /** A planner's `read`: its whole plan, and what is below it (ADR-0057 R11). */
  read(args: ReadTaskArgs): Promise<McpToolReply>;
  /** A subplanner's report, read against its own plan and what is below it (ADR-0057 R1, R2). */
  report(report: TakenReport): HandoffCheck<TakenReport>;
}

/** What a node's reading reads of its Session, afresh each time it asks. */
export interface ReadingHost {
  /** This node's side of the tree's ledger, whose log the board and the subtree are folds of. */
  readonly funds: NodeFunding;
  /** Whether delegation is offered here at all: with it off, no plan holds a board. */
  readonly delegationOffered: boolean;
  /** This node's plan as it stands. */
  tasks(): readonly Task[];
  /** The numbers it gave. */
  numbers?(): TaskNumbers;
  /** This node's decision record, whose constraints bind the plans below (ADR-0057 R12). */
  record(): readonly DecisionRecordEntry[];
  /** The saved logs of this node's own attempts. */
  readonly logs: TaskLogReader;
  /** The root's workspace, under which every node's state sits (ADR-0055 D11). */
  stateRoot(): string;
  /** Where this node's planner works, whose files a post pins. */
  workspaceRoot(): string;
  /** Where the board's file evidence is compared (ADR-0057 R9). */
  readonly git: BoardGit;
  /** The child session seated in `taskId`'s worktree, if one is. */
  childSession(taskId: string): string | undefined;
  /** The tree's plans, one directory at every depth (ADR-0055 D20). */
  directory(): Pick<ChildDirectory, 'overview'>;
  /** A line for the plan above's next turn, which it does not open; absent at the root. */
  readonly tellAbove?: (line: string) => void;
  /** The lines a landing owes this plan's running tasks (ADR-0057 R6). */
  addressed(task: Readonly<Task>): Promise<void>;
}

export interface RootReadingHost extends ReadingHost {
  /** The session the tree is the root of: a new one has a tree of its own. */
  sessionId(): string;
}

export interface ChildReadingHost extends ReadingHost {
  /** Its root's session, under which its own state and every sibling's sits. */
  readonly rootSessionId: string;
  /** `read` of a task its delegated task depends on, in the plan above; absent for a child with no attempt over it. */
  readAbove?(args: ReadTaskArgs): Promise<McpToolReply>;
}

/** `above:#3`, as a subplanner names a task of the plan above: its own plan has a #3 too. */
const ABOVE_REF = /^#?above:(.+)$/;

abstract class Reading implements NodeReading {
  constructor(private readonly host: ReadingHost) {}

  /** The session the tree's plans are saved under. */
  protected abstract rootSessionId(): string;
  /** The tree to read what is below through; null where it cannot be had. */
  protected abstract tree(): Promise<TreeLedger | null>;

  /** Whether anything is, or was, below this node: an open tree, or a delegated task that will open one. */
  private delegates(): boolean {
    return this.host.funds.tree !== null || flattenTasks(this.host.tasks()).some((task) => task.type === 'delegated');
  }

  /** Whether this node has a board (ADR-0057 R8): a child always, and a root from its first delegated task. A flat plan never does, and never opens a ledger for one. */
  private get holdsBoard(): boolean {
    return this.host.delegationOffered && this.delegates();
  }

  private boardOn(log: TreeLedger): NodeBoard {
    return new NodeBoard({
      log: {
        post: (node, draft) => log.post(node, draft),
        board: (node) => log.board(node),
        boardBelow: (node) => (log.has(node) ? log.board(node) : []),
        pinsTold: (node) => log.pinsTold(node),
        tellPins: (node, refs) => log.tellPins(node, refs),
        below: (node) => log.below(node),
      },
      node: this.host.funds.path,
      git: this.host.git,
      checks: () => checkWords(this.host.tasks()),
    });
  }

  async board(): Promise<NodeBoard | null> {
    if (!this.holdsBoard) return null;
    const log = await this.tree();
    if (!log) return null;
    const board = this.boardOn(log);
    // Also here: a constraint recorded before the first plan below had no board to go on.
    board.holdUserWords(this.host.record());
    return board;
  }

  holdUserWords(): string[] {
    const { tree } = this.host.funds;
    return tree && this.holdsBoard ? this.boardOn(tree).holdUserWords(this.host.record()) : [];
  }

  above(): NodeBoard | null {
    return null;
  }

  /** {@link above} for a node that has a tree over it. */
  protected boardUnder(tree: TreeLedger | null): NodeBoard | null {
    return tree && this.holdsBoard ? this.boardOn(tree) : null;
  }

  async post(args: PostArgs): Promise<McpToolReply> {
    const board = await this.board();
    if (!board) return { text: 'This plan has no board: it gains one with its first delegated task. Nothing was posted.', isError: true };
    return board.post(args, {}, blobsIn(this.host.workspaceRoot()), this.host.tellAbove);
  }

  /**
   * ADR-0057 R6: a delegated task's contracts rise to this board, then each
   * running task that declared what it touched gets its line. A failure here
   * costs a line, and never the landing.
   */
  landed(task: Readonly<Task>): Promise<void> | undefined {
    if (!this.holdsBoard) return undefined;
    return this.raiseAndAddress(task).catch((err: unknown) => console.warn(`[scope] Task "${task.title}" landed, and what it owed the tasks beside it failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  private async raiseAndAddress(task: Readonly<Task>): Promise<void> {
    const provides = task.scope?.provides ?? [];
    const child = this.host.childSession(task.id) ?? task.runnerSessionId;
    if (provides.length > 0 && child) {
      const log = await this.tree();
      if (log) await this.boardOn(log).raise(log.boardOf(child), provides);
    }
    await this.host.addressed(task);
  }

  async subtree(): Promise<Subtree | null> {
    if (!this.delegates()) return null;
    const tree = await this.tree();
    return tree && this.subtreeOn(tree);
  }

  /** A child's ledger is its root's, so nothing here waits. */
  report(report: TakenReport): HandoffCheck<TakenReport> {
    const { tree, path: node } = this.host.funds;
    return takeReport(report, {
      plan: { node, tasks: this.host.tasks(), logs: this.host.logs, numbers: () => this.host.numbers?.() },
      subtree: tree && this.subtreeOn(tree),
      tokens: tree?.taskSpent(node) ?? 0,
      estimated: tree?.taskSpent(node, 'estimated') ?? 0,
    });
  }

  async read(args: ReadTaskArgs): Promise<McpToolReply> {
    const board = isBoardRef(String(args.task)) ? await this.board() : null;
    if (board) return board.read(String(args.task));
    const tree = parseTreeRef(String(args.task));
    if (tree && !resolveTaskRef(this.host.tasks(), String(args.task))) {
      const view = await this.host.directory().overview({ here: this.host.funds.path, ...tree });
      return 'refused' in view ? { text: view.refused, isError: true } : { text: treeOverviewText(view, { spend: this.host.funds.path === ROOT_NODE }) };
    }
    return readTask(args, undefined, this.host.tasks(), this.host.logs, await this.subtree(), this.host.numbers?.());
  }

  /** The plans below this one on `tree`, each read when asked for (ADR-0055 D17, ADR-0057 R1). */
  private subtreeOn(tree: TreeLedger): Subtree {
    const baseDir = this.host.stateRoot();
    const rootSessionId = this.rootSessionId();
    const here = this.host.funds.path;
    return new Subtree({
      here,
      tasks: () => this.host.tasks(),
      nodes: () => tree.below(here),
      plan: ({ sessionId }) => loadChildSession({ baseDir, rootSessionId, sessionId })?.plan.tasks,
      numbers: ({ sessionId }) => loadChildSession({ baseDir, rootSessionId, sessionId })?.plan.taskNumbers,
      logs: ({ sessionId }) => {
        const location: TaskLogLocation = { baseDir, sessionId, rootSessionId };
        return { attempts: (taskId) => listTaskLogAttempts(location, taskId), events: (taskId, attempt) => readTaskLog(location, taskId, attempt) };
      },
    });
  }
}

/** The root's reading: its tree is its own session's, whose log the first read of what is below opens (ADR-0058 S3). */
export class RootReading extends Reading {
  constructor(private readonly root: RootReadingHost) {
    super(root);
  }

  protected rootSessionId(): string {
    return this.root.sessionId();
  }

  protected tree(): Promise<TreeLedger | null> {
    return this.root.funds.ledger().catch(() => null);
  }
}

/** A child's reading: its root's tree, which its carve gave it open, so it never opens one. */
export class ChildReading extends Reading {
  constructor(private readonly child: ChildReadingHost) {
    super(child);
  }

  protected rootSessionId(): string {
    return this.child.rootSessionId;
  }

  override async read(args: ReadTaskArgs): Promise<McpToolReply> {
    const above = ABOVE_REF.exec(String(args.task))?.[1];
    if (above === undefined || !this.child.readAbove) return super.read(args);
    // A plan's path, `above:1:#3`, is whole as it is; only a bare order takes its "#".
    return this.child.readAbove({ ...args, task: /^[0-9]/.test(above) && !parsePlanPath(above) ? `#${above}` : above });
  }

  override above(): NodeBoard | null {
    return this.boardUnder(this.child.funds.tree);
  }

  /** Null for a child no carve gave a budget, which holds no tree to read. */
  protected tree(): Promise<TreeLedger | null> {
    return Promise.resolve(this.child.funds.tree);
  }
}
