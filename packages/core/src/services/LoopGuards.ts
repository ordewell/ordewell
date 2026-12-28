import { flattenTasks, flattenTasksWithParents, pausedOnLimit, type Task } from '../models/Task';
import { DEFAULT_SCRIPT_TIMEOUT_MS } from '../models/ScriptTask';
import { betweenRounds } from '../models/Loop';
import { actorAuthority, type ExecutionActor, type ExecutionCommandName, type ExecutionRecord } from '../models/Execution';
import { UPDATABLE_FIELDS } from './TaskEdit';
import type { ExecutionCommand } from './ExecutionCommands';
import { RELAPSE_MS } from './LimitPauses';

/**
 * The loop guards of an Act supervisor (ADR-0029), and of a subplanner, which
 * is held as one (ADR-0056 M10): pure checks that stop it spinning. Each
 * answers with the trip — the note the model is refused with, and the message
 * the user is told — or null to let the action through. The session keeps
 * what they remember of the run and calls them where the action executes: the
 * command seam for retries, the edit path for edits, the supervisor for its
 * wake-ups.
 */

/**
 * More idle wake-ups than `max` within `windowMs`, with no task passing in
 * between, and the supervisor is spinning. Idle: nothing new was asked, and
 * its turn answered nothing and sent nobody a message.
 */
export const WAKE_UP_RATE: WakeUpRate = { max: 6, windowMs: 30 * 60_000 };

/**
 * The ceiling on its wake-up turns of every kind with no pass in between, so
 * that an exchange of questions that never ends is slowed down too. Far above
 * what several long subplanners ask in their first hours.
 */
export const TURN_RATE: WakeUpRate = { max: 40, windowMs: 4 * 60 * 60_000 };

export interface WakeUpRate {
  max: number;
  windowMs: number;
}

/** A guard that tripped. */
export interface GuardTrip {
  /** The guard and what it caught, so the user is told of one trip once however often the model repeats the call. */
  key: string;
  /** The note the model is refused with: the guard, and what would be accepted. */
  refusal: string;
  /** What the user is told, as the supervisor's message. */
  escalation: string;
}

/** How a guard names a task: "task #3 "Build"". */
export interface GuardedTask {
  id: string;
  ref: string;
  title: string;
}

/** A task as the command seam located it: the task, and how the plan numbers it. */
export interface GuardTarget {
  task: Readonly<Task>;
  ref: string;
}

/** A task a supervisor's `run_plan` would have started, left as it is, and the guard that refused its retry. */
export interface LeftByRun {
  target: GuardTarget;
  trip: GuardTrip;
}

/** What an attempt was told and who ran it: a retry after a failure has to change one of them. */
export interface AttemptShape {
  prompt: string;
  skills: readonly string[];
  runner: string;
  model: string | null;
  effort: string | null;
  /**
   * A script task's body and time limit, read as a prompt is (ADR-0035):
   * what runs is all a script's retry could change. Absent for any other task,
   * and from a shape saved before script tasks.
   */
  script?: { commands: readonly (readonly string[])[] | null; script: string | null; timeoutMs: number };
  /** A model's note for the attempt (ADR-0029): new text is a change, as a new prompt is. Absent when it had none. */
  note?: string;
}

export function attemptShape(task: Readonly<Task>): AttemptShape {
  return {
    prompt: task.prompt ?? '',
    skills: [...(task.skills ?? [])].sort(),
    runner: task.assignedRunner,
    model: task.assignedModel?.modelId ?? null,
    effort: task.assignedModel?.thinkingEffort ?? null,
    ...(task.type === 'script'
      ? { script: { commands: task.commands ?? null, script: task.script ?? null, timeoutMs: task.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS } }
      : {}),
    ...(task.type !== 'script' && task.retryNote ? { note: task.retryNote.text } : {}),
  };
}

/**
 * What the loop guards remember as plain data, saved on the plan so a daemon
 * restart does not hand an Act supervisor a fresh retry budget or forget the
 * tasks it removed (ADR-0029). Maps become records and the reported-trip set an
 * array, so it round-trips through JSON.
 */
export interface SupervisionMemorySnapshot {
  /** Retries of one task this run, by task id. */
  retries: Record<string, number>;
  /** Skips of a task the supervisor had retried, by task id: each counts against the retry limit. Absent on saves before skip. */
  skips?: Record<string, number>;
  /** What each failed task's attempt ran with, by task id. */
  failedWith: Record<string, AttemptShape>;
  /** The supervisor's own edits this run. */
  edits: EditMemory;
  /** The keys of the guard trips the user was already told of. */
  told: string[];
  /** The tasks the user stopped and has not started again. Absent on saves before it. */
  stopped?: string[];
  /** The starts asked for that have not come, by task id; see {@link AskedStart}. Absent when there are none, and on saves before it. */
  asked?: Record<string, AskedStart>;
  /** The tasks whose latest attempt neither passed nor failed, with its number, by task id. Absent when there are none, and on saves before it. */
  tried?: Record<string, number>;
  /** The number of the attempt each failed task failed at, by task id. Absent when there are none, and on saves before it, where a failure counts whatever ran since. */
  failedAt?: Record<string, number>;
}

