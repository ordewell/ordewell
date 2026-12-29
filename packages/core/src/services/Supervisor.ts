import type { SupervisorLevel } from '../models/Execution';
import type { TurnAuthority } from '../models/Task';
import { createWakePolicy, cut, isCalmAlert, isHeldEvent, LEFT_OUT_ROOM, REPORT_LEAD, RIDE_ALONG_CHARS, SINCE_LAST, WAKE_MAX_CHARS, type RunEvent, type RunEventKind, type WakeBatch, type WakeHostFacts, type WakePolicy, type WakePolicySnapshot } from './WakePolicy';
import { classifyRunnerStop, retryDelayMs } from './runnerExit';
import { IDENTITY_FIX, lacksIdentity } from './gitIdentity';
import { LAND_KEPT_HINT } from './taskReport';
import { snapshotWrittenWords, undeclaredWritesWords } from './plannerModes';
import type { LandedBlockerFacts } from './LandedBlockers';
import { CONTEXT_FLOOR_TOKENS, CONTEXT_SHARE, RUNNING_LONG_FACTOR, RUNNING_LONG_FLOOR_MS, RUNNING_LONG_MEDIAN_FACTOR, RUNNING_LONG_MEDIAN_FLOOR_MS, contextThresholdOf, type RunningLongEvent } from './RunningLong';
import { formatElapsed } from '../conversation/elapsed';
import { runawayPauseMs, TURN_RATE, WAKE_UP_RATE, wakeUpRateTripped, type WakeUpRate } from './LoopGuards';
import { isSelfResolvingWait } from './selfResolvingWaits';
import { andList } from './modeRefusal';
import { PlannerContextPausedError, PlannerTurnDiscardedError, PlannerTurnFailedError, PlannerTurnStoppedError, PlannerUsageLimitError, type PlanChange, type WakeBrief, type WakeUpTurn } from './PlannerConversation';
import { textHead } from '../utils/textCut';
import { LANDED_BLOCKER_ADVICE, RUNNING_LONG_ADVICE } from './wakeAdvice';

export { LANDED_BLOCKER_ADVICE, RUNNING_LONG_ADVICE };

/** How long an event due at once waits for others to join its wake-up: what "at once" means (ADR-0057 R4). */
export const WAKE_DEBOUNCE_MS = 5_000;

/** How long a wake-up turn may run before it counts as hung and is stopped. */
export const WAKE_UP_TURN_TIMEOUT_MS = 10 * 60_000;

/** How long a stopped wake-up turn has to end before the conversation is taken back from it. */
export const HUNG_TURN_GRACE_MS = 30_000;

/**
 * How many times a wake-up turn is tried: once, and once more with the planner
 * restarted, before the run goes unsupervised. A call either try's provider or
 * network fails is tried again inside it on ADR-0018 E1's backoff first, so an
 * outage is waited out for about seven minutes before this bound is reached.
 */
export const WAKE_UP_ATTEMPTS = 2;

/**
 * The longest a supervisor's closing turn runs once it can: each attempt's
 * time limit and the grace a hung one gets, plus the debounce its batch waits
 * before it goes. A user's planner turn it queues behind is not counted: that
 * lasts as long as the user's does. What a follower that cannot answer the
 * turn waits for the conclusion at most, counted while no user's turn is open
 * (ADR-0029).
 */
export const CLOSING_TURN_BOUND_MS = (WAKE_UP_TURN_TIMEOUT_MS + HUNG_TURN_GRACE_MS) * WAKE_UP_ATTEMPTS + WAKE_DEBOUNCE_MS;

/** How long one event's detail runs in a digest: what happened, never the log behind it. */
const DETAIL_CHARS = 240;

/**
 * The most a digest takes to name a task: a long title goes before the line
 * does (ADR-0057 R5). Short enough that a line cut to `RIDE_ALONG_CHARS` still
 * says what happened, whichever event it is.
 */
const TASK_NAME_CHARS = 60;

/** How many tasks a digest names in a list before it counts them (ADR-0057 R5). */
const NAMED_TASKS = 3;

/** A run event as the host reports it; the supervisor stamps it. A run held names its holds in `taskIds`. */
export type RunEventInput = Omit<RunEvent, 'at'>;

/** What the run started with, as saved on the plan. */
export interface SupervisedRun {
  level: SupervisorLevel;
  /** Why the supervisor stopped for the rest of the run; absent while it watches. */
  unsupervised?: string;
}

/**
 * What the supervisor gathered but has not delivered, saved on the plan so a
 * daemon restart still delivers a batch that was inside its debounce window
 * (ADR-0029). Undelivered batches already wait as `pendingTurns`; this is only
 * the state the policy and the wake-up rate keep before a batch exists.
 */
export interface SupervisorSnapshot {
  /** The events inside the debounce window and the passes since the last wake-up. */
  policy: WakePolicySnapshot;
  /** When each idle wake-up turn since the last pass began, for the wake-up rate guard. */
  wakeUps: number[];
  /** When every wake-up turn since the last pass began, for its ceiling. Absent on saves before it. */
  turns?: number[];
  /** How often the guard tripped since the last pass. Absent when it did not, and on saves before it. */
  trips?: number;
  /** The guard's pause under way, which a restart does not end. */
  pause?: GuardPause;
  /** The user's Stop stands: a reload is not them starting the run again (ADR-0029). */
  stopped?: true;
}

/** What a wake-up turn is opened by, for the guard: a new question, a paused plan below alone, which only its ceiling counts, or anything else. */
type Brings = 'question' | 'wake' | 'paused-below';

/** What a turn brings that takes both along: a question before all, and what only the ceiling counts last. */
function bringsMost(one: Brings | null, other: Brings | null): Brings | null {
  return (['question', 'wake', 'paused-below'] as const).find((brings) => one === brings || other === brings) ?? null;
}

/** A pause the wake-up rate guard began. */
export interface GuardPause {
  until: number;
  /** The ceiling on all turns began it, so one question of each task opens a turn in it, and not every question, and no more of them than the ceiling. */
  ceiling?: true;
  /** What opened a turn in it already: the questions, or past the ceiling the tasks that asked. */
  opened: string[];
}

export interface SupervisorHost {
  /** The current run's saved settings; null when no run has started. */
  run(): SupervisedRun | null;
  /**
   * Hand the planner a wake-up digest as the supervisor's input; it settles as
   * the turn that takes it does. `report` marks one carrying a report the
   * planner asked for, which opens a turn at every level, with whose authority
   * (ADR-0037, R2, R3). `idle` marks what a load gave back: it asks for no
   * turn, and waits with the saved inputs while the session stays as loaded
   * (ADR-0029). `tasks` are the tasks it is wholly about, absent when any of it
   * is about the run. `asks` are those whose waiting question it carries,
   * `shows` the waits whose words it says whole, and `reminds` those it tells
   * of again as still waiting.
   */
  deliver(digest: string, report?: TurnAuthority, idle?: true, tasks?: readonly string[], asks?: readonly string[], shows?: readonly string[], reminds?: readonly string[]): Promise<unknown>;
  /** Start whatever planner turn is now due. */
  pump(): void;
  /** Save what the supervisor gathered: a restart must still deliver a debounced batch (ADR-0029). */
  saveState(): void;
  /** Whether every one of these tasks is one the user stopped: an update about them alone opens no turn (ADR-0029). */
  stoppedByUser(tasks: readonly string[] | undefined): boolean;
  /** What a digest reads of the plan, built once as it goes out: reading it per name is what made a large one quadratic. */
  digestReader(): DigestReader;
  /** What the plan and the planner's prompt cache say now, for the decision the policy makes (ADR-0057 R4). */
  wakeFacts(): WakeHostFacts;
  /** Reads a wake-up turn may make, as the plan sets them. */
  readBudget(): number;
  /** Retries the supervisor may make of one task in a run, as the plan sets them. */
  retryLimit(): number;
  /** This plan is a child's, with no user above it (ADR-0055 D4). */
  subplanner?(): boolean;
  /** End the planner's process but keep its session id, so the retry resumes it (ADR-0009). */
  restartPlanner(): void;
  /** Free the conversation from a turn that did not end when stopped, taking back what it wrote. */
  abandonTurn(): void;
  /** The run carries on as Off: save why, and tell the user. */
  goUnsupervised(reason: string): void;
  /**
   * A turn that took a wake-up ended, however it ended; see {@link Supervisor.awaitsRunEnd}.
   * `tasks` are those the supervisor's own turn was woken for; none for a turn that carried the user's reports.
   * `runEnd`: the supervisor's own turn was on the run's end, or on what its closing turn left standing.
   * `stopped`: the user's Stop ended it.
   */
  wakeUpEnded(tasks?: readonly string[], runEnd?: boolean, stopped?: boolean): void;
  /** Whether an input of the supervisor's that opens a turn still waits on the plan: what a retry would take. */
  inputsWait(): boolean;
  /**
   * An Act supervisor tripped the wake-up rate: it is paused for `pauseMs`,
   * the run's level untouched, and acts again by itself once it is over.
   * `reason` says what it did, `waits` what waits for it meanwhile, and
   * `ceiling` that it was the ceiling on all its turns.
   */
  paused(reason: string, pauseMs: number, waits: readonly RunEvent[], ceiling: boolean): void;
  /** A question came that waits for the end of the pause under way. */
  waitsInPause?(question: RunEvent): void;
  /** A pause the wake-up rate guard began is over by itself: what it held goes out. */
  resumed(): void;
  /** A failed wake-up turn's try at Act is due: what it was woken on may open a turn again. */
  retryDue(): void;
  notice(level: 'info' | 'warn', message: string): void;
}

