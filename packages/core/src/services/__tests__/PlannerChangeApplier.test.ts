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

  it('waits for the incoming catalog on a switch with no model of its own', async () => {
    const store = new InMemoryPlannerChoiceStore({ provider: 'claude-code', model: 'claude-a', effort: '' });
    const { source, discovered } = catalogs({}, { codex: [{ id: 'gpt-5-codex' }] });

    await new PlannerChangeApplier().apply({ provider: 'codex' }, { store, catalogs: source });

    expect(discovered).toEqual(['codex']);
    expect(store.saves).toEqual([{ provider: 'codex', model: 'gpt-5-codex', effort: '' }]);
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
