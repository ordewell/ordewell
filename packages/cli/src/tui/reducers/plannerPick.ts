import { sessionPlannerChoiceOf, type SessionPlannerChoice } from '@ordewell/core';
import { rootFrame, type PickedPlanner, type TuiState } from '../state';
import type { Effect, Step } from './shared';

/**
 * The planner choice belongs to a session (ADR-0085). Every settings write
 * names the one on screen, so a pick changes it alone and the answer carries
 * its planner, not the default's. With no session yet, a pick is held for the
 * one the first message opens: the daemon keeps it only as the default, which
 * another client can move before that message goes.
 */

export type PickEffect = Extract<Effect, { type: 'setPlanner' | 'setPlannerChoice' }>;

type SettingsWrite = Extract<Effect, { type: 'setPlanner' | 'setPlannerChoice' | 'setApiKey' | 'setSearchBackend' | 'setAllowlist' }>;

const isPick = (effect: Effect): effect is PickEffect => effect.type === 'setPlanner' || effect.type === 'setPlannerChoice';

const writesSettings = (effect: Effect): effect is SettingsWrite =>
  isPick(effect) || effect.type === 'setApiKey' || effect.type === 'setSearchBackend' || effect.type === 'setAllowlist';

/** `/planner <id>` leaves the model and effort to the daemon, which says what they became once it took the pick. */
export const pickOf = (effect: PickEffect): PickedPlanner =>
  effect.type === 'setPlanner' ? { provider: effect.provider } : { provider: effect.provider, model: effect.modelId, effort: effect.effort };

/** A blank model is left out, so the daemon recalls the one remembered for that planner. */
function asRequested(picked: PickedPlanner): SessionPlannerChoice | undefined {
  const choice = sessionPlannerChoiceOf(picked);
  return choice && !choice.model ? { provider: choice.provider } : choice;
}

export function namePlannerSession(result: Step): Step {
  if (!result.effects.some((effect) => writesSettings(effect) || effect.type === 'startConversation')) return result;
  let { state } = result;
  const sessionId = rootFrame(state).sessionId;
  const effects = result.effects.map((effect): Effect => {
    if (effect.type === 'startConversation') {
      const planner = state.pickedPlanner ? asRequested(state.pickedPlanner) : undefined;
      return planner ? { ...effect, planner } : effect;
    }
    if (!writesSettings(effect)) return effect;
    if (sessionId) return { ...effect, sessionId };
    if (isPick(effect)) state = { ...state, pickedPlanner: { ...pickOf(effect), before: state.pickedPlanner } };
    return effect;
  });
  return { state, effects };
}

/** With no session, the planner shown is the one the next starts with: a held pick stands over the default. */
export function showPickedPlanner(state: TuiState): TuiState {
  const picked = state.pickedPlanner;
  if (!picked || state.sessionId) return state;
  return {
    ...state,
    plannerProvider: picked.provider,
    orchestratorModel: picked.model ?? state.orchestratorModel,
    plannerEffort: picked.effort ?? state.plannerEffort,
    // Worded against who the default plans with, so it says nothing of another pick.
    unusedPlanningKey: picked.provider === state.plannerProvider ? state.unusedPlanningKey : '',
  };
}

const holds = (state: TuiState, pick: PickedPlanner): boolean =>
  state.pickedPlanner?.provider === pick.provider && state.pickedPlanner.model === pick.model && state.pickedPlanner.effort === pick.effort;

/** The daemon took a held pick, and `planner` is what it made of it; one picked since keeps its place. */
export function pickAccepted(state: TuiState, pick: PickedPlanner, planner: PickedPlanner): TuiState {
  return holds(state, pick) ? { ...state, pickedPlanner: { ...planner, before: state.pickedPlanner?.before ?? null } } : state;
}

/** A refused pick goes to no session: the one held before it, if any, is held again. */
export function pickRefused(state: TuiState, pick: PickedPlanner): TuiState {
  if (!holds(state, pick)) return state;
  const before = state.pickedPlanner?.before;
  return { ...state, pickedPlanner: before ? { ...before, before: null } : null };
}
