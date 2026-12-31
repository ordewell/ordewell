import { EventEmitter } from 'events';
import type { AskCheckpoint, IRunner, IRunnerSession, QueuedTaskMessage, StructuredEvent, StructuredTurnEnd, TaskMessageFrom } from '../interfaces/IRunner';
import type { RunnerCommand } from '../models/RunnerCommand';
import type { Task, VerificationCheck } from '../models/Task';
import { checkHandoff, workElsewhere, type HandoffCheck, type SubtreeReport } from '../models/Handoff';
import { countChildTasks, underProtectedPath, type ChildTaskCounts } from '../models/Delegation';
import { onOneLine } from '../models/lineBreaks';
import type { UsageRecord } from '../models/Usage';
import { AbstractRunner, AbstractRunnerSession, type RunnerSpawnOptions } from './AbstractRunner';
import type { CheckpointAnswer, McpToolReply, ReadTaskArgs, TaskCompleteArgs } from './mcp/tools';
import { commitsBeside } from './handoffReferences';
import { textHead } from '../utils/textCut';

/** Why a node may do nothing more, and the status that ends it with (ADR-0056 M5, M8). */
export interface NodeEnd {
  why: string;
  ends: 'blocked' | 'failed';
}

/** What a parent reads of a child (ADR-0055 D6), all of it read afresh from the child's plan and run. */
export interface NodeState {
  /** What keeps a `done` from being taken, in the words of a refusal; empty once the run has settled and landed. */
  unfinished: readonly string[];
  /** Tasks that finished with a pass. */
  completed: number;
  /** An attempt is live, or a run is opening or merging. */
  live: boolean;
  /** A planner turn holds the conversation, or waits for it. */
  plannerBusy: boolean;
  /** A planner turn is under way, not one still waiting for a place in the tree or for a usage limit's reset. */
  plannerRunning: boolean;
  /** A usage limit cut its planner's turn, which goes again by itself at the reset. */
  limitWaits: boolean;
  /** Something gathered for the subplanner will open a turn by itself. */
  wakeOwed: boolean;
  /** Why this node stops now, or null: what ends it with no call of its own. */
  stoppedFor: NodeEnd | null;
  /** Why its tasks may spend nothing more, though its subplanner has a turn left for its report; null while they may (ADR-0056 M5). `person`: they said to stop at their limit, so nobody else can give it more. */
  workStopped: { why: string; person: boolean; working: boolean } | null;
  /** Why nothing may start here though what is in flight may finish, or null (ADR-0056 M10). */
  withdrawn: string | null;
  /** It waits for the person at their token limit: nothing here starts or ends, whatever else is true of it. `question` is what they are asked, on the one child the limit is for (ADR-0056 M5). */
  paused: { question?: string } | null;
  /** That wait cut its planner's turn, which goes on by {@link ChildNode.resumeTurn} once it is over. */
  turnCut: boolean;
  /** One line per task, as a derived report lists them. */
  tasks: readonly { label: string; status: Task['status'] }[];
}

/** A subplanner's report once Ordewell has read what it names (ADR-0057 R2). */
export type TakenReport = TaskCompleteArgs & { subtree?: SubtreeReport; byOrdewell?: true };

/** The child, as its attempt drives it: nothing of the Session it is, or of a surface. */
export interface ChildNode {
  readonly sessionId: string;
  /** Its protected paths, its ancestors' with them (ADR-0056 M4). */
  readonly protectedPaths: readonly string[];
  /** The time it has to run in (ADR-0056 M3). */
  readonly wallClockMs: number | null;
  /** How much of the time since `since` its tree is held on a usage limit, or it waits for the person at their token limit: neither is on its clock (M3). */
  heldSince(since: number): number;
  startPlanning(goal: string): Promise<unknown>;
  continueConversation(text: string): Promise<unknown>;
  /** Reopened (ADR-0055 D17): acts as Execute there, and its subplanner goes on with `text`, and with what was `sent` as it reopened; one that never wrote a plan plans `goal`. */
  goOn(text: string, goal: string, sent?: readonly string[]): Promise<unknown>;
  /** What binds it from above that its planner has not read, which reading here tells it (ADR-0057 R12); null with nothing. */
  unread(): string | null;
  /** A line for the subplanner's next turn, which opens none (ADR-0057 R6): a landing is no reason to wake it. */
  hear(line: string): void;
  /** Whether its subplanner waits on the plan above, or for the person at their limit: what its own plan asks it waits too, on no deadline (ADR-0056 M8). */
  holdQuestions(held: boolean): void;
  state(): NodeState;
  /** Its planner goes on with the turn {@link NodeState.turnCut} cut, told `say` where that was not simply to carry on, or with `goal` where that turn would have planned it. */
  resumeTurn(goal: string, say?: string): Promise<unknown>;
  /** A report held to its plan and subtree, its references pinned and what crosses a level read verbatim (ADR-0057 R1, R2). */
  takeReport(report: TakenReport): HandoffCheck<TakenReport>;
  /** The host is going: it and every plan under it are saved as they stand, and no more (ADR-0081). */
  leaveAsItStands(): void;
  /** End its subtree (D16). Resolves once nothing of it is left, however long that takes. */
  halt(): Promise<void>;
  /** Let its Session go, and what it did not spend return (ADR-0056 M5). */
  close(): Promise<void>;
}

