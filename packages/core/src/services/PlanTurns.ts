import { mergeLabels, type MachineLabel } from '../models/Machine';
import type { LegacyPlanState, PendingPlanTurn, PlannerContextPause, PlanSender, PlanTurnSource, RunnerId, SkillLoad, TurnAuthority } from '../models/Task';
import type { LimitReset, QueuedPlannerMessage } from './SessionMessage';
import { ConversationBusyError, ConversationEditError, PlannerContextPausedError, PlannerTurnDiscardedError, PlannerTurnStoppedError, PlannerUsageLimitError } from './PlannerConversation';
import { PlannerResend, type PlannerLimit } from './PlannerResend';
import { QuestionsShown } from './QuestionsShown';
import type { TurnFailure } from './runnerExit';
import type { TryAdmission } from './TurnGate';
import type { SkillInvocation } from './skillInvocation';
import { MAX_ATTACHMENTS_PER_MESSAGE, messagesThatFit, type Attachment } from '../models/Attachment';
import type { HeldPrompt } from '../conversation/promptHold';

/**
 * How long a turn may hold new starts. Past it the run goes on without the
 * turn's answer, which still lands: an edit is checked against the tasks as
 * they are when it applies, so a task that started meanwhile refuses it.
 */
export const START_HOLD_TIMEOUT_MS = 5 * 60_000;

/**
 * How long a turn under way keeps a question waiting behind it off its
 * deadline (ADR-0056 M8). A wake-up turn is cut long before; one opened by a
 * message or an answer has no limit of its own, and may hang.
 */
export const QUESTION_BEHIND_TURN_MS = 30 * 60_000;

export interface PlanTurnInput {
  source: PlanTurnSource;
  text: string;
  skills?: readonly SkillLoad[];
  /** The files a user's message was sent with; see {@link PendingPlanTurn.attachments}. */
  attachments?: readonly Attachment[];
  /** The client a user's message came from; one with none is never queued for other clients to see. */
  sender?: PlanSender;
  /** The message as typed, kept for the queue to show and give back; absent when it is `text`. */
  typed?: string;
  /** The machine a user's message came from (ADR-0084 M9). */
  from?: MachineLabel;
  /** A supervisor input carrying a report the planner asked for; see {@link PendingPlanTurn.report}. */
  report?: TurnAuthority;
  /** A supervisor input wholly about these tasks; see {@link PendingPlanTurn.tasks}. */
  tasks?: readonly string[];
  /** The tasks whose waiting question a supervisor input carries; see {@link PendingPlanTurn.asks}. */
  asks?: readonly string[];
  /** The waits a supervisor input says whole; see {@link PendingPlanTurn.shows}. */
  shows?: readonly string[];
  /** The tasks a supervisor input tells of again as still waiting; see {@link PendingPlanTurn.reminds}. */
  reminds?: readonly string[];
  /** A wake-up of what a load gave back: nothing new happened, so while the session stays as loaded it waits with the saved inputs (ADR-0029). */
  idle?: true;
  /** Goes with the next turn and opens none: a line Ordewell owes, which is no reason to wake a model (ADR-0057 R6). */
  rides?: true;
  /** Read with this input, never shown as its words; see {@link PendingPlanTurn.aside}. */
  aside?: string;
  /** Stops the turn that takes this input. Not saved: a replayed input has no caller left to stop it. */
  signal?: AbortSignal;
}

/** Who the message of a turn came from, since a subplanner otherwise reads every message as the plan above's. The transcript keeps it before that message, so it is also how a person's words are told from the plan above's there (ADR-0067). */
export const PERSON_SPOKE = 'A message in this turn comes from a person watching this child plan, not from the plan above. The plan above is told in one line that they wrote and what, and nothing of what you do about it: pass up what it needs in your own report or question.';

/**
 * One turn's input: the user's messages joined, with the skills they loaded,
 * and the wake-up digests delivered with them. `source` is `supervisor` only
 * when nothing in the turn came from the user — a wake-up turn (ADR-0029).
 */
export interface TurnPrompt extends SkillInvocation {
  source: PlanTurnSource;
  /** The machines the user's messages came from, as one label. */
  from?: MachineLabel;
  /** The files the user's messages were sent with, in the order the messages came. */
  attachments?: Attachment[];
  /** The user's messages one by one, where `text` joins several. */
  messages?: string[];
  wakeUps: string[];
  /** Which of `wakeUps` are asides, not run updates: nothing may bound them away from the words they explain. */
  asides?: string[];
  /**
   * A wake-up turn's: who it acts for (ADR-0037, R3) — the supervisor, or the
   * user's turn whose report it delivers. Absent on the user's own turn.
   */
  authority?: TurnAuthority;
  /** The message was force sent: the turn replaces the one it stopped. */
  forced?: true;
  /** The turn took messages from the queue that no call waits on: only the stream says how it ends. */
  queued?: true;
  /** The turn is the user's Retry compaction of a planner paused on its context, on the inputs the pause kept. */
  recovery?: PlannerContextPause;
}

export interface PlanTurnsHost {
  /** The ids of what waits for an answer now; see {@link PendingPlanTurn.stood}. */
  waitsNow?(): readonly string[];
  /** The inputs a turn is about to take; the Session saves what is left of them. */
  turnStarting?(inputs: readonly PendingPlanTurn[]): void;
  plan(): LegacyPlanState | null;
  /** A planner turn this module did not open holds the conversation: an opening, a compaction, plan generation. */
  conversationBusy(): boolean;
  /** Whether wake-ups alone may open a turn now; when not, they wait for one that may, or for the user's next message. */
  mayWake(): boolean;
  /** Whether a report the planner asked for may open a turn now, whatever the supervisor's level (ADR-0037, R2). */
  mayReport(): boolean;
  /** The run's supervisor acts for the user now (ADR-0029); absent reads as not. */
  actsForUser?(): boolean;
  /** Whether the user stopped every one of these tasks: an input about them alone rides with a turn, and opens none (ADR-0029). */
  stoppedByUser(tasks: readonly string[] | undefined): boolean;
  /** Save the pending list. */
  persist(): void;
  /** What {@link PlanTurns.waitingMessages} answers has changed. */
  queueChanged?(): void;
  /** The wait on the planner's usage limit changed with no turn to say so: save the plan, and announce it. */
  announce(): void;
  /**
   * Stop the planner turn holding the conversation for a force send: it ends
   * as stopped by one, not by the user. The run's tasks are not touched.
   */
  interrupt(): void;
  /** Hold the scheduler's new starts; the returned release is idempotent. */
  holdStarts(): () => void;
  /**
   * Admit the turn about to open, without waiting (ADR-0059 L1): throws why no
   * turn may open now — {@link PlannerNotReadyError} when the planner in use
   * cannot plan, or the refusal of a session another host holds (ADR-0049 L5);
   * otherwise the planner is still being found or its signed-out agent asked
   * again, the tree has no place for it (the pool calls {@link PlanTurns.pump} when
   * one frees, ADR-0055 D18), or the turn is admitted and holds the lease its
   * end gives back. `request` names what the user asked the turn to answer,
   * the same while it waits: the gate asks a signed-out planner once for each
   * (ADR-0052), and a wake-up alone names none.
   */
  tryAdmit(request?: string): TryAdmission;
  /** A turn of these is over, whether or not the conversation ever held it: the lease {@link tryAdmit} took goes back. */
  turnSettled?(): void;
  /** Tick after a release, so what became ready during the turn starts: the armed scheduler's work, and queued force starts. */
  resumeStarts(): Promise<void>;
  /**
   * One planner turn on `prompt`. `taken` must run inside the mutation that
   * lands the turn's outcome, so the saved plan loses the inputs together
   * with the change they made.
   */
  run(prompt: TurnPrompt, opts: { taken: () => void; signal?: AbortSignal }): Promise<LegacyPlanState>;
  /** Tell the user what no caller is waiting to hear: a replayed input's failed turn, a resume that failed. */
  notice(message: string): void;
  /** The planner gate refused a turn while wake-ups waited: they stay, and no turn is open to take them. */
  wakeUpsRefused?(err: unknown): void;
  /** The runner the planner runs as now, whose account a usage limit belongs to; null when it is not a coding agent. */
  plannerRunner(): RunnerId | null;
  /** The provider's name, for a planner that is not a coding agent. */
  plannerName?(): string;
}

