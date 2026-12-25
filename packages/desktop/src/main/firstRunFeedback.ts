import { claimShareHint, globalEnvFile, type ShareHintOptions } from '@ordewell/core';
import { withSavedSwitches } from './savedSwitches';

// The notice takes nothing from the page, so core's claim is main's as it is.
export { claimFirstRunFeedback } from '@ordewell/core';

/**
 * The environment the notice and the share hint read: the app's own, with
 * `ORDEWELL_NO_FEEDBACK_NOTICE` filled in from `~/.ordewell/.env` where the
 * app was launched without it, as the version check reads its switches
 * (ADR-0075, ADR-0087). `CI` is read from the launch alone.
 */
export function feedbackNoticeEnv(env: Record<string, string | undefined> = process.env, file: string = globalEnvFile()): Record<string, string | undefined> {
  return withSavedSwitches(['ORDEWELL_NO_FEEDBACK_NOTICE'], env, file, ['CI']);
}

/**
 * Whether the window that saw a run's work merged says the hint to
 * `ordewell report`, once per workspace. Main holds the claim, as it holds the
 * first-run notice's in core's record for the machine, and checks what a page
 * sends: a path, as a string.
 */
export function claimShareHintForWindow(raw: unknown, options: Omit<ShareHintOptions, 'workspace'>): boolean {
  return typeof raw === 'string' && raw !== '' && raw.length <= 4096 && claimShareHint({ ...options, workspace: raw });
}
