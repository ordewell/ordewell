import type { SupervisorLevel } from '../models/Execution';
import type { TokenLimit } from '../models/TokenLimit';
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
 * How many levels a tree may open below the root (ADR-0055 D19): the run
 * setting's default and the cap no node passes, refused past it rather than
 * dropped. A setting is at least 1, so a tree turned on can always delegate.
 */
export const DEPTH_LIMIT = { default: 2, hard: 4 } as const;

/**
 * Run settings that were removed: the most delegated tasks in a plan and tasks
 * in a child plan, limits over a plan's whole life (ADR-0055 D19). A saved one
 * is dropped, and one an older client still sends is taken and ignored.
 */
export const RETIRED_RUN_SETTINGS: readonly string[] = ['delegatedTasksPerPlan', 'tasksPerChildPlan'];

/**
 * The least budget a planner may write for a delegated task (ADR-0055 D19): its
 * subplanner's own planning, a few million tokens since every call is charged
 * its whole context, and twice the session reserve, for its turns and its first
 * task. Any less was spent planning, and the child ended blocked having run nothing.
 */
export const MIN_DELEGATED_TOKENS = 3_000_000;

/**
 * The limit of each subplanner until the person sets another (ADR-0055 D19):
 * the default's, and what turning Subplanners on again offers where none was kept.
 */
export const SUGGESTED_LIMIT = 200_000_000;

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
   * The token limit of each main subplanner, for it and everything below it
   * (ADR-0055 D21, ADR-0056 M5); 0 is delegation off. Above 0 while
   * {@link delegationUnlimited} holds too, so a client that does not know that
   * choice still reads delegation as on. {@link subplannerLimit} reads the two.
   */
  delegationTokens: number;
  /**
   * No limit, a choice of its own (ADR-0056 M5). It turns nothing on by itself:
   * `delegationTokens` 0 is off whatever this says. A write of a number above 0
   * that does not name this takes it back, since that is the number chosen.
   */
  delegationUnlimited: boolean;
  /**
   * The last budget the user entered, or the default until they enter one,
   * kept while delegation is off so turning it on again asks for no number.
   * It never turns delegation on.
   */
  delegationBudget: number;
  /** How many levels a tree may open below the root plan (ADR-0055 D19). Kept, like the budget, while delegation is off. */
  delegationDepth: number;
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
  delegationTokens: SUGGESTED_LIMIT,
  delegationUnlimited: false,
  delegationBudget: SUGGESTED_LIMIT,
  delegationDepth: DEPTH_LIMIT.default,
};

/** The person's limit for each main subplanner while delegation is on: null for the one who chose none, and never 0, which is off. */
export function subplannerLimit({ delegationTokens, delegationUnlimited }: Pick<GlobalRunSettings, 'delegationTokens' | 'delegationUnlimited'>): TokenLimit {
  return delegationUnlimited ? null : delegationTokens;
}
