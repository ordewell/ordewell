import { flattenTasks, resumesOnItsOwn, type Task, type TurnAuthority } from '../models/Task';
import { repeatingChecks } from './blocking';
import type { StartWait, StartWaitKind } from './readiness';
import { flagsTrouble, type RunningLongEvent } from './RunningLong';
import type { LandedBlockerFacts } from './LandedBlockers';
import { textHead } from '../utils/textCut';

/**
 * When the supervisor wakes during a run (#27, ADR-0057 R4). The decision is
 * {@link wakeDue}, a pure function of the events held and what the plan says:
 * no model, and no clock of its own, since the host stamps each event and polls
 * on its own tick. A pass opens nothing and rides along as context. An event a
 * person or a planner is waiting on wakes at once, which is ADR-0029's merge
 * window. Anything else is held until the plan says it is time, or until the
 * planner's prompt cache would go cold, but for an alert that points to no
 * trouble ({@link isCalmAlert}), which waits for another reason to wake. A
 * silence is held so too, for {@link QUIET_CEILING_MS} at most, and dropped
 * once it is over.
 *
 * `task_report` is a task addressed to the planner ending: one whose result a
 * planner turn asked for and did not get before it answered (ADR-0037, R2).
 * It wakes the planner whatever the supervisor's level, since the planner
 * asked for it.
 */

export type RunEventKind =
  | 'task_passed'
  | 'task_failed'
  | 'waiting_input'
  | 'waiting_approval'
  | 'approval_denied'
  | 'task_idle'
  | 'running_long'
  | 'landing_conflict'
  | 'landing_failed'
  | 'usage_limit'
  | 'turn_retry'
  | 'auto_merge_stopped'
  | 'auto_merge_held'
  | 'start_refused'
  | 'budget_low'
  | 'plan_paused'
  | 'spending_ahead'
  | 'run_finished'
  | 'run_held'
  | 'failure_standing'
  | 'landed_blocker'
  | 'task_report';

export type RunEvent = {
  kind: RunEventKind;
  taskId?: string;
  /** Epoch ms, on the same clock the host passes to `poll`. */
  at: number;
  detail?: string;
  /** `waiting_input` and `waiting_approval`: the id of the one wait `detail` is the words of ({@link QuestionsShown}). */
  asked?: string;
  /** `usage_limit` only: the runner whose limit paused the task. */
  runner?: string;
  /** `usage_limit`: when its tasks resume on their own (ISO time), null when they wait for a manual retry; `turn_retry`: the task's first try. */
  resumeAt?: string | null;
  /** `usage_limit` in a batch: every task the runner's limit paused in it, in arrival order. `auto_merge_held`: the tasks the gate's merge waits for. */
  taskIds?: string[];
  /** `task_report` only: the result the planner asked for. */
  report?: TaskReportEvent;
  /** `running_long` only: how long the attempt has run against what, and its context (ADR-0018 W1). */
  runningLong?: RunningLongEvent;
  /** `task_idle` only: something it waits for is seen to run, a command its runner left in the background or work in the plan below. */
  working?: true;
  /** `landed_blocker` only: whose landed work tasks report a blocker in, how many, and the first few reports. */
  landedBlocker?: LandedBlockerFacts;
  /** `landing_failed` only: Ordewell stopped before the landing, and git refused nothing (ADR-0081). */
  cutShort?: true;
  /** `landing_failed` only: the repos it wrote that its task does not declare, which its landing stopped on, git refusing nothing (ADR-0014). */
  undeclared?: string[];
  /** `landing_failed` only: the repos whose run snapshot was written while it read them, which its landing stopped on; that write is gone, and nothing there is kept to land (ADR-0014). */
  snapshotWritten?: string[];
  /** `failure_standing` only: owed by the turn on the run's end, so that end stands only once this one's turn is over (ADR-0029). */
  closing?: true;
};

