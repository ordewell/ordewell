import { stripVTControlCharacters } from 'node:util';
import { describe, it, expect } from 'vitest';
import { initialState, reduce } from '../reducer';
import { pickerItemsFor, plannerModelItems } from '../reducers/pickers';
import { render } from '../render';
import type { TuiState } from '../state';
import { normalizeCatalog } from '../../catalog';

/*
 * A planner is offered only what it can start (ADR-0060): Kimi Code plans on a
 * key alone, so its `kimi login` models are task models and no planner's pick.
 */

const refusal = 'Kimi Code plans in Ordewell only on a provider key Ordewell holds. Save one with /key-set (OpenRouter, for one).';
const signIn = { modelId: 'sign-in:kimi-code/k2', modelLabel: 'kimi k2', variants: [] as { id: string; label: string }[], plannerRefusal: refusal };
const onKey = { modelId: 'moonshotai/kimi-k3', modelLabel: 'Kimi K3', variants: [] };

function stateWith(models: typeof signIn[] | (typeof signIn | typeof onKey)[], over: Partial<TuiState> = {}, plannerErrors?: Record<string, string>): TuiState {
  const catalog = normalizeCatalog({ models, modelsByRunner: { 'kimi-code': models }, ...(plannerErrors ? { plannerErrors } : {}) });
  const base = initialState({
    runners: [{ id: 'kimi-code', name: 'Kimi Code', enabled: true }],
    plannerProvider: 'kimi-code',
    ...over,
  });
  return reduce(base, { type: 'modelsLoaded', ...catalog }).state;
}

const rows = (state: TuiState) => plannerModelItems(state, 'kimi-code', state.orchestratorModel)
  .map((i) => ({ id: i.id, label: i.label, disabled: !!i.disabled }));

describe('the /planner model step of a planner that plans only on a key', () => {
  it('lists only what its planner can start, while a task is still offered both', () => {
    const state = stateWith([signIn, onKey]);
    expect(rows(state)).toEqual([{ id: 'moonshotai/kimi-k3', label: 'Kimi K3', disabled: false }]);
    expect(pickerItemsFor(state, { kind: 'set-allowlist', runner: 'kimi-code' }).map((i) => i.id)).toEqual(['sign-in:kimi-code/k2', 'moonshotai/kimi-k3']);
  });

  it('says why it has none to choose and what to do, not that a refresh would help', () => {
    const state = stateWith([signIn], {}, { 'kimi-code': refusal });
    expect(plannerModelItems(state, 'kimi-code', '')).toEqual([
      { id: '', label: 'No kimi-code model can plan', detail: refusal, disabled: true },
    ]);
  });

  it('shows a saved model it cannot start as such, beside the ones it can', () => {
    const state = stateWith([signIn, onKey], { orchestratorModel: 'sign-in:kimi-code/k2' });
    const items = plannerModelItems(state, 'kimi-code', state.orchestratorModel);
    expect(items[0]).toEqual({ id: 'sign-in:kimi-code/k2', label: 'Saved: sign-in:kimi-code/k2 cannot plan', detail: refusal, selected: true });
    expect(items.slice(1).map((i) => [i.id, i.selected])).toEqual([['moonshotai/kimi-k3', false]]);
  });

  it('keeps naming the saved model where it has none to choose either', () => {
    const state = stateWith([signIn], { orchestratorModel: 'sign-in:kimi-code/k2' }, { 'kimi-code': refusal });
    expect(plannerModelItems(state, 'kimi-code', state.orchestratorModel).map((i) => i.label)).toEqual([
      'Saved: sign-in:kimi-code/k2 cannot plan',
      'No kimi-code model can plan',
    ]);
  });

  it('marks a saved sign-in model the list no longer names, signed out or not yet discovered', () => {
    for (const models of [[onKey], []]) {
      const state = stateWith(models, { orchestratorModel: 'sign-in:kimi-code/gone', plannerKnown: true, runnersKnown: true, providersKnown: true, rows: 40, cols: 160 });
      expect(plannerModelItems(state, 'kimi-code', state.orchestratorModel)[0]).toMatchObject({ label: 'Saved: sign-in:kimi-code/gone cannot plan', detail: expect.stringContaining('not on its own sign-in') });
      expect(stripVTControlCharacters(render(state).join('\n'))).toContain('sign-in:kimi-code/gone (cannot plan)');
    }
  });

  it('does not call a planner with no model it can start ready on its agent default', () => {
    const state = stateWith([signIn], { orchestratorModel: '', plannerKnown: true, runnersKnown: true, providersKnown: true, rows: 40, cols: 160 }, { 'kimi-code': refusal });
    const frame = stripVTControlCharacters(render(state).join('\n'));
    expect(frame).not.toContain('agent default');
    expect(frame).toContain('Kimi Code · no model to choose');
  });

  /** `/planner`, then Enter on each step until the picker closes, collecting what it would write. */
  const enterThrough = (state: TuiState) => {
    let step = reduce({ ...state, editor: { ...state.editor, text: '/planner', cursor: 8 } }, { type: 'key', key: { name: 'enter' } });
    const writes = [];
    for (let i = 0; i < 4 && step.state.overlay?.kind === 'stepper'; i++) {
      step = reduce(step.state, { type: 'key', key: { name: 'enter' } });
      writes.push(...step.effects.filter((effect) => effect.type === 'setPlannerChoice'));
    }
    return { state: step.state, writes };
  };

  it('keeps a saved model it cannot start through Enter on every step of /planner', () => {
    const withEfforts = { ...signIn, variants: [{ id: 'high', label: 'High' }] };
    for (const models of [[withEfforts, onKey], [signIn], [onKey]]) {
      const { state, writes } = enterThrough(stateWith(models, {
        orchestratorModel: 'sign-in:kimi-code/k2',
        // An earlier pick it remembers must not take the saved model's place either.
        plannerModels: { 'kimi-code': { model: 'moonshotai/kimi-k3' } },
      }));
      expect(writes).toEqual([]);
      expect(state.orchestratorModel).toBe('sign-in:kimi-code/k2');
      expect(state.overlay).toBeNull();
    }
  });

  it('writes another model once the user picks it over the saved one', () => {
    const state = stateWith([signIn, onKey], { orchestratorModel: 'sign-in:kimi-code/k2' });
    let step = reduce({ ...state, editor: { ...state.editor, text: '/planner', cursor: 8 } }, { type: 'key', key: { name: 'enter' } });
    step = reduce(step.state, { type: 'key', key: { name: 'enter' } });
    step = reduce(step.state, { type: 'key', key: { name: 'down' } });
    step = reduce(step.state, { type: 'key', key: { name: 'enter' } });
    expect(step.effects).toContainEqual(expect.objectContaining({ type: 'setPlannerChoice', provider: 'kimi-code', modelId: 'moonshotai/kimi-k3' }));
  });

  it('marks the saved model on the setup screen rather than showing another in its place', () => {
    const state = stateWith([signIn, onKey], { orchestratorModel: 'sign-in:kimi-code/k2', plannerKnown: true, runnersKnown: true, providersKnown: true, rows: 40, cols: 160 });
    const frame = stripVTControlCharacters(render(state).join('\n'));
    expect(frame).toContain('sign-in:kimi-code/k2 (cannot plan)');
  });
});