interface Waiter {
  resolve(plan: LegacyPlanState): void;
  reject(err: unknown): void;
  signal?: AbortSignal;
}

/** The turn in flight, compared by identity: an abandoned one finds another, or none, in its place. */
interface Running {
  release: () => void;
  startedAt: number;
  /** The inputs it took, which stay on the plan until it ends. */
  ids: ReadonlySet<string>;
  /** The inputs themselves, for a pause to put back what a planner tool's commit already took. */
  batch: readonly PendingPlanTurn[];
  /** A force send stopped it. */
  forceStopped?: true;
  /** It retries a pause on the planner's context, which stays saved until the turn lands or is stopped. */
  recovery?: true;
}

type Outcome = { ok: true; plan: LegacyPlanState } | { ok: false; err: unknown };

/** One planner message for a batch: the inputs in the order they came, each with the skills it loaded. */
/** Up to where a second speaker's message begins: joined, the plan above's words would read as a person's. */
function oneSpeaker(batch: PendingPlanTurn[]): PendingPlanTurn[] {
  const first = batch.find((t) => t.source === 'user');
  const other = batch.findIndex((t) => t.source === 'user' && (t.aside === PERSON_SPOKE) !== (first?.aside === PERSON_SPOKE));
  return other === -1 ? batch : batch.slice(0, other);
}

export function turnPrompt(batch: readonly PendingPlanTurn[]): TurnPrompt {
  const fromUser = batch.filter((t) => t.source === 'user');
  const asides = [...new Set(fromUser.flatMap((t) => t.aside ?? []))];
  const attachments = fromUser.flatMap((t) => t.attachments ?? []);
  return {
    source: fromUser.length > 0 ? 'user' : 'supervisor',
    // Messages queued together read as one, a line each (ADR-0017 Q2).
    text: fromUser.reduce((all, t, i) => (i === 0 ? t.text : `${all}${t.queued && fromUser[i - 1].queued ? '\n' : '\n\n'}${t.text}`), ''),
    skills: fromUser.flatMap((t) => t.skills ?? []),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(fromUser.length > 1 ? { messages: fromUser.map((t) => t.text) } : {}),
    wakeUps: [...asides, ...batch.filter((t) => t.source === 'supervisor').map((t) => t.text)],
    ...(asides.length > 0 ? { asides } : {}),
    ...(fromUser.length === 0 ? { authority: authorityOf(batch[0]) } : {}),
    ...(batch.some((t) => t.forced) ? { forced: true } : {}),
    ...fromMachines(fromUser),
  };
}

function fromMachines(inputs: readonly PendingPlanTurn[]): { from?: MachineLabel } {
  const from = mergeLabels(inputs.map((t) => t.from));
  return from ? { from } : {};
}

/** Who a wake-up input's turn acts for: the user's turn only for a report it is owed (ADR-0037, R3). */
function authorityOf(input: PendingPlanTurn | undefined): TurnAuthority {
  return input?.report === 'user' ? 'user' : 'supervisor';
}

/**
 * Live planner turns (ADR-0029): every input to the planner conversation after
 * its opening — a user's message, and later a wake-up batch — goes through
 * {@link enqueue}, during a run or not. Turns run one at a time and at once;
 * inputs that arrive during a turn are taken together by the next one.
 *
 * A turn holds the scheduler's new starts while it runs and always lets them
 * go when it ends — settled, stopped, failed, timed out on its hold, or
 * abandoned with its plan — so a planner that crashes cannot freeze the run.
 *
 * Inputs wait on the plan (`pendingTurns`), saved as they arrive, and leave it
 * in the save that lands their turn's outcome; a turn that ends without one
 * drops the user's then. A wake-up batch is only delivered by a turn that
 * lands with it, so it stays through a failed one — unless the user stopped
 * the turn, which was their answer to it. A turn that ends on the planner's
 * usage limit keeps every input it took, and no turn opens until the limit's
 * wait ends ({@link PlannerResend}): what arrives meanwhile waits with them,
 * and they all go as one turn. A force send is not an answer to
 * it (ADR-0023, F5): a turn it stopped keeps its wake-ups waiting, undelivered,
 * for the supervisor's next turn. The user's Stop also drops the user's inputs
 * waiting behind the turn it stopped ({@link stopQueued}), but only those of
 * the client that stopped: another client's stay queued (ADR-0084 M8). A reload keeps
 * what no turn answered for the next input, without opening a turn unless a
 * report the planner asked for waits ({@link restoreResend}).
 */
export class PlanTurns {
  private readonly waiters = new Map<string, Waiter>();
  private running: Running | null = null;
  /** What this planner may answer, and what was asked since it last read. */
  readonly shown = new QuestionsShown();
  /** When the last turn that took a task's question began, by task; in memory only, as its deadline is. */
  private readonly questionsTaken = new Map<string, number>();
  /** A turn is due but waits at the gate: for the planner to be found, or its signed-out agent to be asked again. */
  private detecting = false;
  /** A turn is due but waits for a place among the tree's turns; the pool pumps when one frees. */
  private awaitingPlace = false;
  /** The refusal last told to the user, so an input that keeps arriving is not refused aloud again and again. */
  private refusalTold: string | null = null;
  /** The user stopped the turn wake-ups waited behind: they wait for the next input to open one, not for the stop's release. */
  private quiet = false;
  /** A loaded session stays idle even if an outgoing turn's release pumps the queue. */
  private restored = false;
  /** A saved report's wake-up after a load, which waits for the load to finish. */
  private reportWake: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  /** The queue as last told, so a change is told once. */
  private told = '[]';
  /** Each Retry compaction is a request of its own, which the gate may ask a signed-out planner about. */
  private retries = 0;
  /**
   * The id of the goal the conversation's opening answers, while the opening
   * holds it: saved on the plan so the session is listed from the moment it
   * was sent, but the opening's own turn's to settle, never the queue's.
   */
  private openingGoal: string | null = null;
  private readonly resend: PlannerResend;

