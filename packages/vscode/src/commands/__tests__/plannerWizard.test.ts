import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlannerModelMemory, plannerModelName, type DiscoveredModel, type PlannerModelStore } from '@ordewell/core';
import { __quickPicks, __resetQuickPicks, window, type FakeQuickPick } from '../../test/vscode.mock';
import { runPlannerWizard, type PlannerWizardDeps } from '../plannerWizard';
import { recallPlannerModel } from '../../plan/PlannerModelSwitch';
import type { PlannerBackend } from '@ordewell/ui/protocol';

const CLAUDE: PlannerBackend = { id: 'claude-code', label: 'Claude Code', kind: 'harness', runner: 'claude-code', usable: true };
const CODEX: PlannerBackend = { id: 'codex', label: 'Codex', kind: 'harness', runner: 'codex', usable: false, reason: 'codex is not installed' };
const OPENROUTER: PlannerBackend = { id: 'openrouter', label: 'OpenRouter', kind: 'vendor', usable: true };

function model(modelId: string, modelLabel: string, variantIds: string[] = []): DiscoveredModel {
  return { modelId, modelLabel, variants: variantIds.map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) })) };
}

const OPUS = model('claude-opus-5-5', 'Claude Opus 5.5', ['low', 'high']);
const HAIKU = model('claude-haiku-5-5', 'Claude Haiku 5.5');

function memoryOf(entries: Record<string, { model: string; effort?: string }> = {}): PlannerModelMemory {
  const store = { ...entries };
  const backing: PlannerModelStore = {
    getPlannerModel: (p) => store[p],
    setPlannerModel: (p, e) => { if (e) store[p] = e; else delete store[p]; },
  };
  return new PlannerModelMemory(backing);
}

