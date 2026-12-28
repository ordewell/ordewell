import type { TokenLimit } from '../models/TokenLimit';
import type { EscalationOption } from './escalations';
import { limitTokens } from './runSettingsText';

/**
 * The one question of a token limit the person set for a subplanner (ADR-0056
 * M5), as every surface puts it. It reads as a yes or a no on purpose: a client
 * from before it shows a checkpoint's Approve and Reject under it, and each
 * still says what it does.
 */
export function limitQuestionText(title: string, limit: TokenLimit): string {
  const reached = limit === null ? 'the token limit it had' : `your limit of ${limitTokens(limit)} for one subplanner`;
  return `"${title}" reached ${reached}. Its work is saved and waits for you. Let it go on with the same amount again? If not, it stops here and reports what is done.`;
}

/** Its two answers, under a checkpoint's own ids: what an older client sends back means the same. */
export const LIMIT_OPTIONS: readonly EscalationOption[] = [
  { id: 'approve', label: 'Continue' },
  { id: 'reject', label: 'Stop here' },
];

/** Why nobody but the person may touch what waits on them: a planner at any level, whatever its autonomy, and what it starts for itself. */
export const limitIsTheirs = (task: string): string =>
  `${task} waits for the user at the token limit they set for one subplanner, and only they can answer that, or change what waits on it. Nothing was changed: go on with your other tasks.`;
