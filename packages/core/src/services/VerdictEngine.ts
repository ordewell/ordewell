import type { Task, TurnAuthority, Verdict, VerificationCheck } from '../models/Task';
import { INTERRUPTED_REASON } from '../models/cutReasons';
import { DEFAULT_SCRIPT_TIMEOUT_MS } from '../models/ScriptTask';
import type { IRunnerSession, ScriptExit, ScriptFullOutput, ScriptStatus } from '../interfaces/IRunner';
import type { CheckpointAnswer, TaskCompleteArgs } from './mcp/tools';
import { RUNNING_LONG_FLOOR_MS, RunningLongClock, type RunningLongFacts, type RunningLongThreshold } from './RunningLong';
import { compactWindowInForce } from './compactionStart';
import { formatElapsed } from '../conversation/elapsed';

export type VerdictListener = (taskId: string, verdict: Verdict) => void;
export type CheckpointListener = (taskId: string, summary: string, atLimit: boolean) => void;
/** A tool-raised checkpoint whose call went away while its attempt lives on, so nothing is left to answer it. */
export type CheckpointWithdrawnListener = (taskId: string) => void;
/**
 * Fires on every idleSince transition (null→timestamp on silence, timestamp→null on resume/teardown).
 * `longSilenceMs` is how long a script allowed a longer silence ({@link SCRIPT_SILENCE_MS}) has printed nothing;
 * `waiting` says something it waits for is seen to run: a command its runner left in the background, or work in the plan below.
 */
export type IdleListener = (taskId: string, idleSince: string | null, longSilenceMs?: number, waiting?: boolean) => void;
/** A running AI attempt ran long or compacted on its own (ADR-0018 W1): advisory, it settles nothing. */
export type RunningLongListener = (taskId: string, facts: RunningLongFacts) => void;

export interface VerdictEngineOptions {
  /** How long an attempt may run before it is flagged, read again as tasks pass; the floor alone when absent. */
  runningLongThreshold?: (taskId: string) => RunningLongThreshold;
}

/**
 * No output for this long, with no tool call in flight, marks a running task
 * idle (advisory, UI-only). Long model turns and slow builds routinely go
 * quiet for minutes, so a shorter window flagged healthy tasks as Stalled. A run that ends with a build plus
 * the full test suite can print nothing for more than 5 minutes, which flagged
 * healthy tasks quiet and woke the supervisor for nothing, hence 10.
 */
export const IDLE_TIMEOUT_MS = 10 * 60_000;

/**
 * The silence that marks a script idle when its `timeoutMs` lets it outlast
 * the ordinary watch (ADR-0057 R4): it has no tool call to say that it waits.
 * A hung one still surfaces after two hours, or once half of a longer limit
 * has passed, a judgement of how long such a script may say nothing; where its
 * own limit is shorter, that ends it first.
 */
export const SCRIPT_SILENCE_MS = 2 * 60 * 60_000;

/**
 * How long a task may print nothing before it is quiet. Never, for a script
 * outside the checkout: such a watcher waits on something else for hours,
 * holds no slot, and woke the supervisor for nothing, over and over. Its own
 * time limit ends one that hangs.
 */
function silenceAllowed(task: Task): number {
  if (task.type !== 'script') return IDLE_TIMEOUT_MS;
  if (task.outsideCheckout === true) return Infinity;
  const limit = task.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
  return limit > IDLE_TIMEOUT_MS ? Math.max(SCRIPT_SILENCE_MS, limit / 2) : IDLE_TIMEOUT_MS;
}

/** What a quiet task's notice says of its silence. */
export function silenceDetail(idleSince: string, longSilenceMs?: number): string {
  return longSilenceMs === undefined ? `no output since ${idleSince}` : `no output for ${formatElapsed(longSilenceMs)}`;
}

/** An answer names its answerer only when it was not the user, whom {@link CheckpointAnswer} assumes. */
function answeredBy(by: TurnAuthority): { by?: TurnAuthority } {
  return by === 'user' ? {} : { by };
}

