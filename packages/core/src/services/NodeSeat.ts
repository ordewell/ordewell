import { flattenTasks, type LegacyPlanState, type PendingPlanTurn, type Task } from '../models/Task';
import { nodeText, type HandoffCheck } from '../models/Handoff';
import { onOneLine } from '../models/lineBreaks';
import type { ExecutionActor, SupervisorLevel } from '../models/Execution';
import type { NodePath } from '../models/TreeEvent';
import { textHead } from '../utils/textCut';
import { checkpointCommand } from './checkpointAnswer';
import { CHILD_ENDED, type ChildDirectory } from './ChildDirectory';
import type { ChildNode, NodeEnd, NodeState, SubplannerLink, TakenReport } from './ChildPlanRunner';
import type { CommandOutcome, ExecutionCommand } from './ExecutionCommands';
import type { Mandate } from './Mandate';
import type { NodeFunding } from './NodeFunding';
import { PlannerTurnDiscardedError, PlannerTurnStoppedError } from './PlannerConversation';
import { PERSON_SPOKE, type PlanTurnInput } from './PlanTurns';
import { surfacePlan, type ChildControlOutcome, type ChildMessageOutcome, type ChildPlanView, type ChildTaskControl, type LimitReset, type PlannerTurnReplay, type RunView, type SessionMessage, type SessionNotice } from './SessionMessage';
import { STOPPED_ABOVE } from './runHolds';
import type { SlotPool } from './SlotPool';
import type { TaskNumbers } from './TaskNumbers';
import { taskRefOf } from './TaskRefs';

/**
 * Where a node sits under its parent, as its Session asks for it: the node its
 * parent's attempt drives, the seat a surface reaches it through, and what a
 * person may say to it there (ADR-0055 D6, D20). One kind of node at every
 * depth (ADR-0055 D4), so a Session holds one of these and never asks which
 * depth it is at: a {@link RootSeat} has no parent, a {@link ChildSeat} sits
 * under its parent's delegated task.
 */
export interface NodeSeat {
  /** This node as its parent's attempt drives it. */
  asNode(task: Task, mandate: Mandate): ChildNode;
}

/** Its planner's turns, as a seat reads them: the Session's `PlanTurns`, narrowed. */
export interface SeatTurns {
  readonly turnRunning: boolean;
  enqueue(input: PlanTurnInput): Promise<unknown>;
  heldWithoutCaller(): readonly PendingPlanTurn[];
}