/** What a digest says between a task and its report, which a surface finds the report by to draw it apart from the update's other lines. */
export const REPORT_LEAD = ', whose result you asked for, has ended.';

export interface TaskReportEvent {
  /** Whose turn started the task: the turn the report opens acts with its authority (ADR-0037, R3). */
  authority: TurnAuthority;
  /** Its verdict and the tail of its output, as the planner reads them: never cut to a digest line. */
  text: string;
  /** It passed: a pass, as far as the wake-up rate is concerned. */
  passed: boolean;
}

export interface WakeBatch {
  /** What woke the supervisor and what was held for it, in arrival order; never empty. */
  attention: RunEvent[];
  /** The passes since the previous wake-up. */
  sinceLast: RunEvent[];
}

/** The events no one is waiting on: held until the plan or the cache says it is time, or an Act supervisor can retry a failure (ADR-0057 R4). */
const HELD_KINDS: ReadonlySet<RunEventKind> = new Set<RunEventKind>(['task_failed', 'landed_blocker', 'turn_retry', 'task_idle']);

/**
 * How long an alert that points to no trouble may wait for an update that
 * comes for another reason (ADR-0057 R4): then one turn is opened for all that
 * gathered, so none is delayed without end. A judgement, not a measurement.
 */
export const CALM_ALERT_CEILING_MS = 2 * 60 * 60_000;

/**
 * How long a silence with nothing at work may be held, whatever the planner's
 * cache (ADR-0057 R4). It is flagged after ten minutes, so a stuck task is
 * heard of within half an hour of its last sign of life, the time after which
 * one is first said to run long. A judgement, not a measurement.
 */
export const QUIET_CEILING_MS = 20 * 60_000;

/**
 * Whether an event is an alert about a task that is getting on: over a long
 * real run such alerts opened near half of the turns, and most of those ended
 * with nothing done. Silence is one only while what the task waits for is seen
 * to run.
 */
export function isCalmAlert(event: RunEvent): boolean {
  if (event.kind === 'task_idle') return event.working === true;
  return event.kind === 'running_long' && !flagsTrouble(event.runningLong);
}

/**
 * What a task's end makes moot: a running-long flag is advice about an attempt
 * still at work (ADR-0018 W1), so one held past that attempt's end, as three of
 * a recorded run's were, advises nothing, and nor does word of its silence.
 */
const ATTEMPT_ENDS: ReadonlySet<RunEventKind> = new Set<RunEventKind>(['task_passed', 'task_failed', 'task_report', 'landing_conflict', 'landing_failed']);
const mootOnceEnded = (event: RunEvent): boolean => event.kind === 'running_long' || event.kind === 'task_idle';

/** Whether an event is held rather than waking at once. */
export function isHeldEvent(event: RunEvent): boolean {
  return HELD_KINDS.has(event.kind) || isCalmAlert(event);
}

/** The most a wake carries (ADR-0057 R5): overflow becomes counts and a pointer. A tuning value. */
export const WAKE_MAX_CHARS = 24_000;

/** The most one event that rode along takes (ADR-0057 R5): it woke nobody, and `task_query` reads the rest. */
export const RIDE_ALONG_CHARS = 120;

/** What a digest's passes go under, which is how {@link boundedWakeUps} tells them from what needs an answer. */
export const SINCE_LAST = 'Since the last update:';

/** How many events the note on updates left out names before it counts them. */
const LEFT_OUT_EVENTS = 8;

/** What each digest leaves free for {@link leftOut}, so the newest update and that note fit the cap together. */
export const LEFT_OUT_ROOM = 100 + LEFT_OUT_EVENTS * (RIDE_ALONG_CHARS + 1);

export function cut(text: string, chars: number): string {
  return text.length > chars ? `${textHead(text, chars - 1)}…` : text;
}