/**
 * A start already asked for, of the attempt after number `after`: another call
 * that finds the task still waiting for it asks for the same attempt, so it is
 * not counted again. `rearmed`: the supervisor's edit put the task back to
 * run, which the run may start by itself, so the edit counts; whether anything
 * was changed is judged as the start is asked for. `let-through`: a start of
 * it passed the guards, or somebody else asked for it.
 */
export interface AskedStart {
  as: 'rearmed' | 'let-through';
  after: number;
}

/** The number of a task's latest attempt, live or ended; 0 before any ran. */
export type LatestAttempt = (task: Readonly<Task>) => number;

/** What starts one task: a task the user stopped is theirs to start, as a run they stopped is (ADR-0029). */
const STARTS_A_TASK: ReadonlySet<ExecutionCommandName> = new Set<ExecutionCommandName>(['run_task', 'retry_task', 'force_start']);

/**
 * Past `limit` retries of one task this run, a retry is refused and the task
 * is the user's. A skip of a task the supervisor retried spends the same
 * budget, so once the task is escalated the supervisor cannot skip it either:
 * retrying and then giving up are both its attempts at that task.
 */
export function retryLimit(task: GuardedTask, retried: number, limit: number, asked: 'retry' | 'skip' | 'edit' | 'add' = 'retry', skipped = 0, below = false): GuardTrip | null {
  if (retried + skipped < limit) return null;
  const times = (n: number): string => (n === 1 ? 'once' : `${n} times`);
  const spent = `${times(retried)}${skipped > 0 ? ` and skipped it ${times(skipped)}` : ''}`;
  if (asked === 'add') {
    return {
      key: `retry-limit:${normalized(task.title)}`,
      refusal: `Edit refused by the retry limit: it adds "${task.title}", work you have already retried ${spent} with no pass, the most ${below ? 'allowed' : 'your settings allow'}, and adding it again is one more try; nothing was changed. ${below ? WITHOUT_IT : 'It is escalated to the user now: tell them what you tried, and make your other edits without it.'}`,
      escalation: `Loop guard, retry limit: I tried to add "${task.title}" again, work I had retried ${spent} with no pass, and stopped. ${below ? 'I go on without it, or ask the plan above.' : 'It needs you to decide whether that work belongs in the plan.'}`,
    };
  }
  if (below) {
    return {
      key: `retry-limit:${task.id}`,
      refusal: `${asked === 'edit' ? 'Edit refused by the retry limit: it puts' : 'Refused by the retry limit: you have retried'} ${named(task)} ${asked === 'edit' ? `back to run, which you have retried ${spent}, the most allowed; nothing was changed.` : `${spent}, the most allowed.`} Do not run it again. ${WITHOUT_IT}`,
      escalation: `Loop guard, retry limit: I retried ${named(task)} ${spent}, the most allowed, and stopped. I go on without it, or ask the plan above.`,
    };
  }
  return {
    key: `retry-limit:${task.id}`,
    refusal: asked === 'skip'
      ? `Refused by the retry limit: you have retried ${named(task)} ${spent} this run, the most your settings allow, and a skip of a task you retried counts as one more. It is escalated to the user now: tell them what you tried, and leave skipping it to them.`
      : asked === 'edit' ? `Edit refused by the retry limit: it puts ${named(task)} back to run, which you have retried ${spent} this run, the most your settings allow; nothing was changed. It is escalated to the user now: tell them what you tried, and make your other edits without it.`
      : `Refused by the retry limit: you have retried ${named(task)} ${spent} this run, the most your settings allow. It is escalated to the user now: tell them what you tried, and do not retry it again.`,
    escalation: `Loop guard, retry limit: I retried ${named(task)} ${spent} this run, the most your settings allow, and stopped. It needs you: retry it, change it or skip it.`,
  };
}

/** What a stopped subplanner can still do: nobody but the plan above it is there to ask (ADR-0055 D4). */
const WITHOUT_IT = 'Finish your plan without it: skip_task it with your reason, or change what depends on it with edit_plan. Or ask the plan above with checkpoint what to do instead. If the rest cannot be done without it, end with task_complete and status "blocked".';

/** How many times in a row a resume may hit the usage limit again at once before the next is refused. */
export const RESUME_RELAPSES = 2;

/** How long after such a resume the next one is refused: the longest a task that tries by itself waits between tries. */
export const RELAPSED_RESUME_PAUSE_MS = 30 * 60_000;

/** The usage limit is still in force: resuming into it again only repeats, and the task's own wait goes on without anyone. */
function resumedIntoLimit(task: GuardedTask, resumeAt: string | undefined): GuardTrip {
  return {
    key: `resume-relapse:${task.id}`,
    refusal: `Refused: ${named(task)} hit its usage limit again right after each of its last ${RESUME_RELAPSES} resumes, so the limit still holds; nothing was changed. ${resumeAt ? `It resumes on its own at ${resumeAt}: leave it until then` : 'Leave it for half an hour'}, or move it to another runner with edit_plan.`,
    escalation: `Loop guard, usage limit: ${named(task)} hit its usage limit again right after each resume I made, so I leave it paused${resumeAt ? `. It resumes on its own at ${resumeAt}` : ' for now'}.`,
  };
}

