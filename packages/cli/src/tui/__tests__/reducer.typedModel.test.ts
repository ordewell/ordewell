import { describe, it, expect } from 'vitest';
import { initialState, reduce, type Step } from '../reducer';
import type { StepperState } from '../reducers/stepper';
import type { PickerState, TaskView, TuiState } from '../state';
import { visibleItems } from '../state';

/**
 * A model id typed into a TUI picker's filter (#483): the one row 'Use "<id>"'
 * after whatever matches, for every planner, runner and allowlist, a provider
 * with no model list (Doubao's `ep-` ids) first of all. The runner validates last.
 */
const press = (state: TuiState, name: string, char?: string): Step => reduce(state, { type: 'key', key: { name, char } });
const typeText = (state: TuiState, text: string): TuiState => [...text].reduce((s, c) => press(s, 'char', c).state, state);

const stepperOf = (state: TuiState): StepperState => {
  if (state.overlay?.kind !== 'stepper') throw new Error('expected a stepper');
  return state.overlay.stepper;
};
const pickerOf = (state: TuiState): PickerState => {
  if (state.overlay?.kind !== 'picker') throw new Error('expected a picker');
  return state.overlay.picker;
};

describe('the /planner model step, given an id typed in its filter', () => {
  const doubao = initialState({ runners: [], orchestratorModels: [], configuredProviders: ['doubao'], plannerProvider: 'doubao', orchestratorModel: '' });
  const codex = initialState({
    runners: [{ id: 'codex', name: 'Codex', enabled: true }],
    models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'openai', runners: ['codex'], variants: [] }],
    plannerProvider: 'codex',
    orchestratorModel: 'gpt-5',
  });

  it('saves it for a provider with no model list under that provider\'s prefix', () => {
    const opened = reduce(doubao, { type: 'pickPlannerModel', provider: 'doubao' }).state;
    const filtered = typeText(opened, 'ep-20260101-abcde');
    expect(stepperOf(filtered).filter).toBe('ep-20260101-abcde');

    const { state, effects } = press(filtered, 'enter');
    expect(effects).toEqual([{ type: 'setPlannerChoice', provider: 'doubao', modelId: 'doubao:ep-20260101-abcde', effort: '', notice: 'Planner: ByteDance / Doubao · ep-20260101-abcde' }]);
    expect(state.orchestratorModel).toBe('doubao:ep-20260101-abcde');
    expect(state.plannerModels.doubao).toEqual({ model: 'doubao:ep-20260101-abcde' });
  });

  // Perplexity has no model list and no runner: its step still opens on the typed id alone, and says it has no list (ADR-0089).
  it('opens for a vendor with no model list and no runner, saying it has no list, and saves a typed id', () => {
    const perplexity = initialState({ runners: [], orchestratorModels: [], configuredProviders: ['perplexity'], plannerProvider: 'perplexity', orchestratorModel: '' });
    const opened = reduce(perplexity, { type: 'pickPlannerModel', provider: 'perplexity' }).state;
    expect(stepperOf(opened).items).toEqual([expect.objectContaining({ label: 'Perplexity has no model list: type a model id to use one.', disabled: true })]);

    const { effects } = press(typeText(opened, 'sonar-pro'), 'enter');
    expect(effects).toEqual([expect.objectContaining({ type: 'setPlannerChoice', provider: 'perplexity', modelId: 'perplexity:sonar-pro' })]);
  });

  it('saves it for a coding agent as typed, after the rows that match', () => {
    const opened = reduce(codex, { type: 'pickPlannerModel', provider: 'codex' }).state;
    // The typed row follows the listed match, so Enter on the first row is still the listed model.
    expect(stepperOf(typeText(opened, 'gpt')).items.map((i) => i.id)).toEqual(['gpt-5']);

    const { effects } = press(typeText(opened, 'gpt-9'), 'enter');
    expect(effects).toEqual([{ type: 'setPlannerChoice', provider: 'codex', modelId: 'gpt-9', effort: '', notice: 'Planner: Codex · gpt-9' }]);
  });
});

describe('the allowlist picker, given an id typed in its filter', () => {
  const noList = initialState({ runners: [{ id: 'hunyuan', name: 'Tencent Hunyuan', enabled: true }], models: [] });

    it('opens for a runner whose provider has no model list, and allows the typed id under the runner prefix, the one form it starts', () => {
    const chooser = initialState({
      runners: [{ id: 'hunyuan', name: 'Tencent Hunyuan', enabled: true }],
      models: [],
      overlay: { kind: 'picker', picker: { title: 'Runner', items: [{ id: 'hunyuan', label: 'Tencent Hunyuan' }], filter: '', index: 0, multi: false, chosen: [], filterable: false, action: { kind: 'choose-allowlist-runner' } } },
    });
    const opened = press(chooser, 'enter').state;
    expect(pickerOf(opened)).toMatchObject({ title: 'Models allowed for Tencent Hunyuan', action: { kind: 'set-allowlist', runner: 'hunyuan' }, items: [] });

    const typed = typeText(opened, 'hunyuan-turbos-latest');
    expect(visibleItems(pickerOf(typed)).map((i) => i.id)).toEqual(['hunyuan:hunyuan-turbos-latest']);
    const { effects, state } = press(typed, 'enter');
    expect(effects).toEqual([{ type: 'setAllowlist', runner: 'hunyuan', modelIds: ['hunyuan:hunyuan-turbos-latest'] }]);
    expect(state.overlay).toBeNull();
  });

  it('ticks a typed id with space beside the ticks already made, as a row of its own', () => {
    const picking = initialState({
      ...noList,
      overlay: { kind: 'picker', picker: { title: 'Allowed', items: [{ id: 'a', label: 'A' }], filter: '', index: 0, multi: true, chosen: ['a'], filterable: true, typed: true, action: { kind: 'set-allowlist', runner: 'hunyuan' } } },
    });
    const typed = typeText(picking, 'zzz');
    expect(visibleItems(pickerOf(typed)).map((i) => i.id)).toEqual(['zzz']);

    const ticked = press(typed, 'char', ' ').state;
    expect(pickerOf(ticked)).toMatchObject({ filter: '', chosen: ['a', 'zzz'], items: [{ id: 'a' }, { id: 'zzz' }] });
    expect(press(ticked, 'enter').effects).toEqual([{ type: 'setAllowlist', runner: 'hunyuan', modelIds: ['a', 'zzz'] }]);

    // Enter on the typed row allows it as well.
    expect(press(typed, 'enter').effects).toEqual([{ type: 'setAllowlist', runner: 'hunyuan', modelIds: ['a', 'zzz'] }]);
  });
});