/** What a subplanner's token calls and what its Session tells of itself, bound to one attempt (ADR-0055 D5). */
export interface SubplannerLink {
  taskComplete(report: TaskCompleteArgs): Promise<McpToolReply>;
  checkpoint(question: string): McpToolReply;
  /** Something changed that a verdict or the completion reminder may read. */
  changed(): void;
  /** A Stop stands over this node, its own or an ancestor's (ADR-0055 D16). */
  stopped(): boolean;
  /** Its report is taken: it can still hear a person, but no work starts (ADR-0055 D7). */
  reported(): boolean;
  /** What its planner or a task spent, as it arrives: charged where it was spent, and rolled up to each level for its row (ADR-0055 D20). */
  usage(record: UsageRecord): void;
  /** The delegated task as the plan above holds it now: an edit there reaches the child with its next turn (ADR-0057 R12). */
  given(): Readonly<Task> | undefined;
  /** The handoffs of the tasks the delegated task depends on (ADR-0047). */
  handoffs(): string;
  /** `read` of one of those tasks, within what the delegated task may read. */
  readAbove(args: ReadTaskArgs): Promise<McpToolReply>;
  /** The attempt is still open, so a person's message has a turn to reach (D20). */
  listening(): boolean;
  /** Work somewhere below went on: its runner printed or spent. */
  alive(): void;
  /** A line for the plan above's next turn, which it does not open. */
  tell(line: string): void;
  /** Its planner is paused by its wake-up guard: the plan above is told until when, and what waits (ADR-0029). */
  paused(until: string, waits: string): void;
  /** When a person or the plan above last spoke to it, its start included: what a person stopped after that, it does not start on its own. */
  askedAt(): number;
  /** A turn a person's message opens: the attempt waits for it, and owes it nothing. */
  spoken(turn: () => Promise<unknown>): void;
}

/** The parent, as a child's attempt needs it. */
export interface ChildHost {
  /**
   * Carve the child's mandate and budget, and build it in `cwd` (ADR-0056 M4,
   * M5), or the child `reopening` from its saved file (ADR-0055 D17). Rejects,
   * naming the level, for what cannot be carved.
   */
  openChild(task: Task, cwd: string, link: SubplannerLink, reopening?: string): Promise<ChildNode>;
  /** What the delegated task's branch changed since its base, as `changeNames` calls it; `both` asks for both names, where a protected path may use either. */
  changedPaths(taskId: string, names?: 'both'): Promise<string[]>;
  /** The delegated task as this plan holds it now, and what it is handed of the tasks it depends on. */
  given(taskId: string): Readonly<Task> | undefined;
  handoffsFor(taskId: string): string;
  readFor(taskId: string, args: ReadTaskArgs): Promise<McpToolReply>;
  /** A Stop stands over this node, or its report is taken: what its children read of their ancestors (D16). */
  stopped(): boolean;
  /** Usage on its way up the tree, past this level's row. */
  passUp(record: UsageRecord): void;
  /** Work below went on, which every level above reads as life (ADR-0018 W1). */
  alive(): void;
  /** A child's line for this plan's next turn (ADR-0057 R4). */
  told(line: string): void;
  /** A child's planner is paused: see {@link SubplannerLink.paused}. */
  childPaused(taskId: string, until: string, waits: string): void;
  /** A child's tasks moved, so the row of its delegated task is stale (ADR-0055 D20). */
  moved(): void;
}

/** What `setTimeout` can hold. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** Once per attempt: a subplanner told this has no second turn to end without the call (ADR-0055 D6). */
const COMPLETION_REMINDER = 'Your turn ended with nothing running and no `task_complete` call. If your child plan reached the goal, call `task_complete` with status `done`; if it cannot, call it with status `blocked` or `failed` and the reason. If work is left, start it now. A second turn that ends like this fails the delegated task.';

/** The least a clock waits before it looks again while the person has not answered: what is left of it then stands still. */
const PAUSED_LOOK_MS = 1000;

/** A question for more, after the person said to stop. */
const NOTHING_MORE = 'Nobody can give this plan more now: the person this run is for stopped it at their limit. Report what is done with task_complete.';

/** Once per stop of its tasks: what is kept for the report pays for this turn and not for another (ADR-0056 M5). */
const lastTurnText = ({ why, person }: { why: string; person: boolean }, unread: readonly string[]) => `${why} Your tasks were stopped and nothing more starts. This is your last turn, for the report: keep it short. Read what finished with \`read\`, all in one step, and call \`task_complete\`: status \`done\` if your plan reached the goal, else \`blocked\`, with what was found in \`findings\` and \`promote\`, and in the reason what is left.${person ? '' : ' If more room would let you finish, you may ask for it with `checkpoint` instead.'} End this turn without ${person ? 'it' : 'either'}, and the plan above gets only a list of your tasks.${unread.length > 0 ? `\n\nSent to you before that, and read by no turn: heed it in the report.\n\n${unread.join('\n\n')}` : ''}`;

/** A subplanner parks on its question: a call that blocked would hold a process and a slot for as long as a person takes (ADR-0056 M8). */
const QUESTION_ASKED = 'Asked. End your turn now: the answer opens your next turn. A question nobody answers may be closed unanswered, which opens it too, or end with your time limit.';