  constructor(private readonly host: PlanTurnsHost, private readonly holdTimeoutMs = START_HOLD_TIMEOUT_MS) {
    this.resend = new PlannerResend({
      plan: () => host.plan(),
      plannerRunner: () => host.plannerRunner(),
      plannerName: () => host.plannerName?.() ?? 'Planner',
      due: () => {
        host.announce();
        this.pump();
      },
      changed: () => host.announce(),
      notice: (message) => host.notice(message),
      actsForUser: () => host.actsForUser?.() ?? false,
    });
  }

  /**
   * A turn ended on the planner's usage limit: arm the wait for its inputs,
   * unless a planner tool's change in it (`answered`) already took them
   * (ADR-0022 P2). Saved with the failure the turn records.
   */
  usageLimit(said: TurnFailure, answered = false): PlannerLimit {
    return answered ? this.resend.limitedAfterChange(said) : this.resend.limited(said);
  }

  /**
   * A turn ended with the planner paused on its context (ADR-0002): the pause
   * is armed on the inputs it took, which stay pending, and no turn opens
   * until the user's Retry compaction or Stop. Saved with the failure the turn
   * records. When a planner tool's change in the turn (`committed`) already
   * took its inputs, they are put back, since a Retry compaction can only
   * reopen the turn on inputs that still wait, and the pause is `landed`:
   * they are in the transcript already, so neither the retry nor a Stop's
   * next turn sends or writes them again. A retry of a landed pause that
   * pauses again is still on those inputs.
   */
  contextPaused(details: Pick<PlannerContextPause, 'model' | 'reason' | 'done' | 'doneTruncated'>, committed = false): PlannerContextPause {
    const plan = this.host.plan();
    const landed = committed || (this.running?.recovery === true && plan?.plannerContextPause?.landed === true);
    const pause: PlannerContextPause = { ...details, at: new Date().toISOString(), inputs: [...(this.running?.ids ?? [])], ...(landed ? { landed: true } : {}) };
    if (plan && committed && this.running) {
      const waiting = new Set((plan.pendingTurns ?? []).map((t) => t.id));
      plan.pendingTurns = [...this.running.batch.filter((t) => !waiting.has(t.id)), ...(plan.pendingTurns ?? [])];
    }
    if (plan) plan.plannerContextPause = pause;
    return pause;
  }

  /**
   * The conversation's opening was admitted: its goal waits on the plan, and
   * is saved now, as any message is once it is sent, so the session exists
   * before the planner's first turn ends. The opening lands it
   * ({@link openingTaken}), or ends with it ({@link openingEnded}).
   */
  opened(input: PlanTurnInput): void {
    const plan = this.host.plan();
    if (!plan) return;
    const goal = this.pending(input, false);
    this.openingGoal = goal.id;
    plan.pendingTurns = [goal, ...(plan.pendingTurns ?? [])];
    this.host.persist();
  }

  /** The opening landed an answer to its goal: it leaves the list. Call inside the mutation that lands it, so the save that carries the goal in the transcript is the one that drops it here. */
  openingTaken(): void {
    const plan = this.host.plan();
    if (plan && this.openingGoal) this.take(plan, new Set([this.openingGoal]));
    this.openingGoal = null;
  }

  /** The opening ended without landing its goal: the goal, taken off the list for the caller to keep elsewhere; undefined when it was already taken. */
  openingEnded(): PendingPlanTurn | undefined {
    const plan = this.host.plan();
    const id = this.openingGoal;
    this.openingGoal = null;
    const goal = plan?.pendingTurns?.find((t) => t.id === id);
    if (plan && goal) this.take(plan, new Set([goal.id]));
    return goal;
  }

  /** What waits for this module's turns: all but the goal an opening still holds. */
  private queued(plan: LegacyPlanState): PendingPlanTurn[] {
    const pending = plan.pendingTurns ?? [];
    return this.openingGoal === null ? pending : pending.filter((t) => t.id !== this.openingGoal);
  }

  /**
   * The conversation's opening paused on the planner's context: its goal,
   * saved when it was admitted, waits with the pause, ahead of what was sent
   * behind it, whose senders are answered now as any sent during a pause are.
   */
  waitOnPause(): void {
    const plan = this.host.plan();
    const pause = plan?.plannerContextPause;
    const goal = this.openingGoal;
    this.openingGoal = null;
    if (!plan || !pause) return;
    if (goal && plan.pendingTurns?.some((t) => t.id === goal)) pause.inputs = [goal, ...pause.inputs.filter((id) => id !== goal)];
    this.host.persist();
    for (const t of plan.pendingTurns ?? []) if (t.source === 'user') this.settle(t.id, (w) => w.resolve(plan));
  }

  /** Whether the planner is paused on its context. */
  private paused(): boolean {
    return this.host.plan()?.plannerContextPause !== undefined;
  }

  /**
   * The user's Retry compaction: the turn the planner paused on opens again,
   * on the inputs the pause kept and no others — what arrived since waits for
   * the turn after it, so none of it reaches a summary. Settles with the plan
   * that turn lands, or that it paused again on; rejects as a stopped or
   * failed turn does, the pause kept but for a stop.
   */
  async retryCompaction(signal?: AbortSignal): Promise<LegacyPlanState> {
    const plan = this.host.plan();
    const pause = plan?.plannerContextPause;
    if (!plan || !pause) throw new ConversationEditError('The planner is not paused on its context: there is nothing to retry.');
    if (this.running || this.detecting || this.host.conversationBusy()) throw new ConversationBusyError('retry compaction');
    // Opened before the probe answered, a turn plans with the fallback it may
    // replace, and a planner recorded signed out is asked again first: wait
    // for each, and judge afresh. The gate asks once for the request.
    const request = `retry ${++this.retries}`;
    let admission = this.host.tryAdmit(request);
    while (admission.kind === 'probing') {
      await admission.answered;
      if (this.host.plan() !== plan || plan.plannerContextPause !== pause) throw new PlannerTurnDiscardedError();
      if (this.running || this.host.conversationBusy()) throw new ConversationBusyError('retry compaction');
      admission = this.host.tryAdmit(request);
    }
    // Not queued for a place as the pump's turns are: a retry the user asked for is answered now.
    if (admission.kind === 'full') throw new Error(admission.why);
    const kept = new Set(pause.inputs);
    const batch = (plan.pendingTurns ?? []).filter((t) => kept.has(t.id));
    if (batch.length === 0) {
      this.host.turnSettled?.();
      throw new ConversationEditError('What the paused turn was answering no longer waits: stop the planner to clear the pause.');
    }
    this.restored = false;
    this.quiet = false;
    const outcome = await this.run(plan, batch, { recovery: pause, signal });
    if (outcome.ok) return outcome.plan;
    if (outcome.err instanceof PlannerContextPausedError) return plan;
    throw outcome.err;
  }

