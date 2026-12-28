import type { Task } from './Task';

/** A stop a landing itself came to that git did not make: the repos its task did not declare, or those whose run snapshot was written (ADR-0014). */
export type RepoStop =
  | { cause: 'undeclared'; repos: readonly string[] }
  | { cause: 'lost-write'; repos: readonly string[] };

/**
 * Why a passed task's *Landing* waits (`landing-failed`): Ordewell stopped
 * before it (ADR-0081), one of {@link RepoStop}, or git refused it (ADR-0013).
 * A stopped one can name the `later` stop of a landing its conflict's resolver
 * brought, since only landing the kept work drops the mark of the crash.
 */
export type LandingStop =
  | { cause: 'cut-short'; later?: RepoStop }
  | RepoStop
  | { cause: 'git-refused' };

/**
 * The one reading of why a task's landing waits, and of which cause goes
 * first; undefined for a task whose landing does not wait. Each reader
 * switches on it with no default, so a new cause compiles only once every
 * reader has words for it.
 */
export function landingStop(task: Readonly<Pick<Task, 'status' | 'awaitingReason' | 'verdict'>>): LandingStop | undefined {
  if (task.status !== 'awaiting_user' || task.awaitingReason !== 'landing-failed') return undefined;
  const repos = repoStop(task.verdict);
  if (task.verdict?.landingCutShort) return { cause: 'cut-short', ...(repos ? { later: repos } : {}) };
  return repos ?? { cause: 'git-refused' };
}

function repoStop(verdict: Task['verdict']): RepoStop | undefined {
  if (verdict?.undeclaredWrites?.length) return { cause: 'undeclared', repos: verdict.undeclaredWrites };
  if (verdict?.lostSnapshotWrites?.length) return { cause: 'lost-write', repos: verdict.lostSnapshotWrites };
  return undefined;
}