/**
 * A turn's run updates within {@link WAKE_MAX_CHARS}, in the order they came. A
 * turn takes every update that waited for it, so each one's own cap does not
 * bound what the planner is sent; the transcript keeps them all. The newest is
 * what opened the turn, so it stays whole and the oldest go first, each named
 * in {@link leftOut}: the turn settles what it was sent, and nothing raises
 * those events again. `room` is what the turn sends beside them within the
 * same cap: the account of the last wake-up turn's acts.
 */
export function boundedWakeUps(digests: readonly string[], room = 0): string[] {
  const max = WAKE_MAX_CHARS - room;
  if (digests.reduce((used, digest) => used + digest.length, 0) <= max) return [...digests];
  let from = digests.length - 1;
  let used = digests[from].length + LEFT_OUT_ROOM;
  while (from > 0 && used + digests[from - 1].length <= max) used += digests[--from].length;
  return from > 0 ? [leftOut(digests.slice(0, from)), ...digests.slice(from)] : [...digests];
}

/** A note of updates left out: their events in a line each, what needs an answer ahead of the passes, then a count. */
function leftOut(digests: readonly string[]): string {
  const head = `+${digests.length} earlier run update${digests.length === 1 ? '' : 's'} left out`;
  const sections = digests.map((digest) => digest.split(`\n${SINCE_LAST}\n`));
  const bullets = (text = '') => text.split('\n').filter((line) => line.startsWith('- '));
  const events = [...sections.flatMap(([asks]) => bullets(asks)), ...sections.flatMap(([, passes]) => bullets(passes))];
  // A digest that overflowed its own cap only counted what it could not show.
  const counted = digests.flatMap((digest) => [...digest.matchAll(/^\+(\d+) more: /gm)]).reduce((sum, [, count]) => sum + Number(count), 0);
  const more = events.length - Math.min(events.length, LEFT_OUT_EVENTS) + counted;
  return [
    events.length > 0 ? `${head}; task_query reads these tasks:` : `${head}.`,
    ...events.slice(0, LEFT_OUT_EVENTS).map((line) => cut(line, RIDE_ALONG_CHARS)),
    ...(more > 0 ? [`+${more} more.`] : []),
  ].join('\n');
}

/** A planner's prompt cache whose connector does not state how long it lasts (ADR-0057 R4). */
export const UNKNOWN_CACHE_TTL_MS = 5 * 60_000;

/** How far into the cache's life a wake goes out, so it finds its prefix warm. */
const CACHE_TTL_SHARE = 0.8;

/** What the plan says of the held events, read as the decision is made (ADR-0057 R4). */
export interface WakePlanFacts {
  /** Nothing is under way, and nothing can start, without a decision. */
  nothingCanStart: boolean;
  /** The tasks every task that became ready with them has ended. */
  cohortDone: ReadonlySet<string>;
  /** The failed tasks holding back work that would otherwise be ready. */
  blocksWork: ReadonlySet<string>;
  /** The failed tasks holding back any task at all, ready or not, however far back. */
  blocksAny: ReadonlySet<string>;
}

/** The planner's prompt cache, as its provider counts it: from the start of a request. */
export interface WakeCacheClock {
  /** How long the prefix lasts, as the connector states it; absent reads as {@link UNKNOWN_CACHE_TTL_MS}. */
  ttlMs?: number;
  /**
   * How long it was last seen to be kept, where the provider says so with a
   * request's usage. Only a silence is held by it: a longer cache is no reason
   * to hear of a failure later.
   */
  seenTtlMs?: number;
  /** When the planner's last request started, on the events' clock; null when no live context holds a prefix. */
  requestAt: number | null;
}

/** What the plan and the planner's cache say, as the supervisor's host reads them. */
export type WakeHostFacts = WakePlanFacts & WakeCacheClock;

export type WakeFacts = WakeHostFacts & {
  /** The supervisor acts now: it can retry or skip a failure while the rest runs. */
  acting: boolean;
};