/** What a digest reads of the plan. */
export interface DigestReader {
  /** How a digest names a task: `#3 "Title"`. */
  describe(taskId: string): string;
  /** The tasks a failed task blocks now, through their dependencies (ADR-0034); for one still at work, those its failure would. */
  blockedBy(taskId: string): string[];
  /** A task's role in the plan's fan-out, in a few words, read from its shape (ADR-0072 R5); undefined for a task with none. */
  role?(taskId: string): string | undefined;
  /** What the plan and its children spent, where that moved enough to say again ({@link SpendNews}). */
  spend?(): string | undefined;
}

export interface SupervisorOptions {
  debounceMs?: number;
  wakeUpRate?: WakeUpRate;
  turnRate?: WakeUpRate;
  turnTimeoutMs?: number;
  hungGraceMs?: number;
  now?: () => number;
}

/** A wake-up turn ran past its time and was stopped. */
export class WakeUpTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`the wake-up turn did not finish within ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'WakeUpTimeoutError';
  }
}

/**
 * The supervisor of a run (ADR-0029, #27): the planner conversation that wrote
 * the plan, woken during the run by the events that need attention. This
 * module decides when it wakes and what it is told, and keeps the run from
 * ever depending on it.
 *
 * Events reach it from the session; {@link WakePolicy} batches them, and each
 * due batch becomes a digest handed to the planner turns as the supervisor's
 * input. A turn on wake-ups alone is a wake-up turn, run through {@link turn}:
 * timed out if it hangs, retried once with the planner restarted if it fails,
 * and after that the run goes unsupervised — it carries on as Off, and what
 * was not delivered, and all that happens from then on, waits for the user's
 * next message or their level set again. A planner usage limit
 * is waited out instead, by the planner's turns, which send the wake-up again
 * at the reset (`PlannerResend`). What the supervisor may do in its turns is the
 * level's, checked at the command seam and the edit path, never here.
 */
export class Supervisor {
  private policy: WakePolicy;
  private tick: ReturnType<typeof setTimeout> | null = null;
  /** Wake-up turns failed in a row this run; the {@link WAKE_UP_ATTEMPTS}th ends supervision. */
  private failures = 0;
  /** The turn that failed last was a report turn rather than the supervisor's own, for how its end is told. */
  private failedReport = false;
  /** The run's end was reported: the scheduler can announce it more than once. */
  private finished = false;
  private runEndPending = false;
  /**
   * What the last run end told, until anything else is gathered or the user starts a run. A skip or retry in the turn on that end
   * continues the run, and a run that starts nothing ends again as it was: the same end is not news (ADR-0029).
   */
  private endTold: string | undefined;
  /** Ends the wake-up turn in flight as discarded; null while none is. */
  private discardTurn: (() => void) | null = null;
  /** When each idle wake-up turn since the last pass began, for the wake-up rate guard. */
  private wakeUps: number[] = [];
  /** When every wake-up turn since the last pass began, for the guard's ceiling. */
  private turns: number[] = [];
  /** What the wake-ups that wait for a turn bring it; null while none the guard counts waits. */
  private brings: Brings | null = null;
  /** The questions a wake-up carried already: told again, one is not new. */
  private readonly asked = new Set<string>();
  /** The wake-up turn under way answered something, or sent somebody a message. */
  private acted = false;
  /** How often the wake-up rate guard tripped since the last pass: each pause is longer than the one before. */
  private trips = 0;
  /** The pause the wake-up rate guard began. */
  private pause: (GuardPause & { timer: ReturnType<typeof setTimeout> }) | null = null;
  /**
   * At Act, the next try of a wake-up turn that failed {@link WAKE_UP_ATTEMPTS}
   * times or more in a row, in memory only: until it is due no turn opens.
   */
  private retryWait: { until: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** What it holds came back with a load, and no run event has joined it: going out, it wakes nobody (ADR-0029). */
  private loaded = false;
  /** The user's Stop stands until they start work again: what it gathers waits for them (ADR-0029). */
  private stopped = false;
  private readonly debounceMs: number;
  private readonly wakeUpRate: WakeUpRate;
  private readonly turnRate: WakeUpRate;
  private readonly turnTimeoutMs: number;
  private readonly hungGraceMs: number;
  private readonly now: () => number;

  constructor(private readonly host: SupervisorHost, options: SupervisorOptions = {}) {
    this.debounceMs = options.debounceMs ?? WAKE_DEBOUNCE_MS;
    this.wakeUpRate = options.wakeUpRate ?? WAKE_UP_RATE;
    this.turnRate = options.turnRate ?? TURN_RATE;
    this.turnTimeoutMs = options.turnTimeoutMs ?? WAKE_UP_TURN_TIMEOUT_MS;
    this.hungGraceMs = options.hungGraceMs ?? HUNG_TURN_GRACE_MS;
    this.now = options.now ?? Date.now;
    this.policy = this.newPolicy();
  }

  private newPolicy(): WakePolicy {
    return createWakePolicy({ debounceMs: this.debounceMs, facts: () => ({ ...this.host.wakeFacts(), acting: this.level === 'act' }) });
  }

  /**
   * The level the supervisor acts at now: the run's, lowered during it perhaps,
   * and Off once it failed, or from the user's Stop until they start work
   * again, so a turn still open when they pressed it restarts nothing.
   */
  get level(): SupervisorLevel {
    return this.stopped ? 'off' : this.runLevel;
  }

  /** The level that decides what is gathered: a Stop holds events back, and loses none of them. */
  private get runLevel(): SupervisorLevel {
    const run = this.host.run();
    return !run || run.unsupervised !== undefined ? 'off' : run.level;
  }

  /** The run has a supervisor at Watch or Act that has not failed in it. */
  get watching(): boolean {
    return this.level !== 'off';
  }

  /** The run's end, or what its closing turn left standing, was gathered for a wake-up whose turn has not ended yet. */
  get awaitsRunEnd(): boolean {
    return this.runEndPending;
  }

  /**
   * A wake-up turn failed once and the restarted planner takes it again: what
   * it was woken to act on is still the supervisor's (see {@link failed}).
   * Read from the inputs, not the count: a Stop drops them, a turn that
   * committed a change took them, and either way no retry will open.
   */
  get retryOwed(): boolean {
    return this.failures > 0 && this.level !== 'off' && this.host.inputsWait();
  }

  /** A turn opened without the user is in flight: it may still change the plan, or open the run again. */
  get turning(): boolean {
    return this.discardTurn !== null;
  }

  /**
   * The planner's turns settled. A failure whose inputs no longer wait is
   * behind it: no retry will take them, so the next failure is a first one
   * again, as after a turn that landed.
   */
  settled(): void {
    if (this.failures > 0 && !this.turning && !this.host.inputsWait()) {
      this.failures = 0;
      this.endRetryWait();
    }
  }

  /** Whether wake-ups alone may open a turn now: the supervisor watches. A usage limit holds every turn, and is the planner turns' to wait out. */
  mayWake(): boolean {
    return this.watching && !this.retryWait;
  }

  /** When the pause the wake-up rate guard began ends; undefined while none is under way. */
  get pausedUntil(): number | undefined {
    return this.pause?.until;
  }

  /** Something is gathered that a wake-up will deliver by itself, with a turn behind it: an alert that points to no trouble waits for another reason. */
  get wakeOwed(): boolean {
    return this.watching && this.policy.snapshot().attention.some((e) => !isCalmAlert(e));
  }

  /** The task's question is gathered and not yet delivered: a wake-up will carry it. */
  questionGathered(taskId: string): boolean {
    return this.watching && this.policy.snapshot().attention.some((e) => e.kind === 'waiting_input' && e.taskId === taskId);
  }

  /** Something that happened to the task, more than word that it gets on, is gathered and not yet delivered, so no turn under way was told of it. */
  gathered(taskId: string): boolean {
    return this.policy.snapshot().attention.some((e) => !isCalmAlert(e) && (e.taskId === taskId || e.taskIds?.includes(taskId)));
  }

  /**
   * What is gathered tells of the task again as one still waiting. Other news
   * of it does not: a turn woken for that is not told of a question it left.
   */
  remindsOf(taskId: string): boolean {
    return remindedIn(this.policy.snapshot().attention).includes(taskId);
  }

  /**
   * Whether a report the planner asked for may open a turn now: at every
   * level (ADR-0037, R2), until the turns opened without the user have failed
   * for the run, when another would only fail too, or the user stopped it
   * (ADR-0029). It then waits for the user's next message, as the supervisor's
   * undelivered wake-ups do.
   */
  mayReport(): boolean {
    if (this.stopped || this.retryWait || this.host.run()?.unsupervised !== undefined) return false;
    return this.failures < WAKE_UP_ATTEMPTS || this.retriesAtAct;
  }

  /** When a failed wake-up turn is next tried at Act; undefined while no try waits. */
  get retryAt(): number | undefined {
    return this.retryWait?.until;
  }

  /**
   * What a wake-up turn is held to. One on the supervisor's inputs is held to
   * the run's level: the brief is the level's as the turn opens, and what the
   * turn may change and run is read as it does it, so a level lowered meanwhile
   * applies at once. The brief is advice, since the seam enforces the level.
   * One on a report for a task the user's turn started acts as that turn did
   * (ADR-0037, R3), until the user's Stop: nobody asked it to go on past that.
   */
  wakeUpTurn(authority: TurnAuthority = 'supervisor'): WakeUpTurn {
    const readBudget = this.host.readBudget();
    if (authority === 'user') {
      return {
        readBudget,
        refused: (change) => (this.stopped ? changeRefusal('off', change) : undefined),
        brief: reportBrief(readBudget),
        actor: () => (this.stopped ? { kind: 'supervisor', level: 'off' } : { kind: 'planner-turn' }),
      };
    }
    return {
      readBudget,
      refused: (change) => changeRefusal(this.level, change),
      brief: this.wakeBrief(readBudget),
      // A supervisor starts a task only at Act, so a report of one acts at the run's level now: never above the one it started at, and lowered with the run.
      actor: () => ({ kind: 'supervisor', level: this.level }),
    };
  }

  private wakeBrief(readBudget: number): WakeBrief {
    if (this.level === 'watch') return watchBrief(readBudget);
    if (this.level !== 'act') return offBrief(readBudget);
    return this.host.subplanner?.() ? subplannerBrief(readBudget, this.host.retryLimit()) : actBrief(readBudget, this.host.retryLimit());
  }

  /**
   * A run event; true when it was gathered. Ignored at an Off the user chose,
   * but for a report the planner asked for, gathered at every level (ADR-0037,
   * R2). Past the user's Stop, or once the supervisor failed for the run, it
   * goes straight to the inputs waiting, as what was gathered before did, so
   * nothing that happened is lost (ADR-0029).
   */
  observe(event: RunEventInput): boolean {
    const failed = this.failedForRun;
    if (this.runLevel === 'off' && event.kind !== 'task_report' && !failed) return false;
    if (event.kind === 'run_finished') {
      if (this.finished) return false;
      this.finished = true;
      if (event.detail !== undefined && event.detail === this.endTold) return false;
      this.runEndPending = true;
    } else {
      this.endTold = undefined;
    }
    // The closing turn's backstop holds the run's end as the closing turn did (ADR-0057 R4).
    if (event.closing) this.runEndPending = true;
    if (event.kind === 'task_passed' || event.report?.passed) this.forgetTurns();
    if (event.kind !== 'task_passed') this.loaded = false;
    const stamped = { ...event, at: this.now() };
    this.policy.push(stamped);
    if (this.pause && this.isNew(stamped) && !this.opensInPause(stamped)) this.host.waitsInPause?.(stamped);
    if (this.stopped || failed) this.standDown();
    else this.arm();
    this.host.saveState();
    return true;
  }

  /**
   * The task's silence is over, so what is still held of it goes (ADR-0057 R4).
   * True when the planner never heard of it: a silence with nothing at work
   * that was still held, or any at an Off the user chose, which gathers none.
   */
  quietOver(taskId: string): boolean {
    const dropped = this.policy.quietOver(taskId);
    if (dropped.length > 0) this.host.saveState();
    return dropped.some((e) => !isCalmAlert(e)) || (this.runLevel === 'off' && !this.failedForRun);
  }

  /** The supervisor failed for the run at a level the user set above Off: it stopped, and was not turned off. */
  private get failedForRun(): boolean {
    const run = this.host.run();
    return run !== null && run.unsupervised !== undefined && run.level !== 'off';
  }

  /** What it gathered but has not delivered, for the plan (ADR-0029). */
  snapshot(): SupervisorSnapshot {
    const { pause } = this;
    return {
      policy: this.policy.snapshot(),
      wakeUps: [...this.wakeUps],
      turns: [...this.turns],
      ...(this.trips > 0 ? { trips: this.trips } : {}),
      ...(pause ? { pause: { until: pause.until, ...(pause.ceiling ? { ceiling: true as const } : {}), opened: [...pause.opened] } } : {}),
      ...(this.stopped ? { stopped: true } : {}),
    };
  }

  /**
   * Take a save's gathered state back. All of it goes out once due, so a held
   * failure or a run's end is not stranded in the policy, but the session being
   * opened wakes nobody (ADR-0029): the supervisor's own events join the saved
   * inputs for the next one, unless a run event has joined them by then. A
   * report the planner asked for is owed at every level, and opens its turn
   * (ADR-0037, R2). A pause the guard began goes on to its end: a restart is no
   * sign that a supervisor stopped spinning.
   */
  restore(snapshot: SupervisorSnapshot | undefined): void {
    this.disarm();
    this.endPause();
    this.policy.restore(snapshot?.policy);
    this.wakeUps = [...(snapshot?.wakeUps ?? [])];
    this.turns = [...(snapshot?.turns ?? [])];
    this.trips = snapshot?.trips ?? 0;
    this.brings = null;
    this.asked.clear();
    if (snapshot?.pause && snapshot.pause.until > this.now()) this.beginPause(snapshot.pause);
    this.stopped = snapshot?.stopped === true;
    this.loaded = (snapshot?.policy.attention.length ?? 0) > 0;
    if (!this.loaded) return;
    // Not yet: what is due is read from the plan, and this load has not put its tasks in the store.
    this.tick = setTimeout(() => {
      this.tick = null;
      this.arm();
    }, 0);
  }

  /**
   * A run started. One the user started gives its supervisor a clean record;
   * one that `continues` the last — the supervisor's own restart, a reset
   * resuming — keeps it.
   */
  runStarted(continues = false): void {
    this.finished = false;
    this.loaded = false;
    if (continues) return;
    this.endTold = undefined;
    this.failures = 0;
    this.endRetryWait();
    this.forgetTurns();
    this.endPause();
    // A new run gathers its own events: what the previous one left undelivered
    // was already handed to the user's next turn, and must not wake this one.
    // A report is the planner's answer, whichever run it ended in.
    const reports = this.policy.snapshot().attention.filter((e) => e.kind === 'task_report');
    this.disarm();
    this.policy = this.newPolicy();
    for (const report of reports) this.policy.push(report);
    this.arm();
  }

  /**
   * The user set the run's level (ADR-0030). Their fresh consent starts the
   * wake-up rate window and the failure count again, and ends a pause the
   * guard began: the level they set holds from now. The loop guards' own
   * memory is not the supervisor's, and stays.
   */
  setByUser(): void {
    this.failures = 0;
    this.endRetryWait();
    this.forgetTurns();
    if (!this.pause) return;
    this.endPause();
    this.arm();
  }

  /**
   * The user's Stop (ADR-0029): nothing it gathered or gathers opens a turn
   * until they start work again. It all joins the inputs waiting, as a stand
   * down's does, for the user's next message or the first turn after their
   * start; the tasks it was about say the same in the plan and the inbox.
   */
  userStopped(): void {
    this.stopped = true;
    this.endPause();
    this.endRetryWait();
    this.standDown();
  }

  /** The user started work again: what their Stop held goes with the next turn, which this does not open. */
  userStarted(): void {
    this.stopped = false;
  }

  /** The plan these events were about is gone: nothing gathered or waited on carries over. */
  reset(): void {
    this.disarm();
    this.discardTurn?.();
    this.failures = 0;
    this.endRetryWait();
    this.stopped = false;
    this.finished = false;
    this.endTold = undefined;
    this.runEndPending = false;
    this.forgetTurns();
    this.brings = null;
    this.asked.clear();
    this.endPause();
    this.loaded = false;
    this.policy = this.newPolicy();
  }

  /**
   * Run one wake-up turn. A turn that runs past its time is stopped, and one
   * that does not end when stopped has the conversation taken from it, so the
   * run is never left waiting on a hung planner. A failure is counted before
   * the caller hears of it, so the retry the caller's next pump makes is
   * already the supervisor's decision. `authority` is whose the turn is, as
   * {@link wakeUpTurn} reads it.
   */
  async turn<T>(run: (signal: AbortSignal, turn: WakeUpTurn) => Promise<T>, signal?: AbortSignal, authority: TurnAuthority = 'supervisor'): Promise<T> {
    // One on a report owed to the user's turn is not the supervisor's own, and takes none of its inputs.
    const brings = authority === 'supervisor' ? this.brings : null;
    if (authority === 'supervisor') this.brings = null;
    const began = this.now();
    this.acted = false;
    const controller = new AbortController();
    const relay = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', relay, { once: true });
    let timedOut = false;
    let discarded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    // A run that throws before its first await fails the turn like any other failure, rather than escaping the count.
    const answered = (async () => run(controller.signal, this.wakeUpTurn(authority)))();
    // Raced below; once the race is lost, the turn's own failure is nobody's to hear.
    answered.catch(() => {});
    const hung = new Promise<never>((_, reject) => {
      // Its grace would abandon whatever turn holds the conversation by then:
      // once the plan scope ends, the turn ends with it, untimed.
      this.discardTurn = () => {
        discarded = true;
        reject(new PlannerTurnDiscardedError());
      };
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        grace = setTimeout(() => {
          this.host.abandonTurn();
          reject(new WakeUpTimeoutError(this.turnTimeoutMs));
        }, this.hungGraceMs);
      }, this.turnTimeoutMs);
    });
    try {
      const landed = await Promise.race([answered, hung]);
      this.failures = 0;
      this.countTurn(began, brings);
      return landed;
    } catch (err) {
      const failure = timedOut && !discarded ? new WakeUpTimeoutError(this.turnTimeoutMs) : err;
      // Its inputs wait for the turn that is tried again, which is the one to count.
      if (brings !== null && !(failure instanceof PlannerTurnStoppedError || failure instanceof PlannerTurnDiscardedError)) this.brings = bringsMost(brings, this.brings);
      this.failed(failure, authority);
      throw failure;
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      this.discardTurn = null;
      signal?.removeEventListener('abort', relay);
    }
  }

  private failed(err: unknown, authority: TurnAuthority): void {
    // The user's stop, or a plan change: the supervisor did not fail.
    if (err instanceof PlannerTurnStoppedError || err instanceof PlannerTurnDiscardedError) return;
    // Not the supervisor's failure: the turn's wake-ups wait with its other
    // inputs, and go again at the reset. With no reset to wait for, the run
    // carries on without its supervisor.
    if (err instanceof PlannerUsageLimitError) {
      if (err.resendAt === null) this.giveUp(`the planner hit its usage limit and ${err.held ?? 'did not say when it resets'}`);
      return;
    }
    // Nor is a planner paused on its context: its wake-ups wait with the
    // pause for the user's Retry compaction, and a restart would drop the
    // input the retry sends.
    if (err instanceof PlannerContextPausedError) return;
    const reason = err instanceof Error ? err.message : String(err);
    // A backend that throws its limit rather than saying it gives no reset to read.
    // A turn that said its failure was classified as it settled, by the runner's
    // own field where it has one, and its words are not read again here.
    if (!(err instanceof WakeUpTimeoutError) && !(err instanceof PlannerTurnFailedError) && classifyRunnerStop(reason) === 'usage-limit') {
      if (this.retriesAtAct) {
        this.failures = Math.max(this.failures + 1, WAKE_UP_ATTEMPTS);
        this.tryLater('the planner hit its usage limit and did not say when it resets');
        return;
      }
      this.giveUp('the planner hit its usage limit and did not say when it resets');
      return;
    }
    this.failures++;
    // A turn on reports owed to the user's turn is the planner's, not the
    // supervisor's (ADR-0037, R3); at Off only reports open one at all.
    const report = authority === 'user' || this.level === 'off';
    this.failedReport = report;
    const turnName = report ? 'the planner\'s report turn' : 'its wake-up turn';
    try {
      this.host.restartPlanner();
    } catch (restart) {
      // A retry on a planner that could not be restarted would fail as this turn did.
      this.giveUp(`${turnName} failed (${brief(reason)}), and the planner could not be restarted (${brief(restart instanceof Error ? restart.message : String(restart))})`);
      return;
    }
    if (this.failures < WAKE_UP_ATTEMPTS) {
      this.host.notice('warn', `${report ? 'The planner\'s report turn' : 'The supervisor\'s wake-up turn'} failed (${brief(reason)}). Retrying once with the planner restarted.`);
      return;
    }
    // At Act nobody is there to turn it back on: it keeps trying, as a task's failed turn does (ADR-0029).
    if (this.retriesAtAct) {
      this.tryLater(`${turnName} failed again (${brief(reason)})`);
      return;
    }
    this.giveUp(`${turnName} failed twice (${brief(reason)})`);
  }

  /**
   * At the root's Act a supervisor whose turns keep failing is not given up
   * on. A subplanner's is: its child then ends failed, which its parent's
   * supervisor answers (ADR-0056 M8).
   */
  private get retriesAtAct(): boolean {
    return this.level === 'act' && this.host.subplanner?.() !== true;
  }

  /**
   * At Act, a turn that keeps failing is tried again after {@link retryDelayMs}
   * — a minute, doubling, at most half an hour — for as long as the run is at
   * Act: a provider back up, or a limit reset, is nothing Ordewell hears of.
   */
  private tryLater(reason: string): void {
    this.endRetryWait();
    const delay = retryDelayMs(this.failures - WAKE_UP_ATTEMPTS);
    const until = this.now() + delay;
    this.retryWait = {
      until,
      timer: setTimeout(() => {
        this.retryWait = null;
        this.host.retryDue();
      }, delay),
    };
    this.host.notice('warn', `The supervisor at Act: ${reason}. It tries again in ${Math.round(delay / 60_000)} minute${delay === 60_000 ? '' : 's'}, and keeps trying while the run is at Act; what happens meanwhile waits for it.`);
  }

  private endRetryWait(): void {
    if (this.retryWait) clearTimeout(this.retryWait.timer);
    this.retryWait = null;
  }

  /**
   * A user's turn took the supervisor's inputs with it and landed: the planner
   * answered them, a failed wake-up's retry included, so none is owed.
   */
  carried(): void {
    this.failures = 0;
    // A turn a message opened is none the guard counts.
    this.brings = null;
    this.endRetryWait();
  }

  /** The planner answered something, or sent somebody a message: the wake-up turn that did is not idle. */
  answered(): void {
    this.acted = true;
  }

  /** A wake-up turn is over: what the guard counts of it. */
  private countTurn(began: number, brings: Brings | null): void {
    if (brings === null || this.level !== 'act') return;
    this.turns.push(began);
    if (brings === 'wake' && !this.acted) this.wakeUps.push(began);
    this.host.saveState();
  }

  /** What the guard counted is over: a task passed, or the user started or set the run afresh. */
  private forgetTurns(): void {
    this.wakeUps = [];
    this.turns = [];
    this.trips = 0;
  }

  /**
   * The planner gate refused the turn that would retry a failed wake-up: a
   * planner that cannot plan, a spend cap met. Nothing calls {@link turn} again
   * until a person acts, so the retry has failed, and the run goes on
   * unsupervised rather than owing its end to a turn that cannot open. With no
   * retry owed, the refused inputs wait as they always have.
   */
  refused(err: unknown): void {
    if (!this.retryOwed) return;
    const reason = brief(err instanceof Error ? err.message : String(err));
    this.giveUp(`${this.failedReport ? 'the planner\'s report turn' : 'its wake-up turn'} failed, and its retry was refused (${reason})`);
  }

  /** The run goes on without a supervisor, and nothing that happened is lost (see {@link standDown}). */
  private giveUp(reason: string): void {
    this.host.goUnsupervised(reason);
    this.standDown();
  }

  /**
   * The supervisor no longer wakes this run — it failed, or the user turned
   * it off. What the policy still holds joins the batches already waiting,
   * for the user's next message.
   */
  standDown(): void {
    this.disarm();
    this.runEndPending = false;
    const held = this.policy.poll(Number.POSITIVE_INFINITY);
    if (held) this.deliver(held);
  }

  /** Deliver what is gathered once due; in a pause, once it is over or a question may open a turn in it. What a load gave back opens none. */
  private arm(): void {
    if (this.pause && !this.loaded && !this.policy.snapshot().attention.some((e) => this.opensInPause(e))) return;
    const due = this.policy.nextLookAt(this.now());
    if (due === null) return;
    this.disarm();
    this.tick = setTimeout(() => {
      this.tick = null;
      const batch = this.policy.poll(this.now());
      if (!batch) {
        this.arm();
        return;
      }
      // A report owed to the user's turn is not the supervisor waking itself, nor is an update that opens no turn, nor one on waits that end by themselves.
      const { own } = turnsOf(batch);
      if (this.counts(own) && this.tripped(own)) {
        // What tipped it waits out the pause with what comes in it, but for a question that may still open a turn.
        this.policy.restore(batch);
        this.host.saveState();
        this.arm();
        return;
      }
      this.deliver(batch);
    }, Math.max(0, due - this.now()));
  }

  /**
   * Whether the guard counts the turn these open: a load's, one about tasks the
   * user stopped and one on waits that end by themselves are no sign of
   * spinning. A paused plan below is such a wait, yet its ceiling counts it: two
   * planners would else have each other act for ever, one by its pauses and the
   * other by its messages.
   */
  private counts(own: readonly RunEvent[]): boolean {
    return own.length > 0 && !this.idle(own) && !this.host.stoppedByUser(tasksOf(own)) && !own.every((e) => isSelfResolvingWait(e) && e.kind !== 'plan_paused');
  }

  private bringsOf(own: readonly RunEvent[]): Brings {
    if (own.some((e) => this.isNew(e))) return 'question';
    return own.every(isSelfResolvingWait) ? 'paused-below' : 'wake';
  }

  /** A question no wake-up has carried yet. */
  private isNew(event: RunEvent): boolean {
    return event.asked !== undefined && event.kind === 'waiting_input' && !this.asked.has(event.asked);
  }

  /**
   * Whether this opens a turn in the pause under way: a new question does, or
   * whoever asked would wait on a planner that has not read it. Past the
   * ceiling it is the questions that never end, so each task has one, and all
   * of them, added tasks included, no more than the ceiling.
   */
  private opensInPause(event: RunEvent): boolean {
    const { pause } = this;
    if (!pause || !this.isNew(event) || pause.opened.includes(openedBy(event, pause))) return false;
    return !pause.ceiling || pause.opened.length < this.turnRate.max;
  }

  /**
   * The wake-up rate guard (ADR-0029): an Act supervisor whose turns are idle
   * more often than the rate allows, with no task passing in between, is
   * spinning, and so is one past the ceiling on all its turns. It is paused
   * before the wake-up that tipped it is delivered, its level kept, and acts
   * again by itself once the pause is over: a run lowered for good would go
   * unmanaged for hours. True when it tripped.
   */
  private tripped(own: readonly RunEvent[]): boolean {
    if (this.level !== 'act' || this.pause?.ceiling) return false;
    const now = this.now();
    const idle = [...this.wakeUps, now];
    const all = [...this.turns, now];
    const ceiling = wakeUpRateTripped(all, now, this.turnRate);
    if (!ceiling && (this.pause || this.bringsOf(own) !== 'wake' || !wakeUpRateTripped(idle, now, this.wakeUpRate))) return false;
    const { windowMs } = ceiling ? this.turnRate : this.wakeUpRate;
    const counted = (ceiling ? all : idle).filter((at) => now - at < windowMs);
    const minutes = Math.max(1, Math.round((now - counted[0]) / 60_000));
    this.wakeUps = [];
    this.turns = [];
    this.trips += 1;
    const pauseMs = runawayPauseMs(this.trips);
    this.endPause();
    this.beginPause({ until: now + pauseMs, ...(ceiling ? { ceiling } : {}), opened: [] });
    const span = `${counted.length} times in ${minutes < 120 ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${Math.round(minutes / 60)} hours`}`;
    this.host.paused(`woke ${span} with ${ceiling ? '' : 'nothing new to answer and '}no task passing in between`, pauseMs, own.filter((e) => !this.opensInPause(e)), ceiling);
    return true;
  }

  private beginPause(pause: GuardPause): void {
    this.pause = { ...pause, opened: [...pause.opened], timer: setTimeout(() => this.resume(), pause.until - this.now()) };
  }

  /** The pause is over by itself: what it held goes out at the run's level. */
  private resume(): void {
    this.pause = null;
    if (this.level === 'act') this.host.resumed();
    this.arm();
  }

  private endPause(): void {
    if (this.pause) clearTimeout(this.pause.timer);
    this.pause = null;
  }

  /** The supervisor's own events are what a load gave back, with no report to ask for a turn. */
  private idle(own: readonly RunEvent[]): boolean {
    return this.loaded && !own.some((e) => e.kind === 'task_report');
  }

  private disarm(): void {
    if (this.tick) clearTimeout(this.tick);
    this.tick = null;
  }

  /**
   * A batch goes to the planner as the turns that act on it: the supervisor's
   * own, and one for the reports owed to tasks the user's turn started, which
   * acts as that turn did (ADR-0037, R3), as {@link turnsOf} splits them.
   * Whichever turn carries the run's end releases the deferred handoff once it
   * is over.
   */
  private deliver(batch: WakeBatch): void {
    const { own, theirs } = turnsOf(batch);
    const questions = own.filter((e) => this.isNew(e));
    if (this.counts(own)) this.brings = bringsMost(this.bringsOf(own), this.brings);
    for (const question of questions) {
      this.asked.add(question.asked!);
      this.pause?.opened.push(openedBy(question, this.pause));
    }
    const { describe, blockedBy, role, spend } = this.host.digestReader();
    const shows: string[] = [];
    const digest = (part: WakeBatch) => wakeUpDigest(part, describe, blockedBy, role, (asked) => shows.push(asked), spend?.());
    // A failure is the wake-up turn's to handle, in {@link turn}; the batch stays pending meanwhile.
    this.endTold = [...own, ...theirs].find((e) => e.kind === 'run_finished')?.detail ?? this.endTold;
    if (own.length > 0) {
      const runEnd = own.some((e) => e.kind === 'run_finished' || e.closing === true);
      const asked = own.some((e) => e.kind === 'task_report') ? 'supervisor' : undefined;
      const text = digest({ attention: own, sinceLast: batch.sinceLast });
      const tasks = tasksOf(own);
      const reminds = remindedIn(own);
      const asks = own.flatMap((e) => (e.kind === 'waiting_input' && e.taskId !== undefined ? [e.taskId] : []));
      if (this.idle(own)) void this.host.deliver(text, undefined, true, tasks).catch(() => {});
      else void this.host.deliver(text, asked, undefined, tasks, ...(reminds.length > 0 ? [asks.length + shows.length > 0 ? asks : undefined, shows, reminds] : shows.length > 0 ? [asks, shows] : asks.length > 0 ? [asks] : [])).then(() => false, (err: unknown) => err instanceof PlannerTurnStoppedError).then((stopped) => {
        if (runEnd) this.runEndPending = false;
        this.host.wakeUpEnded(tasks, runEnd, stopped);
      });
    }
    if (theirs.length > 0) {
      const runEnd = theirs.some((e) => e.kind === 'run_finished');
      const sent = this.host.deliver(digest({ attention: theirs, sinceLast: own.length > 0 ? [] : batch.sinceLast }), 'user', undefined, tasksOf(theirs)).catch(() => {});
      if (runEnd) void sent.then(() => {
        this.runEndPending = false;
        this.host.wakeUpEnded();
      });
    }
  }
}

