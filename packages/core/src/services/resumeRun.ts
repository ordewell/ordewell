import { flattenTasks, flattenTasksWithParents, pausedOnLimit, resumesOnItsOwn, runsAsOps, waitsOnFailedTurn, type Task } from '../models/Task';
import { INTERRUPTED_REASON, UNCHECKED_REASON } from '../models/cutReasons';
import { afterAllReader } from './AfterAll';
import { continuability } from './continuation';

/** A task as Resume run names it: its id, how the plan numbers it ("#4", "#4.1") and its title. */
export interface ResumedTask {
  id: string;
  ref: string;
  title: string;
}

/**
 * What Resume run left for the user, and why: `script` and `ops` were cut
 * mid-way, never checked or waiting on the user, and run again only by the
 * user's own retry; `landing` is an owed landing git refused once more;
 * `continue` a saved session that would not take the continue; `waiting` a
 * task that waited on the user's answer; `stopped` one they had stopped.
 */
export interface LeftTask extends ResumedTask {
  kind: 'script' | 'ops' | 'landing' | 'continue' | 'waiting' | 'stopped';
  reason: string;
  /** A landing whose read-only snapshot write was lost: landing again would complete it without that write, so only a fresh retry brings it back. */
  retryOnly?: true;
}

/**
 * What one Resume run did (ADR-0081): the owed landings it landed, the tasks
 * it continued in their saved sessions, the tasks the run it began takes up,
 * each starting as its dependencies finish, with those whose saved session
 * could not be taken up and so started afresh, and what it left for the user.
 * `blocked` says why the run it began started nothing: a dirty checkout holds
 * it until the user says how it starts, or git cannot commit here, so
 * `started` and `continued` are empty then.
 */
export interface ResumeRunResult {
  landed: ResumedTask[];
  continued: ResumedTask[];
  started: ResumedTask[];
  /** Cut by the restart too, and past the limit of tasks at once: each goes on in its saved session as a slot frees, ahead of what has not begun. */
  queued?: ResumedTask[];
  left: LeftTask[];
  blocked?: string;
}

/** What a restored plan owes Resume run, read from the plan alone; live work is the caller's to leave out. */
export interface ResumePlan {
  /** Passed, with work that waits to land: Ordewell stopped before it landed, or git refused it. */
  land: ResumedTask[];
  /** Cut by the restart, or paused on what a wait fixes, with a saved session, or a child plan, to go on in (ADR-0018 K1, ADR-0055 D17). */
  resume: ResumedTask[];
  /** Cut by the restart with nothing saved to go on in: it starts over in the run, as Execute starts it. */
  restart: ResumedTask[];
  /** A script or an ops task the restart cut, or whose check it cut: never run again but by the user. */
  left: LeftTask[];
  /** What was the user's to answer before the restart, and what they had stopped: still theirs, so no run takes it up. */
  theirs: LeftTask[];
}

/** What a task continued after a restart is told before anything else. */
export const RESUME_MESSAGE = 'Ordewell restarted while you were working on this task, and your last turn was cut off before it ended. Check what is already done in your working directory, then carry on with the task from there and report it as you would have.';

const SCRIPT_CUT = 'It was cut off when Ordewell stopped, and a script is never run again by itself: look at what it did, then retry it or mark it complete.';
const OPS_CUT = 'It was cut off when Ordewell stopped, while it worked in your checkout or beyond it: look at what it did, then retry it or mark it complete.';

const WAITED = 'It was waiting for you when Ordewell stopped, and what it ran in is gone, so an answer has nothing to reach: open it to see what it asked, then retry it, skip it or mark it complete.';
const FILES_CHANGED = 'It is waiting for you to look at the tracked files it changed: retry it, skip it or mark it complete.';
const EFFECT_PAUSED = 'It was paused part-way, and it works in your checkout or beyond it: look at what it did, then resume it, retry it or mark it complete.';
const STOPPED = 'It was stopped before it ended, so it stays stopped: continue it, retry it or mark it complete.';
const SCRIPT_STOPPED = 'It ran before and is back to not started, and a script is never run again by itself: look at what it did, then retry it or mark it complete.';

/**
 * The tasks that need one of `left`, however far down: they cannot start
 * while it waits on the user, so Resume run says none of them started.
 */
export function heldBehind(tasks: readonly Task[], left: ReadonlySet<string>): Set<string> {
  const all = flattenTasks([...tasks]);
  const depsOf = afterAllReader(all);
  const held = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const task of all) {
      if (held.has(task.id) || left.has(task.id)) continue;
      if (depsOf(task).some((dep) => left.has(dep) || held.has(dep))) {
        held.add(task.id);
        grew = true;
      }
    }
  }
  return held;
}

