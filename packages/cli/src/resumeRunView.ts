import { resumePlan, type LeftTask, type ResumedTask, type ResumeRunResult } from '@ordewell/core';
import { allTasksOf } from './utils/tasks';

const tasks = (n: number): string => `${n} ${n === 1 ? 'task' : 'tasks'}`;
const list = (items: readonly ResumedTask[]): string[] => items.map(({ ref, title }) => `  ${ref} "${title}"`);

/**
 * What one Resume run did, for the TUI's `/resume-run` and `ordewell
 * resume-run` alike (ADR-0081): each part it did, then the tasks it left for
 * the user with why and the command to run each again. `retry` words that
 * command for the surface. The hash of a task's number is dropped from it,
 * since a shell reads a word that starts with `#` as a comment.
 */
export function resumeRunLines(result: ResumeRunResult, retry: (ref: string) => string): string[] {
  const { landed, continued, started, left } = result;
  const lines: string[] = [];
  if (landed.length > 0) {
    lines.push(`Landed the kept work of ${tasks(landed.length)}, without running ${landed.length === 1 ? 'it' : 'them'} again:`, ...list(landed));
  }
  if (continued.length > 0) {
    lines.push(`Continuing ${tasks(continued.length)} in ${continued.length === 1 ? 'its' : 'their'} saved ${continued.length === 1 ? 'session' : 'sessions'}:`, ...list(continued));
  }
  if (started.length > 0) {
    lines.push(`Started the run: ${tasks(started.length)} ${started.length === 1 ? 'starts' : 'start'} as ${started.length === 1 ? 'its' : 'their'} dependencies finish:`, ...list(started));
  }
  if (lines.length === 0) lines.push(left.length > 0 ? 'Nothing was left to resume by itself.' : 'Nothing was left to resume.');
  if (left.length > 0) {
    lines.push(`Not run again (${left.length}), for you to decide:`);
    for (const task of left) lines.push(...leftLines(task, retry));
  }
  return lines;
}

function leftLines({ ref, title, kind, reason }: LeftTask, retry: (ref: string) => string): string[] {
  return [`  ${ref} "${title}" (${kind})`, `    ${reason}`, `    To run it again: ${retry(ref.replace(/^#/, ''))}`];
}

/** Said when a session opened from disk owes work, so the person meets Resume run where they are. */
export const OWES_RESUME_NOTE = 'Work was left owed when it stopped: /resume-run lands it, picks up what was cut off and lists what is left for you.';

/** Whether a restored plan owes Resume run anything to do or to say, by the rule the daemon acts on. */
export function owesResume(plan: unknown): boolean {
  if (typeof plan !== 'object' || plan === null) return false;
  const owed = resumePlan(allTasksOf(plan as Record<string, unknown>), () => false);
  return owed.land.length + owed.resume.length + owed.left.length > 0;
}