/** The tasks these events tell of again, as ones left waiting or failed. */
function remindedIn(events: readonly RunEvent[]): string[] {
  return events.flatMap((e) => (e.kind === 'failure_standing' || e.kind === 'run_held' ? e.taskIds ?? (e.taskId === undefined ? [] : [e.taskId]) : []));
}

/**
 * The turns a batch opens (ADR-0037 R3): the supervisor's own, and one for
 * the reports owed to the user's turn, which never shares a turn with what the
 * supervisor is woken to act on. The run's end alone is not that: it is what
 * the last report's task caused, so it rides in the report's turn, in the
 * order it came, rather than opening a second turn before it.
 */
function turnsOf(batch: WakeBatch): { own: RunEvent[]; theirs: RunEvent[] } {
  const theirs = batch.attention.filter((e) => e.report?.authority === 'user');
  const own = batch.attention.filter((e) => e.report?.authority !== 'user');
  if (theirs.length === 0 || !own.every((e) => e.kind === 'run_finished')) return { own, theirs };
  return { own: [], theirs: batch.attention };
}

/** What of a question a pause remembers as it opens a turn in it: see {@link GuardPause.opened}. */
function openedBy({ asked = '', taskId = '' }: RunEvent, { ceiling }: GuardPause): string {
  return ceiling ? taskId : asked;
}

