import { flattenTasks, flattenTasksWithParents, runsAsOps, type Task } from '../models/Task';
import { UNCHECKED_REASON } from '../models/settleFromLog';
import { afterAllReader } from './AfterAll';
import { continuability } from './continuation';
import { INTERRUPTED_REASON } from './VerdictEngine';

/** A task as Resume run names it: its id, how the plan numbers it ("#4", "#4.1") and its title. */
export interface ResumedTask {
  id: string;
  ref: string;
  title: string;
}

/**
 * What Resume run left for the user, and why: `script` and `ops` were cut
 * mid-way or never checked, and run again only by the user's own retry;
 * `landing` is an owed landing git refused once more; `continue` a saved
 * session that would not take the continue.
 */
export interface LeftTask extends ResumedTask {
  kind: 'script' | 'ops' | 'landing' | 'continue';
  reason: string;
  /** A landing whose read-only snapshot write was lost: landing again would complete it without that write, so only a fresh retry brings it back. */
  retryOnly?: true;
}

/**
 * What one Resume run did (ADR-0081): the owed landings it landed, the tasks
 * it continued in their saved sessions, the tasks the run it began takes up,
 * each starting as its dependencies finish, and what it left for the user.
 * `blocked` says why the run it began started nothing: a dirty checkout holds
 * it until the user stashes or runs without isolation, so `started` and
 * `continued` are empty then.
 */
export interface ResumeRunResult {
  landed: ResumedTask[];
  continued: ResumedTask[];
  started: ResumedTask[];
  left: LeftTask[];
  blocked?: string;
}

/** What a restored plan owes Resume run, read from the plan alone; live work is the caller's to leave out. */
export interface ResumePlan {
  /** Passed, with work that waits to land: Ordewell stopped before it landed, or git refused it. */
  land: ResumedTask[];
  /** Cut by the restart, with a saved native session to go on in (ADR-0018 K1). */
  resume: ResumedTask[];
  /** A script or an ops task the restart cut, or whose check it cut: never run again but by the user. */
  left: LeftTask[];
}

/** What a task continued after a restart is told before anything else. */
export const RESUME_MESSAGE = 'Ordewell restarted while you were working on this task, and your last turn was cut off before it ended. Check what is already done in your working directory, then carry on with the task from there and report it as you would have.';

const SCRIPT_CUT = 'It was cut off when Ordewell stopped, and a script is never run again by itself: look at what it did, then retry it or mark it complete.';
const OPS_CUT = 'It was cut off when Ordewell stopped, while it worked in your checkout or beyond it: look at what it did, then retry it or mark it complete.';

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
function cut(task: Readonly<Task>): boolean {
  return task.status === 'failed' && (task.verdict?.reason === INTERRUPTED_REASON || task.verdict?.reason === UNCHECKED_REASON);
}

/**
 * Sort a restored plan's tasks into what Resume run does with each (ADR-0081):
 * an owed landing is landed, a task the restart cut with a saved session goes
 * on in it, and a script or ops task it cut is left with its reason, since
 * running one again could repeat an effect outside its worktree. `live` is
 * what is running now, which nothing here touches.
 */
export function resumePlan(tasks: readonly Task[], live: (taskId: string) => boolean): ResumePlan {
  const plan: ResumePlan = { land: [], resume: [], left: [] };
  for (const { task, ref } of flattenTasksWithParents(tasks)) {
    if (live(task.id)) continue;
    const named = { id: task.id, ref, title: task.title };
    if (task.status === 'awaiting_user' && task.awaitingReason === 'landing-failed') plan.land.push(named);
    else if (!cut(task)) continue;
    else if (task.type === 'script') plan.left.push({ ...named, kind: 'script', reason: task.verdict?.reason === UNCHECKED_REASON ? UNCHECKED_REASON : SCRIPT_CUT });
    else if (runsAsOps(task)) plan.left.push({ ...named, kind: 'ops', reason: task.verdict?.reason === UNCHECKED_REASON ? UNCHECKED_REASON : OPS_CUT });
    else if (task.type === 'ai' && continuability(task).ok) plan.resume.push(named);
  }
  return plan;
}