/** A retry after a failure, with what the failed attempt was told and who ran it unchanged, is refused. */
export function identicalRetry(task: GuardedTask, failedWith: AttemptShape | undefined, now: AttemptShape, below = false): GuardTrip | null {
  if (!failedWith) return null;
  // Dropping the failed attempt's note changes nothing it was told: only new text is a change.
  const { note: failedNote, ...withoutNote } = failedWith;
  if (stable(now.note === undefined ? withoutNote : failedWith) !== stable(now)) return null;
  const same = now.note !== undefined && now.note === failedNote ? 'prompt, model and note' : 'prompt and model';
  const orElse = below ? 'or go on without it, or ask the plan above with checkpoint' : 'or tell the user';
  const refusal = now.script
    ? `Refused: ${named(task)} failed with this same body and time limit, and an unchanged retry would run the same commands. Change something or escalate: edit its "commands", "script" or "timeoutMs" with edit_plan and call retry_task again in this same reply, since an edit alone starts nothing; ${orElse}.`
    : `Refused: ${named(task)} failed with this same ${same}, and an unchanged retry would fail the same way. Change something or escalate: call retry_task from "fresh" again with a message, your note to the new attempt saying what to do differently; or edit its prompt with edit_plan, or move it to another model or runner, and call retry_task again in this same reply, since an edit alone starts nothing; ${orElse}.`;
  return {
    key: `identical-retry:${task.id}`,
    refusal,
    escalation: `Loop guard, identical retry: I tried to retry ${named(task)} unchanged after it failed, and was stopped. ${below ? 'I change something, go on without it, or ask the plan above.' : 'If I cannot say what to change, it needs you.'}`,
  };
}

/** What the supervisor's own edits did this run: the tasks it removed, and each field it changed. */
export interface EditMemory {
  /** `tries`: how often its work had been retried when it was removed short of a pass. Absent for one that never ran, and on saves before it. */
  removed: readonly { title: string; prompt: string; tries?: number }[];
  changed: readonly { taskId: string; field: string; from: string }[];
}

export function noEdits(): EditMemory {
  return { removed: [], changed: [] };
}

/** The memory after one of the supervisor's edits landed, taking the plan from `before` to `after`. */
export function recordEdit(memory: EditMemory, before: readonly Task[], after: readonly Task[]): EditMemory {
  const kept = new Map(flattenTasks([...after]).map((t) => [t.id, t]));
  const removed = flattenTasks([...before]).filter((t) => !kept.has(t.id)).map((t) => ({ title: normalized(t.title), prompt: (t.prompt ?? '').trim() }));
  const changed = flattenTasks([...before]).flatMap((was) => {
    const now = kept.get(was.id);
    return now ? editedFields(was, now).map((field) => ({ taskId: was.id, field, from: stable(was[field]) })) : [];
  });
  return { removed: [...memory.removed, ...removed], changed: [...memory.changed, ...changed] };
}

/**
 * An edit taking the plan from `before` to `after` that re-adds a task the
 * supervisor removed this run, puts a field back to what it was before the
 * supervisor's own earlier edit of it, or re-arms a skipped task, is refused.
 */
export function oscillatingEdit(memory: EditMemory, before: readonly Task[], after: readonly Task[]): GuardTrip | null {
  const was = new Map(flattenTasks([...before]).map((t) => [t.id, t]));
  for (const task of flattenTasks([...after])) {
    const prior = was.get(task.id);
    if (!prior) {
      const prompt = (task.prompt ?? '').trim();
      const removed = memory.removed.find((r) => r.title === normalized(task.title) || (prompt !== '' && r.prompt === prompt));
      if (removed) return reAdded(removed.title);
      continue;
    }
    if (prior.status === 'skipped' && task.status !== 'skipped') return unSkipped(task);
    for (const field of editedFields(prior, task)) {
      const value = stable(task[field]);
      if (memory.changed.some((c) => c.taskId === task.id && c.field === field && c.from === value)) return reverted(task, field);
    }
  }
  return null;
}

/** The fields a planner may edit that differ between two versions of one task. */
export function editedFields(before: Readonly<Task>, after: Readonly<Task>): (keyof Task)[] {
  return UPDATABLE_FIELDS.filter((field) => stable(before[field]) !== stable(after[field]));
}

function reAdded(title: string): GuardTrip {
  return {
    key: `re-add:${title}`,
    refusal: `Edit refused: it re-adds "${title}", which you removed earlier this run. Re-adding what you removed is going round in circles; nothing was changed. Escalate to the user instead.`,
    escalation: `Loop guard, oscillating edits: I tried to re-add "${title}", which I removed earlier this run, and stopped. It needs you to decide whether that task belongs in the plan.`,
  };
}

/** A skip is a decision not to wait for the task; re-arming it undoes that, and is the user's to do, as a retry of it is. */
function unSkipped(task: Readonly<Task>): GuardTrip {
  return {
    key: `un-skip:${task.id}`,
    refusal: `Edit refused: it puts "${task.title}" back to run, which was skipped. Whether a skipped task runs again is the user's to decide; nothing was changed. Tell them if it should.`,
    escalation: `Loop guard: I tried to put "${task.title}" back to run after it was skipped, and stopped. Retry it yourself if it should run again.`,
  };
}