/** The tasks these events are wholly about; undefined when any of them is about the run. */
function tasksOf(events: readonly RunEvent[]): string[] | undefined {
  const tasks = events.map((e) => e.taskIds ?? (e.taskId === undefined ? [] : [e.taskId]));
  return tasks.some((ids) => ids.length === 0) ? undefined : [...new Set(tasks.flat())];
}

const EDITS_REFUSED =
  'Plan edits are refused in a wake-up turn: you are the supervisor at Watch, and nothing was changed. ' +
  'Do not call submit_plan or edit_plan, or emit plan or taskOps JSON, this turn. Reply in prose instead: ' +
  'say what you would change and why, and ask the user. Their reply is an ordinary message, and you make the change then.';

const EDITS_TURNED_OFF =
  'Plan edits are refused: the supervisor was turned off for this run, and nothing was changed. ' +
  'Reply in prose: say what you would change and why, and leave it to the user.';

const WHOLE_PLAN_REFUSED =
  'A whole new plan is refused in a wake-up turn: as the supervisor you change the plan task by task, with edit_plan, ' +
  'so the user can follow each change. Nothing was changed. Make the edits you need, or ask the user if the plan needs starting over.';

/** Why a wake-up turn at `level` may not make `change`; undefined when it may. */
function changeRefusal(level: SupervisorLevel, change: PlanChange): string | undefined {
  switch (level) {
    case 'act': return change === 'plan' ? WHOLE_PLAN_REFUSED : undefined;
    case 'watch': return EDITS_REFUSED;
    case 'off': return EDITS_TURNED_OFF;
  }
}