/** What a seated node reads of its Session, afresh each time it asks. */
export interface ChildSeatHost {
  /** Its parent's attempt, which a person's message reaches through (ADR-0055 D5). */
  readonly link: SubplannerLink;
  /** Its level, the actor a person's control runs as. */
  readonly depth: number;
  /** Where it stands in the tree, as the plan above reads it named. */
  node(): NodePath;
  /** The root's, which a surface finds this child through (D20). */
  readonly directory: Pick<ChildDirectory, 'seat'>;
  /** The root's, which knows how long the tree was held on a usage limit (ADR-0056 M3). */
  readonly pool: Pick<SlotPool, 'heldSince'>;
  readonly funds: Pick<NodeFunding, 'turnRefusal' | 'stoppedFor' | 'workStopped' | 'paused' | 'pausedSince' | 'closeOwn'>;
  sessionId(): string;
  goal(): string;
  plan(): LegacyPlanState | null;
  /** The plan's tasks as they stand. */
  tasks(): readonly Task[];
  /** The numbers it gave. */
  numbers?(): TaskNumbers;
  /** A copy of them, for a surface. */
  snapshot(): Task[];
  run(): RunView;
  plannerTurnId(): string | undefined;
  plannerCompaction(): Extract<SessionMessage, { type: 'planner_compaction' }> | undefined;
  /** What its open planner turn has shown so far (ADR-0017 R1). */
  plannerTurn(): PlannerTurnReplay | undefined;
  /** Its planner is in a turn, waiting for one, or a queued one is running. */
  working(): boolean;
  /** Its planner is in a turn, not waiting for one. */
  turnUnderWay(): boolean;
  /** A usage limit cut its planner's turn, which goes again by itself at the reset. */
  limitWaits(): boolean;
  /** See {@link SeatedChild.limits}. */
  limitsStoodOn(): readonly LimitReset[] | null;
  /** Who stopped this task of its plan from above it, while it has not been started again. */
  stopperAbove(taskId: string): string | undefined;
  /** The plan above continues this one: its loop guards begin afresh (ADR-0029). */
  continuedFromAbove(): void;
  /** Its conversation is under way, or opening. */
  opened(): boolean;
  turns(): SeatTurns;
  /** A turn behind what is in flight, the conversation's opening included. */
  follow(input: PlanTurnInput): Promise<unknown>;
  startPlanning(goal: string): Promise<unknown>;
  continueConversation(text: string): Promise<unknown>;
  execute(command: ExecutionCommand, actor: ExecutionActor): Promise<CommandOutcome>;
  /** Who its planner's turn acts as. */
  actor(): ExecutionActor;
  awaitsCheckpoint(taskId: string): boolean;
  checkpointQuestion(taskId: string): string | undefined;
  /** This plan's own planner answers the task's question, or will: only what it read and left is a person's (ADR-0053). */
  questionWithPlanner(taskId: string): boolean;
  /** Its planner waits on the plan above, or no longer does: what this plan's tasks ask waits with it (ADR-0056 M8). */
  holdQuestions(held: boolean): void;
  /** What its children are owed on a Continue, which its subplanner hears with `text` (ADR-0055 D17). */
  owesChildren(text: string): string[];
  /** Why no claim and no planner turn may start here (ADR-0055 D16). */
  nodeRefusal(): string | null;
  /** Why nothing may start here, what is in flight finishing first (ADR-0056 M10). */
  withdrawn(): string | null;
  /** What the person is asked at their limit, on the child it is for. */
  limitQuestion(): string | undefined;
  /** They let it go on, and what was saved is being started again. */
  goingOn(): boolean;
  /** Their limit cut its planner's turn, which has not gone on. */
  turnCut(): boolean;
  /** That turn goes on now, or is made up for by another. */
  turnResumed(): void;
  /** An attempt is live or work is merging: not what a retry or a limit's reset would start later. */
  atWork(): boolean;
  runIsLive(): boolean;
  /** What landed is not merged into the delegated task's branch yet. */
  unmerged(): boolean;
  wakeOwed(): boolean;
  supervisorLevel(): SupervisorLevel;
  takeReport(report: TakenReport): HandoffCheck<TakenReport>;
  /** What binds it from above that its planner has not read, told by the reading (ADR-0057 R12). */
  unread(): string | null;
  notice(level: SessionNotice['level'], message: string): void;
  stopSubtree(): Promise<void>;
  /** Destroy the Session; resolves once everything under it has gone. */
  destroy(): Promise<void>;
  leaveAsItStands(): void;
}

const ANSWERED = { approve: 'approved', reject: 'rejected', reply: 'answered' } as const;

/** What a planner whose turn the person's limit cut is told as it goes on. */
const GO_ON = 'Ordewell paused this plan in the middle of your turn, and it goes on now. Your tasks go on where they stopped. Carry on from where you were.';

const THEIRS_TO_ACT_ON = ' (their words to that plan, which acts on them: do not repeat or undo it).';

/** How much of a person's words the plan above is told; the whole of them is the subplanner's. */
const TOLD_WORDS = 300;

/** And of a task's title, which a model wrote: quoted whole, it could pass for a person's words beside it. */
const NAMED_TITLE = 80;

function quotedWords(text: string, max = TOLD_WORDS): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return JSON.stringify(line.length > max ? `${textHead(line, max - 1)}…` : line);
}

/** How many tasks a wait names before it counts them. */
const WAITS_NAMED = 3;

const STOPPED_UNANSWERED = 'This child plan stopped before its subplanner answered your message.';