/** How the plan above gives more to a child that ended for its budget: said where it reads of the end (ADR-0056 M5). */
const RAISE_ENDED = ' That is retry_task from "session" with a message and "raiseTokens", or `ordewell continue <task> "<message>" --raise <tokens>`; "fresh" would discard its finished work.';

/** One at a time, as a runner's are (ADR-0022 V5). */
const QUESTION_WAITS = 'Your last question has no answer yet: end your turn, and its answer opens your next one.';

/** Its time ran out with the plan above silent (ADR-0029). */
const QUESTION_UNANSWERED = 'Nobody answered your question in time, so it is closed. Do not take the step you asked about: go on without it, or call task_complete with status `blocked`, saying what you need decided.';

/** What opens the subplanner's next turn. */
function answerText(answer: Exclude<CheckpointAnswer, { kind: 'withdrawn' }>): string {
  // Not the plan above's words: it said nothing, and a report must not say it did.
  if (answer.kind === 'rejected' && answer.unanswered) return QUESTION_UNANSWERED;
  if (answer.kind === 'answered') return `The plan above answered your question: ${answer.words}`;
  if (answer.kind === 'rejected') return `The plan above answered your question: rejected. ${answer.reason}`;
  return `The plan above answered your question: approved, so go on.${answer.note ? ` ${answer.note}` : ''}`;
}

/** How many paths a report names of what its branch changed outside its scope. */
const OUTSIDE_SCOPE_PATHS = 20;

/**
 * A child's usage as its delegated task's row reads it: spend, with no context
 * meter, which is one session's and says nothing of a subtree. Null for a
 * record of the meter or of a login alone, which would be counted, and logged,
 * as usage nobody stated.
 */
function rolledUp({ contextWindow: _window, contextTokens: _tokens, ...spend }: UsageRecord): UsageRecord | null {
  const { inputTokens, outputTokens, cachedInputTokens, reportedCost, listCosts, estimate } = spend;
  return [inputTokens, outputTokens, cachedInputTokens, reportedCost, listCosts, estimate].some((figure) => figure !== undefined) ? spend : null;
}

/** How long a `task_complete` waits for the turn that made it to close before it is published anyway. */
const COMPLETION_GRACE_MS = 5000;

interface ChildPlanSetup {
  task: Task;
  cwd: string;
  host: ChildHost;
  /** A Continue (ADR-0055 D17): the child it reopens, and what its parent says to it. */
  resume?: { sessionId: string; message: string };
}

/**
 * One attempt of a delegated task (ADR-0055 D3): a child Session in its
 * worktree, behind the runner seam, so to its parent a subplanner is a runner.
 * The attempt has one turn, from its start to its verdict, whatever the
 * subplanner's own turns: `onTurnEnd` fires when the child ends, so ADR-0018's
 * waiting for input and completion reminder are not read off them. This reads
 * those turns itself, since nobody below the root waits for input (ADR-0056 M8).
 *
 * `task_complete` is the only way to a pass, and a subplanner saying done is
 * necessary and never sufficient: this holds it to D6 at the call.
 */
export class ChildPlanSession extends AbstractRunnerSession {
  private readonly events = new EventEmitter();
  private readonly turnEnds: Array<(reason: StructuredTurnEnd) => void> = [];
  private readonly completes: Array<(report: TaskCompleteArgs, refuted?: VerificationCheck) => void> = [];
  private readonly lives: Array<() => void> = [];
  private node: ChildNode | null = null;
  /** Sent while the child was still opening, for it to hear once it has. */
  private early: { text: string; from?: TaskMessageFrom }[] = [];
  private output = '';
  /** Turns this opened and has not seen end: until they do, a quiet child is one still opening. */
  private opening = 0;
  /** Turns a person's message opened and has not seen end. */
  private heard = 0;
  private reminded = false;
  /** See {@link SubplannerLink.askedAt}. */
  private askedAt = Date.now();
  /** The turn kept for the report was opened, for the stop of its tasks that stands. */
  private lastTurn = false;
  /** The accepted call, until it is published. */
  private accepted: { report: TaskCompleteArgs; refuted?: VerificationCheck } | null = null;
  /** The last read of the branch is under way: the grace and a check can both reach it. */
  private publishing = false;
  /** How the attempt raises a question: as a runner's `checkpoint` does, so the parent's task waits as any task at one. */
  private ask: AskCheckpoint | null = null;
  /** A question went up and has no answer: nothing is stuck, and only the wall clock ends the wait (ADR-0056 M8). */
  private asking = false;
  /** The answer came, and the turn it opens is to come or under way, or a usage limit cut it and it goes again; null once it was heard. */
  private heeding: 'turn' | 'limit' | null = null;
  /** The question at the person's limit, while it waits: ended by their answer, or by a limit they moved out of its way. */
  private limitQuestion: AbortController | null = null;
  /** What was sent to its subplanner and lost its turn as the tasks were stopped: the last turn is the only one left to read it. */
  private readonly unread: string[] = [];
  /** What the node was last told: see {@link syncHold}. */
  private holding = false;
  /** The attempt has its end: nothing after it counts. */
  private ended = false;
  private halting: NodeEnd | null = null;
  /** The Stop, recorded before anything is ended (D16): it is this attempt's, so a later attempt starts clear of it. */
  private tombstone = false;
  /** The child opening, which a Stop waits for: it cannot end what it has not got. */
  private seating: Promise<void> | undefined;
  private checkQueued = false;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private wallClock: ReturnType<typeof setTimeout> | undefined;
  private printed = new Map<string, string>();
  /** Where the child's tasks stood when its row last heard of them. */
  private counts: ChildTaskCounts | undefined;
  private stopping: Promise<void> | null = null;
  private markGone!: () => void;
  private readonly gone = new Promise<void>((resolve) => { this.markGone = resolve; });