export type WakeReason = 'calm_ceiling' | 'quiet_ceiling' | 'run_ended' | 'at_once' | 'nothing_can_start' | 'cohort_done' | 'failure_blocks_work' | 'failure_has_dependents' | 'max_age';

export interface WakeDue {
  /** On the events' clock; a moment already past means now. */
  at: number;
  reason: WakeReason;
}

/**
 * When the held events are due, and why; null while nothing is held. A pass
 * is never held, so a plan that only passes opens no turn. `facts` is read
 * only for held events alone, since it walks the plan. An alert that points to
 * no trouble brings nothing forward, whatever the plan says of its task: it
 * goes with what does, or at its own ceiling.
 */
export function wakeDue(held: readonly RunEvent[], facts: () => WakeFacts, debounceMs: number): WakeDue | null {
  const calm = held.find(isCalmAlert);
  const due = dueWithout(held.filter((e) => !isCalmAlert(e)), facts, debounceMs);
  const ceiling = calm && calm.at + CALM_ALERT_CEILING_MS;
  return ceiling !== undefined && (due === null || ceiling < due.at) ? { at: ceiling, reason: 'calm_ceiling' } : due;
}

/** {@link wakeDue} of the events that wake by themselves. */
function dueWithout(held: readonly RunEvent[], facts: () => WakeFacts, debounceMs: number): WakeDue | null {
  const quiet = held.filter((e) => e.kind === 'task_idle');
  const due = dueBesideQuiet(held.filter((e) => e.kind !== 'task_idle'), facts, debounceMs);
  // What goes at once takes the silence along, and the plan need not be read.
  if (quiet.length === 0 || due?.reason === 'at_once' || due?.reason === 'run_ended') return due;
  const at = Math.min(...quiet.map((e) => e.at));
  const { ttlMs, seenTtlMs = ttlMs, requestAt } = facts();
  const aged = Math.max(at + debounceMs, agedAt(at, seenTtlMs, requestAt));
  const ceiling = at + QUIET_CEILING_MS;
  const told: WakeDue = aged < ceiling ? { at: aged, reason: 'max_age' } : { at: ceiling, reason: 'quiet_ceiling' };
  return due && due.at <= told.at ? due : told;
}

/** When an event held since `at` reaches the age the planner's cache allows it. */
function agedAt(at: number, ttlMs: number | undefined, requestAt: number | null): number {
  const life = (ttlMs ?? UNKNOWN_CACHE_TTL_MS) * CACHE_TTL_SHARE;
  const warmUntil = requestAt === null ? Number.NEGATIVE_INFINITY : requestAt + life;
  // A prefix warm as the event came is what the wake must reach; one already cold has nothing to save, and the event its full age.
  return warmUntil > at ? Math.min(warmUntil, at + life) : at + life;
}

/** {@link dueWithout} of all but silences. */
function dueBesideQuiet(held: readonly RunEvent[], facts: () => WakeFacts, debounceMs: number): WakeDue | null {
  const first = held[0];
  if (!first) return null;
  // Nothing later in the run can join the batch.
  if (held.some((e) => e.kind === 'run_finished')) return { at: first.at, reason: 'run_ended' };
  // A fixed window from the earliest: one that restarted on each event could be held off by tasks that keep settling.
  // Not the first in line, whose place an alert that got worse keeps with a later stamp.
  const waited = held.filter((e) => !isHeldEvent(e)).reduce<RunEvent | undefined>((earliest, e) => (earliest && earliest.at <= e.at ? earliest : e), undefined);
  // The turn that left a failure or hold standing is its context, so nothing is waited for to join it, and an unattended follower judges the wait soon after (ADR-0057 R4).
  const standing = held.find((e) => e.kind === 'failure_standing');
  if (waited) return { at: Math.min(waited.at + debounceMs, standing?.at ?? Number.POSITIVE_INFINITY), reason: 'at_once' };
  const { nothingCanStart, cohortDone, blocksWork, blocksAny, acting, ttlMs, requestAt } = facts();
  const merged = first.at + debounceMs;
  if (nothingCanStart) return { at: merged, reason: 'nothing_can_start' };
  if (held.some((e) => e.taskId !== undefined && cohortDone.has(e.taskId))) return { at: merged, reason: 'cohort_done' };
  if (held.some((e) => e.kind === 'task_failed' && e.taskId !== undefined && blocksWork.has(e.taskId))) return { at: merged, reason: 'failure_blocks_work' };
  const aged = agedAt(first.at, ttlMs, requestAt);
  // At Act a retry runs beside the rest: holding it until its dependents are ready would add it to the critical path.
  const retryable = acting ? held.find((e) => e.kind === 'task_failed' && e.taskId !== undefined && blocksAny.has(e.taskId)) : undefined;
  if (retryable && retryable.at + debounceMs < Math.max(merged, aged)) return { at: retryable.at + debounceMs, reason: 'failure_has_dependents' };
  return { at: Math.max(merged, aged), reason: 'max_age' };
}