  /** Keep what waits on the planner's usage limit from being sent at the reset; see {@link PlannerResend.cancel}. */
  cancelResend(): boolean {
    if (!this.resend.cancel()) return false;
    this.host.announce();
    return true;
  }

  /**
   * The conversation's opening ended on the planner's usage limit: its goal,
   * saved when it was admitted, waits with the limit, ahead of what was sent
   * behind it, whose senders are answered now as any sent during the wait
   * are. One its own submit_plan already answered (`answered`) is not sent
   * again to be planned twice (ADR-0022 P2), so it leaves the list.
   */
  waitOnLimit(answered: boolean): void {
    const plan = this.host.plan();
    const goal = this.openingGoal;
    this.openingGoal = null;
    if (!plan) return;
    if (answered && goal) this.take(plan, new Set([goal]));
    this.host.persist();
    for (const t of plan.pendingTurns ?? []) if (t.source === 'user') this.settle(t.id, (w) => w.resolve(plan));
  }

  /**
   * A plan adopted off disk keeps its inputs until a new input asks for a
   * turn. A report the planner asked for is one (ADR-0037, R2): saved behind
   * a turn that never landed, it wakes the planner once the load is done, as
   * one still in the supervisor's batch does. Only a saved usage-limit wait
   * keeps it for the user's next message; `mayReport` holds it once two
   * automatic turns have failed, and a chain of reports is not capped per
   * message (ADR-0037, R4).
   */
  restoreResend(): void {
    this.restored = true;
    this.resend.restore();
    this.tellQueue();
    if (this.reportWake) clearTimeout(this.reportWake);
    this.reportWake = null;
    if (!this.host.plan()?.pendingTurns?.some((t) => t.report !== undefined)) return;
    this.reportWake = setTimeout(() => {
      this.reportWake = null;
      if (!this.restored || this.resend.holds() || !this.host.mayReport()) return;
      this.restored = false;
      this.pump();
    }, 0);
  }

  /**
   * What waits with nobody left to tell if it is lost: a usage limit or a
   * context pause answered these senders at once (see {@link admit}), so no
   * rejection reaches them, and a Stop or a discard would pass in silence.
   */
  heldWithoutCaller(): readonly PendingPlanTurn[] {
    // A landed pause's inputs are in the transcript: dropping them loses nothing.
    const pause = this.host.plan()?.plannerContextPause;
    const landed = new Set(pause?.landed ? pause.inputs : []);
    const plan = this.host.plan();
    return (plan ? this.queued(plan) : []).filter((t) => t.source === 'user' && !landed.has(t.id) && !this.waiters.has(t.id) && !this.running?.ids.has(t.id));
  }

  /** Whether a turn this module opened is in flight. */
  get busy(): boolean {
    return this.running !== null;
  }

  /** The messages waiting in the queue every client is shown, oldest first. */
  waitingMessages(): QueuedPlannerMessage[] {
    return this.inQueue().map((t) => ({
      id: t.id, text: t.typed ?? t.text, ...(t.sender ? { sender: t.sender } : {}), ...(t.attachments ? { attachments: t.attachments } : {}),
    }));
  }

  private inQueue(): PendingPlanTurn[] {
    const plan = this.host.plan();
    return plan ? this.queued(plan).filter((t) => t.queued && !this.running?.ids.has(t.id)) : [];
  }

  /**
   * A message a client typed behind a turn: it waits with no caller, shown to
   * every client, and goes with the next turn. With none in flight after all
   * it goes at once, so a client that was wrong about that loses nothing.
   */
  queue(input: PlanTurnInput): string {
    const plan = this.host.plan();
    if (!plan) throw new Error('No planning conversation to continue');
    const entry: PendingPlanTurn = { ...this.pending(input, false), queued: true };
    this.restored = false;
    this.quiet = false;
    if (this.resend.arrived()) this.host.announce();
    plan.pendingTurns = [...(plan.pendingTurns ?? []), entry];
    this.host.persist();
    this.tellQueue();
    this.pump();
    return entry.id;
  }

  /**
   * Take one message out of the queue, whoever queued it: what it said, with
   * the files it was sent with, for a composer to send again; undefined once a
   * turn has it.
   */
  remove(id: string): HeldPrompt | undefined {
    return this.take_(new Set([id])).back[0];
  }

  /** Take back what one client queued, as its Stop does, files and all. */
  removeOf(sender: PlanSender | undefined): HeldPrompt[] {
    return this.take_(new Set(this.inQueue().filter((t) => sentBy(t, sender)).map((t) => t.id))).back;
  }

  /**
   * Everything queued, for a Send now to send as one message. A caller still
   * waiting on one of them is answered with that message's turn, by `answer`.
   * Only as many, oldest first, as leave the message within the cap on its
   * files, `room` being what the Send now's own files leave: the rest stay queued.
   */
  takeAll(room = MAX_ATTACHMENTS_PER_MESSAGE): { texts: string[]; from: (MachineLabel | undefined)[]; attachments: Attachment[]; answer(turn: Promise<LegacyPlanState>): void } {
    const waiting = this.inQueue();
    const queued = waiting.slice(0, messagesThatFit(waiting, MAX_ATTACHMENTS_PER_MESSAGE - room));
    const from = queued.map((t) => t.from);
    const ids = new Set(queued.map((t) => t.id));
    const waiters = [...ids].flatMap((id) => this.waiters.get(id) ?? []);
    for (const id of ids) this.waiters.delete(id);
    const { texts } = this.take_(ids);
    return {
      texts,
      from,
      attachments: queued.flatMap((t) => t.attachments ?? []),
      answer: (turn) => {
        for (const waiter of waiters) void turn.then((plan) => waiter.resolve(plan), (err: unknown) => waiter.reject(err));
      },
    };
  }

