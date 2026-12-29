import { SUBPLANNER_NOTE_TITLE, subplannerLimit, subplannerNoteAbout, subplannerNoteText } from '@ordewell/core';
import { rootFrame, type TuiState } from '../state';
import type { Step } from './shared';

/** The note's two choices where there is no button: leaving it is the first, and this opens the second. */
const NOTE_CHOICES = 'Fine as it is, or turn them off or change the limit: /settings subplanners';

/**
 * The note to who may pay per token that subplanners are on (ADR-0055 D22), as
 * the terminal shows it: a line in the conversation, like the first-run
 * feedback notice. It is asked for as a session opens, or as a runner it is
 * about is switched on, and never later in a run: whoever started it may have
 * left. Whether this computer still owes it is the daemon's to say.
 */
export function oweSubplannerNote(before: TuiState, result: Step): Step {
  const { state } = result;
  const { runners, runSettings, delegationOffered, runnersKnown, runSettingsKnown } = state;
  if (!runnersKnown || !runSettingsKnown) return result;
  if (runners === before.runners && runSettings === before.runSettings && before.runSettingsKnown && rootFrame(state).sessionId === rootFrame(before).sessionId) return result;
  const root = rootFrame(state).sessionId ?? '';
  const judged = state.subplannerNote.judged;
  const about = subplannerNoteAbout(runSettings, delegationOffered, runners);
  const switchedOn = judged === root && about.some(({ id }) => before.runners.some((r) => r.id === id && !r.enabled));
  const owed = judged !== root || switchedOn || rootFrame(state).status === 'idle';
  const fresh = owed && about.some(({ id }) => !state.subplannerNote.asked.includes(id));
  if (!fresh) return judged === root ? result : { ...result, state: { ...state, subplannerNote: { ...state.subplannerNote, judged: root } } };
  const ids = about.map(({ id }) => id);
  const message = `${SUBPLANNER_NOTE_TITLE}. ${subplannerNoteText(about.map(({ name }) => name), subplannerLimit(runSettings))} ${NOTE_CHOICES}`;
  return {
    state: { ...state, subplannerNote: { judged: root, asked: [...state.subplannerNote.asked, ...ids] } },
    effects: [...result.effects, { type: 'subplannerNote', runners: ids, message }],
  };
}
