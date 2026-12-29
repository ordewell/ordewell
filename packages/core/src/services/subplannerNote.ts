import type { TokenLimit } from '../models/TokenLimit';
import { andList } from './modeRefusal';
import type { GlobalRunSettings } from './runSettingsDefaults';
import { limitTokens, SUBPLANNER_AT_WORK } from './runSettingsText';

/**
 * The one note to a person who may pay per token that subplanners are on
 * (ADR-0055 D22), one wording for every surface. Pure, so a renderer may hold
 * it; whether this computer still owes it is `claimSubplannerNote`'s to say.
 * Nothing waits for its answer.
 */
export const SUBPLANNER_NOTE_TITLE = 'Subplanners are on';
export const SUBPLANNER_NOTE_KEEP = 'OK';
export const SUBPLANNER_NOTE_OFF = 'Turn subplanners off';
/** What the note says once its second choice is saved. */
export const SUBPLANNER_OFF_TITLE = 'Subplanners are off';
export const SUBPLANNER_OFF_TEXT = `${SUBPLANNER_AT_WORK} Other open sessions keep theirs.`;

/** "May": a key can be free or prepaid, and only its vendor knows. The settings row shows this sentence alone. */
export const perTokenLine = (names: readonly string[]): string => `${andList(names)} may be billed per token.`;

export const subplannerNoteText = (names: readonly string[], limit: TokenLimit): string =>
  `They can use many tokens, and ${perTokenLine(names)} ${limit === null ? 'They have no limit.' : `Each one stops and asks you at ${limitTokens(limit)}.`}`;

/** A runner as its surface lists it, with what its host said of its billing. */
export interface BilledRunner { id: string; name: string; enabled: boolean; perToken?: boolean }

/** The runners that are on and may be billed per token. */
export const perTokenRunners = <R extends BilledRunner>(runners: readonly R[]): R[] => runners.filter((r) => r.enabled && r.perToken === true);

/** The runners the note is about as things stand: none while subplanners are off or not offered, since there is nothing to say then. */
export function subplannerNoteAbout<R extends BilledRunner>(run: Pick<GlobalRunSettings, 'delegationTokens'>, offered: boolean, runners: readonly R[]): R[] {
  return offered && run.delegationTokens > 0 ? perTokenRunners(runners) : [];
}
