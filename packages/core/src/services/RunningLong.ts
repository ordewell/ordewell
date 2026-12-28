import { flattenTasks, type Task } from '../models/Task';
import { addPlannerUsage, type AttemptOutcome, type PlannerUsage, type UsageRecord } from '../models/Usage';
import { toolHeadline } from '../conversation/format';
import { textHead } from '../utils/textCut';
import { RepeatedFailures } from './RepeatedFailures';

/**
 * An attempt that has run this long is worth a look whatever its plan's
 * history: below it, a task that runs long is still within what a single
 * brief often takes.
 */
export const RUNNING_LONG_FLOOR_MS = 30 * 60_000;
/** How many times the longest passed AI task's running time an attempt may run before it is flagged. */
export const RUNNING_LONG_FACTOR = 3;

/**
 * How many AI tasks must have passed before their median says how long a task
 * of this plan takes: fewer, and one slow or quick pass would set it.
 */
export const RUNNING_LONG_MEDIAN_AFTER = 5;
/**
 * The median's own floor and factor. In a recorded run whose slices took a
 * median of under 6 minutes, two ran on near 40 and were flagged only by
 * their context, 41 minutes in. A floor of 10 flagged a fifth of another
 * run's ordinary passes, whose first passes were quick; 19 flags those two at
 * 19 minutes and at most one in ten ordinary passes of the runs replayed.
 */
export const RUNNING_LONG_MEDIAN_FLOOR_MS = 19 * 60_000;
export const RUNNING_LONG_MEDIAN_FACTOR = 3;

/**
 * How much of each tool call counts as running before the clock pauses for it
 * (ADR-0057 R4). A task that watches CI or a merge queue sits in one call that
 * returns when there is news, and its running time says nothing of how the
 * task goes. The first minutes count for every call, so ordinary ones pause
 * nothing, and a task that polls without end in back-to-back calls is flagged
 * later, by {@link OPEN_CALL_CEILING_MS} at most.
 */
export const OPEN_CALL_COUNTED_MS = 3 * 60_000;
/**
 * How long one call may be open before it is itself what is flagged, and the
 * most the clock pauses between two flags, over all calls: calls that follow
 * one another put a flag off by that much and no more. A judgement, not a
 * measurement: past an hour a call is worth a look whatever it waits for.
 */
export const OPEN_CALL_CEILING_MS = 60 * 60_000;
/** The most of a call's argument a flag names it by. */
const OPEN_CALL_DETAIL_CHARS = 120;

/** How long an attempt may run before it is flagged, and what set it, when the floor did not. */
export interface RunningLongThreshold {
  ms: number;
  basis?: RunningLongBasis;
  /** Set when the median rule came first: its floor or its multiple did. */
  median?: RunningLongMedian;
  retryOf?: RunningLongRetry;
}

/** The median running time of the AI tasks that have passed, and how many have. */
export interface RunningLongMedian {
  passed: number;
  runningMs: number;
}

/** The AI task that passed in the longest running time, which the threshold is a multiple of. */
export interface RunningLongBasis {
  taskId: string;
  runningMs: number;
}

/** The task's own attempt before this one, which failed or was stopped after running this long. */
export interface RunningLongRetry {
  attempt: number;
  runningMs: number;
  outcome: AttemptOutcome;
}

/**
 * The larger of the floor and {@link RUNNING_LONG_FACTOR} times the longest
 * running time an AI task of this plan passed in, read from the attempt that
 * passed it; once {@link RUNNING_LONG_MEDIAN_AFTER} have passed, the median
 * rule's threshold instead when it comes first. The longest alone let a task
 * run seven times the plan's median before it was flagged. A script task has
 * its own `timeoutMs`, and a failed attempt says
 * nothing of how long the work takes, so neither counts. Its waits on a person
 * are left out, as the live clock leaves them out: a task that waited overnight
 * says nothing of how long the work takes either. An attempt saved before its
 * running time was kept has only its wall time.
 *
 * An attempt of `taskId` that follows one of its own that failed or was
 * stopped is flagged at the larger of the floor and that attempt's running
 * time instead: it has already had that long, and more of the same rarely
 * ends differently.
 */