/** What moves on its own: nothing about these waits needs a decision. */
const PASSING_WAITS: ReadonlySet<StartWaitKind> = new Set<StartWaitKind>(['completing', 'queued', 'merging', 'usage-limit', 'start-hold', 'check-running']);

/**
 * What the plan says for {@link wakeDue}. A cohort is the tasks with the same
 * dependencies: what one task's end made ready together, read from the plan
 * alone. Run one after another each task is a cohort of its own.
 * `running`: a scheduler is armed, so a ready task will start with nobody
 * asking; without one only what is under way moves.
 */
export function planWakeFacts(plan: readonly Task[], waits: ReadonlyMap<string, readonly StartWait[]>, running: boolean): WakePlanFacts {
  const tasks = flattenTasks(plan);
  const passes = (wait: StartWait) => PASSING_WAITS.has(wait.kind) || (wait.kind === 'repeating' && wait.waiting.length === 0);
  const moves = (task: Task): boolean => task.status === 'in_progress' || (running && (waits.get(task.id) ?? []).every(passes));

  const cohorts = new Map<string, Task[]>();
  for (const task of tasks) {
    const key = JSON.stringify([...task.dependencies].sort());
    const cohort = cohorts.get(key);
    if (cohort) cohort.push(task);
    else cohorts.set(key, [task]);
  }
  const cohortDone = new Set<string>();
  for (const cohort of cohorts.values()) {
    if (!cohort.some(moves)) for (const { id } of cohort) cohortDone.add(id);
  }

  const blocked = new Set<string>();
  for (const [id, held] of waits) if (held.some((w) => w.kind === 'blocked')) blocked.add(id);
  const blocksWork = new Set<string>();
  const blocksAny = new Set<string>();
  for (const held of waits.values()) {
    const failed = held.flatMap((w) => (w.kind === 'blocked' ? w.failed : []));
    if (failed.length === 0) continue;
    for (const id of failed) blocksAny.add(id);
    // Otherwise ready: all it waits for is what failed, however far back.
    const otherwise = held.every((w) => w.kind === 'blocked' || passes(w) || (w.kind === 'dependencies' && w.waiting.every((id) => failed.includes(id) || blocked.has(id))));
    if (otherwise) for (const id of failed) blocksWork.add(id);
  }
  return { nothingCanStart: !tasks.some(moves), cohortDone, blocksWork, blocksAny };
}

/**
 * Whether a task's end can still come with nobody deciding anything: it is
 * under way, or what it waits for passes by itself, however far back. A task
 * failed, on hold, unapproved or waiting on a person ends that, for it and for
 * what waits on it. A loop's check between rounds is stored as failed, and
 * comes again while its loop goes on (ADR-0045 L3). `gatesMerge`: a merge gate
 * opens by itself (ADR-0030).
 */