/** What a person hears of a message nothing answered, nobody else holding the call. The child's report ending the turn that read it is no news. */
function personUnanswered(err: unknown): string | null {
  if (err instanceof PlannerTurnDiscardedError && !err.unread) return null;
  if (err instanceof PlannerTurnDiscardedError || err instanceof PlannerTurnStoppedError) return STOPPED_UNANSWERED;
  return `Your message to this child plan went unanswered: ${err instanceof Error ? err.message : String(err)}`;
}

/** The root's seat: it has no parent, so no attempt drives it and a person speaks to it as the user. */
export class RootSeat implements NodeSeat {
  asNode(): ChildNode {
    throw new Error('The root has no parent, so no attempt drives it as a child.');
  }
}

/** A child's seat, under its parent's delegated task: its attempt drives it, and a person watching may speak to it (ADR-0055 D20). */
export class ChildSeat implements NodeSeat {
  constructor(private readonly host: ChildSeatHost) {}

  asNode(task: Task, mandate: Mandate): ChildNode {
    const { host } = this;
    let toldOfHeld = false;
    const asking = () => flattenTasks(host.tasks()).filter((held) => host.awaitsCheckpoint(held.id)).map((held) => held.id);
    const leave = host.directory.seat({
      sessionId: host.sessionId(),
      taskId: task.id,
      title: task.title,
      working: () => host.working(),
      refusal: () => this.personRefused(),
      view: () => this.seenFromAbove(),
      hear: (text) => this.hearPerson(text),
      tasks: () => host.tasks(),
      ...(host.numbers ? { numbers: () => host.numbers!() } : {}),
      waitsFor: () => this.waitsFor(),
      limits: () => host.limitsStoodOn(),
      question: (taskId) => (host.awaitsCheckpoint(taskId) ? host.checkpointQuestion(taskId) : undefined),
      checkpoints: () => asking(),
      leftToPerson: () => asking().filter((taskId) => !host.questionWithPlanner(taskId)),
      node: () => host.node(),
      control: (taskId, control, by) => (control.kind === 'stop' ? this.stoppedFromAbove(taskId, by ?? 'person') : this.controlledByPerson(taskId, control)),
    });
    return {
      sessionId: host.sessionId(),
      protectedPaths: mandate.exclusions.protectedPaths,
      wallClockMs: mandate.limits.wallClockMs,
      heldSince: (since) => host.pool.heldSince(since) + host.funds.pausedSince(since),
      startPlanning: (goal) => host.startPlanning(goal),
      continueConversation: (text) => host.continueConversation(text),
      resumeTurn: (goal, say) => {
        host.turnResumed();
        return host.plan() || say !== undefined ? host.continueConversation(say ?? GO_ON) : host.startPlanning(goal);
      },
      goOn: (text, goal, sent = []) => this.goOn(text, goal, sent),
      unread: () => host.unread(),
      hear: (line) => {
        const input: PlanTurnInput = { source: 'supervisor', text: line, rides: true };
        // Before its opening has a plan to keep it on, it waits behind that.
        void (host.plan() ? host.turns().enqueue(input) : host.follow(input)).catch(() => undefined);
      },
      holdQuestions: (held) => host.holdQuestions(held),
      state: () => this.nodeState(),
      takeReport: (report) => host.takeReport(report),
      leaveAsItStands: () => host.leaveAsItStands(),
      // Before the stop, which drops what a context pause held; halting closes the
      // seat first, so no message comes in behind this and one notice covers them all.
      halt: () => {
        if (!toldOfHeld && host.turns().heldWithoutCaller().some((t) => t.aside === PERSON_SPOKE)) {
          toldOfHeld = true;
          host.notice('warn', STOPPED_UNANSWERED);
        }
        return host.stopSubtree();
      },
      close: async () => {
        await host.destroy();
        leave();
        host.funds.closeOwn();
      },
    };
  }