export function runningLongThreshold(tasks: readonly Task[], taskId?: string): RunningLongThreshold {
  const passes: RunningLongBasis[] = [];
  let retryOf: RunningLongRetry | undefined;
  for (const task of flattenTasks(tasks)) {
    if (task.id === taskId) retryOf = endedWithout(task);
    if (task.type !== 'ai' || task.status !== 'completed') continue;
    const attempts = task.attemptUsage ?? [];
    const last = attempts[attempts.length - 1];
    if (!last?.endedAt) continue;
    passes.push({ taskId: task.id, runningMs: last.runningMs ?? last.wallTimeMs });
  }
  if (retryOf) return retryOf.runningMs > RUNNING_LONG_FLOOR_MS ? { ms: retryOf.runningMs, retryOf } : { ms: RUNNING_LONG_FLOOR_MS };
  const basis = passes.reduce<RunningLongBasis | undefined>((longest, pass) => (!longest || pass.runningMs > longest.runningMs ? pass : longest), undefined);
  const scaled = basis ? basis.runningMs * RUNNING_LONG_FACTOR : 0;
  const byLongest: RunningLongThreshold = basis && scaled > RUNNING_LONG_FLOOR_MS ? { ms: scaled, basis } : { ms: RUNNING_LONG_FLOOR_MS };
  if (passes.length < RUNNING_LONG_MEDIAN_AFTER) return byLongest;
  const median = { passed: passes.length, runningMs: medianOf(passes.map((pass) => pass.runningMs)) };
  const ms = Math.max(RUNNING_LONG_MEDIAN_FLOOR_MS, median.runningMs * RUNNING_LONG_MEDIAN_FACTOR);
  return ms < byLongest.ms ? { ms, median } : byLongest;
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The task's latest ended attempt, when it ended failed or stopped: the live one has not ended. */
function endedWithout(task: Task): RunningLongRetry | undefined {
  const last = task.attemptUsage?.filter((usage) => usage.endedAt !== undefined).at(-1);
  return last?.outcome ? { attempt: last.attempt, runningMs: last.runningMs ?? last.wallTimeMs, outcome: last.outcome } : undefined;
}

/**
 * What a running-long flag says of the attempt (ADR-0018 W1): advisory, it
 * stops and fails nothing.
 */
export interface RunningLongFacts {
  /**
   * Its running time passed the threshold, its runner's session compacted on its own, its context passed
   * {@link contextThresholdOf}, one tool call has been open for {@link OPEN_CALL_CEILING_MS} or its own longer time
   * limit, or one call keeps failing the same way.
   */
  reason: 'duration' | 'compaction' | 'context' | 'open_call' | 'repeated_failure';
  /** Time the attempt has spent running, waits on a person and the pauses for a long tool call left out. */
  elapsedMs: number;
  /** The running time this flag was due at: the threshold, doubled for each duration flag before it, or twice {@link previousMs}. */
  thresholdMs: number;
  /**
   * The running time the last duration flag was due at, when twice it set
   * this one: a threshold lowered since, doubled, would have come sooner.
   */
  previousMs?: number;
  basis?: RunningLongBasis;
  median?: RunningLongMedian;
  retryOf?: RunningLongRetry;
  /** On a context flag, the size it was due at: the context threshold, doubled for each context flag before it. */
  contextThreshold?: number;
  /** What the main model's context holds now, from the last usage record or compaction. */
  contextTokens?: number;
  contextWindow?: number;
  /** No catalog or listing stated `contextWindow`: the built-in runner assumed it (ADR-0070). */
  contextWindowAssumed?: true;
  /** Where Ordewell set the runner to compact its context, when it did: under {@link ROUTINE_WINDOW_BELOW} a compaction there is routine. */
  compactionWindow?: number;
  /** The most the context has held this attempt: the saved usage keeps only the last. */
  peakContextTokens?: number;
  /** Automatic compactions of the attempt's own runner session so far. */
  compactions: number;
  /** The tool call open past {@link hungAfterMs}, the longest open where several are. */
  openCall?: OpenCallFacts;
  /** On a repeated-failure flag, the call and how often it has failed the same way. */
  repeated?: { name: string; detail?: string; times: number };
}

/**
 * Whether a flag points to trouble, so it wakes the supervisor at once
 * (ADR-0057 R4). Time and a large context are what a task that reads or does a
 * lot looks like. A compaction that is not routine has lost part of what the
 * task knew, a call past its limit hangs, and a call that keeps failing the
 * same way goes round in circles.
 */
export function flagsTrouble(facts: RunningLongFacts | undefined): boolean {
  return facts?.reason === 'compaction' || facts?.reason === 'open_call' || facts?.reason === 'repeated_failure';
}

/** A tool call that has not returned, as its flag names it. */
export interface OpenCallFacts {
  name: string;
  /** What the call is about, on one line: a command, a path. */
  detail?: string;
  /** How long it has been open, waits on a person left out. */
  openMs: number;
}

/**
 * How long a call may be open before it hangs: {@link OPEN_CALL_CEILING_MS},
 * or the time limit it was started with where that is longer, since the runner
 * ends it then. Read where a runner names it in milliseconds; one that counts
 * in seconds reads as short, which leaves the hour.
 */
function hungAfterMs({ args }: Pick<OpenCall, 'args'>): number {
  const stated = args.timeout ?? args.timeout_ms ?? args.timeoutMs;
  return typeof stated === 'number' && Number.isFinite(stated) ? Math.max(OPEN_CALL_CEILING_MS, stated) : OPEN_CALL_CEILING_MS;
}

/** A flag as the supervisor and the surfaces read it: the facts, of the attempt they were counted for. */
export type RunningLongEvent = RunningLongFacts & { attempt: number };

/**
 * Compactions of a runner that Ordewell set a small window for are routine,
 * and flagged from the third, then each time their count doubles: the 3rd,
 * 6th, 12th (ADR-0057 R4). Under such a window a task compacts a few times in
 * the course of ordinary work.
 */
export const ROUTINE_COMPACTIONS = 3;

/**
 * The window from which a compaction is not routine but news, as one at the
 * model's own window is: an ordinarily sized task never fills it, so one that
 * did has outgrown its brief (ADR-0057 R4).
 */
export const ROUTINE_WINDOW_BELOW = 200_000;

/**
 * The share of its effective window a task's context may fill before it is
 * flagged, and the size below which it never is (ADR-0057 R4). Both are a
 * judgement, not a measurement: quality is reported to fall with context
 * length well before a window is full, but no published study gives a size
 * where it starts, so these say only when the supervisor should look.
 */
export const CONTEXT_SHARE = 0.4;
export const CONTEXT_FLOOR_TOKENS = 150_000;

/**
 * The context a task may hold before it is first flagged: {@link CONTEXT_SHARE}
 * of its effective window, the smaller of the model's and a compaction window
 * in force, and never under {@link CONTEXT_FLOOR_TOKENS}. None while the
 * model's window is unknown.
 */
export function contextThresholdOf(modelWindow: number | undefined, compactWindow: number | undefined): { tokens: number; window: number } | undefined {
  if (modelWindow === undefined) return undefined;
  const window = compactWindow === undefined ? modelWindow : Math.min(modelWindow, compactWindow);
  return { tokens: Math.max(CONTEXT_FLOOR_TOKENS, window * CONTEXT_SHARE), window };
}

/**
 * The longest a clock waits before reading its threshold again. A pass can
 * lower it as well as raise it, once the median rule applies, so a timer armed
 * for the old threshold would fire late.
 */
const RECHECK_MS = 60_000;

class Stopwatch {
  private accrued = 0;
  private since: number | null = null;

  get going(): boolean {
    return this.since !== null;
  }

  get ms(): number {
    return this.accrued + (this.since === null ? 0 : Date.now() - this.since);
  }

  go(on: boolean): void {
    if (on === this.going) return;
    this.accrued = this.ms;
    this.since = on ? Date.now() : null;
  }
}

interface OpenCall {
  name: string;
  args: Record<string, unknown>;
  /** The attended time it opened at. */
  at: number;
  flagged: boolean;
}

/**
 * One attempt's running time, and the flags it raises. Time counts only while
 * the attempt runs: {@link hold} while it waits on a person (input, a
 * checkpoint, an approval), {@link run} once it goes on. A long tool call
 * pauses it too, up to a ceiling where the call itself is flagged. Each
 * duration flag doubles the running time the next needs, as a quiet task's
 * flag does.
 */
export class RunningLongClock {
  /** Time no person was waited on, which an open call is measured by. */
  private readonly attended = new Stopwatch();
  /** The part of it that counts: a long call's pauses left out. */
  private readonly running = new Stopwatch();
  private readonly failures = new RepeatedFailures();
  /** The calls with no result yet, longest open first. */
  private readonly calls = new Map<string, OpenCall>();
  /** The attended time since when some call has been open without a break. */
  private callsSince = 0;
  /** The pauses there had been when the last flag, of any reason, was raised. */
  private pausedAtFlag = 0;
  private timer: NodeJS.Timeout | null = null;
  private flags = 0;
  /** The running time the last duration flag was due at: the next is due at twice it at least. */
  private flaggedAt = 0;
  private contextFlags = 0;
  private compactions = 0;
  /** The main model's context as the usage meter keeps it, by the same rules: a compaction or a model change clears it. */
  private meter: PlannerUsage = { totals: {} };
  private peak?: number;
  /** The context a continued attempt started with, once its first call measured it: flags at or under it are its session's past, not this attempt's. */
  private baseline?: number;
  private awaitsBaseline: boolean;
  private stopped = false;

  constructor(
    private readonly threshold: () => RunningLongThreshold,
    private readonly flag: (facts: RunningLongFacts) => void,
    /** The size Ordewell set the runner to compact at; none where the runner compacts near its model's own window. */
    private readonly compactWindow: () => number | undefined = () => undefined,
    /** The attempt resumes a saved runner session, whose context it starts with (ADR-0018 W1). */
    opts: { continues?: boolean } = {},
  ) {
    this.awaitsBaseline = opts.continues === true;
  }

  run(): void {
    if (this.stopped || this.attended.going) return;
    this.attended.go(true);
    this.sync();
  }

  hold(): void {
    this.attended.go(false);
    this.sync();
  }

  callOpened(id: string, name: string, args: Record<string, unknown>): void {
    if (this.stopped || this.calls.has(id)) return;
    if (this.calls.size === 0) this.callsSince = this.attended.ms;
    this.calls.set(id, { name, args, at: this.attended.ms, flagged: false });
    this.sync();
  }

  /** `result` where the call is the main thread's own: subagents may each run into the same failure. */
  callClosed(id: string, result?: { output: string; success: boolean }): void {
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    this.sync();
    const times = result && this.failures.ended(call, result);
    if (times) this.raise({ ...this.facts('repeated_failure', this.due()), repeated: { ...namedCall(call), times } });
  }

  /** The turn they were made in has ended: none is in flight past it. */
  callsEnded(): void {
    this.calls.clear();
    this.sync();
  }

  private longestOpen(): OpenCall | undefined {
    return this.calls.values().next().value;
  }

  /**
   * Whether a long call pauses the clock now. Past the ceiling none does:
   * neither calls that overlap without a gap, nor, in total since the last
   * flag, calls that follow one another.
   */
  private pausedByCall(): boolean {
    const call = this.longestOpen();
    const now = this.attended.ms;
    return call !== undefined && now - call.at >= OPEN_CALL_COUNTED_MS && now - this.callsSince < OPEN_CALL_CEILING_MS && this.pauseLeft() > 0;
  }

  private pausedMs(): number {
    return this.attended.ms - this.running.ms;
  }

  /** How much longer calls may pause the clock before its next flag. */
  private pauseLeft(): number {
    return OPEN_CALL_CEILING_MS - (this.pausedMs() - this.pausedAtFlag);
  }

  /** Raises a flag, from which the pauses count anew. */
  private raise(facts: RunningLongFacts): void {
    this.pausedAtFlag = this.pausedMs();
    this.flag(facts);
    this.sync();
  }

  private sync(): void {
    this.running.go(this.attended.going && !this.pausedByCall());
    this.arm();
  }

  stop(): void {
    this.hold();
    this.stopped = true;
  }

  usage(record: UsageRecord): void {
    // A subagent's context is not the attempt's, and an aggregate names no current context.
    if (this.stopped || record.subagentId || record.aggregate) return;
    const before = this.meter;
    this.meter = addPlannerUsage(this.meter, record);
    // A peak is measured against one model's window: another model's does not carry over.
    if (before.model !== this.meter.model || before.source !== this.meter.source) this.peak = undefined;
    this.measure();
    if (this.awaitsBaseline && this.meter.lastPromptTokens !== undefined) {
      this.awaitsBaseline = false;
      this.baseline = this.meter.lastPromptTokens;
    }
    this.sized();
  }

  /**
   * One flag as the context first reaches its threshold, then one at each
   * doubling of it that is still under the effective window: a single call
   * that jumps past two raises one. A continued attempt counts from its
   * baseline: the first flag is the next doubling above it, since what the
   * session carried in says nothing of how this attempt is going.
   */
  private sized(): void {
    const tokens = this.meter.lastPromptTokens;
    const threshold = contextThresholdOf(this.meter.contextWindow, this.compactWindow());
    if (tokens === undefined || !threshold) return;
    let crossed: number | undefined;
    for (let due = threshold.tokens * 2 ** this.contextFlags; due < threshold.window && tokens >= due; due *= 2) {
      this.contextFlags += 1;
      if (this.baseline === undefined || due > this.baseline) crossed = due;
    }
    if (crossed !== undefined) this.raise({ ...this.facts('context', this.due()), contextThreshold: crossed });
  }

  /** A compaction of the attempt's own session: only one the runner did by itself says the context ran out. */
  compaction(trigger: 'manual' | 'auto', postTokens?: number): void {
    if (this.stopped) return;
    // The size before it is gone: with no size after, the context is unknown until the next call measures it.
    this.meter = { ...this.meter, lastPromptTokens: postTokens };
    this.measure();
    if (trigger !== 'auto') return;
    this.compactions += 1;
    if (this.routine() && !this.beyondRoutine()) return;
    this.raise(this.facts('compaction', this.due()));
  }

  private routine(): boolean {
    const window = this.compactWindow();
    return window !== undefined && window < ROUTINE_WINDOW_BELOW;
  }

  /** The 3rd compaction, the 6th, the 12th: the first that is no longer routine, then each doubling. */
  private beyondRoutine(): boolean {
    const n = this.compactions / ROUTINE_COMPACTIONS;
    return Number.isInteger(n) && Number.isInteger(Math.log2(n));
  }

  private measure(): void {
    const tokens = this.meter.lastPromptTokens;
    if (tokens !== undefined) this.peak = Math.max(this.peak ?? 0, tokens);
  }

  /** Time spent running so far, waits on a person and the pauses for a long tool call left out. */
  runningMs(): number {
    return this.running.ms;
  }

  /**
   * The first flag follows the threshold as passes move it. Every later one is
   * due at twice the last, whatever passes did since: a threshold read again
   * rose with the median of the tasks that passed, and two slow tasks of a
   * recorded run were not flagged a second time in over an hour.
   */
  private due(): number {
    return this.flags === 0 ? this.threshold().ms : this.flaggedAt * 2;
  }

  private arm(): void {
    this.disarm();
    if (this.stopped || !this.attended.going) return;
    const waits = this.untilCallNews();
    if (this.running.going) waits.push(this.due() - this.runningMs());
    // A flag further off wakes early, and ripe() reads the threshold and arms again.
    this.timer = setTimeout(() => this.ripe(), Math.min(RECHECK_MS, ...waits.map((ms) => Math.max(0, ms))));
  }

  /** How long until an open call starts or ends a pause, or is due its flag. */
  private untilCallNews(): number[] {
    const longest = this.longestOpen();
    if (!longest) return [];
    const now = this.attended.ms;
    return [
      longest.at + OPEN_CALL_COUNTED_MS - now,
      this.callsSince + OPEN_CALL_CEILING_MS - now,
      ...(this.running.going ? [] : [this.pauseLeft()]),
      ...[...this.calls.values()].filter((call) => !call.flagged).map((call) => call.at + hungAfterMs(call) - now),
    ].filter((ms) => ms > 0);
  }

  private disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Read again when the timer fires: a task that passed in the meantime may have moved the threshold. */
  private ripe(): void {
    this.timer = null;
    if (this.running.going) this.flagDuration();
    this.flagOpenCall();
    this.sync();
  }

  /** One flag per call, and one for several that pass their limit together, naming the longest open. */
  private flagOpenCall(): void {
    const now = this.attended.ms;
    const hung = [...this.calls.values()].filter((call) => !call.flagged && now - call.at >= hungAfterMs(call));
    if (hung.length === 0) return;
    for (const call of hung) call.flagged = true;
    this.raise(this.facts('open_call', this.due()));
  }

  private flagDuration(): void {
    const due = this.due();
    if (this.runningMs() < due) return;
    const previous = this.flags > 0 ? this.flaggedAt : undefined;
    this.flags += 1;
    this.flaggedAt = due;
    this.raise({ ...this.facts('duration', due), ...(previous !== undefined ? { previousMs: previous } : {}) });
  }

  private openCallFacts(): OpenCallFacts | undefined {
    const now = this.attended.ms;
    const call = [...this.calls.values()].find((open) => now - open.at >= hungAfterMs(open));
    return call && { ...namedCall(call), openMs: now - call.at };
  }

  private facts(reason: RunningLongFacts['reason'], thresholdMs: number): RunningLongFacts {
    const { basis, median, retryOf } = this.threshold();
    const openCall = this.openCallFacts();
    return {
      reason,
      elapsedMs: this.runningMs(),
      thresholdMs,
      ...(basis ? { basis } : {}),
      ...(median ? { median } : {}),
      ...(retryOf ? { retryOf } : {}),
      ...(this.meter.lastPromptTokens !== undefined ? { contextTokens: this.meter.lastPromptTokens } : {}),
      ...(this.meter.contextWindow !== undefined ? { contextWindow: this.meter.contextWindow } : {}),
      ...(this.meter.contextWindow !== undefined && this.meter.contextWindowAssumed ? { contextWindowAssumed: true as const } : {}),
      ...(this.compactWindow() !== undefined ? { compactionWindow: this.compactWindow() } : {}),
      ...(this.peak !== undefined ? { peakContextTokens: this.peak } : {}),
      compactions: this.compactions,
      ...(openCall ? { openCall } : {}),
    };
  }
}

/** A call as a flag names it: its tool, and what it is about on one line. */
function namedCall(call: OpenCall): { name: string; detail?: string } {
  const detail = toolHeadline(call.name, JSON.stringify(call.args)).keyArg;
  return { name: call.name, ...(detail ? { detail: detail.length > OPEN_CALL_DETAIL_CHARS ? `${textHead(detail, OPEN_CALL_DETAIL_CHARS - 1)}…` : detail } : {}) };
}