export function endsUnaided(plan: readonly Task[], waits: ReadonlyMap<string, readonly StartWait[]>, gatesMerge: boolean): (taskId: string) => boolean {
  const byId = new Map(flattenTasks([...plan]).map((task) => [task.id, task]));
  const repeating = repeatingChecks(plan);
  const judged = new Map<string, boolean>();
  const passes = (wait: StartWait): boolean => {
    switch (wait.kind) {
      case 'started': return true;
      case 'dependencies':
      case 'queued':
      case 'repeating': return wait.waiting.every(ends);
      case 'loop-check': return ends(wait.check);
      case 'resolver': return ends(wait.resolver);
      case 'merge-gate': return gatesMerge;
      default: return PASSING_WAITS.has(wait.kind);
    }
  };
  const judge = (task: Task): boolean => {
    if (task.status === 'in_progress' || task.status === 'completed' || task.status === 'skipped') return true;
    if (task.status === 'awaiting_user') return resumesOnItsOwn(task);
    if (task.status === 'failed' && !repeating.has(task.id)) return false;
    return (waits.get(task.id) ?? []).every(passes);
  };
  const ends = (taskId: string): boolean => {
    const known = judged.get(taskId);
    if (known !== undefined) return known;
    // Provisional, so a malformed plan cannot recurse through it.
    judged.set(taskId, true);
    const task = byId.get(taskId);
    const answer = !task || judge(task);
    judged.set(taskId, answer);
    return answer;
  };
  return ends;
}

export interface WakePolicyOptions {
  /** How long the first event due at once waits for others to join its wake-up: ADR-0029's merge window. */
  debounceMs: number;
  /** What the plan says now, read only when held events have nothing else to go by. */
  facts: () => WakeFacts;
}

/** What the policy holds before its next wake-up, for the plan (ADR-0029). */
export interface WakePolicySnapshot {
  /** The events waiting for a wake-up, in arrival order. */
  attention: RunEvent[];
  /** The passes since the previous wake-up. */
  sinceLast: RunEvent[];
}

export interface WakePolicy {
  push(event: RunEvent): void;
  /** The task spoke again, waits for something else or has ended: drop the silence held for it, and answer what was dropped. */
  quietOver(taskId: string): RunEvent[];
  poll(now: number): WakeBatch | null;
  /** When `poll` next answers a batch, on the events' clock; null while nothing would wake the supervisor. */
  dueAt(): number | null;
  /**
   * When next to `poll`, reading the plan only once its answer can matter:
   * nothing held alone is due inside the first event's window, so a wave of
   * events in it costs one walk of the plan, at its end.
   */
  nextLookAt(now: number): number | null;
  /** What waits, so a daemon restart still delivers it. */
  snapshot(): WakePolicySnapshot;
  /** Put back a save's waiting events, replacing whatever this held. */
  restore(snapshot: WakePolicySnapshot | undefined): void;
}