/** A task the user stopped stays stopped until they say otherwise: a start of it is refused, whatever woke the supervisor. */
export function stoppedByUser(task: GuardedTask): GuardTrip {
  return {
    key: `user-stopped:${task.id}`,
    refusal: `Refused: the user stopped ${named(task)}, so it is theirs to start again; nothing was changed. Tell them if you think it should run.`,
    escalation: `Loop guard: I tried to start ${named(task)} after you stopped it, and was refused. Retry it yourself if it should run again.`,
  };
}

/** The same below the root, where a person's stop holds until a person or the plan above speaks to the subplanner again (ADR-0055 D20). */
export function stoppedByPerson(task: GuardedTask): GuardTrip {
  return {
    key: `person-stopped:${task.id}`,
    refusal: `Refused: a person stopped ${named(task)}, so it does not start again unless you are asked to start it; nothing was changed. Go on without it, or say in your report or a question what is missing.`,
    escalation: `Loop guard: I tried to start ${named(task)} after a person stopped it, and was refused. Message me if it should run again.`,
  };
}

function reverted(task: Readonly<Task>, field: string): GuardTrip {
  return {
    key: `revert:${task.id}:${field}`,
    refusal: `Edit refused: it changes the ${field} of "${task.title}" back to what it was before your own earlier edit. Undoing your own edits is going round in circles; nothing was changed. Escalate to the user instead.`,
    escalation: `Loop guard, oscillating edits: I tried to undo my own earlier change to the ${field} of "${task.title}", and stopped. It needs you to decide which way it should be.`,
  };
}

/** Whether `wakeUps` (times, oldest first, since the last pass) holds more than the rate allows within its window of `now`. */
export function wakeUpRateTripped(wakeUps: readonly number[], now: number, rate: WakeUpRate = WAKE_UP_RATE): boolean {
  return wakeUps.filter((at) => now - at < rate.windowMs).length > rate.max;
}

/**
 * How long a supervisor that tripped the wake-up rate pauses before it acts
 * again by itself: half an hour, doubled for each trip since the last pass,
 * four hours at most. A pause, not a lowering: a run left at Watch overnight
 * is no longer managed.
 */
export const RUNAWAY_PAUSES_MS: readonly number[] = [30 * 60_000, 60 * 60_000, 2 * 60 * 60_000, 4 * 60 * 60_000];

/** The pause for the `trips`th trip since the last pass, counted from 1. */
export function runawayPauseMs(trips: number): number {
  return RUNAWAY_PAUSES_MS[Math.min(Math.max(trips, 1), RUNAWAY_PAUSES_MS.length) - 1];
}

/**
 * What the loop guards remember while a supervisor acts, and the checks over
 * it. The session keeps one from the user's start of a run to their next: a
 * run the supervisor restarts itself, or a usage-limit reset resumes, is the
 * same stretch of supervision, or every restart would wipe the retries it
 * counts.
 */
export class SupervisionMemory {
  private retries = new Map<string, number>();
  private skips = new Map<string, number>();
  private failedWith = new Map<string, AttemptShape>();
  private edits = noEdits();
  private told = new Set<string>();
  private userStopped = new Set<string>();
  private asked = new Map<string, AskedStart>();
  /** Tasks tried without a pass or a failure, with the number of the attempt that was: a start of one is another try, but nothing says what an unchanged one would repeat. */
  private tried = new Map<string, number>();
  /** The number of the attempt each failed task failed at: a later one, still at work as its run is stopped, did not. */
  private failedAt = new Map<string, number>();
  /** How the check judged a start it let through, until the call is on record: what it finds then may have started, or ended again. */
  private judged = new Map<string, { as: 'retry' | 'resume' | 'round'; after: number }>();
  /** Resumes of a paused task, how many in a row hit the limit again at once, and on which runners. In memory: a restart at most allows them afresh. */
  private resumes = new Map<string, { at: number; relapses: number; hit: readonly string[]; open: boolean }>();

  constructor(private readonly latestAttempt: LatestAttempt = () => 0) {}

