import { SUBPLANNER_NOTE_TITLE, subplannerLimit, subplannerNoteAbout, subplannerNoteText, type RunnersResponse } from '@ordewell/core';
import type { ApiClient } from './apiClient';

/**
 * The note on subplanners (ADR-0055 D22) as a command prints it, to stderr: as a
 * runner is switched on, or as planning starts. Only for a person at the
 * terminal, so a script's output is what it was and its reader still gets the
 * note elsewhere. It never fails or holds up the command.
 */
export async function printSubplannerNote(api: Pick<ApiClient, 'getSettings' | 'claimSubplannerNote'>, runners: RunnersResponse['runners'], interactive = process.stderr.isTTY === true && process.stdin.isTTY === true): Promise<void> {
  if (!interactive || !runners.some((r) => r.perToken)) return;
  try {
    const { run, delegationOffered } = await api.getSettings();
    const about = subplannerNoteAbout(run, delegationOffered === true, runners);
    if (about.length === 0 || !(await api.claimSubplannerNote(about.map((r) => r.id)))) return;
    console.error(`${SUBPLANNER_NOTE_TITLE}. ${subplannerNoteText(about.map((r) => r.name), subplannerLimit(run))} Fine as it is. Turn them off: ordewell delegation off. Change the limit: ordewell delegation 100M.`);
  } catch {
    // The note is not what the command was asked for.
  }
}
