import { resumeOwed, type LeftTask, type ResumedTask, type ResumeRunResult } from '@ordewell/core';
import { allTasksOf } from './utils/tasks';

const tasks = (n: number): string => `${n} ${n === 1 ? 'task' : 'tasks'}`;
const list = (items: readonly ResumedTask[]): string[] => items.map(({ ref, title }) => `  ${ref} "${title}"`);

/**
 * The commands a left task's lines name, worded for the surface: `retry` runs
 * a task again fresh, and `resume` is Resume run, which lands a kept landing
 * again without running anything.
 */
export interface ResumeRunCommands {
  retry: (ref: string) => string;
  resume: string;
}

/**
 * What one Resume run did, for the TUI's `/resume-run` and `ordewell
 * resume-run` alike (ADR-0081): each part it did, then the tasks it left for
 * the user with why and the command to run each again. `commands` words those
 * for the surface. The hash of a task's number is dropped from it, since a
 * shell reads a word that starts with `#` as a comment.
 */
export function resumeRunLines(result: ResumeRunResult, commands: ResumeRunCommands): string[] {
  const { landed, continued, started, queued = [], left, blocked } = result;
  const lines: string[] = [];
  if (landed.length > 0) {
    lines.push(`Landed the kept work of ${tasks(landed.length)}, without running ${landed.length === 1 ? 'it' : 'them'} again:`, ...list(landed));
  }
  if (continued.length > 0) {
    lines.push(`Continuing ${tasks(continued.length)} in ${continued.length === 1 ? 'its' : 'their'} saved ${continued.length === 1 ? 'session' : 'sessions'}:`, ...list(continued));
  }
  if (queued.length > 0) {
    lines.push(`As many tasks as the limit allows are running. Next, once one ends, ${queued.length === 1 ? 'this one continues' : 'these continue'}:`, ...list(queued));
  }
  if (started.length > 0) {
    lines.push(`Started the run: ${tasks(started.length)} ${started.length === 1 ? 'starts' : 'start'} as ${started.length === 1 ? 'its' : 'their'} dependencies finish:`, ...list(started));
  }
  // A dirty checkout held the run it began: nothing of it started.
  if (blocked) lines.push(blocked);
  else if (lines.length === 0) lines.push(left.length > 0 ? 'Nothing was left to resume by itself.' : 'Nothing was left to resume.');
  if (left.length > 0) {
    lines.push(`Not run again (${left.length}), for you to decide:`);
    for (const task of left) lines.push(...leftLines(task, commands));
  }
  return lines;
}

/**
 * A landing's work passed and is kept: Resume run lands it again without a
 * model turn, and a retry is a fresh attempt. One whose write was lost is
 * offered only the retry: landing it again would complete it without that write.
 */
function leftLines({ ref, title, kind, reason, retryOnly }: LeftTask, { retry, resume }: ResumeRunCommands): string[] {
  const again = retry(ref.replace(/^#/, ''));
  const how = kind !== 'landing'
    ? [`    To run it again: ${again}`]
    : retryOnly
      ? [`    To run it fresh: ${again}`]
      : [`    To land it again, without running it: ${resume}`, `    To run it fresh instead: ${again}`];
  return [`  ${ref} "${title}" (${kind})`, `    ${reason}`, ...how];
}

/** Said when a session opened from disk owes work, so the person meets Resume run where they are. */
export const OWES_RESUME_NOTE = 'Work was left owed when it stopped: /resume-run lands it, picks up what was cut off and lists what is left for you.';

/** Whether a restored plan owes Resume run anything to do or to say, by the rule the daemon acts on. */
export function owesResume(plan: unknown): boolean {
  if (typeof plan !== 'object' || plan === null) return false;
  return resumeOwed(allTasksOf(plan as Record<string, unknown>));
}