  /**
   * The command seam's check of a supervisor's call on one task. A start of a
   * task that failed in this stretch is a retry, however it is asked for; the
   * tasks a `run_plan` starts are {@link leftByRun}'s. `below`: the caller is
   * a subplanner, which no user is asked for.
   */
  check(command: ExecutionCommand, target: GuardTarget | undefined, limit: number, below = false): GuardTrip | null {
    if (target) this.judged.delete(target.task.id);
    if (target && command.command === 'stop_task') this.cutShort([target.task]);
    if (target && STARTS_A_TASK.has(command.command) && this.userStopped.has(target.task.id)) {
      return stoppedByUser({ id: target.task.id, ref: target.ref, title: target.task.title });
    }
    if (command.command === 'skip_task') {
      // A skip is how a subplanner finishes without the task, and nobody else is there to do it.
      if (below) return null;
      const retried = target ? this.retries.get(target.task.id) ?? 0 : 0;
      if (!target || retried === 0) return null;
      return retryLimit({ id: target.task.id, ref: target.ref, title: target.task.title }, retried, limit, 'skip', this.skips.get(target.task.id) ?? 0);
    }
    // Whatever command asks for it, a start of a check between rounds is its loop's next round (ADR-0045 L7).
    if (target && betweenRounds(target.task)) {
      this.judged.set(target.task.id, { as: 'round', after: this.latestAttempt(target.task) });
      return null;
    }
    const from = command.command === 'retry_task' ? command.from : undefined;
    // The attempt a call would start carries the call's note, or none: a retry clears the last one's (ADR-0029).
    const text = command.command === 'retry_task' && from !== 'session' ? command.message?.trim() : undefined;
    const retryNote = text ? { by: 'supervisor' as const, text } : undefined;
    if (!target || !this.isRetry(command.command, target.task)) return null;
    const after = this.latestAttempt(target.task);
    // The limit cut the attempt short, and nothing failed: going on is no retry.
    if (pausedOnLimit(target.task)) {
      const trip = this.resumeTrip(target) ?? (from !== 'session' ? this.unchanged(target, retryNote, below) : null);
      if (trip) return trip;
      this.resuming(target.task.id);
      this.judged.set(target.task.id, { as: 'resume', after });
      return null;
    }
    // A continue carries a new message, which is the change.
    const trip = this.retryTrip(target, limit, from !== 'session', retryNote, below);
    if (!trip) this.judged.set(target.task.id, { as: 'retry', after });
    return trip;
  }

  /**
   * Of the tasks a supervisor's `run_plan` would start, the retries a guard
   * refuses. Each is left as it is, so what never failed starts beside it: one
   * task past its limit is no reason to hold the rest of a long run.
   */
  leftByRun(starts: readonly GuardTarget[], limit: number, below = false): LeftByRun[] {
    return starts.flatMap((target) => {
      const trip = pausedOnLimit(target.task) ? this.resumeTrip(target)
        : this.didNotPass(target.task) ? this.retryTrip(target, limit, true, target.task.retryNote, below) : null;
      return trip ? [{ target, trip }] : [];
    });
  }

  /** A supervisor's `run_plan` starts these: each that failed is a retry, counted once for the attempt it gets. */
  startedByRun(starts: readonly GuardTarget[]): void {
    for (const { task } of starts) {
      if (pausedOnLimit(task)) this.resuming(task.id);
      else if (this.didNotPass(task)) this.countRetry(task);
    }
  }

  /** Whether a call that starts the task retries it: `retry_task` always, any other once it was tried and did not pass. */
  private isRetry(command: ExecutionCommandName, task: Readonly<Task>): boolean {
    return command === 'retry_task' || (command === 'run_task' && this.didNotPass(task));
  }

  /** Its latest attempt failed, or ended as neither a failure nor a pass. A retry at work as its run was stopped did neither: it is only put off. */
  private didNotPass(task: Readonly<Task>): boolean {
    const latest = this.latestAttempt(task);
    if (this.tried.get(task.id) === latest) return true;
    return this.failedWith.has(task.id) && (task.status === 'failed' || (this.failedAt.get(task.id) ?? latest) === latest);
  }

  /**
   * These end, or wait, short of a pass and a failure: the start failed, or the
   * planner stops them. A pause on a usage limit is neither its doing nor the task's.
   */
  cutShort(tasks: readonly Readonly<Task>[]): void {
    for (const task of tasks) if (!pausedOnLimit(task)) this.tried.set(task.id, this.latestAttempt(task));
  }

  private resumeTrip({ task, ref }: GuardTarget): GuardTrip | null {
    const last = this.resumes.get(task.id);
    if (!last || last.relapses < RESUME_RELAPSES || !last.hit.includes(task.assignedRunner) || Date.now() - last.at >= RELAPSED_RESUME_PAUSE_MS) return null;
    return resumedIntoLimit({ id: task.id, ref, title: task.title }, task.resumeAt);
  }

  private resuming(taskId: string): void {
    const last = this.resumes.get(taskId);
    const now = Date.now();
    const row = last && now - last.at < RELAPSED_RESUME_PAUSE_MS ? last : { relapses: 0, hit: [] };
    this.resumes.set(taskId, { at: now, relapses: row.relapses, hit: row.hit, open: true });
  }

  private unchanged({ task, ref }: GuardTarget, retryNote: Task['retryNote'], below: boolean): GuardTrip | null {
    return identicalRetry({ id: task.id, ref, title: task.title }, this.failedWith.get(task.id), attemptShape({ ...task, retryNote }), below);
  }

  private retryTrip(target: GuardTarget, limit: number, unchangedCounts: boolean, retryNote: Task['retryNote'], below: boolean): GuardTrip | null {
    const { task, ref } = target;
    const guarded = { id: task.id, ref, title: task.title };
    const asked = this.askedFor(task);
    if (asked === 'let-through') return null;
    const limited = asked ? null : retryLimit(guarded, this.retries.get(task.id) ?? 0, limit, 'retry', this.skips.get(task.id) ?? 0, below);
    return limited ?? (unchangedCounts ? this.unchanged(target, retryNote, below) : null);
  }