export class VerdictEngine {
  private pendingVerdicts = new Map<string, Verdict>();
  private sessions = new Map<string, IRunnerSession>();
  private listeners: VerdictListener[] = [];
  private checkpointListeners: CheckpointListener[] = [];
  private withdrawnListeners: CheckpointWithdrawnListener[] = [];
  /** The open `checkpoint` tool call per task (ADR-0022, V5): settling it is how an answer reaches the runner. */
  private toolCheckpoints = new Map<string, (answer: CheckpointAnswer) => void>();
  /** The question a task's checkpoint asks, whole, for as long as it waits. */
  private checkpointQuestions = new Map<string, string>();
  private idleListeners: IdleListener[] = [];
  /**
   * Per-task generation. Replaced on every watch(), clear() and verdict.
   * Stale callbacks (from a prior session whose generation doesn't match
   * the current one) bail out instead of delivering a verdict for the
   * wrong session.
   */
  private generations = new Map<string, number>();
  /**
   * Generations come from one counter that {@link reset} never rewinds: a
   * per-task count restarted at 1 after a reset, and the next watch handed a
   * session that outlived the reset the same generation as its successor.
   */
  private lastGeneration = 0;
  private idleTimers = new Map<string, NodeJS.Timeout>();
  private idleSince = new Map<string, string | null>();
  /** Tasks waiting on the user, whose silence is expected rather than a sign of a stuck runner. */
  private idlePaused = new Set<string>();
  /**
   * Open tool approvals per structured task. They arrive mid-turn and leave the
   * status alone (ADR-0018, W1), but a task waiting on one is waiting on the
   * user, so it is not idle either.
   */
  private openApprovals = new Map<string, Set<string>>();
  /**
   * Tool calls per structured task with no result yet. A runner waiting on a
   * command it started (a long test suite, a bench run) prints nothing until it
   * returns; it is waiting, not stalled, so it is not idle either. A runner with
   * no call in flight and no output still is.
   */
  private openCalls = new Map<string, Set<string>>();
  /** The running tasks whose runner has stopped talking until a command it left in the background returns. */
  private backgroundWaits = new Set<string>();
  /**
   * How often the current attempt has been flagged idle. Each flag doubles the
   * silence the next one needs: a long review that prints a line now and then
   * was flagged again after every line, and each flag woke the planner. A
   * silence that was a wait counts for nothing here: it wakes nobody by
   * itself, and would put off word of a real one (ADR-0057 R4).
   */
  private idleFlags = new Map<string, number>();
  /** The running scripts that may print nothing for longer than {@link IDLE_TIMEOUT_MS}, and for how long. */
  private longSilences = new Map<string, number>();
  /** The running time of each AI task's current attempt (ADR-0018 W1). */
  private clocks = new Map<string, RunningLongClock>();
  /** The running time an attempt's clock stopped at, until the task's next attempt starts. */
  private ran = new Map<string, number>();
  private runningLongListeners: RunningLongListener[] = [];
  private readonly runningLongThreshold: (taskId: string) => RunningLongThreshold;

  constructor(options: VerdictEngineOptions = {}) {
    this.runningLongThreshold = options.runningLongThreshold ?? (() => ({ ms: RUNNING_LONG_FLOOR_MS }));
  }

  onVerdict(listener: VerdictListener): void {
    this.listeners.push(listener);
  }

  onCheckpoint(listener: CheckpointListener): void {
    this.checkpointListeners.push(listener);
  }

  onCheckpointWithdrawn(listener: CheckpointWithdrawnListener): void {
    this.withdrawnListeners.push(listener);
  }

  onIdleChange(listener: IdleListener): void {
    this.idleListeners.push(listener);
  }

  onRunningLong(listener: RunningLongListener): void {
    this.runningLongListeners.push(listener);
  }

  /** Advisory silence timestamp for a task, or null if it isn't idle. */
  getIdleSince(taskId: string): string | null {
    return this.idleSince.get(taskId) ?? null;
  }

