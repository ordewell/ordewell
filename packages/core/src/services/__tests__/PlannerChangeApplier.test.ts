import { describe, expect, it } from 'vitest';
import { PlannerChangeApplier, type PlannerCatalogSource } from '../PlannerChangeApplier';
import { InMemoryPlannerChoiceStore } from '../inMemoryPlannerChoice';
import type { PlannerModelCandidate } from '../PlannerModelMemory';

/** A catalog source whose discovery is counted, so a test can say when a change waited on one. */
function catalogs(held: Record<string, PlannerModelCandidate[]>, cold: Record<string, PlannerModelCandidate[]> = {}) {
  const cache: Record<string, PlannerModelCandidate[]> = { ...held };
  const discovered: string[] = [];
  const source: PlannerCatalogSource = {
    cachedPlannerCatalog: (provider) => cache[provider] ?? [],
    plannerCatalog: async (provider) => {
      discovered.push(provider);
      cache[provider] = cache[provider] ?? cold[provider] ?? [];
      return cache[provider];
    },
  };
  return { source, discovered };
}

describe('PlannerChangeApplier', () => {
  it('switches to what the new backend remembers, and saves provider, model and effort', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    store.memory.remember('codex', 'gpt-5-codex', 'high');
    const { source } = catalogs({ codex: [{ id: 'gpt-5-codex', variants: [{ id: 'high' }] }] });

    const result = await new PlannerChangeApplier().apply({ provider: 'codex' }, { store, catalogs: source });

    expect(store.saves).toEqual([{ provider: 'codex', model: 'gpt-5-codex', effort: 'high' }]);
    expect(result.recall).toEqual({ model: 'gpt-5-codex', effort: 'high', source: 'remembered' });
  });

  it('saves a model picked with no switch, drops the effort it was not picked with, and remembers the pick', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: 'high' });
    const { source } = catalogs({});

    await new PlannerChangeApplier().apply({ model: 'claude-b', effort: '' }, { store, catalogs: source });

    expect(store.saves).toEqual([{ model: 'claude-b', effort: '' }]);
    expect(store.picks).toEqual([{ model: 'claude-b', provider: 'claude-code' }]);
    expect(store.remembered).toEqual({ 'claude-code': { model: 'claude-b' } });
  });

  it("saves an effort alone without the detected agent's inherited model, and remembers nothing", async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'opus', effort: '', source: 'inherited' }, { saved: '' });
    const { source } = catalogs({ 'claude-code': [{ id: 'opus', variants: [{ id: 'high' }] }] });

    await new PlannerChangeApplier().apply({ effort: 'high' }, { store, catalogs: source });

    expect(store.saves).toEqual([{ effort: 'high' }]);
    expect(store.remembered).toEqual({});
  });

  it('saves nothing when the change names the planner already saved and planning', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-b', effort: '' });
    store.memory.remember('claude-code', 'claude-b');
    const { source } = catalogs({ 'claude-code': [{ id: 'claude-b' }] });

    const result = await new PlannerChangeApplier().apply({ provider: 'claude-code' }, { store, catalogs: source });

    expect(store.saves).toEqual([]);
    expect(result.next).toEqual({ provider: 'claude-code', model: 'claude-b', effort: '' });
  });

  it('saves a detected planner the user names, with the model it plans with', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'codex', model: 'gpt-5-codex', effort: '', source: 'remembered' }, { saved: '' });
    const { source } = catalogs({});

    await new PlannerChangeApplier().apply({ provider: 'codex' }, { store, catalogs: source });

    expect(store.saves).toEqual([{ provider: 'codex', model: 'gpt-5-codex', effort: '' }]);
  });

  it('saves nothing for a provider Ordewell does not know', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    const { source, discovered } = catalogs({});

    const result = await new PlannerChangeApplier().apply({ provider: 'not-a-planner', model: 'x' }, { store, catalogs: source });

    expect(store.saves).toEqual([]);
    expect(store.remembered).toEqual({});
    expect(discovered).toEqual([]);
    expect(result).toEqual({ next: { provider: 'claude-code', model: 'claude-a', effort: '' } });
  });

  it('does not sweep the incoming catalog on a switch with no model of its own', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    const { source, discovered } = catalogs({}, { codex: [{ id: 'gpt-5-codex' }] });

    await new PlannerChangeApplier().apply({ provider: 'codex' }, { store, catalogs: source });

    expect(discovered).toEqual([]);
    expect(store.saves).toEqual([{ provider: 'codex', model: '', effort: '' }]);
  });

  it('restores the remembered model and effort on a switch while the incoming catalog is cold, without sweeping it', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    store.memory.remember('codex', 'gpt-5-codex', 'high');
    const { source, discovered } = catalogs({}, { codex: [{ id: 'gpt-5-mini' }] });

    const result = await new PlannerChangeApplier().apply({ provider: 'codex' }, { store, catalogs: source });

    expect(discovered).toEqual([]);
    expect(store.saves).toEqual([{ provider: 'codex', model: 'gpt-5-codex', effort: 'high' }]);
    expect(result.recall).toEqual({ model: 'gpt-5-codex', effort: 'high', source: 'remembered' });
  });

  it('restores a remembered pick made with no effort, on a cold switch, with none', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: 'high' });
    store.memory.remember('codex', 'gpt-5-codex');
    const { source, discovered } = catalogs({});

    await new PlannerChangeApplier().apply({ provider: 'codex' }, { store, catalogs: source });

    expect(discovered).toEqual([]);
    expect(store.saves).toEqual([{ provider: 'codex', model: 'gpt-5-codex', effort: '' }]);
  });

  it("waits for an agent's catalog on a cold switch whose remembered model only that catalog can tell from a vendor's slug", async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'codex', model: 'gpt-5-codex', effort: '' });
    store.memory.remember('claude-code', 'gproxy/b-only');
    const { source, discovered } = catalogs({}, { 'claude-code': [{ id: 'sonnet' }, { id: 'gproxy/b-only' }] });

    const result = await new PlannerChangeApplier().apply({ provider: 'claude-code' }, { store, catalogs: source });

    expect(discovered).toEqual(['claude-code']);
    expect(result.recall).toEqual({ model: 'gproxy/b-only', effort: '', source: 'remembered' });
  });

  it('waits for an API vendor\'s model list on a switch with nothing remembered, since it has no default of its own', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'sonnet', effort: '' });
    const { source, discovered } = catalogs({}, { openrouter: [{ id: 'openai/gpt-4o' }] });

    const result = await new PlannerChangeApplier().apply({ provider: 'openrouter' }, { store, catalogs: source });

    expect(discovered).toEqual(['openrouter']);
    expect(store.saves).toEqual([{ provider: 'openrouter', model: 'openai/gpt-4o', effort: '' }]);
    expect(result.recall).toEqual({ model: 'openai/gpt-4o', effort: '', source: 'catalog-default' });
  });

  it('waits for no catalog when the change names its model', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    const { source, discovered } = catalogs({}, { codex: [{ id: 'gpt-5-codex', variants: [] }] });

    await new PlannerChangeApplier().apply({ provider: 'codex', model: 'gpt-5-mini', effort: 'high' }, { store, catalogs: source });

    expect(discovered).toEqual([]);
    // A cold catalog refuses no effort: the user's word stands.
    expect(store.saves).toEqual([{ provider: 'codex', model: 'gpt-5-mini', effort: 'high' }]);
  });

  it("waits for an agent's catalog when only its effort changes, and drops a level its model does not offer", async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'codex', model: 'gpt-5-codex', effort: '' });
    const { source, discovered } = catalogs({}, { codex: [{ id: 'gpt-5-codex', variants: [{ id: 'low' }] }] });

    await new PlannerChangeApplier().apply({ effort: 'max' }, { store, catalogs: source });

    expect(discovered).toEqual(['codex']);
    expect(store.saves).toEqual([{ effort: '' }]);
  });

  it("lands the later of two quick changes last, even when the first one's catalog answers last", async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const source: PlannerCatalogSource = {
      cachedPlannerCatalog: () => [],
      plannerCatalog: async (provider) => {
        if (provider === 'codex') await held;
        return [];
      },
    };
    const applier = new PlannerChangeApplier();

    const first = applier.apply({ provider: 'codex' }, { store, catalogs: source });
    const second = applier.apply({ provider: 'opencode' }, { store, catalogs: source });
    await Promise.resolve();
    release();
    await Promise.all([first, second]);

    expect(store.saves.map((s) => s.provider)).toEqual(['codex', 'opencode']);
    expect(store.current().provider).toBe('opencode');
  });

  it('saves nothing when a switch to a blocked coding agent is refused, and goes on with the next change', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    const { source } = catalogs({});
    const refused: string[] = [];
    const host = {
      store,
      catalogs: source,
      refuseBlockedRunner: async (runner: string) => {
        refused.push(runner);
        if (runner === 'codex') throw new Error('Codex is signed out');
      },
    };
    const applier = new PlannerChangeApplier();

    await expect(applier.apply({ provider: 'codex' }, host)).rejects.toThrow('Codex is signed out');
    await applier.apply({ provider: 'claude-code', model: 'claude-b' }, host);

    // Staying on the planner in effect is no new pick, so it is not judged.
    expect(refused).toEqual(['codex']);
    expect(store.saves).toEqual([{ model: 'claude-b', effort: '' }]);
  });

  it("keys a vendor pick made with no switch by the provider its model routes to once saved", async () => {
    const route = (state: { model: string }) => (state.model.startsWith('openai/') ? 'openrouter' : 'anthropic');
    const store = new InMemoryPlannerChoiceStore({ provider: 'anthropic', model: 'claude-opus-5-5', effort: '' }, { route });
    const { source } = catalogs({});

    await new PlannerChangeApplier().apply({ model: 'openai/gpt-5' }, { store, catalogs: source });

    expect(store.picks).toEqual([{ model: 'openai/gpt-5', provider: 'openrouter' }]);
    expect(store.remembered).toEqual({ openrouter: { model: 'openai/gpt-5' } });
  });

  it("remembers a coding agent's own pick before the model is saved, since routing reads that memory", async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    const rememberedAtSave: unknown[] = [];
    const save = store.save.bind(store);
    store.save = (choice) => { rememberedAtSave.push(store.memory.getPlannerModel('claude-code')); save(choice); };
    const { source } = catalogs({});

    await new PlannerChangeApplier().apply({ model: 'opus', effort: 'high' }, { store, catalogs: source });

    expect(rememberedAtSave).toEqual([{ model: 'opus', effort: 'high' }]);
  });

  it("clears the model, and forgets the backend's remembered pick, when the change picks no model", async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'openrouter', model: 'z-ai/glm-4.6', effort: '' });
    store.memory.remember('openrouter', 'z-ai/glm-4.6');
    const { source } = catalogs({});

    await new PlannerChangeApplier().apply({ model: '' }, { store, catalogs: source });

    expect(store.saves).toEqual([{ model: '', effort: '' }]);
    expect(store.remembered).toEqual({});
  });
});