  /** How the start the task still waits for was asked for; one that came, however its attempt ended, was another's. */
  private askedFor(task: Readonly<Task>): AskedStart['as'] | undefined {
    const asked = this.asked.get(task.id);
    return asked && waitsToStart(task) && asked.after === this.latestAttempt(task) ? asked.as : undefined;
  }

  private ask(task: Readonly<Task>, as: AskedStart['as']): void {
    this.asked.set(task.id, { as, after: this.latestAttempt(task) });
  }

  private countRetry(task: Readonly<Task>, as: AskedStart['as'] = 'let-through'): void {
    if (this.askedFor(task) === undefined) this.retries.set(task.id, (this.retries.get(task.id) ?? 0) + 1);
    this.ask(task, as);
  }

  /** A call at the seam went through: a supervisor's retry is counted, and its skip of a task it retried. */
  done(record: ExecutionRecord, tasks: readonly Task[]): void {
    const judged = record.task && this.judged.get(record.task.id);
    if (record.task) this.judged.delete(record.task.id);
    if (record.outcome === 'done' && actorAuthority(record.actor) === 'user') {
      if (record.task && STARTS_A_TASK.has(record.command)) this.userStopped.delete(record.task.id);
      // What the user has started, or a planner for them, is no retry of the supervisor's while it waits its turn.
      const started = flattenTasks([...tasks]).filter((t) => (record.command === 'run_plan' ? this.failedWith.has(t.id) : STARTS_A_TASK.has(record.command) && t.id === record.task?.id));
      for (const task of started) if (waitsToStart(task)) this.ask(task, 'let-through');
    }
    if (!guarded(record) || record.outcome !== 'done') return;
    const { task: named } = record;
    if (record.command === 'skip_task') {
      if (named && this.retries.has(named.id)) this.skips.set(named.id, (this.skips.get(named.id) ?? 0) + 1);
      return;
    }
    const found = named ? flattenTasks([...tasks]).find((t) => t.id === named.id) : undefined;
    if (!found || judged?.as === 'resume' || judged?.as === 'round' || !(judged ? STARTS_A_TASK.has(record.command) : this.isRetry(record.command, found))) return;
    // One that waits again after its start came and went asks for nothing: its next start is another.
    if (waitsToStart(found) && !(judged && this.endedSince(found, judged.after))) return this.countRetry(found);
    // Started already: the attempt an edit or a run_plan asked for and counted, or one of its own. Its next start is another.
    const counted = this.asked.get(found.id)?.after === this.latestAttempt(found) - 1;
    if (!counted) this.retries.set(found.id, (this.retries.get(found.id) ?? 0) + 1);
    this.asked.delete(found.id);
  }

  /** Whether the attempt a call asked for has ended already, short of its runner say, as the call is on record. */
  private endedSince(task: Readonly<Task>, after: number): boolean {
    const latest = this.latestAttempt(task);
    return latest > after && this.tried.get(task.id) === latest;
  }

  /**
   * A task's attempt settled: a failure is remembered as what it ran with,
   * until the task passes. A pass ends the trouble all of this counted, so a
   * task armed again on purpose, an hourly watch, starts with none of it, and
   * the user is told of new trouble as of any.
   */
  settled(task: Readonly<Task>): void {
    this.asked.delete(task.id);
    const resumed = this.resumes.get(task.id);
    if (pausedOnLimit(task) && resumed?.open) {
      const atOnce = Date.now() - resumed.at < RELAPSE_MS;
      this.resumes.set(task.id, { ...resumed, relapses: atOnce ? resumed.relapses + 1 : 0, hit: atOnce ? [...resumed.hit, task.assignedRunner] : [], open: false });
    }
    if (task.status === 'failed') {
      this.failedWith.set(task.id, attemptShape(task));
      this.failedAt.set(task.id, this.latestAttempt(task));
    }
    if (task.status !== 'completed') return;
    this.failedWith.delete(task.id);
    this.tried.delete(task.id);
    this.resumes.delete(task.id);
    this.retries.delete(task.id);
    this.skips.delete(task.id);
    this.failedAt.delete(task.id);
    const passed = namesOf(task);
    // The work passed under this id: what an earlier task of the same work spent is over too.
    const removed = this.edits.removed.map((r) => (sameWork(passed, namesOf(r)) ? { title: r.title, prompt: r.prompt } : r));
    this.edits = { removed, changed: this.edits.changed.filter((c) => c.taskId !== task.id) };
    for (const key of this.told) if (toldOfTrouble(key, task.id)) this.told.delete(key);
  }

  /** A start that never reached its runner left the task on hold: starting it again is another try. */
  startHeld(task: Readonly<Task>): void {
    this.asked.delete(task.id);
    this.cutShort([task]);
  }

  checkEdit(before: readonly Task[], after: readonly Task[], limit: number, below = false, countsAgain = true): GuardTrip | null {
    const oscillates = below ? null : oscillatingEdit(this.edits, before, after);
    if (oscillates) return oscillates;
    for (const { task, ref, spent } of countsAgain ? this.addedAgain(before, after) : []) {
      const trip = retryLimit({ id: task.id, ref, title: task.title }, spent, limit, 'add', 0, below);
      if (trip) return trip;
    }
    const rearmed = new Set(this.rearmed(before, after).map((t) => t.id));
    for (const { task, ref } of flattenTasksWithParents([...after])) {
      if (!rearmed.has(task.id)) continue;
      const trip = retryLimit({ id: task.id, ref, title: task.title }, this.retries.get(task.id) ?? 0, limit, 'edit', this.skips.get(task.id) ?? 0, below);
      if (trip) return trip;
    }
    for (const target of this.rearmedPauses(before, after)) {
      const trip = this.resumeTrip(target);
      if (trip) return trip;
    }
    return null;
  }