  /**
   * Stop watching a task's silence while it waits on the user (ADR-0018, W1).
   * Watching resumes when its next turn starts, a checkpoint is answered or a wait is taken back.
   */
  pauseIdle(taskId: string): void {
    this.idlePaused.add(taskId);
    this.clearIdle(taskId);
    this.syncClock(taskId);
  }

  /** The planner never heard of the silence just over, so it puts no later one off (ADR-0057 R4). */
  silenceUntold(taskId: string): void {
    const flags = this.idleFlags.get(taskId);
    if (flags) this.idleFlags.set(taskId, flags - 1);
  }

  resumeIdle(taskId: string): void {
    const gen = this.generations.get(taskId);
    if (!this.idlePaused.delete(taskId) || gen === undefined) return;
    this.syncClock(taskId);
    this.touchIdle(taskId, gen);
  }

  /**
   * An attempt's running time stops while it waits on a person, for input, a
   * checkpoint or an approval, and goes on when it does. What a tool call in
   * flight does to it is the clock's own to say (ADR-0057 R4).
   */
  private syncClock(taskId: string): void {
    const clock = this.clocks.get(taskId);
    if (!clock) return;
    if (this.idlePaused.has(taskId) || this.openApprovals.get(taskId)?.size) clock.hold();
    else clock.run();
  }

  private stopClock(taskId: string): void {
    const clock = this.clocks.get(taskId);
    if (!clock) return;
    clock.stop();
    this.ran.set(taskId, clock.runningMs());
    this.clocks.delete(taskId);
  }

  /**
   * The current or last attempt's running time, waits on a person left out:
   * what a later task's running-long threshold is a multiple of (ADR-0018 W1).
   * Undefined for a task with no clock.
   */
  runningMs(taskId: string): number | undefined {
    return this.clocks.get(taskId)?.runningMs() ?? this.ran.get(taskId);
  }

  /** Restart the silence timer on fresh output; broadcasts the null transition if it was idle. */
  private touchIdle(taskId: string, gen: number): void {
    if (this.idlePaused.has(taskId) || this.openApprovals.get(taskId)?.size || this.openCalls.get(taskId)?.size) return;
    const existing = this.idleTimers.get(taskId);
    if (existing) clearTimeout(existing);
    if (this.idleSince.get(taskId)) {
      this.idleSince.set(taskId, null);
      for (const l of this.idleListeners) l(taskId, null);
    }
    const allowed = this.longSilences.get(taskId);
    if (allowed === Infinity) return;
    const silenceMs = (allowed ?? IDLE_TIMEOUT_MS) * 2 ** (this.idleFlags.get(taskId) ?? 0);
    this.idleTimers.set(taskId, setTimeout(() => {
      if (this.generations.get(taskId) !== gen) return;
      const now = new Date().toISOString();
      const waiting = this.backgroundWaits.has(taskId) || this.sessions.get(taskId)?.worksBelow?.() === true;
      if (!waiting) this.idleFlags.set(taskId, (this.idleFlags.get(taskId) ?? 0) + 1);
      this.idleSince.set(taskId, now);
      for (const l of this.idleListeners) l(taskId, now, allowed === undefined ? undefined : silenceMs, waiting);
    }, silenceMs));
  }