  constructor(id: string, taskId: string, private readonly setup: ChildPlanSetup) {
    super(id, taskId);
  }

  private showLife(): void {
    for (const listener of this.lives) listener();
    this.setup.host.alive();
  }

  /** Whoever spawned it attaches its listeners when the spawn resolves, so the child starts a macrotask later. */
  begin(): void {
    setImmediate(() => { this.seating = this.run(); });
  }

  private async run(): Promise<void> {
    if (this.tombstone) return;
    const { task, cwd, host, resume } = this.setup;
    try {
      this.node = await host.openChild(task, cwd, {
        taskComplete: (report) => this.taskComplete(report),
        checkpoint: (question) => this.checkpoint(question),
        changed: () => this.queueCheck(),
        stopped: () => this.tombstone || this.halting !== null || host.stopped(),
        reported: () => this.accepted !== null,
        alive: () => this.showLife(),
        tell: (line) => { if (!this.ended) host.told(line); },
        paused: (until, waits) => { if (!this.ended) host.childPaused(task.id, until, waits); },
        usage: (record) => {
          this.showLife();
          const spend = rolledUp(record);
          if (spend) this.emitEvent({ type: 'usage', record: spend });
          host.passUp(record);
        },
        given: () => host.given(task.id),
        handoffs: () => host.handoffsFor(task.id),
        readAbove: (args) => host.readFor(task.id, args),
        listening: () => !this.ended && !this.accepted && !this.tombstone && !this.halting,
        askedAt: () => this.askedAt,
        spoken: (turn) => this.spoken(turn),
      }, resume?.sessionId);
    } catch (err) {
      // Refused, not failed: nothing ran, and what can be changed is the plan above (ADR-0056 M4).
      if (!this.tombstone) this.end('blocked', err instanceof Error ? err.message : String(err));
      return;
    }
    if (this.tombstone) return;
    this.watchClock(this.node, Date.now());
    // The person said to stop while no process was left to hear it: it opens for its report alone.
    if (resume && this.node.state().workStopped) {
      this.queueCheck();
      return;
    }
    // Read now: both may have changed while it opened.
    const goal = host.given(task.id)?.goal ?? task.goal ?? '';
    const early = this.early.splice(0);
    if (!resume) this.opened(this.node.startPlanning(goal));
    else this.opened(this.node.goOn(resume.message, goal, early.filter(({ from }) => from !== 'ordewell').map(({ text }) => text)));
    // Behind the opening, which they would otherwise have to be refused by.
    for (const { text, from } of early) if (!resume || from === 'ordewell') this.sendMessage(text, from);
  }

  /** Read again as it runs out, so a hold found meanwhile moves it on (ADR-0056 M3). */
  private watchClock(node: ChildNode, started: number): void {
    if (node.wallClockMs === null) return;
    const left = started + node.wallClockMs + node.heldSince(started) - Date.now();
    if (left <= 0) {
      this.haltFor(`its time of ${node.wallClockMs} ms ran out`);
      return;
    }
    // Past a timer's limit Node fires at once, so a longer clock waits in steps.
    this.wallClock = setTimeout(() => this.watchClock(node, started), Math.min(Math.max(left, node.state().paused ? PAUSED_LOOK_MS : 0), LONGEST_TIMER_MS));
    this.wallClock.unref?.();
  }