/** The restart cut it: failed as interrupted, or passed with the check of the checkout it worked in never run. */
export function cut(task: { readonly status: string; readonly verdict?: { readonly reason?: string } | null }): boolean {
  return task.status === 'failed' && (task.verdict?.reason === INTERRUPTED_REASON || task.verdict?.reason === UNCHECKED_REASON);
}

/**
 * A Continue of it never got a runner going, so it goes on in the session it
 * still has: only such a start leaves one on a task with no verdict that no
 * Stop put back. A fresh start would leave its files on a branch.
 */
function neverContinued(task: Readonly<Task>): boolean {
  return task.type === 'ai' && !!task.runnerSessionId && !task.verdict && (task.status === 'failed' || task.status === 'pending') && !stopped(task);
}

/**
 * Stopped, and not readied by an Execute since. A script keeps no ledger, only
 * the number of the attempt it ran, which says no more than that it ran and is
 * back to not started: that is enough to leave it to the user.
 */
function stopped(task: Readonly<Task>): boolean {
  return task.status === 'pending' && (task.type === 'script' ? task.scriptAttempt !== undefined : task.attemptUsage?.at(-1)?.outcome === 'stopped');
}

/** Why a script or an ops task that waits on the user is theirs, whatever it waits for. */
function effectWaits(task: Readonly<Task>): string {
  if (task.awaitingReason === 'files-changed') return FILES_CHANGED;
  return pausedOnLimit(task) || waitsOnFailedTurn(task) ? EFFECT_PAUSED : WAITED;
}

/**
 * Sort a restored plan's tasks into what Resume run does with each (ADR-0081):
 * an owed landing is landed; a task the restart cut goes on in its saved
 * session, or its child plan, and starts over only with neither; a script or
 * ops task it cut is left with its reason, since running one again could
 * repeat an effect outside its worktree; and what waited on the user, or was
 * stopped by them, stays theirs. A conflict is in none: the run repairs it, as
 * Execute's does. `live` is what is running now or already asked to start,
 * which nothing here touches; so with a pause that ends by itself.
 */
export function resumePlan(tasks: readonly Task[], live: (taskId: string) => boolean): ResumePlan {
  const plan: ResumePlan = { land: [], resume: [], restart: [], left: [], theirs: [] };
  for (const { task, ref } of flattenTasksWithParents(tasks)) {
    if (task.type === 'user' || live(task.id) || resumesOnItsOwn(task)) continue;
    const named = { id: task.id, ref, title: task.title };
    const effect = task.type === 'script' ? 'script' as const : runsAsOps(task) ? 'ops' as const : null;
    const waits = task.status === 'awaiting_user' && task.awaitingReason !== 'conflict';
    if (waits && task.awaitingReason === 'landing-failed') plan.land.push(named);
    else if (stopped(task)) plan.theirs.push({ ...named, kind: 'stopped', reason: effect === 'script' ? SCRIPT_STOPPED : STOPPED });
    else if (effect && cut(task)) plan.left.push({ ...named, kind: effect, reason: task.verdict?.reason === UNCHECKED_REASON ? UNCHECKED_REASON : effect === 'script' ? SCRIPT_CUT : OPS_CUT });
    else if (effect && waits) plan.theirs.push({ ...named, kind: effect, reason: effectWaits(task) });
    else if (cut(task) || neverContinued(task) || (waits && (task.awaitingReason === 'question-lost' || pausedOnLimit(task) || waitsOnFailedTurn(task)))) {
      const goesOn = continuability(task);
      if (goesOn.ok) plan.resume.push(named);
      // A fresh start would discard its child plan, with all that landed there (ADR-0055 D15).
      else if (task.type === 'delegated' && task.runnerSessionId) plan.left.push({ ...named, kind: 'continue', reason: goesOn.reason });
      else if (cut(task)) plan.restart.push(named);
    } else if (waits) plan.theirs.push({ ...named, kind: 'waiting', reason: WAITED });
  }
  return plan;
}

/** Whether a restart left Resume run anything to land, go on with or list, so a surface offers it: what was already the user's is no reason to. */
export function resumeOwed(tasks: readonly Task[]): boolean {
  const { land, resume, restart, left } = resumePlan(tasks, () => false);
  return land.length + resume.length + restart.length + left.length > 0;
}
