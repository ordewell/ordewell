import type { SupervisorLevel } from '../models/Execution';
import { TRIM_AFTER_DAYS } from './leftoverWords';

/*
 * Pure on purpose: no file system, no process. The desktop's renderer reads
 * these through `plan-utils` to restore defaults, so the values it restores
 * are the very ones the service falls back to and no surface keeps a copy.
 */

/** Retries an Act supervisor may make of one task in a run when the plan sets none. */
export const DEFAULT_SUPERVISOR_RETRY_LIMIT = 2;

/**
 * Reads a wake-up turn may make when the plan sets none. A supervisor reads
 * to explain a failure — the task, its log, its diff, a neighbour's — and a
 * wake-up has no user message to keep it short (ADR-0029).
 */
export const DEFAULT_WAKE_UP_READ_BUDGET = 12;

/**
 * The planner's own reads in one turn, while the read limit is on, as it is
 * unless turned off: the calls and the kilobytes their results held,
 * whichever runs out first (ADR-0068).
 */
export const DEFAULT_PLANNER_READ_LIMIT = { calls: 10, kb: 60 } as const;

/** A fresh install starts Guarded: its first plan runs each runner's safe mode and asks before risky effects. */
export const DEFAULT_AUTONOMOUS_MODE = false;

/**
 * The shape of a tree, by ADR-0055 D19: each a run setting's default and the
 * cap no node passes, refused past it rather than dropped. A setting is at
 * least 1, so a tree turned on can always delegate one level.
 */
export const SHAPE_LIMITS = {
  depth: { default: 2, hard: 4 },
  delegatedTasks: { default: 8, hard: 30 },
  tasksPerPlan: { default: 30, hard: 100 },
} as const;

/**
 * The least budget a delegated task may ask (ADR-0055 D19): its subplanner's
 * own planning, a few million tokens since every call is charged its whole
 * context, and twice the session reserve, for its turns and its first task.
 * Any less was spent planning, and the child ended blocked having run nothing.
 */
export const MIN_DELEGATED_TOKENS = 3_000_000;

/**
 * What one attempt typically spends, cache reads included, to judge a child's
 * plan against its budget as it is written: over this repository's own
 * sessions the median was 2.3 to 3.8 million by runner, and an investigation or
 * a review, which reads far more, came to about 8 million.
 */
export const TYPICAL_ATTEMPT_TOKENS = 3_000_000;
export const TYPICAL_REVIEW_TOKENS = 8_000_000;

/** The shortest log cleanup interval: a week. */
export const MIN_LOG_CLEANUP_DAYS = 7;

/** The longest log cleanup interval: ten years. */
export const MAX_LOG_CLEANUP_DAYS = 3650;

/** The fewest days an unused session is kept before it is deleted: a typo such as 9 is refused, not acted on. */
export const MIN_SESSION_DELETION_DAYS = 30;

/** The most days an unused session is kept before it is deleted: ten years. */
export const MAX_SESSION_DELETION_DAYS = 3650;

/** The days a surface offers as the user turns deletion on; the setting's own default is off. */
export const SUGGESTED_SESSION_DELETION_DAYS = 90;

/** What a root's shape limits are read from: depth below the root, delegated tasks in any one plan, tasks in a child plan. */
export interface TreeShape {
  depth: number;
  delegatedTasks: number;
  tasksPerPlan: number;
}

/** How a run is started, watched and merged: the user's, not a plan's (ADR-0030). */
export interface GlobalRunSettings {
  supervisorLevel: SupervisorLevel;
  mergeAtGatesAutomatically: boolean;
  /** End the commits Ordewell writes with a `Planned-with: Ordewell` trailer (ADR-0013). */
  plannedWithTrailer: boolean;
  /** Whether Claude Code tasks and subplanners load the claude.ai connectors of the user's account (ADR-0028). */
  tasksUseClaudeAiConnectors: boolean;
  /** Days an unused session keeps its raw logs; 0 turns cleanup off. */
  logCleanupDays: number;
  /** Days an unused session is kept before the whole of it is deleted; 0, the default, never deletes one. */
  sessionDeletionDays: number;
  /** Start a plan when the planner submits it, approved as if the user had pressed Execute. */
  autorun: boolean;
  /** Retries an Act supervisor may make of one task in a run (a loop guard). */
  supervisorRetryLimit: number;
  /** Reads a wake-up turn may make, in place of a user message's caps. */
  wakeUpReadBudget: number;
  /**
   * The token budget of a delegation tree (ADR-0055 D21, ADR-0056 M5); 0 is
   * delegation off. One value, so delegation is never on with no budget.
   */
  delegationTokens: number;
  /**
   * The last budget the user entered, kept while delegation is off so turning
   * it on again asks for nothing. 0 is none yet: the first enable takes a
   * number from the user, never a default. It never turns delegation on.
   */
  delegationBudget: number;
  /** How many levels a tree may open below the root plan (ADR-0055 D19). Kept, like the budget, while delegation is off. */
  delegationDepth: number;
  /** How many delegated tasks any one plan in a tree may hold (D19). */
  delegatedTasksPerPlan: number;
  /** How many tasks a child plan may hold; a root plan has no such limit (D19). */
  tasksPerChildPlan: number;
}

export const RUN_SETTINGS_DEFAULTS: Readonly<GlobalRunSettings> = {
  supervisorLevel: 'watch',
  mergeAtGatesAutomatically: false,
  plannedWithTrailer: true,
  tasksUseClaudeAiConnectors: false,
  logCleanupDays: TRIM_AFTER_DAYS,
  sessionDeletionDays: 0,
  autorun: false,
  supervisorRetryLimit: DEFAULT_SUPERVISOR_RETRY_LIMIT,
  wakeUpReadBudget: DEFAULT_WAKE_UP_READ_BUDGET,
  delegationTokens: 0,
  delegationBudget: 0,
  delegationDepth: SHAPE_LIMITS.depth.default,
  delegatedTasksPerPlan: SHAPE_LIMITS.delegatedTasks.default,
  tasksPerChildPlan: SHAPE_LIMITS.tasksPerPlan.default,
};