  /** A turn this opened: its end is one a check reads, and a failure in it ends the attempt, since no person reads it (ADR-0056 M8). */
  private opened(turn: Promise<unknown>): void {
    this.opening += 1;
    turn.then(
      () => this.turnSettled(),
      (err: unknown) => {
        this.turnSettled();
        // A turn this ended itself is no failure of its planner, nor is one refused at the gate, whose end the check owes, and a limit's resend opens the next.
        if (this.tombstone || this.halting) return;
        const state = this.node?.state();
        if (state?.stoppedFor || state?.workStopped || state?.withdrawn || state?.wakeOwed || state?.paused || state?.turnCut) return;
        this.end('failed', `Its planner could not go on: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  }

  private turnSettled(): void {
    this.opening -= 1;
    this.queueCheck();
  }

  /**
   * A person is not the plan above: however their turn ends, it costs this
   * attempt nothing, so a reminder already spent is owed again and a turn that
   * failed goes to the check, not to a verdict (ADR-0055 D20).
   */
  private spoken(turn: () => Promise<unknown>): void {
    this.heard += 1;
    this.askedAt = Date.now();
    const settled = () => {
      this.heard -= 1;
      this.reminded = false;
      this.queueCheck();
    };
    turn().then(settled, settled);
  }

  private queueCheck(): void {
    if (this.checkQueued) return;
    this.checkQueued = true;
    setImmediate(() => {
      this.checkQueued = false;
      this.check();
    });
  }

  /**
   * What the child's state owes its attempt. Read after every change, so no
   * state of a child can sit with nothing to end it (ADR-0056 M8).
   */
  private check(): void {
    const node = this.node;
    if (!node || this.ended || this.tombstone) return;
    const state = node.state();
    this.say(state);
    if (this.heeding === 'limit' && !state.limitWaits) this.heeding = null;
    this.syncHold(state);
    if (this.accepted) {
      if (!state.plannerBusy) void this.publish();
      return;
    }
    // A stop that came while a question waits waits with it: the answer is what can bring room, and M8 gives that wait only the wall clock.
    const stopped = this.halting ?? (this.asking ? null : state.stoppedFor);
    if (stopped) {
      if (!state.live && !state.plannerBusy) this.end(stopped.ends, this.derived(stopped.why, state));
      else this.haltFor(stopped.why, stopped.ends);
      return;
    }
    // Nothing starts now, and what is in flight finishes first (ADR-0056 M10).
    if (state.withdrawn) {
      if (!state.live && !state.plannerBusy) this.end('blocked', this.derived(state.withdrawn, state));
      return;
    }
    if (state.paused) {
      // Cut before it reported, so it is still owed.
      if (state.turnCut) this.lastTurn = false;
      // Behind a question of its subplanner's own, which has the one place a task's question has.
      if (state.paused.question !== undefined && !this.asking) this.askAtLimit(state.paused.question);
      return;
    }
    if (this.limitQuestion) {
      this.limitQuestion.abort();
      return;
    }
    if (state.turnCut && !state.workStopped) {
      this.opened(node.resumeTurn(this.goalNow));
      return;
    }
    if (!state.workStopped) this.lastTurn = false;
    else if (!this.asking) {
      // Not `live`: a retry or a limit's reset still to come would be refused for budget, and hold the last turn for good.
      if (state.workStopped.working || state.plannerBusy || this.opening > 0 || this.heard > 0) return;
      if (this.lastTurn) this.haltFor(state.workStopped.why);
      else {
        this.lastTurn = true;
        const say = lastTurnText(state.workStopped, this.unread.splice(0));
        this.opened(state.turnCut ? node.resumeTurn(this.goalNow, say) : node.continueConversation(say));
      }
      return;
    }
    if (state.live || state.plannerBusy || state.wakeOwed || this.opening > 0 || this.heard > 0 || this.asking) return;
    if (!this.reminded) {
      this.reminded = true;
      this.opened(node.continueConversation(COMPLETION_REMINDER));
      return;
    }
    this.end('failed', this.derived('its subplanner ended a second turn with nothing running and no task_complete call', state));
  }

  private get goalNow(): string {
    return this.setup.host.given(this.taskId)?.goal ?? this.setup.task.goal ?? '';
  }

  /** The node stops as a Stop does, and the attempt ends once it has (ADR-0056 M3, M5). */
  private haltFor(why: string, ends: NodeEnd['ends'] = 'blocked'): void {
    if (this.halting) return;
    this.halting = { why, ends };
    void this.node?.halt().then(() => this.queueCheck(), () => this.queueCheck());
  }

  /** A report nobody wrote, since no one is left to: only what the plan and run show, for the plan above to decide on. */
  private derived(why: string, state: NodeState): string {
    const tasks = state.tasks.map((t) => `${t.label}: ${t.status}`).join('; ');
    const owed = state.workStopped?.person ? ' Only that person can give it more, and a Continue asks them again.' : state.completed > 0 && state.unfinished.length === 0
      ? ` Everything it ran finished and only its report is missing: give it room and Continue it, since a fresh attempt starts its child over and discards that work.${RAISE_ENDED}`
      : state.workStopped || state.stoppedFor?.ends === 'blocked' ? ` To let it go on with what it finished, raise it and Continue it.${RAISE_ENDED}` : '';
    return `The child plan ended without a report: ${why.replace(/\.$/, '')}.${tasks ? ` Its tasks: ${tasks}.` : ' It holds no tasks.'}${owed}`;
  }

  /** The child's activity, as this attempt's log shows it (ADR-0055 D20): what a task became, not what its runner said. */
  private say({ tasks }: NodeState): void {
    const counts = countChildTasks(tasks.map(({ status }) => status));
    if (JSON.stringify(counts) !== JSON.stringify(this.counts)) {
      this.counts = counts;
      this.setup.host.moved();
    }
    for (const { label, status } of tasks) {
      if (this.printed.get(label) === status) continue;
      this.printed.set(label, status);
      this.print(`${label}: ${status}\n`);
    }
  }

  /** In its output and its log alike: what a person opens the task to read is this. */
  private print(text: string): void {
    this.output += text;
    this.outputEmitter.emit('output', text);
    this.emitEvent({ type: 'assistant_text', runId: this.id, text });
  }

  /**
   * The subplanner's `task_complete`, on the token bound to this attempt. D6's
   * first two tests refuse at the call and leave the attempt open; a protected
   * path fails the verdict instead, since that work cannot be taken back here.
   * `blocked` and `failed` are taken at any time: that is how a subtree gives up.
   */
  private async taskComplete(report: TaskCompleteArgs): Promise<McpToolReply> {
    if (this.ended || this.accepted || this.tombstone) return { text: 'This attempt has ended: nothing was recorded.', isError: true };
    // Its references resolve in its own plan and what is below it, never the parent's (ADR-0057 R1).
    const checked: HandoffCheck<TakenReport> = this.node?.takeReport(report) ?? checkHandoff(report, this.taskId, []);
    if (!checked.ok) return { text: checked.refusal, isError: true };
    let refuted: VerificationCheck | undefined;
    if (checked.handoff.status === 'done') {
      const refusal = await this.doneRefusal(checked.handoff);
      if (refusal) return { text: refusal, isError: true };
      refuted = await this.protectedPathsTouched();
    }
    const outsideScope = await this.outsideScope();
    const elsewhere = checked.handoff.status === 'done' ? await this.elsewhere(checked.handoff) : undefined;
    if (this.ended || this.accepted || this.tombstone) return { text: 'This attempt has ended: nothing was recorded.', isError: true };
    const { subtree } = checked.handoff;
    const taken = subtree && (outsideScope || elsewhere) ? { ...checked.handoff, subtree: { ...subtree, ...(outsideScope ? { outsideScope } : {}), ...(elsewhere ? { elsewhere } : {}) } } : checked.handoff;
    this.accepted = { report: taken, ...(refuted ? { refuted } : {}) };
    this.emitEvent({ type: 'completion_received', status: checked.handoff.status });
    // The runner ends its turn on this reply; one that keeps it open is published at this grace.
    this.graceTimer = setTimeout(() => void this.publish(), COMPLETION_GRACE_MS);
    this.graceTimer.unref?.();
    return { text: 'Recorded. End your turn now.' };
  }

  /**
   * The subplanner's question: it goes up as a checkpoint of this attempt, and
   * the call answers at once. Its answer opens the next turn, and a question
   * withdrawn with the attempt opens none.
   */
  private checkpoint(question: string): McpToolReply {
    if (this.ended || this.accepted || this.tombstone || !this.ask) return { text: 'This attempt has ended: nobody will answer.', isError: true };
    if (this.asking) return { text: QUESTION_WAITS, isError: true };
    if (this.node?.state().workStopped?.person) return { text: NOTHING_MORE, isError: true };
    this.asking = true;
    this.syncHold();
    this.ask(question, new AbortController().signal).then((answer) => {
      this.asking = false;
      if (answer.kind === 'withdrawn' || !this.node || this.ended || this.tombstone) this.queueCheck();
      else {
        if (!(answer.kind === 'rejected' && answer.unanswered)) this.askedAt = Date.now();
        const turn = this.node.continueConversation(answerText(answer));
        this.heeding = 'turn';
        const over = () => { this.heeding = this.node?.state().limitWaits ? 'limit' : null; };
        turn.then(over, over);
        this.opened(turn);
      }
      this.syncHold();
    }, () => {
      // No answer can come, so nothing may read this question as waiting: only the wall clock ends that wait.
      this.asking = false;
      this.syncHold();
      this.queueCheck();
    });
    return { text: QUESTION_ASKED };
  }

  /**
   * The one question of the person's limit (ADR-0056 M5), as Ordewell's own:
   * their answer is the ledger's to carry out, and what it lets go on is read
   * off the state it leaves, as a limit they moved instead is.
   */
  private askAtLimit(question: string): void {
    if (!this.ask) return;
    const call = new AbortController();
    this.limitQuestion = call;
    this.asking = true;
    const over = () => {
      this.asking = false;
      this.limitQuestion = null;
      this.askedAt = Date.now();
      this.queueCheck();
    };
    this.ask(question, call.signal, true).then(over, over);
  }

  /**
   * What its plan asks its subplanner is on no deadline while its own question
   * is open, while it waits for the person at their limit, nor while the turn the
   * answer opens waits to run: a busy tree or a usage limit would else throw away
   * what a person said (ADR-0056 M8). A turn
   * that runs is on the clock, so one that hangs holds nothing for ever.
   */
  private syncHold(state = this.node?.state()): void {
    const held = this.asking || Boolean(state?.paused) || (this.heeding !== null && state?.plannerRunning === false);
    if (held === this.holding) return;
    this.holding = held;
    this.node?.holdQuestions(held);
  }

  /** Why a `done` cannot be taken now, naming what is unfinished (D6: 1, 2). */
  private async doneRefusal(report: TakenReport): Promise<string | null> {
    const node = this.node;
    if (!node) return 'The child plan has not opened yet.';
    const state = node.state();
    if (state.unfinished.length > 0) return `Not done yet: ${state.unfinished.join('; ')}.`;
    // The last moment it can still act on it: past its report nothing would.
    const unread = node.unread();
    if (unread) return `Not done yet: this came from above and your context does not hold it, as it is new or a compaction took it out, and your report must hold with it. If your work already does, call task_complete again.\n\n${unread}`;
    if (state.completed === 0) return 'Not done: no task of the child plan completed, so it did no work. If there was nothing to do, call task_complete with status "blocked" and say so, for the plan above to decide.';
    if (this.setup.task.readOnly) return null;
    if (await this.namedElsewhere(report) || await this.branchChanged()) return null;
    return 'Not done: the branch is unchanged, so nothing would land. If the work is elsewhere, write "This branch is empty on purpose." in "summary" and name a url, or a commit not on this branch, in "artifacts". If nothing needed changing, end "blocked" and say so.';
  }

  /** Where the report says its work is, a commit counting only once git has it, off this branch. */
  private async namedElsewhere(report: TakenReport): Promise<string[] | null> {
    const { artifacts = [] } = report;
    return workElsewhere({ ...report, artifacts: [...artifacts.filter((ref) => ref.kind === 'url'), ...await commitsBeside(artifacts, this.setup.cwd)] });
  }

  private async branchChanged(): Promise<boolean> {
    return (await this.setup.host.changedPaths(this.taskId)).length > 0;
  }

  /** Where the work is, for a report whose branch holds none of it: the plan above is told, whatever the subplanner chose to say. */
  private async elsewhere(report: TakenReport): Promise<string[] | undefined> {
    const named = this.setup.task.readOnly ? null : await this.namedElsewhere(report);
    return named && !(await this.branchChanged()) ? named : undefined;
  }

  /** The changes on the branch since its base, against every level's paths (D3, ADR-0056 M4): the one check of the work itself. */
  private async protectedPathsTouched(): Promise<VerificationCheck | undefined> {
    const paths = this.node?.protectedPaths ?? this.setup.task.protectedPaths ?? [];
    if (paths.length === 0 || this.setup.task.readOnly) return undefined;
    const changed = await this.setup.host.changedPaths(this.taskId, 'both');
    const touched = changed.filter((file) => paths.some((rule) => underProtectedPath(file, rule)));
    if (touched.length === 0) return undefined;
    return { name: 'protected_paths', passed: false, skipped: false, detail: `The child plan changed protected paths, so its work does not land: ${touched.map(onOneLine).join(', ')}.` };
  }

  /**
   * What its branch changed past the scope its parent declared (ADR-0056 M7),
   * for the parent to decide: scopes are advisory, so this goes in the report
   * and refuses nothing. A read-only task lands nothing to say this of.
   */
  private async outsideScope(): Promise<SubtreeReport['outsideScope']> {
    const { task, host } = this.setup;
    const scope = task.scope?.paths;
    if (!scope?.length || task.readOnly) return undefined;
    const changed = await host.changedPaths(this.taskId).catch(() => []);
    const outside = changed.filter((file) => !scope.some((rule) => underProtectedPath(file, rule)));
    return outside.length > 0 ? { paths: outside.slice(0, OUTSIDE_SCOPE_PATHS), count: outside.length } : undefined;
  }

  /**
   * The read a landing goes by. Nothing starts once a report is taken, but a
   * start that raced the call can still be running, so it winds down first and
   * its merge cannot land behind this read. An unread branch does not land.
   */
  private async lastRead(): Promise<VerificationCheck | undefined> {
    if (this.node?.state().live) await this.node.halt().catch(() => undefined);
    return this.protectedPathsTouched().catch((err: unknown) => ({
      name: 'protected_paths', passed: false, skipped: false,
      detail: `Its branch could not be read against its protected paths, so its work does not land: ${err instanceof Error ? err.message : String(err)}`,
    }));
  }

  private async publish(): Promise<void> {
    const accepted = this.accepted;
    if (!accepted || this.ended || this.publishing) return;
    this.publishing = true;
    clearTimeout(this.graceTimer);
    clearTimeout(this.wallClock);
    const refuted = accepted.refuted ?? (accepted.report.status === 'done' ? await this.lastRead() : undefined);
    if (this.ended || this.tombstone) return;
    this.ended = true;
    for (const listener of this.completes) listener(accepted.report, refuted);
    for (const listener of this.turnEnds) listener('completed');
  }

  /** An end no subplanner reported: its handoff is what the plan and run show, and the verdict comes from there. */
  private end(status: 'blocked' | 'failed', why: string): void {
    if (this.ended || this.accepted) return;
    const report: TakenReport = { status, summary: textHead(why, 1500), reason: why, byOrdewell: true };
    const taken = this.node?.takeReport(report);
    this.accepted = { report: taken?.ok ? taken.handoff : report };
    void this.publish();
  }

  private emitEvent(event: StructuredEvent): void {
    this.events.emit('event', event);
  }

  /**
   * A tombstone first (ADR-0055 D16): every start under it reads this at once,
   * before anything has stopped. Then the child goes as an attempt's runner
   * does: its subtree ended, leaves first, then its Session let go, while its
   * parent can still read the lease it depends on (D13), and what it did not
   * spend returned (ADR-0056 M5). Resolves when all of that is done, with no
   * timeout of its own: a runner's grace is the runner's (ADR-0018).
   */
  stop(): Promise<void> {
    this.tombstone = true;
    this.stopping ??= this.wind();
    return this.stopping;
  }

  private async wind(): Promise<void> {
    clearTimeout(this.graceTimer);
    clearTimeout(this.wallClock);
    if (!this.node) await this.seating;
    const node = this.node;
    if (node) {
      await node.halt().catch(() => undefined);
      await node.close().catch(() => undefined);
    }
    this.ended = true;
    this.baseHandleExit(0);
    this.markGone();
  }

  kill(): void {
    void this.stop();
  }

  /** See {@link ChildNode.leaveAsItStands}. One still opening has saved nothing yet. */
  leaveAsItStands(): void {
    this.node?.leaveAsItStands();
  }

  /** Where its child's tasks stand, as last read; absent before the first read and once the child has gone. */
  progress(): ChildTaskCounts | undefined {
    return this.ended ? undefined : this.counts;
  }

  /** What is at work in it now, its planner first, which can think long and say nothing; undefined once it is over. */
  running(): string[] | undefined {
    if (this.ended || !this.node) return undefined;
    const { tasks, plannerRunning, plannerBusy } = this.node.state();
    const planner = plannerRunning ? ['its planner, in a turn'] : plannerBusy ? ['its planner, waiting for a turn'] : [];
    return [...planner, ...tasks.filter(({ status }) => status === 'in_progress').map(({ label }) => label)];
  }

  onActivity(listener: () => void): void { this.lives.push(listener); }
  /** A quiet plan below is its own planner's to weigh while anything runs there. */
  worksBelow(): boolean { return (this.running()?.length ?? 0) > 0; }
  getOutput(): string { return this.output; }
  /** Nothing reads a child's input but a message. */
  write(): void {}
  /** One turn from its start to its verdict (D3). */
  turnState(): 'working' | 'idle' { return this.ended ? 'idle' : 'working'; }
  onTurnEnd(listener: (reason: StructuredTurnEnd) => void): void { this.turnEnds.push(listener); }
  onEvent(listener: (event: StructuredEvent) => void): void { this.events.on('event', listener); }

  /** A parent's message opens the subplanner's next turn (D3); Ordewell's own line waits for one. */
  sendMessage(text: string, from?: TaskMessageFrom): string {
    if (this.ended || this.accepted || this.tombstone) {
      // A line of Ordewell's is owed to a plan still at work; a person or a planner must hear that nobody reads theirs.
      if (from !== 'ordewell') throw new Error('Its child plan has ended, so nobody would read the message.');
    } else if (!this.node) this.early.push({ text, ...(from ? { from } : {}) });
    else if (from === 'ordewell') this.node.hear(text);
    else {
      this.askedAt = Date.now();
      const { node } = this;
      const turn = node.continueConversation(text);
      turn.catch(() => { if (node.state().workStopped) this.unread.push(text); });
      this.opened(turn);
    }
    return `${this.id}-message`;
  }

  forceSend(text: string): string { return this.sendMessage(text); }
  forceSendQueued(): boolean { return false; }
  removeQueued(): boolean { return false; }
  queued(): QueuedTaskMessage[] { return []; }
  /** A child has no one turn to interrupt: Stop ends it. */
  async interrupt(): Promise<void> {}
  /** What a restart names (D3): the child session, not a runner's. One refused reopening still names it: none would read as a runner that lost its session, over the real reason. */
  nativeSessionId(): string | null { return this.node?.sessionId ?? this.setup.resume?.sessionId ?? null; }
  commands(): RunnerCommand[] { return []; }
  invokeCommand(): string { throw new Error('A delegated task takes no runner commands.'); }
  answerPermission(): boolean { return false; }
  onTaskComplete(listener: (report: TaskCompleteArgs, refuted?: VerificationCheck) => void): void { this.completes.push(listener); }
  /** A subplanner asks by its own token, not its attempt's, and this is how that question reaches the attempt. */
  onToolCheckpoint(handler: AskCheckpoint): void { this.ask = handler; }
  onScriptExit(): void {}
}

/**
 * Starts delegated tasks' attempts (ADR-0055 D3), as a runner starts a coding
 * agent's and the script runner a body, so the claim, the log, the verdict and
 * the landing meet one the way they meet any task. A separate process later is
 * a second `IRunner`, not a redesign.
 */
export class ChildPlanRunner extends AbstractRunner<ChildPlanSession> {
  private spawned = 0;

  constructor(private readonly host: ChildHost) {
    super();
  }

  /** Every child's stop, for a node that waits on its subtree. */
  async stopEvery(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.stop()));
  }

  /** Every child is left as it stands, before the host that is going stops it. */
  leaveEvery(): void {
    for (const session of this.sessions.values()) session.leaveAsItStands();
  }

  /** Where the tasks of the child `taskId` runs stand, or nothing with no child live. */
  progressOf(taskId: string): ChildTaskCounts | undefined {
    return [...this.sessions.values()].find((session) => session.taskId === taskId)?.progress();
  }

  /** The tasks running in the child of `taskId`, or undefined with none live. */
  liveIn(taskId: string): string[] | undefined {
    return [...this.sessions.values()].find((session) => session.taskId === taskId)?.running();
  }

  async spawn(opts: RunnerSpawnOptions): Promise<IRunnerSession> {
    const task = opts.delegated;
    if (!task) throw new Error(`Task "${opts.title ?? opts.taskId}" has no goal: only a delegated task runs here.`);
    this.spawned += 1;
    const resume = opts.resumeSessionId ? { resume: { sessionId: opts.resumeSessionId, message: opts.prompt } } : {};
    const session = new ChildPlanSession(`child-${opts.taskId.slice(0, 8)}-${this.spawned}`, opts.taskId, { task, cwd: opts.cwd, host: this.host, ...resume });
    this.registerSession(session.id, session);
    session.begin();
    return session;
  }
}

/**
 * A child's own view of the runner its tree shares: a Stop of a child ends what
 * that child started, and a parent's `stopAll` would otherwise end every
 * session of the tree through this one.
 */
export function ownedRunner(runner: IRunner): IRunner {
  const owned = new Set<string>();
  return {
    spawn: async (opts) => {
      const session = await runner.spawn(opts);
      owned.add(session.id);
      session.onExit(() => owned.delete(session.id));
      return session;
    },
    stop: (sessionId) => runner.stop(sessionId),
    stopAll: () => { for (const id of owned) void runner.stop(id); },
    get activeCount() { return owned.size; },
  };
}
