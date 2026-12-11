import { SELF_REPO } from './repoPath';
import type { RepoGroupLayout } from '../interfaces/IWorktreeIsolation';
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