  private take_(ids: ReadonlySet<string>): { texts: string[]; back: HeldPrompt[] } {
    const plan = this.host.plan();
    const taken = this.inQueue().filter((t) => ids.has(t.id));
    if (!plan || taken.length === 0) return { texts: [], back: [] };
    this.take(plan, new Set(taken.map((t) => t.id)));
    this.host.persist();
    this.tellQueue();
    for (const t of taken) this.settle(t.id, (w) => w.reject(new PlannerTurnStoppedError()));
    const back = taken.map((t) => ({ text: t.typed ?? t.text, ...(t.attachments?.length ? { attachments: [...t.attachments] } : {}) }));
    return { texts: back.map((b) => b.text), back };
  }

  private tellQueue(): void {
    const now = JSON.stringify(this.waitingMessages());
    if (now === this.told) return;
    this.told = now;
    this.host.queueChanged?.();
  }

  /**
   * Hand the planner an input; it settles with the plan the turn that takes it
   * lands, or rejects as that turn does. While another of these turns runs the
   * input waits for the next; while a turn of another kind holds the
   * conversation it is refused, as a reply always was.
   */
  enqueue(input: PlanTurnInput): Promise<LegacyPlanState> {
    // A wake-up is never refused: it waits for the conversation like any input
    // that arrives during a turn, and is delivered when it frees.
    if (input.source === 'user' && this.host.plan() && !this.running && this.host.conversationBusy()) return Promise.reject(new ConversationBusyError('send a message'));
    const plan = this.host.plan();
    if (((input.idle && this.restored) || input.rides) && plan) {
      plan.pendingTurns = [...(plan.pendingTurns ?? []), this.pending(input, false)];
      this.host.persist();
      return Promise.resolve(plan);
    }
    return this.admit(input, false);
  }

  /**
   * Its plan has one turn left, which says itself what became of the tasks, so
   * nothing waiting here opens one before it on what is kept for that one
   * (ADR-0056 M5). A run update goes with it, and what the plan above sent ends
   * as a turn under way does. A person's words, a question, and a report the
   * planner asked for stay: each is answered nowhere else.
   */
  oneTurnLeft(): void {
    const plan = this.host.plan();
    if (!plan) return;
    const waiting = this.queued(plan).filter((t) => !this.running?.ids.has(t.id));
    const fromAbove = waiting.filter((t) => t.source === 'user' && t.aside === undefined);
    const updates = waiting.filter((t) => t.source === 'supervisor' && !t.rides && !t.asks && !t.report);
    if (fromAbove.length + updates.length === 0) return;
    for (const turn of updates) turn.rides = true;
    this.take(plan, new Set(fromAbove.map((t) => t.id)));
    this.host.persist();
    for (const t of fromAbove) this.settle(t.id, (w) => w.reject(new PlannerTurnStoppedError()));
  }

  /**
   * Force send (ADR-0023, F5): stop the planner turn in flight — whatever
   * kind holds the conversation — and answer this input in the turn that
   * replaces it, alone, ahead of every input waiting but an earlier forced
   * one; the rest keep their order behind it. Nothing can start between the
   * two: the input waits before the stop, and the next turn takes it first.
   * With no turn in flight it is a plain send.
   */
  forceSend(input: PlanTurnInput): Promise<LegacyPlanState> {
    if (!this.running && !this.host.conversationBusy()) return this.enqueue(input);
    const settled = this.admit(input, true);
    if (this.running) this.running.forceStopped = true;
    this.host.interrupt();
    return settled;
  }

  /**
   * An input that waits behind the conversation's opening rather than being
   * refused by it: the opening is the turn its sender was answering, so it
   * goes in the next turn once the opening lets the conversation go. A forced
   * one stops nothing — the opening has the goal — and only goes first.
   */
  follow(input: PlanTurnInput, forced = false): Promise<LegacyPlanState> {
    return this.admit(input, forced);
  }

  private admit(input: PlanTurnInput, forced: boolean): Promise<LegacyPlanState> {
    const plan = this.host.plan();
    if (!plan) return Promise.reject(new Error('No planning conversation to continue'));
    const copy = this.restored && !forced ? this.restoredCopy(plan, input) : undefined;
    // Behind a turn it is waiting, which every client is shown; one with no sender has no other client to show it to.
    const waits = !forced && input.source === 'user' && input.sender !== undefined
      && (this.running !== null || this.detecting || this.awaitingPlace || this.host.conversationBusy());
    const entry: PendingPlanTurn = copy ?? { ...this.pending(input, forced), ...(waits ? { queued: true as const } : {}) };
    this.restored = false;
    this.quiet = false;
    if (this.resend.arrived()) this.host.announce();
    if (!copy) {
      const pending = plan.pendingTurns ?? [];
      const at = forced ? pending.findIndex((t) => !t.forced && !this.running?.ids.has(t.id)) : -1;
      plan.pendingTurns = at === -1 ? [...pending, entry] : [...pending.slice(0, at), entry, ...pending.slice(at)];
      this.host.persist();
      this.tellQueue();
    }
    // Its sender is answered now, not hours from now at the reset: the message
    // is saved, and the turn that sends it is nobody's call to wait on.
    if (input.source === 'user' && (this.resend.holds() || this.paused())) {
      this.pump();
      return Promise.resolve(plan);
    }
    const settled = new Promise<LegacyPlanState>((resolve, reject) => {
      this.waiters.set(entry.id, { resolve, reject, signal: input.signal });
    });
    this.pump();
    return settled;
  }

  /**
   * The first message after a load, when it is one the session saved unanswered
   * and nobody waits on: the same words sent again, as the desktop's Try Again
   * sends a first message whose turn died with its daemon. That copy is this
   * message, so the planner is told it once and the transcript holds it once.
   */
  private restoredCopy(plan: LegacyPlanState, input: PlanTurnInput): PendingPlanTurn | undefined {
    if (input.source !== 'user') return undefined;
    const skills = JSON.stringify(input.skills ?? []);
    return this.queued(plan).find((t) => t.source === 'user' && !t.forced && !this.waiters.has(t.id)
      && t.text === input.text && JSON.stringify(t.skills ?? []) === skills);
  }

  private pending(input: PlanTurnInput, forced: boolean): PendingPlanTurn {
    const stood = input.source === 'user' ? this.host.waitsNow?.() ?? [] : [];
    return {
      id: `turn-${Date.now()}-${++this.seq}`,
      source: input.source,
      text: input.text,
      timestamp: new Date().toISOString(),
      ...(input.skills && input.skills.length > 0 ? { skills: [...input.skills] } : {}),
      ...(input.attachments && input.attachments.length > 0 ? { attachments: [...input.attachments] } : {}),
      ...(input.sender ? { sender: input.sender } : {}),
      ...(input.from ? { from: input.from } : {}),
      ...(input.typed !== undefined && input.typed !== input.text ? { typed: input.typed } : {}),
      ...(forced ? { forced: true } : {}),
      ...(input.report ? { report: input.report } : {}),
      ...(input.tasks?.length ? { tasks: [...input.tasks] } : {}),
      ...(input.asks?.length ? { asks: [...input.asks] } : {}),
      ...(input.shows?.length ? { shows: [...input.shows] } : {}),
      ...(input.reminds?.length ? { reminds: [...input.reminds] } : {}),
      ...(stood.length > 0 ? { stood: [...stood] } : {}),
      ...(input.rides ? { rides: true } : {}),
      ...(input.aside ? { aside: input.aside } : {}),
    };
  }