  /** This child as a surface that selected it opens it, the same shape a joining client reads of any session. */
  private seenFromAbove(): Omit<ChildPlanView, 'child'> {
    const { host } = this;
    const plan = host.plan();
    const plannerTurnId = host.plannerTurnId();
    const plannerCompaction = host.plannerCompaction();
    const plannerTurn = host.plannerTurn();
    return {
      goal: host.goal(),
      plan: plan ? surfacePlan({ ...plan, tasks: host.snapshot() }) : null,
      run: host.run(),
      ...(plannerTurnId ? { plannerTurnId } : {}),
      ...(plannerCompaction ? { plannerCompaction } : {}),
      ...(plannerTurn ? { plannerTurn } : {}),
    };
  }

  /** What it waits for, read off its own plan and planner; nothing while its planner is in a turn or about to open one. */
  private waitsFor(): string | undefined {
    const { host } = this;
    if (host.limitWaits()) return 'its planner\'s usage limit to reset';
    if (host.working()) return undefined;
    const tasks = flattenTasks(host.tasks());
    const named = (held: readonly Task[]) => `${held.slice(0, WAITS_NAMED).map((task) => taskRefOf(host.tasks(), task.id) ?? task.id).join(', ')}${held.length > WAITS_NAMED ? ` and ${held.length - WAITS_NAMED} more` : ''}`;
    const running = tasks.filter((task) => task.status === 'in_progress');
    if (running.length > 0) return `${named(running)} to end`;
    const waiting = tasks.filter((task) => task.status === 'awaiting_user');
    return waiting.length > 0 ? `an answer or a retry of ${named(waiting)}` : undefined;
  }

  /** `opensTurn`: an answer does not, and a runner must not stay parked at its question for want of a turn nobody takes. */
  private personRefused({ opensTurn = true }: { opensTurn?: boolean } = {}): Extract<ChildMessageOutcome, { ok: false }> | null {
    const { host } = this;
    if (!host.link.listening()) return CHILD_ENDED;
    const refused = host.nodeRefusal() ?? (opensTurn ? host.funds.turnRefusal() : null) ?? (host.opened() ? null : 'This child plan has not started its conversation yet.');
    return refused ? { ok: false, code: 'refused', message: refused } : null;
  }

  /**
   * A person's message to this child (ADR-0055 D20): a turn of its subplanner
   * as any other, its actor and mandate unchanged, so no budget, grant or
   * effect moves here. Skills are not resolved, which would be a person
   * loading them past the allowlist. The plan above is told in one line, so
   * the two do not work against each other; what comes of it is the
   * subplanner's to pass up.
   */
  private hearPerson(text: string): ChildMessageOutcome {
    const refused = this.personRefused();
    if (refused) return refused;
    const { host } = this;
    // Beside the message, not in it: their words stay as they wrote them in the transcript.
    const input: PlanTurnInput = { source: 'user', text, aside: PERSON_SPOKE };
    const taken = host.turns().turnRunning;
    host.link.spoken(async () => {
      try {
        await host.follow(input);
      } catch (err) {
        const told = personUnanswered(err);
        if (told) host.notice('warn', told);
      }
    });
    this.tellAbove(`a person wrote to its subplanner: ${quotedWords(text)}${THEIRS_TO_ACT_ON}`);
    return { ok: true, status: !taken && host.turns().turnRunning ? 'woken' : 'queued' };
  }

  /** On the next turn of the plan above, opening none (ADR-0057 R4). */
  private tellAbove(what: string): void {
    this.host.link.tell(`- plan ${nodeText(this.host.node())} below: ${what}`);
  }

  private named(task: Task): string {
    return `${taskRefOf(this.host.tasks(), task.id) ?? task.id} ${quotedWords(task.title, NAMED_TITLE)}`;
  }