  /** One of the supervisor's edits landed, or a subplanner's. */
  edited(before: readonly Task[], after: readonly Task[]): void {
    const again = this.addedAgain(before, after);
    const kept = new Set(flattenTasks([...after]).map((t) => t.id));
    const gone = flattenTasks([...before]).filter((t) => !kept.has(t.id) && this.troubled(t));
    const known = this.edits.removed.length;
    this.edits = recordEdit(this.edits, before, after);
    const removed = this.edits.removed.map((r, at) => {
      const of = at < known ? undefined : gone.find((t) => sameWork(namesOf(t), namesOf(r)));
      return of ? { ...r, tries: this.spent(of) } : r;
    });
    // Under the names it ran as too: renamed just before, it is the same work.
    const renamed = gone.flatMap((t) => this.namesOf(t).slice(1).map((name) => ({ ...name, tries: this.spent(t) })));
    this.edits = { ...this.edits, removed: [...removed, ...renamed] };
    for (const { task, spent } of again) this.retries.set(task.id, spent + 1);
    for (const { task } of this.rearmedPauses(before, after)) this.resuming(task.id);
    const was = new Map(flattenTasks([...before]).map((t) => [t.id, t]));
    for (const task of this.rearmed(before, after)) {
      // Behind work it did not wait for before, it builds on something else: that is the change an identical retry lacks.
      const waitsForMore = task.dependencies.some((id) => !was.get(task.id)?.dependencies.includes(id));
      this.countRetry(task, waitsForMore ? 'let-through' : 'rearmed');
    }
  }

  /** An edit that is not the supervisor's landed: what it re-arms is not the supervisor's retry. */
  editedByOthers(before: readonly Task[], after: readonly Task[]): void {
    for (const task of this.rearmed(before, after)) this.ask(task, 'let-through');
  }

  /** It ran, and has not passed. */
  private troubled(task: Readonly<Task>): boolean {
    return task.status !== 'completed' && (this.latestAttempt(task) > 0 || this.failedWith.has(task.id) || this.retries.has(task.id));
  }

  private spent(task: Readonly<Task>): number {
    return (this.retries.get(task.id) ?? 0) + (this.skips.get(task.id) ?? 0);
  }

  /** What a task is and was called, its own name first: an edit may have changed the title or prompt it ran with. */
  private namesOf(task: Readonly<Task>): WorkName[] {
    const was = (field: 'title' | 'prompt') => this.edits.changed.filter((c) => c.taskId === task.id && c.field === field).map((c) => String(JSON.parse(c.from) ?? ''));
    const ranWith = this.failedWith.get(task.id)?.prompt;
    return [
      ...namesOf(task),
      ...was('title').map((title) => ({ title: normalized(title), prompt: '' })),
      ...[...was('prompt'), ...(ranWith ? [ranWith] : [])].map((prompt) => ({ title: '', prompt: prompt.trim() })),
    ].filter((name) => name.title !== '' || name.prompt !== '');
  }

  /**
   * The tasks an edit adds that are work tried before under another id, by
   * title or prompt, and how often that was retried: adding it again is one
   * more try, and the new id carries the count on. One whose work passed
   * meanwhile is asked for afresh.
   */
  private addedAgain(before: readonly Task[], after: readonly Task[]): (GuardTarget & { spent: number })[] {
    const were = flattenTasks([...before]);
    const known = new Set(were.map((t) => t.id));
    return flattenTasksWithParents([...after]).flatMap(({ task, ref }) => {
      if (known.has(task.id) || task.type === 'user') return [];
      const name = namesOf(task);
      if (were.some((t) => t.status === 'completed' && sameWork(name, namesOf(t)))) return [];
      const tries = [
        ...were.filter((t) => t.status !== 'in_progress' && this.troubled(t) && sameWork(name, this.namesOf(t))).map((t) => this.spent(t)),
        ...this.edits.removed.flatMap((r) => (r.tries !== undefined && sameWork(name, namesOf(r)) ? [r.tries] : [])),
      ];
      return tries.length > 0 ? [{ task, ref, spent: Math.max(...tries) }] : [];
    });
  }

  /** The tasks an edit takes out of a usage limit's pause, to start again or on another runner, which may be at its limit too. */
  private rearmedPauses(before: readonly Task[], after: readonly Task[]): GuardTarget[] {
    const was = new Map(flattenTasks([...before]).map((t) => [t.id, t]));
    return flattenTasksWithParents([...after]).flatMap(({ task, ref }) => {
      const prior = was.get(task.id);
      const goesAgain = prior && pausedOnLimit(prior) && (waitsToStart(task) || task.assignedRunner !== prior.assignedRunner);
      return goesAgain ? [{ task: { ...task, resumeAt: prior.resumeAt }, ref }] : [];
    });
  }