describe('a task\'s model picker, given an id typed in its filter', () => {
  const task: TaskView = { id: 'a', order: 1, title: 'First', type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'codex' };

  it('assigns the typed id to the task, which the runner checks when it starts', () => {
    const state = initialState({
      sessionId: 's1', focus: 'plan', tasks: [task],
      models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'OpenAI', runners: ['codex'], variants: [] }],
    });
    const opened = press(state, 'char', 'o').state;
    const { effects } = press(typeText(opened, 'gpt-9'), 'enter');
    expect(effects).toEqual([expect.objectContaining({
      type: 'updateTask', sessionId: 's1', taskId: 'a',
      changes: { assignedModel: expect.objectContaining({ modelId: 'gpt-9', modelLabel: 'gpt-9' }) },
    })]);
  });
});

describe('an id typed for a built-in provider runner', () => {
  // The provider runners start only <provider>:<model>: a bare `ep-` id would be refused at spawn.
  it('is allowed under the runner\'s prefix in the picker', () => {
    const chooser = initialState({
      runners: [{ id: 'doubao', name: 'ByteDance / Doubao', enabled: true }],
      models: [],
      overlay: { kind: 'picker', picker: { title: 'Runner', items: [{ id: 'doubao', label: 'ByteDance / Doubao' }], filter: '', index: 0, multi: false, chosen: [], filterable: false, action: { kind: 'choose-allowlist-runner' } } },
    });
    const opened = press(chooser, 'enter').state;
    expect(press(typeText(opened, 'ep-20260101-abc'), 'enter').effects).toEqual([{ type: 'setAllowlist', runner: 'doubao', modelIds: ['doubao:ep-20260101-abc'] }]);

  });

  it('is assigned to a task of that runner under the runner\'s prefix', () => {
    const task: TaskView = { id: 'a', order: 1, title: 'First', type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'doubao' };
    const state = initialState({ sessionId: 's1', focus: 'plan', tasks: [task], runners: [{ id: 'doubao', name: 'ByteDance / Doubao', enabled: true }], models: [] });
    const opened = press(state, 'char', 'o').state;
    const { effects } = press(typeText(opened, 'ep-20260101-abc'), 'enter');
    expect(effects).toEqual([expect.objectContaining({
      type: 'updateTask',
      changes: { assignedModel: expect.objectContaining({ modelId: 'doubao:ep-20260101-abc' }) },
    })]);
  });
});

describe('the /planner model step, once an id was typed for the planner', () => {
  const runners = [{ id: 'codex', name: 'Codex', enabled: true }];
  const models = [{ id: 'gpt-5', label: 'GPT-5', provider: 'openai', runners: ['codex'], variants: [] }];

  it('lists the saved id after the catalog\'s models and opens on it, so Enter keeps it', () => {
    const state = initialState({ runners, models, plannerProvider: 'codex', orchestratorModel: 'gpt-9-typed', plannerModels: { codex: { model: 'gpt-9-typed' } } });
    const { items, index } = stepperOf(reduce(state, { type: 'pickPlannerModel', provider: 'codex' }).state);
    expect(items.map((i) => i.id)).toEqual(['gpt-5', 'gpt-9-typed']);
    expect(items[index].id).toBe('gpt-9-typed');
  });

  it('lists the id remembered for a planner that was left, once, beside the catalog\'s', () => {
    const state = initialState({ runners, models, plannerProvider: 'claude-code', orchestratorModel: 'sonnet', plannerModels: { codex: { model: 'gpt-9-typed' } } });
    const { items, index } = stepperOf(reduce(state, { type: 'pickPlannerModel', provider: 'codex' }).state);
    expect(items.map((i) => i.id)).toEqual(['gpt-5', 'gpt-9-typed']);
    expect(items[index].id).toBe('gpt-9-typed');
  });

  it('lists it for a provider with no model list, under the name a person typed, and Enter keeps it', () => {
    const state = initialState({ runners: [], orchestratorModels: [], configuredProviders: ['doubao'], plannerProvider: 'doubao', orchestratorModel: 'doubao:ep-1' });
    const opened = reduce(state, { type: 'pickPlannerModel', provider: 'doubao' }).state;
    const { items, index } = stepperOf(opened);
    expect(items.filter((i) => !i.disabled)).toEqual([expect.objectContaining({ id: 'doubao:ep-1', label: 'ep-1' })]);
    expect(items[index].id).toBe('doubao:ep-1');
    // Kept as it is: Enter on the saved row writes nothing, and no other model is written over it.
    const { state: closed, effects } = press(opened, 'enter');
    expect(effects).toEqual([]);
    expect(closed.orchestratorModel).toBe('doubao:ep-1');
  });
});
