import { rootFrame, type PickedRunners, type RunnerView, type TuiState } from '../state';
import type { Effect, Step } from './shared';

/**
 * The enabled-runner list belongs to a session (ADR-0086). Every toggle and
 * every read names the one on screen. With no session yet, a toggle is held for
 * the one the first message opens and sent with it: the daemon keeps it only as
 * the default, which another client can move before that message goes.
 */

export type RunnerChange = { runner: string; enabled: boolean };

type RunnerEffect = Extract<Effect, {
  type: 'loadRunners' | 'setRunnerEnabled' | 'setRunners' | 'addAccount' | 'renameAccount' | 'removeAccount' | 'plannerLogin' | 'accountLogin';
}>;

/** The effects that read or change the list, so each needs to say whose. */
const NAMED = new Set<Effect['type']>([
  'loadRunners', 'setRunnerEnabled', 'setRunners', 'addAccount', 'renameAccount', 'removeAccount', 'plannerLogin', 'accountLogin',
]);

const isRunnerEffect = (effect: Effect): effect is RunnerEffect => NAMED.has(effect.type);

export const changesOf = (effect: Extract<Effect, { type: 'setRunnerEnabled' | 'setRunners' }>): RunnerChange[] =>
  effect.type === 'setRunners' ? effect.changes : [{ runner: effect.runner, enabled: effect.enabled }];

/** The daemon's rows as the held toggles leave them. */
export function withPickedRunners(rows: RunnerView[], picked: PickedRunners | null): RunnerView[] {
  if (!picked) return rows;
  return rows.map((row) => ({ ...row, enabled: picked[row.id] ?? row.enabled }));
}

export function nameRunnerSession(result: Step): Step {
  if (!result.effects.some((effect) => isRunnerEffect(effect) || effect.type === 'startConversation')) return result;
  let { state } = result;
  const sessionId = rootFrame(state).sessionId;
  const effects = result.effects.map((effect): Effect => {
    if (effect.type === 'startConversation') {
      // With no toggle held the daemon seeds the session with the default itself.
      if (!state.pickedRunners || state.runners.length === 0) return effect;
      const enabledRunners = withPickedRunners(state.runners, state.pickedRunners).filter((r) => r.enabled).map((r) => r.id);
      return { ...effect, enabledRunners };
    }
    if (!isRunnerEffect(effect)) return effect;
    // A pick still held while its session opens takes later toggles too, for the retry a refused opening makes.
    if ((effect.type === 'setRunnerEnabled' || effect.type === 'setRunners') && (!sessionId || state.pickedRunners)) {
      state = holdPick(state, changesOf(effect));
    }
    return sessionId ? { ...effect, sessionId } : effect;
  });
  return { state, effects };
}

function holdPick(state: TuiState, changes: readonly RunnerChange[]): TuiState {
  const pickedRunners: PickedRunners = { ...state.pickedRunners };
  for (const { runner, enabled } of changes) pickedRunners[runner] = enabled;
  return { ...state, pickedRunners, runners: withPickedRunners(state.runners, pickedRunners) };
}

/** A toggle the daemon refused goes to no session; its row is the daemon's again on the next read. */
export function runnerPickRefused(state: TuiState, changes: readonly RunnerChange[]): TuiState {
  if (!state.pickedRunners) return state;
  const left = Object.entries(state.pickedRunners).filter(([runner]) => !changes.some((change) => change.runner === runner));
  return { ...state, pickedRunners: left.length > 0 ? Object.fromEntries(left) : null };
}