  /**
   * Start the next turn if one is due: nothing of ours is in flight, the
   * conversation is free, and inputs wait. The host calls it when any planner
   * turn lets the conversation go. A loaded session waits for a new input.
   *
   * Every turn passes the planner gate here, whatever brought its input: it
   * waits for the installed-planner probe, then everything is judged afresh —
   * the plan, what still waits, and the planner in use at that moment.
   */
  pump(): void {
    if (this.restored || this.running || this.detecting || this.resend.holds() || this.paused()) return;
    const plan = this.host.plan();
    if (!plan || this.host.conversationBusy()) return;
    const batch = this.liveBatch(plan);
    if (batch.length === 0) return;
    let admission: TryAdmission;
    try {
      admission = this.host.tryAdmit(userRequest(batch));
    } catch (err) {
      this.awaitingPlace = false;
      this.refuse(plan, err);
      return;
    }
    if (admission.kind === 'probing') {
      this.detecting = true;
      void admission.answered.then(() => {
        this.detecting = false;
        this.pump();
      });
      return;
    }
    this.refusalTold = null;
    this.awaitingPlace = admission.kind === 'full';
    if (this.awaitingPlace) return;
    void this.run(plan, batch);
  }

  /**
   * The user stopped the turn the waiting wake-ups were behind: none of them
   * opens a turn by itself, and they go with the user's next input
   * ({@link stopQueued}).
   */
  get parked(): boolean {
    return this.quiet;
  }

  /** The usage limit what waits here for the planner goes again after; undefined when nothing does. */
  limitWait(): LimitReset | undefined {
    return (this.host.plan()?.pendingTurns?.length ?? 0) > 0 ? this.resend.waitsOn() : undefined;
  }

  /**
   * Whether the task's question waits here for a turn that comes by itself: a
   * place in the tree, the planner's probe, a usage limit's reset or the end of
   * the turn under way holds it. False for one no turn is coming for — the
   * planner cannot plan, is paused, or waits for the user — so that its
   * deadline still ends it.
   */
  questionUnread(taskId: string): boolean {
    const plan = this.host.plan();
    if (!plan || this.quiet || this.restored || this.paused()) return false;
    if (!plan.pendingTurns?.some((t) => t.asks?.includes(taskId) && !this.running?.ids.has(t.id))) return false;
    if (this.running) return Date.now() - this.running.startedAt < QUESTION_BEHIND_TURN_MS;
    return this.resend.holds() ? plan.plannerResend?.at !== undefined : this.awaitingPlace || this.detecting;
  }

  /** The run updates the turn under way is sent: one left out for room showed the planner nothing. */
  updatesSent(updates: readonly string[]): void {
    this.shown.sent((this.running?.batch ?? []).flatMap((t) => (t.shows && updates.includes(t.text) ? t.shows : [])));
  }

  /** When the last turn that took the task's question began; undefined when none did. */
  questionTakenAt(taskId: string): number | undefined {
    return this.questionsTaken.get(taskId);
  }

  /**
   * Where the task's question stands with this planner: waiting for a turn, in
   * the one under way, or read by one that ended and left it. Undefined for one
   * no wake-up has carried yet.
   */
  questionStands(taskId: string): 'queued' | 'reading' | 'left' | undefined {
    if (this.host.plan()?.pendingTurns?.some((t) => t.asks?.includes(taskId) && !this.running?.ids.has(t.id))) return 'queued';
    if (this.running?.batch.some((t) => t.asks?.includes(taskId))) return 'reading';
    return this.questionsTaken.has(taskId) ? 'left' : undefined;
  }

  /** An input that tells of this task again as still waiting has a turn to come, or is in the one under way. */
  remindsOf(taskId: string): boolean {
    return [...(this.host.plan()?.pendingTurns ?? []), ...(this.running?.batch ?? [])].some((t) => !t.rides && t.reminds?.includes(taskId));
  }

  /**
   * The wake-up turn under way was told of this task by name. False when it was
   * told of the run as well, since an input then names no task, for a user's
   * turn, which answers them, and once a later update waits that is or may be
   * about the task: it failed again, and this turn was not told.
   */
  wokenFor(taskId: string): boolean {
    const batch = this.running?.batch ?? [];
    const later = (this.host.plan()?.pendingTurns ?? []).filter((t) => t.source === 'supervisor' && !this.running?.ids.has(t.id));
    if (later.some((t) => !t.tasks || t.tasks.includes(taskId))) return false;
    return batch.every((t) => t.source === 'supervisor' && t.report !== 'user') && batch.some((t) => !t.rides && t.tasks?.includes(taskId));
  }

  /** The planner is paused on its context: no turn opens until a person clears it. */
  get heldOnContext(): boolean {
    return this.paused();
  }

  /** A turn of these is under way, however many times it takes the conversation. */
  get turnRunning(): boolean {
    return this.running !== null;
  }

  /**
   * The planner cannot plan, so no turn opens, and nothing it would have
   * answered is lost. A caller still waiting hears why and holds its own
   * message, so that message leaves the list, as a refusal before it was
   * queued would have left it; a message restored from a save has nobody else
   * holding it, so it stays for the next turn, as wake-ups do.
   *
   * Everything waiting is refused, not just the next turn's batch: behind a
   * forced input, the rest would otherwise wait for a pump nothing calls.
   */
  private refuse(plan: LegacyPlanState, err: unknown): void {
    const waiting = this.queued(plan);
    const heard = new Set(waiting.filter((t) => t.source === 'user' && this.waiters.has(t.id)).map((t) => t.id));
    if (this.take(plan, heard)) this.host.persist();
    for (const t of waiting) this.settle(t.id, (w) => w.reject(err));
    if (waiting.some((t) => t.source !== 'user')) this.host.wakeUpsRefused?.(err);
    const kept = waiting.filter((t) => t.source === 'user' && !heard.has(t.id));
    if (kept.length === 0) return;
    const told = `${reasonOf(err)} ${keptUnanswered(kept)}`;
    if (told === this.refusalTold) return;
    this.refusalTold = told;
    this.host.notice(told);
  }