  /**
   * The tasks an edit puts back to run that were tried and did not pass, which
   * a run under way starts by itself: a retry however they ended, as
   * `retry_task` is, and one of a loop's check gives it its rounds again. One
   * paused on a usage limit did not fail: an edit moves it to another runner.
   */
  private rearmed(before: readonly Task[], after: readonly Task[]): Task[] {
    const was = new Map(flattenTasks([...before]).map((t) => [t.id, t]));
    return flattenTasks([...after]).filter((now) => {
      const prior = was.get(now.id);
      if (!prior || !waitsToStart(now)) return false;
      return prior.status === 'failed' || prior.status === 'skipped' || (prior.status === 'awaiting_user' && prior.awaitingReason !== 'usage-limit');
    });
  }

  /** The user stopped this task; it is theirs to start again. */
  stopped(taskId: string): void {
    this.userStopped.add(taskId);
  }

  /** Whether the user stopped every one of these tasks and has started none again. */
  allStopped(taskIds: readonly string[]): boolean {
    return taskIds.length > 0 && taskIds.every((id) => this.userStopped.has(id));
  }

  /** Whether the user is yet to hear of this trip; true once per trip, so a model repeating a refused call is not echoed. */
  firstReport(trip: GuardTrip): boolean {
    if (this.told.has(trip.key)) return false;
    this.told.add(trip.key);
    return true;
  }

  /** The memory as plain data for the plan; see {@link SupervisionMemorySnapshot}. */
  snapshot(): SupervisionMemorySnapshot {
    return {
      retries: Object.fromEntries(this.retries),
      skips: Object.fromEntries(this.skips),
      failedWith: Object.fromEntries(this.failedWith),
      edits: { removed: [...this.edits.removed], changed: [...this.edits.changed] },
      told: [...this.told],
      ...(this.userStopped.size > 0 ? { stopped: [...this.userStopped] } : {}),
      ...(this.asked.size > 0 ? { asked: Object.fromEntries(this.asked) } : {}),
      ...(this.tried.size > 0 ? { tried: Object.fromEntries(this.tried) } : {}),
      ...(this.failedAt.size > 0 ? { failedAt: Object.fromEntries(this.failedAt) } : {}),
    };
  }

  /** Put back a save's memory, replacing whatever this held; absent is a plan saved without any. */
  restore(snapshot: SupervisionMemorySnapshot | undefined): void {
    this.forget();
    if (!snapshot) return;
    for (const [id, count] of Object.entries(snapshot.retries ?? {})) this.retries.set(id, count);
    for (const [id, count] of Object.entries(snapshot.skips ?? {})) this.skips.set(id, count);
    for (const [id, shape] of Object.entries(snapshot.failedWith ?? {})) this.failedWith.set(id, shape);
    this.edits = {
      removed: [...(snapshot.edits?.removed ?? [])],
      changed: [...(snapshot.edits?.changed ?? [])],
    };
    this.told = new Set(snapshot.told ?? []);
    this.userStopped = new Set(snapshot.stopped ?? []);
    this.asked = new Map(Object.entries(snapshot.asked ?? {}));
    this.tried = new Map(Object.entries(snapshot.tried ?? {}));
    this.failedAt = new Map(Object.entries(snapshot.failedAt ?? {}));
  }

  forget(): void {
    this.retries.clear();
    this.skips.clear();
    this.failedWith.clear();
    this.edits = noEdits();
    this.told.clear();
    this.userStopped.clear();
    this.asked.clear();
    this.tried.clear();
    this.failedAt.clear();
    this.judged.clear();
    this.resumes.clear();
  }
}

/** Whose calls the guards count: a planner's that acts by itself, not a control a person or a plan above used on its task. */
export function guarded(by: { actor: ExecutionActor['kind']; person?: true; above?: true }): boolean {
  return by.actor === 'supervisor' || (by.actor === 'subplanner' && !by.person && !by.above);
}

/** Not started yet, so whatever asks for its start asks for the same attempt. */
function waitsToStart(task: Readonly<Task>): boolean {
  return task.status === 'pending' || task.status === 'approved';
}

/** Whether a trip the user was told of is about trouble a pass of the task ends. */
function toldOfTrouble(key: string, taskId: string): boolean {
  return key === `retry-limit:${taskId}` || key === `identical-retry:${taskId}` || key === `resume-relapse:${taskId}` || key.startsWith(`revert:${taskId}:`);
}

function named(task: GuardedTask): string {
  return `task ${task.ref} "${task.title}"`;
}

/** A title and a prompt that name one piece of work, whatever id the plan holds it under; empty where a name says nothing. */
interface WorkName {
  title: string;
  prompt: string;
}

function namesOf({ title, prompt }: { title: string; prompt?: string }): WorkName[] {
  return [{ title: normalized(title), prompt: (prompt ?? '').trim() }];
}

function sameWork(one: readonly WorkName[], other: readonly WorkName[]): boolean {
  return one.some((a) => other.some((b) => (a.title !== '' && a.title === b.title) || (a.prompt !== '' && a.prompt === b.prompt)));
}

function normalized(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** A value as one string, objects with their keys in order, so two equal values read the same however they were built. */
function stable(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