describe('PlannerChangeApplier, an explicit model the planner cannot start', () => {
  const why = 'Kimi Code plans in Ordewell only on a provider key Ordewell holds. Save one with /key-set.';
  const kimi = [{ id: 'sign-in:kimi-code/k2', refused: why }, { id: 'moonshotai/kimi-k3' }];
  const onKimi = () => new InMemoryPlannerChoiceStore({ provider: 'kimi-code', model: 'moonshotai/kimi-k3', effort: '' });

  it('refuses it with the planner\'s own reason, saving and remembering nothing', async () => {
    const store = onKimi();
    const { source } = catalogs({ 'kimi-code': kimi });

    await expect(new PlannerChangeApplier().apply({ model: 'sign-in:kimi-code/k2' }, { store, catalogs: source }))
      .rejects.toThrow(`sign-in:kimi-code/k2 cannot plan. ${why}`);

    expect(store.saves).toEqual([]);
    expect(store.picks).toEqual([]);
    expect(store.remembered).toEqual({});
  });

  it('refuses it when it comes with a switch to that planner', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'opus', effort: '' });
    const { source } = catalogs({ 'kimi-code': kimi });

    await expect(new PlannerChangeApplier().apply({ provider: 'kimi-code', model: 'sign-in:kimi-code/k2' }, { store, catalogs: source }))
      .rejects.toThrow('cannot plan');
    expect(store.saves).toEqual([]);
  });

  it('asks the agent before judging a sign-in model while its catalog is cold', async () => {
    const store = onKimi();
    const { source, discovered } = catalogs({}, { 'kimi-code': kimi });

    await expect(new PlannerChangeApplier().apply({ model: 'sign-in:kimi-code/k2' }, { store, catalogs: source }))
      .rejects.toThrow(why);
    expect(discovered).toEqual(['kimi-code']);
  });

  it('takes a model on the key without waiting for a catalog, and a sign-in model the list does not refuse', async () => {
    const cold = catalogs({});
    await new PlannerChangeApplier().apply({ model: 'moonshotai/kimi-k3' }, { store: onKimi(), catalogs: cold.source });
    expect(cold.discovered).toEqual([]);

    const store = onKimi();
    await new PlannerChangeApplier().apply({ model: 'sign-in:kimi-code/k2' }, { store, catalogs: catalogs({ 'kimi-code': [{ id: 'sign-in:kimi-code/k2' }] }).source });
    expect(store.saves).toEqual([{ model: 'sign-in:kimi-code/k2', effort: '' }]);
  });

  it('still takes an effort alone, leaving a saved model it cannot start as it is', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'kimi-code', model: 'sign-in:kimi-code/k2', effort: '' });
    await new PlannerChangeApplier().apply({ effort: '' }, { store, catalogs: catalogs({ 'kimi-code': kimi }).source });
    expect(store.saves).toEqual([{ effort: '' }]);
  });
});