/**
 * What a wake-up turn is told after its run update, never saved: who it is,
 * and what its level lets it do. Sent whole once per context, and then a line
 * on a change (ADR-0057 R5, `PlannerBriefing`).
 */
function watchBrief(readBudget: number): WakeBrief {
  return {
    key: 'watch',
    whole: [
      'You are this plan\'s supervisor, woken by the run update above; the user did not write to you.',
      'Tell the user, in a few lines, what needs their attention and what you suggest, so they can answer.',
      readsLine(readBudget),
      'At Watch you only suggest. Running, stopping, retrying, skipping or messaging tasks, answering approvals or checkpoints and editing the plan are refused in this turn: the user\'s reply is how a suggestion is applied.',
    ].join('\n'),
    line: `You are the supervisor at Watch now: you suggest and the user decides, as you were told, with up to ${readBudget} reads a turn.`,
  };
}

/**
 * Measured across runs: a cheaper model that gave up within minutes was retried
 * unchanged, up to five times in a chain, failing the same way each time.
 */
export const RETRY_ESCALATION = 'When a task fails within minutes, or hands off incomplete, on a cheaper model, retry it on a stronger model or split it, rather than retrying it unchanged.';

function actBrief(readBudget: number, retryLimit: number): WakeBrief {
  return {
    key: 'act',
    whole: [
      'You are this plan\'s supervisor, woken by the run update above; the user did not write to you.',
      'At Act you may act on it yourself: run, stop and retry tasks, message their runners, allow or deny their requests, approve or reject checkpoints, change tasks with edit_plan, and merge_all. Nobody is asked first. A task you add is approved to run, an ops task included. Outside Full, merge_all is the user\'s while the run\'s integration branch holds runner configuration no brief of this run names: it is refused, saying which, and you tell the user.',
      'When a task that failed, is blocked or waits for input should not hold up the rest, skip_task it with your reason: none of its work lands, and its dependents go ahead once the work it waited on is done, told why. You never mark work complete; only the user vouches for it.',
      'A task waiting at a checkpoint is answered with answer_checkpoint: approve and it goes on, or reject with a reason, which the runner reads and acts on. A checkpoint that asks for the user\'s judgement on an irreversible or outward effect (a deletion, a push, a payment, a message to someone) is theirs: never approve it. Reject it, telling the runner not to take that step and to go on without it or end the task blocked, and say in your reply what it asked, for the user. A checkpoint nobody answers in ten minutes is rejected so. When you reject, give the reason the runner should act on.',
      'A runner\'s request waiting on you is answered with answer_approval. Allow it only when it fits the user\'s request and the task\'s brief: Ordewell lets an allow through only when its request classifier allows that request too (removing, writing or staging files inside the task\'s own worktree), and otherwise refuses it and says why. Deny anything else with a note saying what to do instead; privileged and system-level work (docker, sysctl, mounts) belongs in a script task, which you can add. An escalate denies, since nobody is there to hand it to, and a request nobody answers in ten minutes is denied.',
      readsLine(readBudget),
      'To run a failed or stopped task again with a change, call retry_task from "fresh" with a message: your note for the new attempt, saying what to do differently, which its runner reads with its brief. To change the task itself, call edit_plan and then retry_task in the same reply: the edit is in the plan as edit_plan answers, so the retry runs it as edited, and an edit alone starts nothing.',
      'When a failed task\'s report shows part of its brief working and committed, with evidence that the rest cannot be done from what the workspace holds, do not retry the same goal: edit_plan it so its done criterion is what works, then retry it. A rest the report shows cannot be done gets no task: record it as a known gap in the brief of the task that checks the whole and in your message to the user. A follow-up task is only for a rest that can be done, and gets only that scope. Once the run\'s last task has ended, add no task for a rest shown undoable unless new evidence makes it reachable. Never give a retry a done criterion its own limits cannot meet, nor call the rest solvable without evidence from the report. The verdict is still its runner\'s task_complete, and nothing lands without a pass.',
      'A task you stop stays on hold, and every task that depends on it waits, until it is retried or skipped: a stop alone moves nothing on. To change a stopped task\'s prompt and run it again, call edit_plan and then retry it in the same reply.',
      'A task paused on a usage limit can be resumed early with from "session" once the user says the limit has been reset.',
      `Loop guards hold you: you may retry one task up to ${retryLimit} times until it passes, an edit that re-arms it included, and a skip of a task you retried counts as one more; resuming a task a usage limit paused is no retry; a retry after a failure must change its prompt or model, or carry a new note; you may not re-add a task you removed or undo an edit of your own. A refused call says why and what would be accepted. When a guard stops you, escalate to the user rather than trying again.`,
      RETRY_ESCALATION,
      'Then tell the user, in a few lines, what happened, what you did and why, and what needs them.',
    ].join('\n'),
    line: `You are the supervisor at Act now: you act and then tell the user, as you were told, with up to ${readBudget} reads a turn and ${retryLimit} retries of a task.`,
  };
}