function makeDeps(overrides: Partial<PlannerWizardDeps> = {}): PlannerWizardDeps {
  const memory = memoryOf();
  return {
    current: () => ({ provider: 'claude-code', model: '', effort: '' }),
    plannerBackends: async () => [CLAUDE, CODEX, OPENROUTER],
    modelsForRunner: async () => [OPUS, HAIKU],
    vendorModels: async () => [{ id: 'z-ai/glm-4.6', label: 'GLM 4.6' }, { id: 'deepseek/v4', label: 'DeepSeek V4' }],
    recall: (provider, harness, vendor) => recallPlannerModel(memory, provider, harness, vendor),
    applyChoice: vi.fn(async () => {}),
    ...overrides,
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The picker currently on screen, once the wizard has had a chance to build its next step. */
async function step(): Promise<FakeQuickPick> {
  await flush();
  return __quickPicks[__quickPicks.length - 1];
}

const info = window.showInformationMessage as unknown as ReturnType<typeof vi.fn>;
const warn = window.showWarningMessage as unknown as ReturnType<typeof vi.fn>;

const labels = (qp: FakeQuickPick) => qp.items.map((i) => (i as { label: string }).label);

beforeEach(() => {
  __resetQuickPicks();
  info.mockClear();
  warn.mockClear();
});

describe('/planner wizard: harness path', () => {
  it('walks Harness → Model → Effort and applies once on the last accept', async () => {
    const deps = makeDeps();
    const done = runPlannerWizard(deps);

    let qp = await step();
    expect([qp.step, qp.totalSteps]).toEqual([1, 3]);
    expect(labels(qp)).toEqual(['Claude Code', 'OpenRouter']);
    qp.__accept(0);

    qp = await step();
    expect(qp.step).toBe(2);
    expect(labels(qp)).toEqual(['Agent default', 'Claude Opus 5.5', 'Claude Haiku 5.5']);
    expect(deps.applyChoice).not.toHaveBeenCalled();
    qp.__accept(1);

    qp = await step();
    expect(qp.step).toBe(3);
    expect(labels(qp)).toEqual(['Runner default', 'Low', 'High']);
    expect(deps.applyChoice).not.toHaveBeenCalled();
    qp.__accept(2);
    await done;

    expect(deps.applyChoice).toHaveBeenCalledOnce();
    expect(deps.applyChoice).toHaveBeenCalledWith('claude-code', 'claude-opus-5-5', 'high');
    expect(info).toHaveBeenCalledWith('Planner: Claude Code · Claude Opus 5.5 · High effort');
  });

  it('skips the effort step for a model with no variants', async () => {
    const deps = makeDeps();
    const done = runPlannerWizard(deps);

    (await step()).__accept(0);
    const qp = await step();
    expect(qp.totalSteps).toBe(3);
    qp.__accept(2);
    await done;

    expect(__quickPicks).toHaveLength(1);
    expect(deps.applyChoice).toHaveBeenCalledOnce();
    expect(deps.applyChoice).toHaveBeenCalledWith('claude-code', 'claude-haiku-5-5', '');
    expect(info).toHaveBeenCalledWith('Planner: Claude Code · Claude Haiku 5.5');
  });

  // An agent with no model picked plans with its own default: a working choice, not a gap (F6).
  it('offers the agent\'s own default first, highlighted while no model is picked, and applies it with no model', async () => {
    const deps = makeDeps();
    const done = runPlannerWizard(deps);

    (await step()).__accept(0);
    const qp = await step();
    expect((qp.activeItems[0] as { label: string }).label).toBe('Agent default');
    qp.__accept();
    await done;

    expect(deps.applyChoice).toHaveBeenCalledWith('claude-code', '', '');
    expect(info).toHaveBeenCalledWith('Planner: Claude Code · Agent default');
  });

  it('still lets an agent whose catalog is empty plan with its own default, instead of giving up', async () => {
    const deps = makeDeps({ modelsForRunner: async () => [] });
    const done = runPlannerWizard(deps);

    (await step()).__accept(0);
    const qp = await step();
    expect(labels(qp)).toEqual(['Agent default']);
    qp.__accept();
    await done;

    expect(warn).not.toHaveBeenCalled();
    expect(deps.applyChoice).toHaveBeenCalledWith('claude-code', '', '');
  });
});

describe('/planner wizard: vendor path', () => {
  it('is two steps — a vendor has no effort levels', async () => {
    const deps = makeDeps();
    const done = runPlannerWizard(deps);

    (await step()).__accept(1);
    const qp = await step();
    expect([qp.step, qp.totalSteps]).toEqual([2, 2]);
    expect(labels(qp)).toEqual(['GLM 4.6', 'DeepSeek V4']);
    qp.__accept(1);
    await done;

    expect(deps.applyChoice).toHaveBeenCalledOnce();
    expect(deps.applyChoice).toHaveBeenCalledWith('openrouter', 'deepseek/v4', '');
    expect(info).toHaveBeenCalledWith('Planner: OpenRouter · DeepSeek V4');
  });
});

// A vendor whose list did not load is still a planner: the step says why, keeps
// the saved model and takes a typed id, as the chat and terminal pickers do (#549 review F1, F2).
describe('/planner wizard: a vendor whose model list did not load', () => {
  const SAVED = '~deepseek/deepseek-flash-latest';
  const failed = (overrides: Partial<PlannerWizardDeps> = {}) => makeDeps({
    plannerBackends: async () => [CLAUDE, OPENROUTER],
    current: () => ({ provider: 'openrouter', model: SAVED, effort: '' }),
    vendorModels: async () => [],
    vendorListing: () => ({ error: 'getaddrinfo ENOTFOUND openrouter.ai' }),
    ...overrides,
  });

  it('goes on to the model step, keeping the saved model and naming the cause, instead of ending', async () => {
    const deps = failed();
    const done = runPlannerWizard(deps);
    (await step()).__accept(1);
    const qp = await step();

    expect(warn).not.toHaveBeenCalled();
    expect(qp.step).toBe(2);
    expect(qp.items.map((i) => i.description)).toEqual([SAVED]);
    expect((qp.activeItems[0] as { description?: string }).description).toBe(SAVED);
    expect(qp.placeholder).toContain("Couldn't load models for OpenRouter: getaddrinfo ENOTFOUND openrouter.ai.");
    qp.__accept();
    await done;

    expect(deps.applyChoice).toHaveBeenCalledWith('openrouter', SAVED, '');
  });

  it('opens there when started on that vendor, and takes an id typed in the box', async () => {
    const deps = failed({ current: () => ({ provider: 'openrouter', model: '', effort: '' }) });
    const done = runPlannerWizard(deps, { start: 'openrouter' });
    const qp = await step();

    expect(warn).not.toHaveBeenCalled();
    expect(qp.step).toBe(2);
    expect(labels(qp)).toEqual([]);
    qp.__type('z-ai/glm-4.6');
    expect(labels(qp)).toEqual(['Use "z-ai/glm-4.6"']);
    qp.__accept(0);
    await done;

    expect(deps.applyChoice).toHaveBeenCalledWith('openrouter', 'z-ai/glm-4.6', '');
  });

  it('says a list offered from before the failure is that list, since when, and why reloading it failed', async () => {
    const loadedAt = new Date();
    loadedAt.setHours(9, 5, 0, 0);
    const deps = failed({
      vendorModels: async () => [{ id: 'z-ai/glm-4.6', label: 'GLM 4.6' }],
      vendorListing: () => ({ error: 'HTTP 503', staleSince: loadedAt.getTime() }),
    });
    const done = runPlannerWizard(deps);
    (await step()).__accept(1);
    const qp = await step();

    expect(labels(qp)).toEqual(['GLM 4.6', plannerModelName('openrouter', SAVED)]);
    expect(qp.placeholder).toMatch(/^⚠ Showing OpenRouter's model list from .+: reloading it failed: HTTP 503\./);
    qp.__escape();
    await done;
  });

  it('says nothing of a list that loaded', async () => {
    const deps = makeDeps({ vendorListing: () => undefined });
    const done = runPlannerWizard(deps);
    (await step()).__accept(1);
    const qp = await step();

    expect(qp.placeholder).toBe('Pick the planner model for OpenRouter');
    qp.__escape();
    await done;
  });
});

describe('/planner wizard: leaving', () => {
  it('Back returns to the previous step with the earlier choice still highlighted', async () => {
    const deps = makeDeps({ modelsForRunner: async () => [HAIKU, OPUS] });
    const done = runPlannerWizard(deps);

    (await step()).__accept(0);
    let qp = await step();
    expect(qp.buttons).toHaveLength(1);
    qp.__accept(2);
    qp = await step();
    expect(qp.step).toBe(3);
    qp.__back();

    qp = await step();
    expect(qp.step).toBe(2);
    expect((qp.activeItems[0] as { label: string }).label).toBe('Claude Opus 5.5');
    qp.__back();

    qp = await step();
    expect(qp.step).toBe(1);
    expect(qp.buttons).toHaveLength(0);
    qp.__escape();
    await done;

    expect(deps.applyChoice).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3])('dismissing at step %i applies nothing', async (stepNumber) => {
    const deps = makeDeps();
    const done = runPlannerWizard(deps);

    // Claude Code, then Claude Opus 5.5 (past the agent's own default), whose efforts make a third step.
    for (let n = 1; n < stepNumber; n++) (await step()).__accept(n === 2 ? 1 : 0);
    expect((await step()).step).toBe(stepNumber);
    (await step()).__escape();
    await done;

    expect(deps.applyChoice).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('leaves an unusable harness off the step', async () => {
    const deps = makeDeps();
    const done = runPlannerWizard(deps);

    const qp = await step();
    expect(labels(qp)).toEqual(['Claude Code', 'OpenRouter']);
    qp.__escape();
    await done;
    expect(deps.applyChoice).not.toHaveBeenCalled();
  });

  it('says so and applies nothing when no planner is available', async () => {
    const deps = makeDeps({ plannerBackends: async () => [CODEX] });
    await runPlannerWizard(deps);

    expect(warn).toHaveBeenCalledWith('No planner available: install a coding agent, or add an API key with /key-set.');
    expect(deps.applyChoice).not.toHaveBeenCalled();
  });

  it('warns and changes nothing when a vendor\'s catalog is empty, since a vendor has no default model', async () => {
    const deps = makeDeps({ vendorModels: async () => [] });
    const done = runPlannerWizard(deps);

    (await step()).__accept(1);
    await done;

    expect(warn).toHaveBeenCalledWith('No OpenRouter models discovered yet. Run /refresh.');
    expect(deps.applyChoice).not.toHaveBeenCalled();
  });
});

describe('/planner wizard: starting point', () => {
  it('marks and highlights the current planner, model and effort', async () => {
    const deps = makeDeps({ current: () => ({ provider: 'openrouter', model: 'deepseek/v4', effort: '' }) });
    const done = runPlannerWizard(deps);

    let qp = await step();
    expect((qp.items[1] as { description?: string }).description).toBe('current');
    expect((qp.activeItems[0] as { label: string }).label).toBe('OpenRouter');
    qp.__accept();

    qp = await step();
    expect((qp.activeItems[0] as { label: string }).label).toBe('DeepSeek V4');
    qp.__escape();
    await done;
  });

  it('highlights the model remembered for a backend that is not the current one', async () => {
    const memory = memoryOf({ 'claude-code': { model: 'claude-opus-5-5', effort: 'low' } });
    const deps = makeDeps({
      current: () => ({ provider: 'openrouter', model: 'z-ai/glm-4.6', effort: '' }),
      recall: (provider, harness, vendor) => recallPlannerModel(memory, provider, harness, vendor),
      modelsForRunner: async () => [HAIKU, OPUS],
    });
    const done = runPlannerWizard(deps);

    (await step()).__accept(0);
    let qp = await step();
    expect((qp.activeItems[0] as { label: string }).label).toBe('Claude Opus 5.5');
    qp.__accept();

    qp = await step();
    expect((qp.activeItems[0] as { label: string }).label).toBe('Low');
    qp.__escape();
    await done;
  });

  it('falls back to the first model, and to Runner default for an effort the model no longer declares', async () => {
    const memory = memoryOf({ 'claude-code': { model: 'retired-model', effort: 'max' } });
    const deps = makeDeps({
      recall: (provider, harness, vendor) => recallPlannerModel(memory, provider, harness, vendor),
      current: () => ({ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'max' }),
    });
    const done = runPlannerWizard(deps);

    (await step()).__accept(0);
    let qp = await step();
    expect((qp.activeItems[0] as { label: string }).label).toBe('Claude Opus 5.5');
    qp.__accept();

    qp = await step();
    expect((qp.activeItems[0] as { label: string }).label).toBe('Runner default');
    qp.__escape();
    await done;
  });
});

describe('/planner wizard: a planner that plans only on a key', () => {
  const KIMI: PlannerBackend = { id: 'kimi-code', label: 'Kimi Code', kind: 'harness', runner: 'kimi-code', usable: true };
  const refusal = 'Kimi Code plans in Ordewell only on a provider key Ordewell holds. Save one with /key-set.';
  const signIn: DiscoveredModel = { ...model('sign-in:kimi-code/k2', 'kimi k2'), plannerRefusal: refusal };
  const onKey = model('moonshotai/kimi-k3', 'Kimi K3');
  const onKimi = (over: Partial<PlannerWizardDeps> = {}) => makeDeps({ plannerBackends: async () => [KIMI], modelsForRunner: async () => [signIn, onKey], ...over });

  it('offers only the models it can start', async () => {
    const done = runPlannerWizard(onKimi());
    (await step()).__accept(0);
    const qp = await step();
    expect(labels(qp)).toEqual(['Agent default', 'Kimi K3']);
    qp.hide();
    await done;
  });

  it('says why it has none to choose, with the way back, and switches nothing', async () => {
    const deps = onKimi({ modelsForRunner: async () => [signIn], plannerError: () => refusal });
    const done = runPlannerWizard(deps);
    (await step()).__accept(0);
    await done;
    expect(warn).toHaveBeenCalledWith(refusal);
    expect(deps.applyChoice).not.toHaveBeenCalled();
  });

  it('says the saved model cannot plan, and does not pre-select another in its name', async () => {
    const deps = onKimi({ current: () => ({ provider: 'kimi-code', model: 'sign-in:kimi-code/k2', effort: '' }) });
    const done = runPlannerWizard(deps);
    (await step()).__accept(0);
    const qp = await step();
    expect(qp.placeholder).toBe(`The saved planner model sign-in:kimi-code/k2 cannot plan. ${refusal}`);
    qp.hide();
    await done;
  });

  it('keeps the saved model, marked as one that cannot plan, where Enter accepts what the step opened on', async () => {
    const deps = onKimi({ current: () => ({ provider: 'kimi-code', model: 'sign-in:kimi-code/k2', effort: '' }) });
    const done = runPlannerWizard(deps);
    (await step()).__accept(0);
    const qp = await step();
    expect(labels(qp)).toEqual(['Saved: sign-in:kimi-code/k2 cannot plan', 'Agent default', 'Kimi K3']);
    expect(qp.items[0]).toEqual(expect.objectContaining({ detail: refusal }));
    qp.__accept();
    await done;
    expect(deps.applyChoice).not.toHaveBeenCalled();
  });

  it('writes another model over the refused saved one only when the user picks it', async () => {
    const deps = onKimi({ current: () => ({ provider: 'kimi-code', model: 'sign-in:kimi-code/k2', effort: '' }) });
    const done = runPlannerWizard(deps);
    (await step()).__accept(0);
    (await step()).__accept(2);
    await done;
    expect(deps.applyChoice).toHaveBeenCalledWith('kimi-code', 'moonshotai/kimi-k3', '');
  });

  it('says so of a saved sign-in model the list no longer names', async () => {
    const done = runPlannerWizard(onKimi({ current: () => ({ provider: 'kimi-code', model: 'sign-in:kimi-code/gone', effort: '' }) }));
    (await step()).__accept(0);
    const qp = await step();
    expect(qp.placeholder).toBe('The saved planner model sign-in:kimi-code/gone cannot plan. Kimi Code plans only on an OpenAI-compatible provider key saved in Ordewell, not on its own sign-in. Pick a model on that key, or save one with /key-set.');
    qp.hide();
    await done;
  });
});

describe('/planner wizard: a model id typed in the search box (#483)', () => {
  const DOUBAO: PlannerBackend = { id: 'doubao', label: 'Doubao', kind: 'vendor', usable: true };

  it('is a row of its own after the matches, and saved for a coding agent as typed', async () => {
    const deps = makeDeps();
    const done = runPlannerWizard(deps);
    (await step()).__accept(0);
    const qp = await step();

    qp.__type('claude-opus-9');
    expect(labels(qp)).toEqual(['Agent default', 'Claude Opus 5.5', 'Claude Haiku 5.5', 'Use "claude-opus-9"']);
    expect((qp.items.at(-1) as { alwaysShow?: boolean }).alwaysShow).toBe(true);
    qp.__accept(3);
    await done;

    expect(deps.applyChoice).toHaveBeenCalledWith('claude-code', 'claude-opus-9', '');
    expect(info).toHaveBeenCalledWith('Planner: Claude Code · claude-opus-9');
  });

  it('is offered for a provider with no model list, which opens on that alone, under the provider\'s prefix', async () => {
    const deps = makeDeps({ plannerBackends: async () => [DOUBAO], vendorModels: async () => [] });
    const done = runPlannerWizard(deps);
    (await step()).__accept(0);
    const qp = await step();

    expect(warn).not.toHaveBeenCalled();
    expect(qp.step).toBe(2);
    expect(labels(qp)).toEqual([]);
    qp.__type('ep-20260101-abcde');
    expect(labels(qp)).toEqual(['Use "ep-20260101-abcde"']);
    qp.__accept(0);
    await done;

    expect(deps.applyChoice).toHaveBeenCalledWith('doubao', 'doubao:ep-20260101-abcde', '');
    expect(info).toHaveBeenCalledWith('Planner: Doubao · ep-20260101-abcde');
  });

  it('is offered again, and opened on, once remembered for a planner that was left, where the list does not hold it', async () => {
    const memory = memoryOf({ 'claude-code': { model: 'claude-opus-9' } });
    const deps = makeDeps({
      current: () => ({ provider: 'openrouter', model: 'z-ai/glm-4.6', effort: '' }),
      recall: (provider, harness, vendor) => recallPlannerModel(memory, provider, harness, vendor),
    });
    const done = runPlannerWizard(deps);
    (await step()).__accept(0);
    const qp = await step();

    expect(labels(qp)).toEqual(['Agent default', 'Claude Opus 5.5', 'Claude Haiku 5.5', 'claude-opus-9']);
    expect((qp.activeItems[0] as { label: string }).label).toBe('claude-opus-9');
    qp.__escape();
    await done;
  });

  it('is offered again beside the listed models once saved, where the list does not hold it', async () => {
    const deps = makeDeps({ current: () => ({ provider: 'claude-code', model: 'claude-opus-9', effort: '' }) });
    const done = runPlannerWizard(deps);
    (await step()).__accept(0);
    const qp = await step();

    expect(labels(qp)).toEqual(['Agent default', 'Claude Opus 5.5', 'Claude Haiku 5.5', 'claude-opus-9']);
    qp.__escape();
    await done;
  });
});