export function createWakePolicy(options: WakePolicyOptions): WakePolicy {
  const { debounceMs, facts } = options;
  if (!Number.isFinite(debounceMs) || debounceMs < 0) {
    throw new RangeError(`debounceMs must be a finite, non-negative number of milliseconds, got ${debounceMs}`);
  }

  let attention: RunEvent[] = [];
  let sinceLast: RunEvent[] = [];

  const dueAt = (): number | null => wakeDue(attention, facts, debounceMs)?.at ?? null;

  /** The clock was set back past an event's stamp: it counts from now, or it would wait for as long as the clock went back. */
  const heedClock = (now: number): void => {
    if (attention.some((e) => e.at > now)) attention = attention.map((e) => (e.at > now ? { ...e, at: now } : e));
  };

  return {
    push(event) {
      // A held flag can wait past the attempt it was about; its end supersedes it.
      if (ATTEMPT_ENDS.has(event.kind) && event.taskId !== undefined) {
        attention = attention.filter((e) => !(mootOnceEnded(e) && e.taskId === event.taskId));
      }
      // A denial below the root settled itself: nobody waits on it, so it rides along (ADR-0056 M8).
      if (event.kind === 'task_passed' || event.kind === 'approval_denied') {
        sinceLast.push(event);
        return;
      }
      // Only silence and the run's end collapse: a task flickering between
      // silence and output is one fact, while two waiting_input events are two
      // questions.
      // A task still running long is one fact too, but its latest flag says the
      // most; it keeps the first one's stamp, so a later flag cannot hold the wake off.
      // Of either kind, one that points to trouble outweighs one that does not.
      if (event.kind === 'task_idle' || event.kind === 'running_long') {
        const at = attention.findIndex((e) => e.kind === event.kind && e.taskId === event.taskId);
        if (at >= 0) {
          const worse = isCalmAlert(attention[at]) && !isCalmAlert(event);
          const same = isCalmAlert(attention[at]) === isCalmAlert(event);
          if (worse || (same && event.kind === 'running_long')) attention = attention.map((e, i) => (i !== at ? e : { ...event, at: worse ? event.at : e.at }));
          return;
        }
      }
      // Until when a plan below is paused, and what waits there, is one fact as it stands now, and so is what it has spent.
      if (event.kind === 'plan_paused' || event.kind === 'spending_ahead') attention = attention.filter((e) => e.kind !== event.kind || e.taskId !== event.taskId);
      // Reports of one landed task's work are one fact, the latest count saying the most; the first stamp holds, as a running-long flag's does.
      if (event.kind === 'landed_blocker' && event.landedBlocker) {
        const owner = event.landedBlocker.owner;
        const at = attention.findIndex((e) => e.kind === 'landed_blocker' && e.landedBlocker?.owner === owner);
        if (at >= 0) {
          attention = attention.map((e, i) => (i !== at ? e : { ...event, at: e.at }));
          return;
        }
      }
      if (event.kind === 'run_finished' && attention.some((e) => e.kind === 'run_finished')) return;
      // The run idle behind its holds is one fact, as it stands now.
      if (event.kind === 'run_held') attention = attention.filter((e) => e.kind !== 'run_held');
      if (event.kind === 'usage_limit') {
        // One limit is one fact however many of its runner's tasks it pauses:
        // they all resume, or wait, together.
        const at = attention.findIndex((e) => e.kind === 'usage_limit' && e.runner === event.runner);
        const taskIds = event.taskId === undefined ? [] : [event.taskId];
        if (at < 0) {
          attention.push({ ...event, taskIds });
          return;
        }
        const joined = attention[at];
        attention = attention.map((e, i) => (i !== at ? e : {
          ...joined,
          taskIds: [...new Set([...(joined.taskIds ?? []), ...taskIds])],
          resumeAt: event.resumeAt ?? joined.resumeAt ?? null,
        }));
        return;
      }
      attention.push(event);
    },

    quietOver(taskId) {
      const over = (e: RunEvent) => e.kind === 'task_idle' && e.taskId === taskId;
      const dropped = attention.filter(over);
      attention = attention.filter((e) => !over(e));
      return dropped;
    },

    poll(now) {
      heedClock(now);
      const due = dueAt();
      if (due === null || now < due) return null;
      const batch = { attention, sinceLast };
      attention = [];
      sinceLast = [];
      return batch;
    },

    dueAt,

    nextLookAt(now) {
      heedClock(now);
      const windowEnd = (attention.find((e) => !isCalmAlert(e))?.at ?? Number.NEGATIVE_INFINITY) + debounceMs;
      return now < windowEnd && attention.every(isHeldEvent) ? windowEnd : dueAt();
    },

    snapshot() {
      return { attention: [...attention], sinceLast: [...sinceLast] };
    },

    restore(snapshot) {
      attention = [...(snapshot?.attention ?? [])];
      sinceLast = [...(snapshot?.sinceLast ?? [])];
    },
  };
}