/**
 * A subplanner's: nobody stands above it but a plan, which it answers with its
 * report (ADR-0055 D4), and each line here rides in every call that follows.
 */
function subplannerBrief(readBudget: number, retryLimit: number): WakeBrief {
  return {
    key: 'act',
    whole: [
      'You were woken by the run update above. If the run ended with its work done, call task_complete now.',
      'Otherwise act on it yourself: run, stop, retry or skip tasks, message their runners, answer their checkpoints, and change tasks with edit_plan, then retry_task in the same reply.',
      readsLine(readBudget),
      `Loop guards hold you: you may retry one task up to ${retryLimit} times until it passes, an edit that re-arms it included, and a retry after a failure must change its prompt or model, or carry a new note. When a guard stops you, finish without that task, skipping it with your reason, or ask the plan above with checkpoint; if the rest cannot be done without it, end with task_complete and status "blocked".`,
      RETRY_ESCALATION,
    ].join('\n'),
    line: `You have up to ${readBudget} reads a turn and ${retryLimit} retries of a task.`,
  };
}

/**
 * A wake-up turn's brief once the supervisor is off for the run: what wakes it
 * then is only a report it asked for as the supervisor (ADR-0037, R2).
 */
function offBrief(readBudget: number): WakeBrief {
  return {
    key: 'off',
    whole: [
      'You are this plan\'s supervisor, woken by the run update above: the result of a task you started, which you asked for. The user did not write to you.',
      'The supervisor is off for this run, so you cannot act in this turn: running, stopping or retrying tasks and editing the plan are refused.',
      readsLine(readBudget),
      'Tell the user, in a few lines, how it went and what you suggest; their reply is how a suggestion is applied.',
    ].join('\n'),
    line: `The supervisor is off for this run now: you cannot act on the run update, as you were told; tell the user how it went, with up to ${readBudget} reads a turn.`,
  };
}

/**
 * A report turn's brief for a task the user's turn started (ADR-0037, R3): it
 * acts as that turn did, at whatever level the supervisor is.
 */
function reportBrief(readBudget: number): WakeBrief {
  return {
    key: 'report',
    whole: [
      'The run update above is the result of a task you started in the user\'s turn, which had not ended when that turn did. The user did not write to you.',
      'You act as in that turn: carry on with what the user asked, if it needs more, as you would have had the result come in it.',
      readsLine(readBudget),
      'Then tell the user, in a few lines, how it went and what, if anything, you did about it.',
    ].join('\n'),
    line: `This run update is the result of a task you started in the user's turn: you act as in that turn, as you were told, with up to ${readBudget} reads a turn.`,
  };
}

function readsLine(readBudget: number): string {
  return `Read more with task_output, task_diff or task_query if you need to: up to ${readBudget} reads this turn. The update names what happened; it does not hold the logs.`;
}

/** One line of a digest, and how much it matters when not all of them fit. */
interface DigestItem {
  kind: RunEventKind;
  line: string;
  rank: 0 | 1 | 2;
  taskId?: string;
  /** The wait whose words the line says whole. */
  asked?: string;
}

/** How the overflow line counts each kind of event: read after a number, one or many. */
const OVERFLOW_WORDS: Record<RunEventKind, string> = {
  task_passed: 'passed',
  task_failed: 'failed',
  waiting_input: 'waiting for input',
  waiting_approval: 'waiting for approval',
  approval_denied: 'denied a request',
  task_idle: 'gone quiet',
  running_long: 'running long',
  landing_conflict: 'in conflict',
  landing_failed: 'with a landing git refused',
  usage_limit: 'at a usage limit',
  turn_retry: 'retrying a failed turn',
  auto_merge_stopped: 'with a merge stopped',
  auto_merge_held: 'with a merge waiting',
  plan_paused: 'with a paused planner',
  spending_ahead: 'spending ahead of their work',
  run_finished: 'ended',
  run_held: 'holding the run',
  failure_standing: 'still holding work back',
  landed_blocker: 'with a blocker reported in their landed work',
  task_report: 'reported',
};

/** A running-long line carries its facts whole: they are what the supervisor weighs, and a ride-along line would cut them off. A call it hangs in has room of its own. */
const RUNNING_LONG_CHARS = 2 * TASK_NAME_CHARS + DETAIL_CHARS;

/**
 * The most a task's role takes in a line about it (ADR-0072 R5): a few fixed
 * words, outside the line's own cut, so naming the role takes nothing from
 * what the task did.
 */
const ROLE_CHARS = 100;

/** The events whose line names its task's role: what a supervisor judges the task's work by. */
const ROLE_KINDS: ReadonlySet<RunEventKind> = new Set<RunEventKind>(['running_long', 'task_failed']);

/** Room kept for the overflow line, which is never left out, and for the note on updates a turn cannot carry beside this one. */
const OVERFLOW_ROOM = 400 + LEFT_OUT_ROOM;

/**
 * What a wake-up tells the planner: each event that woke it, with its task
 * and a short detail, and what rode along in a line each (ADR-0057 R5). A
 * digest, never a log — the supervisor reads more itself. Past the cap what
 * woke it goes first, whole items only, and the rest is counted.
 */