  /**
   * A person's control on this plan's own task (ADR-0055 D20): the command its
   * subplanner could call, as its subplanner, so its held mandate decides and
   * no budget, grant or effect moves here. An id this plan does not hold is
   * refused rather than resolved, and the question is compared in the same
   * tick the seam checks and answers it, so no answer lands on a later one.
   * The subplanner hears of it on its next turn, and none is opened to tell it.
   */
  private async controlledByPerson(taskId: string, control: Exclude<ChildTaskControl, { kind: 'stop' }>): Promise<ChildControlOutcome> {
    const refused = this.personRefused({ opensTurn: control.kind !== 'checkpoint' });
    if (refused) return refused;
    const { host } = this;
    const task = flattenTasks(host.tasks()).find((one) => one.id === taskId);
    if (!task) {
      return { ok: false, code: 'no_task', message: `This child plan has no task "${taskId}".` };
    }
    if (control.kind === 'checkpoint' && !(host.awaitsCheckpoint(taskId) && host.checkpointQuestion(taskId) === control.question)) {
      return { ok: false, code: 'not_waiting', message: 'That checkpoint is not waiting any more: it was answered, withdrawn or replaced by another question.' };
    }
    const outcome = await host.execute(
      control.kind === 'message'
        ? { command: 'message_task', task: taskId, text: control.text }
        : checkpointCommand(taskId, control.answer, { reason: control.reason }),
      { kind: 'subplanner', depth: host.depth, person: true },
    );
    if (!outcome.ok) return { ok: false, code: 'refused', message: outcome.message };
    const said = control.kind === 'message' ? control.text : control.reason;
    const did = control.kind === 'message' ? `wrote to its task ${this.named(task)}` : `${ANSWERED[control.answer]} what its task ${this.named(task)} asked`;
    this.tellAbove(`a person ${did}${said ? `: ${quotedWords(said)}` : ''}${THEIRS_TO_ACT_ON}`);
    void host.turns().enqueue({ source: 'supervisor', text: `A person acted on your plan: ${outcome.message}${said ? ` They said: ${said}` : ''}`, rides: true }).catch(() => undefined);
    return { ok: true, message: outcome.message, ...(outcome.payload?.kind === 'message' ? { id: outcome.payload.id } : {}) };
  }

  /**
   * A person, or a planner over this plan, ends one of its tasks (ADR-0055 D20).
   * What refuses a message or an answer refuses no stop, since it starts
   * nothing. The subplanner is told who did it, so it does not read a task it
   * never stopped as its own to run again; the line opens no turn, and a plan
   * left with nothing running wakes by itself.
   */
  private async stoppedFromAbove(taskId: string, by: 'person' | 'above'): Promise<ChildControlOutcome> {
    const { host } = this;
    if (!host.link.listening()) return CHILD_ENDED;
    const task = flattenTasks(host.tasks()).find((one) => one.id === taskId);
    if (!task) return { ok: false, code: 'no_task', message: `This child plan has no task "${taskId}".` };
    const name = this.named(task);
    const outcome = await host.execute({ command: 'stop_task', task: taskId }, { kind: 'subplanner', depth: host.depth, ...(by === 'person' ? { person: true } : { above: true }) });
    if (!outcome.ok) return { ok: false, code: 'refused', message: outcome.message };
    // A planner that stopped it knows, or is over one that will read of it here.
    if (by === 'person') this.tellAbove(`a person stopped its task ${name}${task.type === 'delegated' ? ' and the plan below it' : ''} (that plan was told: do not start it again unless asked to).`);
    void host.turns().enqueue({ source: 'supervisor', text: `${by === 'person' ? 'A person' : 'A plan above'} stopped ${name}${task.type === 'delegated' ? ' and the plan below it' : ''}. Do not start it again unless asked to: go on without it, or say in your report or a question what is missing.`, rides: true }).catch(() => undefined);
    return { ok: true, message: outcome.message };
  }