  /** Tear down idle tracking for a task; broadcasts the null transition if it was idle. */
  private clearIdle(taskId: string): void {
    const timer = this.idleTimers.get(taskId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(taskId);
    const wasIdle = this.idleSince.get(taskId);
    this.idleSince.delete(taskId);
    if (wasIdle) {
      for (const l of this.idleListeners) l(taskId, null);
    }
  }

  /** What a task's waiting checkpoint asks, untruncated; undefined when none waits. */
  getCheckpointQuestion(taskId: string): string | undefined {
    return this.checkpointQuestions.get(taskId);
  }

  approveCheckpoint(taskId: string, note?: string, by: TurnAuthority = 'user'): void {
    this.checkpointQuestions.delete(taskId);
    this.resumeIdle(taskId);
    this.toolCheckpoints.get(taskId)?.({ kind: 'continue', ...(note ? { note } : {}), ...answeredBy(by) });
  }

  rejectCheckpoint(taskId: string, reason: string, by: TurnAuthority = 'user'): void {
    this.checkpointQuestions.delete(taskId);
    this.resumeIdle(taskId);
    this.toolCheckpoints.get(taskId)?.({ kind: 'rejected', reason, ...answeredBy(by) });
  }

  /** A person's own words, which are neither a yes nor a no. */
  replyToCheckpoint(taskId: string, words: string): void {
    this.checkpointQuestions.delete(taskId);
    this.resumeIdle(taskId);
    this.toolCheckpoints.get(taskId)?.({ kind: 'answered', words });
  }

  /** Nobody answered in time at Act (ADR-0029): a rejection, which says that nobody gave it. */
  expireCheckpoint(taskId: string, reason: string): void {
    this.checkpointQuestions.delete(taskId);
    this.resumeIdle(taskId);
    this.toolCheckpoints.get(taskId)?.({ kind: 'rejected', reason, ...answeredBy('supervisor'), unanswered: true });
  }

  /**
   * An attempt's runner is being started, with no session to watch yet. Its
   * silence counts from here, so one whose start never resolves — stuck
   * launching, or waiting for its tools to attach — is flagged quiet as well.
   * {@link watch} starts the count again once the runner is up.
   */
  starting(taskId: string): void {
    const gen = this.bumpGeneration(taskId);
    this.stopClock(taskId);
    this.ran.delete(taskId);
    this.idlePaused.delete(taskId);
    this.openApprovals.delete(taskId);
    this.openCalls.delete(taskId);
    this.idleFlags.delete(taskId);
    this.backgroundWaits.delete(taskId);
    // Until its script runs, even one that may be silent for long has nothing to wait for.
    this.longSilences.delete(taskId);
    this.touchIdle(taskId, gen);
  }

  /**
   * Attach to a spawned session. The runner's `task_complete` call on the
   * attempt's token is the only completion evidence (ADR-0022, V2); a session
   * that exits before one gets a failed verdict. A script task's session has
   * no runner to call it: its exit status is the evidence instead (ADR-0035).
   *
   * Returns the attempt's generation, what {@link signalComplete} is checked against.
   * `continues` says the attempt resumes a saved runner session, whose context
   * its running-long clock takes as its baseline (ADR-0018 W1).
   */
  watch(task: Task, session: IRunnerSession, opts: { continues?: boolean } = {}): number {
    const gen = this.bumpGeneration(task.id);
    // Silence counts from the start, not from the first output: a runner that
    // never prints went unflagged however long it stayed quiet (#117). Armed
    // before any listener, so an exit or verdict a session replays on attach
    // clears it rather than leaving it to fire. What an earlier attempt waited
    // on is not this one's to wait on.
    this.idlePaused.delete(task.id);
    this.openApprovals.delete(task.id);
    this.openCalls.delete(task.id);
    this.idleFlags.delete(task.id);
    this.backgroundWaits.delete(task.id);
    const allowed = silenceAllowed(task);
    if (allowed !== IDLE_TIMEOUT_MS) this.longSilences.set(task.id, allowed);
    else this.longSilences.delete(task.id);
    this.touchIdle(task.id, gen);
    this.stopClock(task.id);
    this.ran.delete(task.id);
    // A script has its own timeoutMs, and a person's task has no runner (ADR-0018 W1).
    const clock = task.type === 'ai' ? new RunningLongClock(() => this.runningLongThreshold(task.id), (facts) => {
      if (this.generations.get(task.id) !== gen) return;
      for (const l of this.runningLongListeners) l(task.id, facts);
    }, () => compactWindowInForce(session), opts) : undefined;
    if (clock) {
      this.clocks.set(task.id, clock);
      clock.run();
    }
    session.onOutput(() => {
      if (this.generations.get(task.id) === gen) this.touchIdle(task.id, gen);
    });
    // A delegated task's work is further down, and prints nothing here.
    session.onActivity?.(() => {
      if (this.generations.get(task.id) === gen) this.touchIdle(task.id, gen);
    });
    this.sessions.set(task.id, session);
    session.onTurnEnd(() => {
      if (this.generations.get(task.id) !== gen) return;
      this.backgroundWaits.delete(task.id);
      // A call whose result never came is not in flight past its turn.
      if (this.openCalls.delete(task.id)) {
        clock?.callsEnded();
        this.touchIdle(task.id, gen);
      }
      // The call lives inside the turn that made it. A runner cut short by an
      // interrupt does not always cancel it, and left open it would refuse the next one.
      this.callWentAway(task.id, 'the turn it was asked in has ended.');
      // A queued follow-up supersedes this turn's evidence without ending the attempt.
      const pending = this.pendingVerdicts.get(task.id);
      this.pendingVerdicts.delete(task.id);
      if (session.turnState() === 'idle' && pending) this.publishVerdict(task.id, pending);
    });
    session.onEvent((event) => {
      if (this.generations.get(task.id) !== gen) return;
      if (event.type === 'turn_start') {
        this.supersede(task.id);
        this.resumeIdle(task.id);
      }
      // Read mid-turn, a message voids what the runner reported before it just as a new turn does (ADR-0023).
      else if (event.type === 'message_delivered') {
        this.supersede(task.id);
        // Its model has something to answer, so silence from here is no wait for the background.
        this.backgroundWaits.delete(task.id);
      }
      else if (event.type === 'permission_request' && !event.decided) this.waitOpened(this.openApprovals, task.id, event.id);
      else if (event.type === 'permission_decided' || event.type === 'permission_withdrawn') this.waitClosed(this.openApprovals, task.id, event.id, gen);
      else if (event.type === 'tool_call') {
        clock?.callOpened(event.id, event.name, event.args);
        this.waitOpened(this.openCalls, task.id, event.id);
      } else if (event.type === 'tool_result') {
        clock?.callClosed(event.id, event.subagentId ? undefined : event);
        this.waitClosed(this.openCalls, task.id, event.id, gen);
      }
      else if (event.type === 'background_wait') {
        if (event.waiting) this.backgroundWaits.add(task.id);
        else this.backgroundWaits.delete(task.id);
      }
      else if (event.type === 'usage') clock?.usage(event.record);
      else if (event.type === 'compaction') clock?.compaction(event.trigger, event.postTokens);
    });
    session.onTaskComplete((report, refuted) => this.signalComplete(task.id, gen, report, refuted));
    session.onScriptExit((exit) => this.signalScriptExit(task.id, gen, exit));
    session.onToolCheckpoint((question, signal, atLimit) => this.raiseCheckpoint(task.id, gen, question, signal, atLimit));
    session.onExit((exitCode: number) => {
      if (this.generations.get(task.id) !== gen) return;
      this.forget(task.id);
      const verdict = exitVerdict(exitCode);
      for (const l of this.listeners) l(task.id, verdict);
    });
    return gen;
  }

  /**
   * The runner's own `task_complete` call (ADR-0022, V1/V3): settles the
   * attempt, unless that attempt is no longer the task's current one or an
   * earlier call already settled it.
   */
  signalComplete(taskId: string, generation: number, report: TaskCompleteArgs, refuted?: VerificationCheck): void {
    if (this.generations.get(taskId) !== generation) return;
    this.acceptVerdict(taskId, reportedVerdict(report, refuted));
  }

  /**
   * A script task's exit status (ADR-0035): its one evidence, as a runner's
   * `task_complete` call is a runner's. It settles the attempt unless that
   * attempt is no longer the task's current one.
   */
  signalScriptExit(taskId: string, generation: number, exit: ScriptExit): void {
    if (this.generations.get(taskId) !== generation) return;
    this.acceptVerdict(taskId, scriptVerdict(exit));
  }

  /** The runner was told something after its evidence so far, so only what it reports from here counts. */
  private supersede(taskId: string): void {
    this.pendingVerdicts.delete(taskId);
  }

  private acceptVerdict(taskId: string, verdict: Verdict): void {
    if (this.pendingVerdicts.has(taskId)) return;
    // Only what a person queued is news the evidence predates. Ordewell's own
    // messages (the compaction nudge, ADR-0018 C3) restate the brief and ask
    // for this very call, so one still queued holds no verdict back.
    if (this.sessions.get(taskId)?.queued().some((message) => message.from !== 'ordewell')) {
      this.pendingVerdicts.set(taskId, verdict);
      return;
    }
    this.publishVerdict(taskId, verdict);
  }

  private publishVerdict(taskId: string, verdict: Verdict): void {
    this.forget(taskId);
    this.bumpGeneration(taskId);
    for (const l of this.listeners) l(taskId, verdict);
  }

  /**
   * The runner's `checkpoint` call (ADR-0022, V5): the task waits on the
   * user until it is settled by {@link approveCheckpoint} or {@link rejectCheckpoint}. It is
   * withdrawn, never left hanging, once the attempt is over or the call goes.
   */
  raiseCheckpoint(taskId: string, generation: number, question: string, signal: AbortSignal, atLimit = false): Promise<CheckpointAnswer> {
    if (this.generations.get(taskId) !== generation || signal.aborted) {
      return Promise.resolve({ kind: 'withdrawn', why: 'this attempt has ended.' });
    }
    if (this.toolCheckpoints.has(taskId)) {
      return Promise.resolve({ kind: 'withdrawn', why: 'another checkpoint is still waiting for an answer. Wait for it before asking again.' });
    }
    return new Promise((resolve) => {
      const settle = (answer: CheckpointAnswer) => {
        signal.removeEventListener('abort', onAbort);
        if (this.toolCheckpoints.get(taskId) === settle) {
          this.toolCheckpoints.delete(taskId);
          this.checkpointQuestions.delete(taskId);
        }
        resolve(answer);
      };
      const onAbort = () => {
        settle({ kind: 'withdrawn', why: 'the call was cancelled.' });
        if (this.generations.get(taskId) !== generation) return;
        this.resumeIdle(taskId);
        for (const l of this.withdrawnListeners) l(taskId);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.toolCheckpoints.set(taskId, settle);
      this.checkpointQuestions.set(taskId, question.trim());
      for (const l of this.checkpointListeners) l(taskId, question.trim(), atLimit);
    });
  }

  /** The open `checkpoint` call can no longer be answered: refuse it, and let the task out of the wait. */
  private callWentAway(taskId: string, why: string): void {
    const open = this.toolCheckpoints.get(taskId);
    if (!open) return;
    open({ kind: 'withdrawn', why });
    this.resumeIdle(taskId);
    for (const l of this.withdrawnListeners) l(taskId);
  }

  private withdrawToolCheckpoint(taskId: string): void {
    this.toolCheckpoints.get(taskId)?.({ kind: 'withdrawn', why: 'this attempt has ended.' });
  }

  /** Something the task waits on (an approval, a call in flight) opened: its silence is expected until the last one closes. */
  private waitOpened(waits: Map<string, Set<string>>, taskId: string, id: string): void {
    const open = waits.get(taskId) ?? new Set<string>();
    open.add(id);
    waits.set(taskId, open);
    this.clearIdle(taskId);
    this.syncClock(taskId);
  }

  private waitClosed(waits: Map<string, Set<string>>, taskId: string, id: string, gen: number): void {
    const open = waits.get(taskId);
    if (!open?.delete(id) || open.size) return;
    waits.delete(taskId);
    this.syncClock(taskId);
    this.touchIdle(taskId, gen);
  }

  private bumpGeneration(taskId: string): number {
    this.lastGeneration += 1;
    this.generations.set(taskId, this.lastGeneration);
    return this.lastGeneration;
  }

  private forget(taskId: string): void {
    this.pendingVerdicts.delete(taskId);
    this.sessions.delete(taskId);
    this.withdrawToolCheckpoint(taskId);
    this.checkpointQuestions.delete(taskId);
    this.idlePaused.delete(taskId);
    this.openApprovals.delete(taskId);
    this.openCalls.delete(taskId);
    this.idleFlags.delete(taskId);
    this.backgroundWaits.delete(taskId);
    this.longSilences.delete(taskId);
    this.stopClock(taskId);
    this.clearIdle(taskId);
  }

  /** Manual "Mark complete" override: a pass verdict that bypasses evidence. */
  markComplete(task: Task): Verdict {
    this.ceaseTracking(task.id);
    return {
      outcome: 'pass',
      reason: 'Manually marked complete by user.',
      checks: [
        {
          name: 'manual',
          passed: true,
          skipped: false,
          detail: 'Task was manually marked complete by the user; no automatic verification was performed.',
        },
      ],
      decidedAt: new Date().toISOString(),
    };
  }

  /** Clear verification state for a task (used on retry). */
  clear(task: Task): void {
    this.ceaseTracking(task.id);
  }

  /** Drop a task's verification state and invalidate any callbacks still holding its generation. */
  private ceaseTracking(taskId: string): void {
    this.forget(taskId);
    this.bumpGeneration(taskId);
  }

  /** Drop all tracking state (used on stop / loadPlan). */
  reset(): void {
    this.pendingVerdicts.clear();
    this.sessions.clear();
    for (const taskId of [...this.toolCheckpoints.keys()]) this.withdrawToolCheckpoint(taskId);
    this.checkpointQuestions.clear();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    this.idleSince.clear();
    this.idlePaused.clear();
    this.openApprovals.clear();
    this.openCalls.clear();
    this.idleFlags.clear();
    this.backgroundWaits.clear();
    this.longSilences.clear();
    for (const clock of this.clocks.values()) clock.stop();
    this.clocks.clear();
    this.ran.clear();
    this.generations.clear();
  }
}

const EXIT_CHECK = 'exit_code';

/** The runner's exit decided it, not a `task_complete` report. */
export function endedByExit(verdict: Verdict): boolean {
  return verdict.checks.some((check) => check.name === EXIT_CHECK);
}

/** A runner that exited without reporting through `task_complete` did not finish, whatever its exit code. */
function exitVerdict(exitCode: number): Verdict {
  const normalized = exitCode == null ? 0 : exitCode;
  const exitOk = normalized === 0;
  return {
    outcome: 'fail',
    // For the user first: the check below keeps the exact terms.
    reason: `The runner stopped ${exitOk ? '' : `with exit code ${normalized} `}before reporting the task done, so nothing it did counts yet. Open its chat to see where it stopped, then retry it.`,
    checks: [
      { name: 'task_complete', passed: false, skipped: false, detail: 'the runner exited before calling task_complete' },
      { name: EXIT_CHECK, passed: exitOk, skipped: false, detail: exitOk ? 'the runner exited cleanly (code 0)' : `the runner exited with code ${normalized}` },
    ],
    decidedAt: new Date().toISOString(),
  };
}

/**
 * The host died during the attempt, so nothing was checked. Nothing was
 * reported either, so no loop reads it as a finding (ADR-0045 L2).
 */
export function interruptedVerdict(decidedAt: string): Verdict {
  return { outcome: 'fail', reason: INTERRUPTED_REASON, checks: [], decidedAt };
}

/** How a status reads in a reason: its exit code, the signal that ended it, or why it never started. */
function statusText(status: ScriptStatus): string {
  if (status.error !== undefined) return `could not start: ${status.error}`;
  if (status.signal) return `was ended by ${status.signal}`;
  return `exited with code ${status.code ?? 'unknown'}`;
}

/**
 * The tail is all a verdict quotes, and a long command's failure is often
 * above it, so a reason points at the file that holds the output.
 */
function withTail(reason: string, errorTail: string, fullOutput?: ScriptFullOutput): string {
  const tail = errorTail.trim();
  const quoted = tail ? `${reason}\n\nThe end of its error output:\n${tail}` : reason;
  if (!fullOutput) return quoted;
  // No full stop after a path: it would be copied with it. The file keeps the ends of a long output (`ScriptRunner`'s FULL_OUTPUT_END_BYTES).
  const cut = fullOutput.droppedChars > 0 ? `, except ${fullOutput.droppedChars} characters from its middle, which were dropped between its first and last 1 MB.` : '';
  return `${quoted}\n\nAll of its output is in ${fullOutput.file}${cut}`;
}

/**
 * A script task's verdict from its exit status alone (ADR-0035): every step
 * exiting 0 passes, anything else fails with the status and the tail of its
 * error output. Never an exit check — the script did not stop before it was
 * done — so it is never read as a runner that hit its usage limit.
 */
export function scriptVerdict(exit: ScriptExit): Verdict {
  const decidedAt = new Date().toISOString();
  const check = (passed: boolean, detail: string): VerificationCheck[] => [{ name: 'script_exit', passed, skipped: false, detail }];
  const command = exit.outcome !== 'passed' && exit.command !== undefined ? `\`${exit.command}\`` : undefined;
  switch (exit.outcome) {
    case 'passed':
      return { outcome: 'pass', reason: 'Verified: every step of the script exited 0.', checks: check(true, 'every step exited 0'), decidedAt, reported: 'done' };
    case 'failed': {
      const said = `${command ?? 'it'} ${statusText(exit.status)}`;
      // A step that never started found nothing about the work (ADR-0045 L2).
      const reported = exit.status.error !== undefined ? 'blocked' : 'failed';
      return { outcome: 'fail', reason: withTail(`The script failed: ${said}.`, exit.errorTail, exit.fullOutput), checks: check(false, said), decidedAt, reported };
    }
    case 'timed-out': {
      const said = `the time limit of ${durationText(exit.timeoutMs)} ran out${command ? ` while ${command} ran` : ''}, so it was ended`;
      return { outcome: 'fail', reason: withTail(`The script failed: ${said}.`, exit.errorTail, exit.fullOutput), checks: check(false, said), decidedAt, reported: 'failed' };
    }
    case 'stopped': {
      const said = `it was stopped${command ? ` while ${command} ran` : ''}`;
      return { outcome: 'fail', reason: withTail(`The script did not finish: ${said}.`, '', exit.fullOutput), checks: check(false, said), decidedAt };
    }
  }
}

/** A limit as a reader says it: minutes when it is whole minutes, else seconds. */
function durationText(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} minute${ms === 60_000 ? '' : 's'}`;
  const seconds = Math.round(ms / 100) / 10;
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

/**
 * `refuted` is a check of the work the call's own evidence failed, as a
 * delegated task's protected paths do (ADR-0055 D7): a `done` it refutes fails,
 * with what failed named, whatever the runner said.
 */
export function reportedVerdict(report: TaskCompleteArgs, refuted?: VerificationCheck): Verdict {
  const checks: VerificationCheck[] = [
    {
      name: 'task_complete',
      passed: report.status === 'done',
      skipped: false,
      detail: `the runner called task_complete with status "${report.status}"`,
    },
    ...(refuted ? [refuted] : []),
  ];
  const decidedAt = new Date().toISOString();
  // Kept apart from the outcome: `blocked` and `failed` fail alike, but only a `failed` check starts a loop's round (ADR-0045 L2).
  const reported = report.status;
  if (report.status === 'done' && refuted) return { outcome: 'fail', reason: refuted.detail, checks, decidedAt, reported: 'failed' };
  if (report.status === 'done') {
    return { outcome: 'pass', reason: 'Verified: the runner reported completion through task_complete. Task completed successfully.', checks, decidedAt, reported };
  }
  // Runners often put the why in the summary and leave `reason` out; its
  // first paragraph is their own words, where "no reason given" would not be.
  const why = report.reason?.trim() || report.summary?.trim().split(/\n\s*\n/)[0].trim() || 'no reason given';
  return { outcome: 'fail', reason: `The runner reported the task ${report.status}: ${why}`, checks, decidedAt, reported };
}