export function wakeUpDigest(
  batch: WakeBatch,
  describe: (taskId: string) => string,
  blockedBy: (taskId: string) => string[] = () => [],
  role: (taskId: string) => string | undefined = () => undefined,
  said: (asked: string) => void = () => undefined,
  spend?: string,
): string {
  const name = (taskId: string) => {
    const whole = describe(taskId);
    return whole.length > TASK_NAME_CHARS ? `${textHead(whole, TASK_NAME_CHARS - 2)}…"` : whole;
  };
  const passed = [...new Set(batch.sinceLast.filter((e) => e.kind === 'task_passed').flatMap((e) => e.taskId ?? []))];
  const withRole = (event: RunEvent, item: DigestItem): DigestItem => {
    const words = event.taskId !== undefined && ROLE_KINDS.has(event.kind) ? role(event.taskId) : undefined;
    return words ? { ...item, line: `${item.line}; it is ${cut(words, ROLE_CHARS)}` } : item;
  };
  const items: DigestItem[] = [
    ...batch.attention.map((e) => ({ ...withRole(e, attentionItem(e, name, blockedBy)), ...(e.taskId !== undefined ? { taskId: e.taskId } : {}) })),
    ...batch.sinceLast.filter((e) => e.kind === 'approval_denied').map((e): DigestItem => ({ kind: e.kind, rank: 1, line: `- ${cut(attentionLine(e, name, []), RIDE_ALONG_CHARS - 2)}` })),
    ...passed.map((taskId): DigestItem => ({ kind: 'task_passed', rank: 2, line: `- ${cut(`task ${name(taskId)} passed`, RIDE_ALONG_CHARS - 2)}` })),
  ];
  const shown = new Set<DigestItem>();
  const advised = items.some((item) => item.kind === 'running_long');
  const fixable = items.some((item) => item.kind === 'landed_blocker');
  let used = 'Run update:'.length + SINCE_LAST.length + OVERFLOW_ROOM + (spend ? spend.length + 1 : 0) + (advised ? RUNNING_LONG_ADVICE.length + 1 : 0) + (fixable ? LANDED_BLOCKER_ADVICE.length + 1 : 0);
  // By rank, each whole where the ones beside it still fit at their shortest, and else its head: one that is large takes no other's place.
  const ranked = [...items.keys()].sort((a, b) => items[a].rank - items[b].rank);
  const short = items.map((item) => shortened(item, name));
  const size = (item: DigestItem) => item.line.length + 1;
  let owed = 0;
  let rank = -1;
  for (const [at, i] of ranked.entries()) {
    if (items[i].rank !== rank) {
      rank = items[i].rank;
      owed = ranked.slice(at).filter((j) => items[j].rank === rank).reduce((sum, j) => sum + size(short[j]), 0);
    }
    owed -= size(short[i]);
    if (used + size(items[i]) + owed > WAKE_MAX_CHARS) items[i] = short[i];
    if (used + size(items[i]) > WAKE_MAX_CHARS) break;
    used += size(items[i]);
    shown.add(items[i]);
  }
  const left = items.filter((item) => !shown.has(item));
  const passes = items.filter((item) => item.kind === 'task_passed' && shown.has(item));
  for (const { asked } of shown) if (asked !== undefined) said(asked);
  return [
    'Run update:',
    ...items.filter((item) => item.kind !== 'task_passed' && shown.has(item)).map((item) => item.line),
    // Not a "- " line: it is no event, and a wrap-up is told by its one event ({@link isWrapUpWakeUp}).
    ...(spend ? [spend] : []),
    ...([...shown].some((item) => item.kind === 'running_long') ? [RUNNING_LONG_ADVICE] : []),
    ...([...shown].some((item) => item.kind === 'landed_blocker') ? [LANDED_BLOCKER_ADVICE] : []),
    ...(passes.length > 0 ? [SINCE_LAST, ...passes.map((item) => item.line)] : []),
    ...(left.length > 0 ? [overflowLine(left)] : []),
  ].join('\n');
}

/** What did not fit, counted by kind, and where to read it (ADR-0057 R5). */
function overflowLine(left: readonly DigestItem[]): string {
  const counts = new Map<RunEventKind, number>();
  for (const { kind } of left) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return `+${left.length} more: ${[...counts].map(([kind, count]) => `${count} ${OVERFLOW_WORDS[kind]}`).join(', ')}; task_query reads them.`;
}

function attentionItem(event: RunEvent, describe: (taskId: string) => string, blockedBy: (taskId: string) => string[]): DigestItem {
  // Read as the update goes out: a retry that passed since has lifted the block.
  const blocked = (event.kind === 'task_failed' || event.kind === 'running_long') && event.taskId !== undefined ? blockedBy(event.taskId) : [];
  const line = attentionLine(event, describe, blocked);
  // The call it hangs in takes nothing from the facts beside it, however long its command.
  const room = RUNNING_LONG_CHARS + hungCall(event.runningLong).length;
  // A task holding work back is why the wake came, whatever else it was held for; so is work every reporter builds on.
  if (!isHeldEvent(event) || blocked.length > 0 || event.kind === 'landed_blocker') return { kind: event.kind, rank: 0, line: `- ${line}`, ...(event.asked !== undefined && saidWhole(event) ? { asked: event.asked } : {}) };
  return { kind: event.kind, rank: 1, line: `- ${cut(line, (event.kind === 'running_long' ? room : RIDE_ALONG_CHARS) - 2)}` };
}

function attentionLine(event: RunEvent, describe: (taskId: string) => string, blocked: readonly string[]): string {
  const task = event.taskId === undefined ? 'a task' : `task ${describe(event.taskId)}`;
  const detail = event.detail ? brief(event.detail) : '';
  const colon = detail ? `: ${detail}` : '';
  switch (event.kind) {
    case 'task_failed': return `${task} failed${colon}${blocks(blocked, describe)}`;
    case 'waiting_input': return `${task} is waiting for input${event.detail ? `: ${questionText(event, describe)}` : ''}`;
    case 'waiting_approval': return `${task} is waiting for approval${colon}`;
    case 'approval_denied': return `${task}'s runner asked for something nobody here may allow, and was denied${colon}`;
    case 'task_idle': return `${task} has gone quiet${detail ? ` (${detail})` : ''}`;
    case 'running_long': return `${runningLongLine(task, event.runningLong, describe)}${blocks(blocked, describe)}`;
    case 'landing_conflict': return `${task} finished, but its work conflicts and could not land${colon}`;
    // Not a conflict: no repair lands it, only fixing what git refused. The fix is said whole, outside the cut detail.
    case 'landing_failed': {
      if (event.cutShort) return `${task} passed, but Ordewell stopped before its work landed, which is kept: ${LAND_KEPT_HINT}`;
      if (event.undeclared?.length) return `${task} passed, but ${undeclaredWritesWords(event.undeclared)}, so none of its work landed, which is kept. Once its repos include ${event.undeclared.join(', ')}, ${LAND_KEPT_HINT}`;
      // Landing its kept work would bring none of the snapshot write back, and the write may not be its own.
      if (event.snapshotWritten?.length) return `${task} passed, but ${snapshotWrittenWords(event.snapshotWritten)}, so none of its work landed. That write is gone: retry_task from "fresh" runs it again on the run's start there`;
      const cause = lacksIdentity(event.detail) ? ` ${IDENTITY_FIX}. That is the user's to set: never invent one.` : '';
      return `${task} passed, but git refused to land its work, which is kept${detail ? ` (${detail})` : ''}.${cause} Once that is fixed, ${LAND_KEPT_HINT}`;
    }
    case 'auto_merge_stopped': return event.taskId === undefined
      ? `automatic Merge all at the end of the run stopped${colon}; the run is handed over to the user to merge`
      : `automatic Merge all at the merge gate of ${task} stopped${colon}; the gate waits for the user`;
    case 'auto_merge_held': {
      const holders = event.taskIds ?? [];
      const one = holders.length === 1;
      return `automatic Merge all at the merge gate of ${task} waits for ${andList(holders.map((id) => `task ${describe(id)}`))}, which ${one ? 'runs' : 'run'} in the user's checkout; it merges when ${one ? 'that ends' : 'those end'}, and until then only the user may Merge all`;
    }
    // Whole: until when, and what waits, are what the plan above decides on.
    case 'plan_paused': return `${task}: its planner is paused by its wake-up guard until ${event.resumeAt ?? 'a later time'} and then goes on by itself. ${event.detail ?? ''} A message_task to it has it act sooner`;
    case 'spending_ahead': return `${task} spends faster than its work gets done${colon}. See what it does with task_query; message_task it to narrow its work, or stop_task it, before it spends the rest`;
    case 'run_finished': return `the run finished${colon}`;
    // Each hold whole, with what it holds back and who put it there: what the supervisor decides on (ADR-0057 R4).
    case 'run_held': return event.detail ?? 'the run is idle: nothing is running and nothing can start';
    // Whole, with the calls that release it: the turn before it left the task standing (ADR-0057 R4).
    case 'failure_standing': return event.detail ?? `${task} is still failed or on hold after your turn`;
    // Its result whole, not a digest line: the planner asked for it, and reads it here (ADR-0037, R2).
    case 'task_report': return `${task}${REPORT_LEAD} ${(event.report?.text ?? '').split('\n').join('\n  ')}`;
    case 'task_passed': return `${task} passed`;
    case 'landed_blocker': return landedBlockerLine(task, event.landedBlocker, describe);
    // What it does about it first: the cause is the part that grows.
    case 'turn_retry': return `${task} retries a failed turn on its own from its saved session, first at ${event.resumeAt ?? 'a later time'}${event.detail ? `: ${event.detail}` : ''}`;
    case 'usage_limit': {
      const ids = event.taskIds ?? (event.taskId === undefined ? [] : [event.taskId]);
      const many = ids.length > 1;
      const resume = event.resumeAt
        ? `${many ? 'resume on their' : 'resumes on its'} own at ${event.resumeAt}`
        : `${many ? 'wait' : 'waits'} for a retry, as the reset time could not be read`;
      // What happened and when it ends come first: the list of tasks is the part that grows.
      const paused = `${event.runner ?? 'its runner'}'s usage limit paused ${many ? `${ids.length} tasks` : 'a task'}, which ${resume}`;
      return ids.length === 0 ? paused : `${paused}: ${namedFirst(ids, describe)}`;
    }
  }
}

function blocks(blocked: readonly string[], describe: (taskId: string) => string): string {
  return blocked.length === 0 ? '' : `; it blocks ${blocked.length === 1 ? 'task' : 'tasks'} ${namedFirst(blocked, describe)}`;
}

