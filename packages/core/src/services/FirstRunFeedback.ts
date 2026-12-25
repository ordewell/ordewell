import { closeSync, existsSync, openSync, writeSync } from 'fs';
import { join } from 'path';
import { globalDataDir } from '../utils/globalDataDir';
import { ensurePrivateDir } from '../utils/privateFile';
import { everyTaskPassed, type ExecutionSummary } from './SessionMessage';

/**
 * The first-run feedback notice (ADR-0075): once per machine, when the first
 * run has ended and Ordewell has clearly been useful ({@link feedbackDue}), a
 * surface a person is at asks how it went. It sends nothing; only an action
 * the person picks opens a browser.
 */

/**
 * Beside the version check's `version-check.json` in `globalDataDir()`, shared
 * by every surface on the machine, but a file of its own: a release that
 * rewrites that file keeps only the fields it knows (ADR-0048), which would
 * show this notice again.
 */
const STATE_FILE = 'first-run-feedback.json';

/**
 * CI services set `CI`, most to `true`, some to their own name; only a value
 * that says no keeps a run there interactive.
 */
export const inCi = (env: Record<string, string | undefined>): boolean => !/^(|0|false|no)$/i.test(env.CI?.trim() ?? '');

/** Read as the version check reads `ORDEWELL_NO_VERSION_CHECK` (ADR-0048). */
export const truthy = (value: string | undefined): boolean => /^(1|true|yes)$/i.test(value?.trim() ?? '');

/** What a Session knows once a run has ended. */
export interface FeedbackFacts {
  summary: ExecutionSummary;
  /** A task's changes are in the user's branch by a merge, by Ordewell or by hand. */
  merged: boolean;
  /** Something waits for the person: an escalation, an approval, a merge, a paused planner. */
  waiting: boolean;
}

/**
 * Whether an ended run is one to ask about: nothing of it failed or waits for
 * the person, and either changes of it were merged, whatever its other tasks
 * did, or every task passed, which is all a run that merges nothing by design
 * can show (shared mode, research and ops tasks).
 */
export function feedbackDue({ summary, merged, waiting }: FeedbackFacts): boolean {
  return !waiting && summary.failed === 0 && summary.blocked === 0 && (merged || everyTaskPassed(summary));
}

export interface FirstRunFeedbackOptions {
  /**
   * Whether a person is at this surface: false for no TTY, piped output, a
   * headless command or a test's window, where a notice is noise in a log.
   */
  interactive: boolean;
  env?: Record<string, string | undefined>;
  /** Where the record lives; `globalDataDir()` by default. */
  stateDir?: string;
  now?: () => number;
}

/** Whether this machine has been asked already, by any surface. */
export const feedbackAsked = (stateDir: string): boolean => existsSync(join(stateDir, STATE_FILE));

/**
 * Whether this surface shows the notice now, at a moment a Session called due
 * ({@link feedbackDue}). True at most once per machine: the claim is the
 * record, written before anything is shown, so whatever the person then does,
 * and whichever surface showed it, no surface shows it again. Never throws.
 */
export function claimFirstRunFeedback(options: FirstRunFeedbackOptions): boolean {
  const env = options.env ?? process.env;
  if (!options.interactive || inCi(env) || truthy(env.ORDEWELL_NO_FEEDBACK_NOTICE)) return false;
  const dir = options.stateDir ?? globalDataDir();
  const shownAt = new Date((options.now ?? Date.now)()).toISOString();
  try {
    ensurePrivateDir(dir);
    // Created exclusively: two surfaces ending runs together cannot both
    // create it, and any file already there, readable or not, was a claim.
    // One that cannot be written is not shown either, since nothing would
    // then stop it at every run.
    const fd = openSync(join(dir, STATE_FILE), 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ shownAt }, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}