  /**
   * Reopened (ADR-0055 D17): as Execute, so what failed is retried, but for its
   * own children, which go on under this same Continue, and then its subplanner
   * goes on. One whose plan never reached the disk plans its goal, and one with
   * nothing left to run goes straight to its turn: it may owe only its report.
   * What changed above it since is in that turn's briefing (ADR-0057 R12).
   */
  private async goOn(text: string, goal: string, sent: readonly string[]): Promise<unknown> {
    const { host } = this;
    host.continuedFromAbove();
    // The first waits behind that opening, as a message sent during one does.
    if (host.tasks().length === 0) return Promise.all([host.startPlanning(goal), ...sent.map((message) => host.continueConversation(message))]);
    const said = [text, ...sent].join('\n\n');
    const left = flattenTasks(host.tasks()).some((task) => task.type !== 'user' && task.status !== 'completed' && task.status !== 'skipped');
    if (!left) return host.continueConversation(said);
    const held = host.owesChildren(text);
    // As the plan above, whose retry this is: no guard of this node holds what it runs again.
    const run = await host.execute({ command: 'run_plan' }, { kind: 'subplanner', depth: host.depth, above: true });
    if (!run.ok) throw new Error(run.message);
    return host.continueConversation([said, ...held].join('\n\n'));
  }

  /** What its parent reads of it, afresh (ADR-0055 D6). */
  private nodeState(): NodeState {
    const { host } = this;
    const planTasks = host.tasks();
    const tasks = flattenTasks(planTasks);
    const label = (task: Task) => `${taskRefOf(planTasks, task.id) ?? `#${task.order}`} ${JSON.stringify(onOneLine(task.title))}`;
    const live = host.runIsLive();
    const open = tasks.filter((task) => task.status !== 'completed' && task.status !== 'skipped');
    // The line that tells of a stop waits for the next turn, and this one may ask before that.
    const stoppers = new Map(open.flatMap((task) => { const by = host.stopperAbove(task.id); return by ? [[task.id, by] as const] : []; }));
    return {
      unfinished: [
        ...(tasks.length === 0 ? ['the child plan holds no tasks'] : []),
        ...(live ? ['its run has not settled'] : []),
        ...open.map((task) => `${label(task)} is ${task.status}${stoppers.has(task.id) ? `, stopped by ${stoppers.get(task.id)}` : ''}`),
        ...(host.unmerged() ? ['what landed is not merged into the delegated task\'s branch'] : []),
        ...(stoppers.size > 0 ? [STOPPED_ABOVE] : []),
      ],
      completed: tasks.filter((task) => task.status === 'completed').length,
      live,
      plannerBusy: host.working(),
      plannerRunning: host.turnUnderWay(),
      limitWaits: host.limitWaits(),
      wakeOwed: host.wakeOwed(),
      stoppedFor: this.stoppedFor(),
      workStopped: this.workStopped(),
      withdrawn: host.withdrawn(),
      paused: this.pausedAtLimit(),
      turnCut: host.turnCut(),
      tasks: tasks.map((task) => ({ label: label(task), status: task.status })),
    };
  }

  /** Its tasks have spent all but its report's share (ADR-0056 M5). */
  private workStopped(): NodeState['workStopped'] {
    const stop = this.host.funds.workStopped();
    return stop && { ...stop, working: this.host.atWork() };
  }

  /** It waits for the person at their limit (ADR-0056 M5). */
  private pausedAtLimit(): NodeState['paused'] {
    if (!this.host.funds.paused()) return this.host.goingOn() ? {} : null;
    const question = this.host.limitQuestion();
    return question === undefined ? {} : { question };
  }

  /** Why this node stops now: a child has nobody else to wait for (ADR-0056 M5, M8). */
  private stoppedFor(): NodeEnd | null {
    const { host } = this;
    const outOfBudget = host.funds.stoppedFor();
    if (outOfBudget) return { why: outOfBudget, ends: 'blocked' };
    const settings = host.plan()?.runSettings;
    if (settings?.unsupervised !== undefined) return { why: `its subplanner could not restart: ${settings.unsupervised}`, ends: 'failed' };
    if (settings && host.supervisorLevel() !== 'act') return { why: 'its loop guard stopped its subplanner', ends: 'blocked' };
    return null;
  }
}