/** Whose landed work, how many report a blocker in it, the first reports by reference, and the check the fix must land before. */
function landedBlockerLine(task: string, facts: LandedBlockerFacts | undefined, describe: (taskId: string) => string): string {
  if (!facts) return `${task} has landed, and a task reports a blocker in its work`;
  const { reporters, reports, closer } = facts;
  const named = reports.map((r) => `${describe(r.reporter).split(' ')[0]}/${r.finding} "${cut(r.title, 80)}"`);
  const more = reporters > reports.length ? ` and ${reporters - reports.length} more` : '';
  const before = closer ? `; the closing check is ${describe(closer)}` : '';
  return `${task} has landed, and ${reporters === 1 ? '1 task reports' : `${reporters} tasks report`} a blocker in its work: ${named.join('; ')}${more}${before}`;
}

/** The call a flag of any other reason found hanging: a later flag replaces a held one, so each names a call that still hangs (ADR-0057 R4). */
function hungCall(facts: RunningLongEvent | undefined): string {
  if (!facts?.openCall || facts.reason === 'open_call') return '';
  const { name, detail, openMs } = facts.openCall;
  return `; its tool call ${name}${detail ? ` (${detail})` : ''} has been open for ${formatElapsed(openMs)} with no result`;
}

/** Whether a waiting task's words fit its line, which cuts longer ones. */
function saidWhole({ kind, detail = '' }: RunEvent): boolean {
  return detail.replace(/\s+/g, ' ').trim().length <= (kind === 'waiting_input' ? QUESTION_CHARS : DETAIL_CHARS);
}

/** What a waiting task asks, whole up to {@link QUESTION_CHARS} and then with what reads it. */
function questionText({ detail = '', taskId }: RunEvent, describe: (taskId: string) => string): string {
  const line = detail.replace(/\s+/g, ' ').trim();
  if (line.length <= QUESTION_CHARS) return line;
  return `${textHead(line, QUESTION_CHARS).trimEnd()}… (cut here${taskId === undefined ? '' : `: task_query ${refIn(taskId, describe)} reads all ${line.length} characters`})`;
}

/** The facts of a running-long flag, worded for the supervisor to weigh (ADR-0018 W1). */
function runningLongLine(task: string, facts: RunningLongEvent | undefined, describe: (taskId: string) => string): string {
  if (!facts) return `${task} has run long`;
  // Where Ordewell sets a window the task compacts at, that is the one its context is measured against; the model's is the larger.
  const modelWindow = facts.contextWindow ? tokens(facts.contextWindow) : undefined;
  const window = facts.compactionWindow
    ? ` of a ${tokens(facts.compactionWindow)} compaction window${modelWindow ? ` (model window ${modelWindow})` : ''}`
    : modelWindow ? ` of ${facts.contextWindowAssumed ? 'an assumed ' : ''}${modelWindow}` : '';
  const unit = facts.compactionWindow ? '' : ' tokens';
  // A compaction that states no size (Codex, OpenCode) leaves the live context unknown, but the peak still says it ran full.
  const context = facts.contextTokens !== undefined
    ? `; context ${tokens(facts.contextTokens)}${window}${unit}${facts.peakContextTokens === undefined ? '' : `, peak ${tokens(facts.peakContextTokens)}`}`
    // Only a compaction names a cause: a /clear or a model switch clears the live size as well.
    : facts.peakContextTokens !== undefined ? `; context unknown${facts.compactions > 0 ? ' since compacting' : ''}, peak ${tokens(facts.peakContextTokens)}${window}${unit}` : '';
  const times = (n: number) => (n === 1 ? 'once' : `${n} times`);
  const compacted = facts.compactions > 0 ? `; compacted ${times(facts.compactions)}` : '';
  const { openCall } = facts;
  if (facts.reason === 'open_call' && openCall) {
    return `${task} may be stuck in one tool call: ${openCall.name}${openCall.detail ? ` (${openCall.detail})` : ''} has been open for ${formatElapsed(openCall.openMs)} with no result, after ${formatElapsed(facts.elapsedMs)} running${context}${compacted}`;
  }
  if (facts.reason === 'repeated_failure' && facts.repeated) {
    const { name, detail, times: failed } = facts.repeated;
    return `${task} repeats a call that fails the same way: ${name}${detail ? ` (${detail})` : ''} failed ${failed} times, after ${formatElapsed(facts.elapsedMs)} running${context}${compacted}`;
  }
  // Before the figures, which a cut may take: a call that hangs is what to act on.
  const hung = hungCall(facts);
  if (facts.reason === 'context') {
    const after = `after ${formatElapsed(facts.elapsedMs)} running`;
    return hung
      ? `${task}'s context reached its threshold ${after}${hung}; ${contextLine(facts)}${compacted}`
      : `${task}'s context reached its threshold: ${contextLine(facts)}, ${after}${compacted}`;
  }
  if (facts.reason === 'compaction') {
    return `${task}'s runner compacted its context on its own, ${times(facts.compactions)} this attempt, after ${formatElapsed(facts.elapsedMs)} running${hung}${context}`;
  }
  const { basis, median, retryOf } = facts;
  const from = retryOf
    ? `the ${formatElapsed(retryOf.runningMs)} attempt ${retryOf.attempt} ran before it ${retryOf.outcome === 'failed' ? 'failed' : 'was stopped'}`
    : median
      ? `the ${median.passed} tasks that have passed took a median of ${formatElapsed(median.runningMs)}; ${RUNNING_LONG_MEDIAN_FACTOR}× that, ${formatElapsed(RUNNING_LONG_MEDIAN_FLOOR_MS)} at least`
      : basis
        ? `${RUNNING_LONG_FACTOR}× the ${formatElapsed(basis.runningMs)} task ${describe(basis.taskId)} passed in`
        : `the ${formatElapsed(RUNNING_LONG_FLOOR_MS)} floor`;
  // After the first flag the next is twice the last, whatever the threshold did since.
  const why = facts.previousMs !== undefined
    ? `twice the ${formatElapsed(facts.previousMs)} its last flag was due at`
    : from;
  return `${task} has run long: ${formatElapsed(facts.elapsedMs)} running, past its ${formatElapsed(facts.thresholdMs)} threshold (${why})${hung}${context}${compacted}`;
}

/** A context flag's size against the window it was measured by: a compaction window in force where it is the smaller, else the model's. */
function contextLine(facts: RunningLongEvent): string {
  const model = facts.contextWindow;
  const threshold = contextThresholdOf(model, facts.compactionWindow);
  const window = !threshold || model === undefined ? ''
    : threshold.window < model ? ` of a ${tokens(threshold.window)} compaction window (model window ${tokens(model)})` : ` of ${facts.contextWindowAssumed ? 'an assumed' : 'a'} ${tokens(threshold.window)} window`;
  const due = facts.contextThreshold ?? threshold?.tokens;
  const doubled = threshold && due !== undefined && due > threshold.tokens ? ', doubled after each earlier flag' : '';
  const past = due === undefined ? '' : `, past ${tokens(due)} (${Math.round(CONTEXT_SHARE * 100)}% of the window, ${tokens(CONTEXT_FLOOR_TOKENS)} at least${doubled})`;
  return `context ${facts.contextTokens === undefined ? 'unknown' : tokens(facts.contextTokens)}${window}${past}`;
}

/** A token count to the nearest thousand: the supervisor weighs it against the window, not to the token. */
function tokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The first few tasks by name and how many more: the list never grows with the plan (ADR-0057 R5). */
export function namedFirst(ids: readonly string[], describe: (taskId: string) => string): string {
  if (ids.length <= NAMED_TASKS) return listed(ids.map(describe));
  return `${ids.slice(0, NAMED_TASKS).map(describe).join(', ')} and ${ids.length - NAMED_TASKS} more`;
}

/** What waits for a paused planner, a few words each, as the plan above reads it. */
export function waitingWords(events: readonly RunEvent[], describe: (taskId: string) => string): string {
  const named = events.slice(0, NAMED_TASKS).map((event) => cut(attentionLine(event, describe, []), RIDE_ALONG_CHARS));
  return `Waiting for it: ${named.join('; ')}${events.length > named.length ? `; and ${events.length - named.length} more` : ''}.`;
}

/** The most of a question a wake carries: a few pages, as a question cut short is answered wrong or not at all. */
const QUESTION_CHARS = 4_000;

/** What a too large item keeps when a wake has no room for it whole. */
const SHORT_CHARS = 600;

/** A task's reference, as `describe` starts its name with it. */
const refIn = (taskId: string, describe: (taskId: string) => string): string => describe(taskId).split(' ')[0];

/** An item cut to its head, saying what reads the rest: never dropped without a word because it is large. */
function shortened(item: DigestItem, describe: (taskId: string) => string): DigestItem {
  if (item.line.length <= SHORT_CHARS) return item;
  const rest = item.taskId === undefined ? 'Ordewell cut this here' : `Ordewell cut this here: task_query ${refIn(item.taskId, describe)} reads the rest`;
  return { ...item, asked: undefined, line: `${textHead(item.line, SHORT_CHARS - rest.length - 6).trimEnd()}…\n  (${rest})` };
}

/** One line, cut to fit a digest. */
function brief(text: string): string {
  return cut(text.replace(/\s+/g, ' ').trim(), DETAIL_CHARS);
}