  /**
   * The user's Stop of planner work: what waits for it is part of what they
   * stopped, at any stage — a turn waiting at the planner gate, or an opening
   * or a reply live. Every user input still waiting ends as a stopped turn's
   * inputs do — dropped, each caller told it was stopped — so the stopped
   * turn's release finds none of them to open. The live turn's own inputs are
   * its to settle. At the gate the waiting batch is the stopped turn, so its
   * wake-ups go with it. Behind a live turn they are not what the user
   * answered: they stay undelivered, as a reload keeps them (ADR-0029), and go
   * with the next turn something else opens — the user's next message or the
   * supervisor's next wake-up — never off the release of the turn the user
   * stopped. A turn waiting for a place in the tree stands where one at the
   * gate does (ADR-0055 D18). A force send never comes here: it keeps the queue (ADR-0023).
   * Only the stopping client's own messages are dropped; another client's stay
   * queued, behind whatever turn comes next (ADR-0084 M8).
   * False when nothing was dropped.
   */
  stopQueued(by?: PlanSender): boolean {
    const plan = this.host.plan();
    // Paused, nothing but a Retry (`running`) carries the turn on: a /compact the user runs meanwhile is stopped with it, and the pause ends.
    if (plan && this.paused() && !this.running) return this.dropPause(plan, by);
    const atGate = this.detecting || this.awaitingPlace;
    if (!plan || (!atGate && !this.running && !this.host.conversationBusy())) return false;
    const live = this.running?.ids;
    const waiting = this.queued(plan).filter((t) => !live?.has(t.id));
    const others = waiting.filter((t) => t.source === 'user' && !sentBy(t, by));
    const stopped = waiting.filter((t) => !others.includes(t) && (atGate || t.source === 'user'));
    if (stopped.length < waiting.length) this.quiet = true;
    this.take(plan, new Set(stopped.map((t) => t.id)));
    const parked = this.park(plan, others);
    if (stopped.length === 0 && !parked) return false;
    this.host.persist();
    this.tellQueue();
    for (const t of stopped) this.settle(t.id, (w) => w.reject(new PlannerTurnStoppedError()));
    return stopped.length > 0;
  }

  /** Leave another client's messages in the queue; a caller waiting on one is answered now, as one waiting on a usage limit is. */
  private park(plan: LegacyPlanState, others: readonly PendingPlanTurn[]): boolean {
    if (others.length === 0) return false;
    for (const t of others) {
      t.queued = true;
      t.parked = true;
      this.settle(t.id, (w) => w.resolve(plan));
    }
    return true;
  }

  /**
   * The user's Stop of a planner paused on its context: the paused turn ends
   * as a stopped one would — the user's inputs waiting dropped, each caller
   * told — and the pause goes with it. Wake-ups stay undelivered, as behind
   * any stopped turn, for the next input to carry, but for those a planner
   * tool's change already landed: the planner was told them.
   */
  private dropPause(plan: LegacyPlanState, by: PlanSender | undefined): boolean {
    const pause = plan.plannerContextPause;
    const paused = new Set(pause?.inputs ?? []);
    const landed = new Set(pause?.landed ? pause.inputs : []);
    // The paused turn's own inputs are the turn being stopped; only what waits behind it can be another client's to keep.
    const stopped = (plan.pendingTurns ?? []).filter((t) => (t.source === 'user' && (paused.has(t.id) || sentBy(t, by))) || landed.has(t.id));
    if (stopped.length < (plan.pendingTurns ?? []).length) this.quiet = true;
    this.take(plan, new Set(stopped.map((t) => t.id)));
    this.park(plan, (plan.pendingTurns ?? []).filter((t) => t.source === 'user'));
    delete plan.plannerContextPause;
    this.host.announce();
    this.tellQueue();
    for (const t of stopped) this.settle(t.id, (w) => w.reject(new PlannerTurnStoppedError()));
    return true;
  }

  /**
   * The plan these turns served is gone (a new plan, another session adopted,
   * the session closed): the hold goes now, and every caller still waiting
   * hears that its turn was discarded. The turn in flight is the
   * conversation's to abandon; whatever it settles lands nothing here.
   */
  abandon(): void {
    this.openingGoal = null;
    this.questionsTaken.clear();
    this.shown.clear();
    this.resend.reset();
    if (this.reportWake) clearTimeout(this.reportWake);
    this.reportWake = null;
    const read = this.running?.ids;
    this.running?.release();
    this.running = null;
    this.host.turnSettled?.();
    this.quiet = false;
    this.restored = false;
    for (const [id, waiter] of this.waiters) waiter.reject(new PlannerTurnDiscardedError({ unread: !read?.has(id) }));
    this.waiters.clear();
    this.tellQueue();
  }

  /**
   * What the next turn takes: what waits, oldest first, less any input whose
   * caller stopped it before its turn began — or a forced input alone. With
   * no user input, only wake-ups that may open a turn now, and of one
   * authority: a report owed to the user's turn and the supervisor's own
   * inputs take turns of their own (ADR-0037, R3), the older first.
   */
  private liveBatch(plan: LegacyPlanState): PendingPlanTurn[] {
    const pending = plan.pendingTurns ?? [];
    const stopped = pending.filter((t) => this.waiters.get(t.id)?.signal?.aborted);
    if (stopped.length > 0) {
      this.take(plan, new Set(stopped.map((t) => t.id)));
      this.host.persist();
      for (const t of stopped) this.settle(t.id, (w) => w.reject(new PlannerTurnStoppedError()));
    }
    // What another client's Stop left queued waits behind a turn something else opens.
    const live = this.queued(plan).filter((t) => !t.parked);
    if (live[0]?.forced) return [live[0]];
    // Oldest first, as many as keep the turn's message within the cap on its files; the rest go next.
    if (live.some((t) => t.source === 'user')) return oneSpeaker(live.slice(0, Math.max(1, messagesThatFit(live))));
    if (this.quiet) return [];
    // A report turn that may not open waits for the user's next message, even beside a supervisor input (ADR-0037 R2).
    const eligible = this.host.mayReport() ? live : live.filter((t) => t.report === undefined);
    const authorities = [...new Set(eligible.map(authorityOf))];
    return authorities.map((authority) => eligible.filter((t) => authorityOf(t) === authority)).find((group) => this.mayOpen(group)) ?? [];
  }

  /**
   * A report the planner asked for opens a turn at every level (ADR-0037, R2);
   * the supervisor's own wake-ups only while it watches; and nothing about tasks
   * the user stopped and nothing else opens one at all (ADR-0029).
   */
  private mayOpen(wakeUps: readonly PendingPlanTurn[]): boolean {
    const opening = wakeUps.filter((t) => !t.rides && !this.host.stoppedByUser(t.tasks));
    if (opening.length === 0) return false;
    return opening.some((t) => t.report !== undefined) ? this.host.mayReport() : this.host.mayWake();
  }

