import { SELF_REPO } from './repoPath';
import type { RepoGroupLayout } from '../interfaces/IWorktreeIsolation';
import type { Task } from '../models/Task';
import type { SkillLookup } from './taskSkills';

/**
 * Where the run's tasks will work: `false` in the shared workspace root;
 * otherwise each in its own worktree of every repo of the group (ADR-0013,
 * ADR-0014), which is what decides if tasks on the same file must be ordered.
 */
export type IsolatedExecution = false | RepoGroupLayout;

/**
 * Whether `repos` is a folder of repositories isolated together, rather than
 * the lone repository that is the whole workspace: only in a group does a
 * change task declare which repos it writes (ADR-0014).
 */
export function isRepoGroup(repos: readonly string[]): boolean {
  return !(repos.length === 1 && repos[0] === SELF_REPO);
}

/**
 * The repos of `group` a task's work may land in: those a change task
 * declares, in a repo group (ADR-0014). Undefined where nothing limits it:
 * outside a group, or a task that declares none, as one planned before
 * `repos` existed did. An ops or manual task's list limits nothing.
 */
export function declaredWrites(task: Pick<Task, 'type' | 'ops' | 'repos'>, group: readonly string[]): readonly string[] | undefined {
  if (!isRepoGroup(group) || task.type !== 'ai' || task.ops || !task.repos?.length) return undefined;
  return task.repos;
}

/** Why a task that wrote repos it does not declare lands none of its work, as a landing error reads. */
export function undeclaredWritesError(undeclared: readonly string[], declared: readonly string[]): string {
  return `it wrote ${undeclared.join(', ')}, which ${undeclared.length === 1 ? 'is' : 'are'} not among the repos it declares (${declared.join(', ')})`;
}

/**
 * Why a task lands none of its work when the run's read-only snapshot of a
 * repo it read was written (ADR-0014): no file says which task that had it
 * wrote it, and the snapshot was taken again without the write, so none of
 * it is kept.
 */
export function snapshotWritesError(written: readonly string[]): string {
  return `${snapshotWrittenWords(written)}, which no file tells apart; the snapshot was taken again without that write, so none of it is kept`;
}

/** A landing stopped on a written run snapshot, as a wait on it says: "the run's read-only snapshot of web was written while it read it, by it or by another task that read it too". */
export function snapshotWrittenWords(written: readonly string[]): string {
  const them = written.length === 1 ? 'it' : 'them';
  return `the run's read-only snapshot of ${written.join(', ')} was written while it read ${them}, by it or by another task that read ${them} too`;
}

/** A landing stopped on repos the task did not declare, as a wait on it says, which git never refused: "it wrote web, which is not among its repos". */
export function undeclaredWritesWords(undeclared: readonly string[]): string {
  return `it wrote ${undeclared.join(', ')}, which ${undeclared.length === 1 ? 'is' : 'are'} not among its repos`;
}

/** The repos a plan's tasks are held to: none where they share the workspace root. */
export function layoutRepos(isolated: IsolatedExecution | undefined): readonly string[] | undefined {
  return isolated ? isolated.repos : undefined;
}

export interface PlannerModes {
  autonomousDefault: boolean;
  /** Not a toggle: a fact about the run. */
  isolatedExecution: IsolatedExecution;
  /**
   * Where the run's tasks will look their skills up (ADR-0024), also a fact
   * about the run. A plan attaching a planner skill is refused against it,
   * and a coding agent's submit_plan call is refused in its turn rather than
   * accepted and then failed. Absent: the plan is not checked.
   */
  taskSkills?: SkillLookup;
  /**
   * How many tasks the run starts at once (`maxParallelSessions`), a fact
   * about the run like the two above. No step reads it now: a wide one-shot
   * plan's slices are never merged toward it (ADR-0072 R7). No prompt reads it.
   */
  parallelLimit?: number;
}

export const DEFAULT_PLANNER_MODES: PlannerModes = {
  autonomousDefault: false,
  isolatedExecution: false,
};

/** The planner mode set before the run's isolation is known. */
export function plannerModesFrom(autonomousDefault: boolean): PlannerModes {
  return {
    autonomousDefault,
    isolatedExecution: false,
  };
}