  private async run(plan: LegacyPlanState, batch: readonly PendingPlanTurn[], opts: { recovery?: PlannerContextPause; signal?: AbortSignal } = {}): Promise<Outcome> {
    const ids = new Set(batch.map((t) => t.id));
    const running: Running = { release: this.host.holdStarts(), startedAt: Date.now(), ids, batch, ...(opts.recovery ? { recovery: true } : {}) };
    this.running = running;
    for (const taskId of batch.flatMap((t) => t.asks ?? [])) this.questionsTaken.set(taskId, running.startedAt);
    const fromQueue = new Set(batch.filter((t) => t.queued).map((t) => t.id));
    const unanswered = fromQueue.size > 0 && !batch.some((t) => this.waiters.has(t.id));
    const prompt: TurnPrompt = { ...turnPrompt(batch), ...(unanswered ? { queued: true } : {}) };
    // Taken: out of the queue for good, so a usage limit that keeps them shows none twice.
    // Whatever another client's Stop left now waits behind this turn.
    for (const t of plan.pendingTurns ?? []) delete t.parked;
    for (const t of batch) delete t.queued;
    this.tellQueue();
    const timeout = setTimeout(() => {
      running.release();
      this.host.resumeStarts().catch((err: unknown) => this.host.notice(`New tasks could not start: ${reasonOf(err)}`));
    }, this.holdTimeoutMs);
    const signals = [...batch.flatMap((t) => this.waiters.get(t.id)?.signal ?? []), ...(opts.signal ? [opts.signal] : [])];
    let outcome: Outcome;
    try {
      this.host.turnStarting?.(batch);
      const landed = await this.host.run({ ...prompt, ...(opts.recovery ? { recovery: opts.recovery } : {}) }, {
        taken: () => {
          this.take(plan, ids);
          // The retry landed: the pause goes in the save that carries its answer.
          if (running.recovery && plan.plannerContextPause === opts.recovery) delete plan.plannerContextPause;
        },
        signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
      });
      outcome = { ok: true, plan: landed };
    } catch (err) {
      outcome = { ok: false, err };
    }
    clearTimeout(timeout);
    // Abandoned: the hold is gone and every waiter has heard.
    if (this.running !== running) return outcome;
    const forceStopped = !outcome.ok && running.forceStopped === true;
    const limited = !outcome.ok && outcome.err instanceof PlannerUsageLimitError;
    const paused = !outcome.ok && outcome.err instanceof PlannerContextPausedError;
    const stopped = !outcome.ok && (isInterruption(outcome.err) || forceStopped);
    // A retry that failed for another reason leaves the planner paused as it was, on the same inputs.
    const kept = limited || paused || (running.recovery === true && !outcome.ok && !stopped);
    if (outcome.ok) this.resend.landed();
    try {
      // A turn that landed nothing still had its say; the user's inputs go
      // with it. A failure, or a force send, leaves the wake-ups undelivered,
      // and a usage limit or a pause on the planner's context leaves
      // everything, to be sent again. A retry's landed inputs were delivered
      // with the change that landed them, so no force send keeps one.
      const dropped = kept
        ? new Set<string>()
        : outcome.ok || (isInterruption(outcome.err) && !forceStopped) || opts.recovery?.landed
          ? ids
          : new Set(batch.filter((t) => t.source === 'user').map((t) => t.id));
      const took = this.take(plan, dropped);
      // A stopped retry was the user's answer to the pause.
      const unpaused = running.recovery === true && stopped && plan.plannerContextPause === opts.recovery;
      if (unpaused) delete plan.plannerContextPause;
      // Its wake-ups wait behind the forced inputs, each of which takes a turn alone first.
      if (forceStopped) plan.pendingTurns = [...(plan.pendingTurns ?? []).filter((t) => t.forced), ...(plan.pendingTurns ?? []).filter((t) => !t.forced)];
      if (unpaused) this.host.announce();
      else if (took || forceStopped) this.host.persist();
      running.release();
      await this.host.resumeStarts();
    } catch (err) {
      if (outcome.ok) outcome = { ok: false, err };
    } finally {
      running.release();
      this.running = null;
      this.host.turnSettled?.();
      const ended = outcome;
      const waiting = new Set((plan.pendingTurns ?? []).map((t) => t.id));
      for (const t of batch) {
        // A user's message waiting on the limit or the pause is answered now: its turn is the user's to retry, and the failure is in the transcript.
        if ((limited || paused) && t.source === 'user') {
          this.settle(t.id, (w) => w.resolve(plan));
          continue;
        }
        // Kept wake-ups are heard of from the turn that delivers them: the supervisor counts on it.
        if ((forceStopped || kept) && waiting.has(t.id)) continue;
        const delivered = this.settle(t.id, (w) => (ended.ok ? w.resolve(ended.plan) : w.reject(ended.err)));
        if (!delivered && !ended.ok && !isInterruption(ended.err) && !running.recovery && t.source === 'user') this.host.notice(replayFailed(t, ended.err, fromQueue.has(t.id)));
      }
      this.tellQueue();
      this.pump();
    }
    return outcome;
  }

  /** Drop these inputs from the plan's list; true when any were still there. */
  private take(plan: LegacyPlanState, ids: ReadonlySet<string>): boolean {
    const pending = plan.pendingTurns ?? [];
    const kept = pending.filter((t) => !ids.has(t.id));
    if (kept.length === pending.length) return false;
    plan.pendingTurns = kept;
    return true;
  }

  private settle(id: string, how: (waiter: Waiter) => void): boolean {
    const waiter = this.waiters.get(id);
    if (!waiter) return false;
    this.waiters.delete(id);
    how(waiter);
    return true;
  }
}

function isInterruption(err: unknown): boolean {
  return err instanceof PlannerTurnStoppedError || err instanceof PlannerTurnDiscardedError;
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether a message is this caller's: one naming no client owns only what names none. */
function sentBy(input: PendingPlanTurn, sender: PlanSender | undefined): boolean {
  return input.sender?.client === sender?.client;
}

function keptUnanswered(inputs: readonly PendingPlanTurn[]): string {
  const line = inputs[0].text.split('\n')[0];
  const more = inputs.length > 1 ? ` and ${inputs.length - 1} more` : '';
  const when = inputs.some((t) => t.queued) ? '' : ', sent before the session reloaded,';
  return `"${line}"${more}${when} still waits and goes with your next message.`;
}

function replayFailed(input: PendingPlanTurn, err: unknown, queued: boolean): string {
  const line = input.text.split('\n')[0];
  return `The planner could not answer "${line}"${queued ? '' : ', sent before the session reloaded'}: ${reasonOf(err)}. Send it again to retry.`;
}

/**
 * What the user asked a turn on `batch` to answer, the same for as long as
 * the batch waits, so the gate asks a signed-out planner about it once
 * (ADR-0052); none for wake-ups alone, which are judged on the record.
 */
function userRequest(batch: readonly PendingPlanTurn[]): string | undefined {
  const ids = batch.filter((t) => t.source === 'user').map((t) => t.id);
  return ids.length > 0 ? ids.join(' ') : undefined;
}
