import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { addRunnerAccount, runnerAccountsFile, PlannerModelMemory, SettingsService, recordInstalledPlanner, resetInstalledPlanner, runnerForProvider, type PlannerBackendId, type PlannerModelStore, type PlannerUsability, type RunnerAuth } from '@ordewell/core';
import { __resetConfig, __setConfig, configUpdates } from '../test/vscode.mock';
import { VsCodeConfig } from '../adapters/VsCodeConfig';
import { PlannerSelection } from '../PlannerSelection';

function setup(
  runnerModels: Record<string, { modelId: string; variants: { id: string }[] }[]> = {},
  auth?: RunnerAuth,
  usability?: PlannerUsability,
  /** The extension's own store, the settings file routing reads, for a test about who a pick routes to. */
  settingsStore?: PlannerModelStore,
) {
  const stored: Record<string, { model: string; effort?: string }> = {};
  const store: PlannerModelStore = settingsStore ?? {
    getPlannerModel: (p) => stored[p],
    setPlannerModel: (p, e) => { if (e) stored[p] = e; else delete stored[p]; },
  };
  const memory = new PlannerModelMemory(store);
  const catalogOf = (provider: PlannerBackendId) => (runnerModels[runnerForProvider(provider) ?? ''] ?? []).map((m) => ({ id: m.modelId, variants: m.variants }));
  const sendModelConfig = vi.fn();
  const setPlannerBackends = vi.fn();
  const selection = new PlannerSelection({
    config: new VsCodeConfig(),
    modelResolver: { getRunnerUnlisted: () => ({}), plannerCatalog: async (provider: PlannerBackendId) => catalogOf(provider), cachedPlannerCatalog: catalogOf } as never,
    plannerModelMemory: memory,
    runnerInstallation: { plannerUsability: async () => usability ?? { usable: true, ...(auth ? { auth } : {}) } } as never,
    chatProvider: { setPlannerBackends } as never,
    sendModelConfig,
    log: () => {},
  });
  return { selection, memory, sendModelConfig, setPlannerBackends };
}

describe('PlannerSelection.applyChoice', () => {
  beforeEach(() => {
    __resetConfig();
    __setConfig({ aiProvider: 'openrouter', orchestratorModel: 'z-ai/glm-4.6', plannerThinkingEffort: '' });
  });

  it('writes provider, model and effort, remembers the pick, and tells the webview once', async () => {
    const { selection, memory, sendModelConfig, setPlannerBackends } = setup();

    await selection.applyChoice('claude-code', 'claude-opus-5-5', 'high');

    expect(configUpdates).toEqual([
      { key: 'aiProvider', value: 'claude-code' },
      { key: 'orchestratorModel', value: 'claude-opus-5-5' },
      { key: 'plannerThinkingEffort', value: 'high' },
    ]);
    expect(memory.recall('claude-code', [{ id: 'claude-opus-5-5', variants: [{ id: 'high' }] }])).toEqual({
      model: 'claude-opus-5-5', effort: 'high', source: 'remembered',
    });
    expect(sendModelConfig).toHaveBeenCalledOnce();
    expect(setPlannerBackends).toHaveBeenCalledOnce();
    expect(setPlannerBackends.mock.calls[0].slice(1)).toEqual(['claude-code', 'claude-code', 'high', undefined]);
  });
});

describe('PlannerSelection.setModel', () => {
  beforeEach(() => {
    __resetConfig();
    __setConfig({ aiProvider: 'claude-code', orchestratorModel: 'claude-a', plannerThinkingEffort: 'high' });
  });

  it('drops an effort the model was not picked with when the pick names none', async () => {
    const { selection, memory } = setup();

    await selection.setModel('claude-b');

    expect(configUpdates).toEqual([
      { key: 'orchestratorModel', value: 'claude-b' },
      { key: 'plannerThinkingEffort', value: '' },
    ]);
    expect(memory.getPlannerModel('claude-code')).toEqual({ model: 'claude-b' });
  });

  it('saves a model with the planner it was listed for, never pairing it with the one saved (ADR-0009)', async () => {
    __setConfig({ aiProvider: 'openrouter', orchestratorModel: 'anthropic/claude-sonnet-4', plannerThinkingEffort: '' });
    const { selection, memory } = setup();

    await selection.setModel('anthropic:claude-opus-4-1', undefined, 'anthropic');

    expect(configUpdates).toEqual([
      { key: 'aiProvider', value: 'anthropic' },
      { key: 'orchestratorModel', value: 'anthropic:claude-opus-4-1' },
      { key: 'plannerThinkingEffort', value: '' },
    ]);
    expect(memory.getPlannerModel('anthropic')).toEqual({ model: 'anthropic:claude-opus-4-1' });
    expect(memory.getPlannerModel('openrouter')).toBeUndefined();
  });
});

describe('PlannerSelection.apply', () => {
  beforeEach(() => {
    __resetConfig();
    __setConfig({ aiProvider: 'claude-code', orchestratorModel: 'claude-a', plannerThinkingEffort: '' });
  });

  it('still tells the webview where the planner stands when the switch fails', async () => {
    // The webview lights the pick before the host answers; a failure that sent
    // nothing would leave that pill lit for a planner that never changed.
    const { selection, setPlannerBackends } = setup();
    const failing = selection as unknown as { change: () => Promise<never> };
    failing.change = async () => { throw new Error('config write failed'); };

    await expect(selection.apply('codex')).rejects.toThrow('config write failed');

    expect(setPlannerBackends).toHaveBeenCalledOnce();
    expect(setPlannerBackends.mock.calls[0][1]).toBe('claude-code');
  });

  it('restores what the new backend remembers', async () => {
    const { selection, memory } = setup({ codex: [{ modelId: 'gpt-5-codex', variants: [{ id: 'high' }] }] });
    memory.remember('codex', 'gpt-5-codex', 'high');

    await selection.apply('codex');

    expect(configUpdates).toEqual([
      { key: 'aiProvider', value: 'codex' },
      { key: 'orchestratorModel', value: 'gpt-5-codex' },
      { key: 'plannerThinkingEffort', value: 'high' },
    ]);
  });

  it('saves the later of two quick picks when the first one\'s catalog answers last', async () => {
    const { selection } = setup({ codex: [{ modelId: 'gpt-5-codex', variants: [] }], 'claude-code': [{ modelId: 'claude-a', variants: [] }] });
    const resolver = (selection as unknown as { deps: { modelResolver: { plannerCatalog: (p: PlannerBackendId) => Promise<unknown> } } }).deps.modelResolver;
    const catalog = resolver.plannerCatalog.bind(resolver);
    let releaseCodex!: () => void;
    const codexHeld = new Promise<void>((resolve) => { releaseCodex = resolve; });
    resolver.plannerCatalog = async (provider) => {
      if (provider === 'codex') await codexHeld;
      return catalog(provider);
    };

    const first = selection.apply('codex');
    const second = selection.apply('claude-code');
    await Promise.resolve();
    releaseCodex();
    await Promise.all([first, second]);

    expect(new VsCodeConfig().aiProvider).toBe('claude-code');
  });

  it('leaves the webview on the later of two quick picks when the first one\'s state answers last', async () => {
    const { selection, setPlannerBackends } = setup({ codex: [{ modelId: 'gpt-5-codex', variants: [] }], 'claude-code': [{ modelId: 'claude-a', variants: [] }] });
    const resolver = (selection as unknown as { deps: { modelResolver: { plannerCatalog: (p: PlannerBackendId) => Promise<unknown> } } }).deps.modelResolver;
    const catalog = resolver.plannerCatalog.bind(resolver);
    let releaseCodex!: () => void;
    const codexHeld = new Promise<void>((resolve) => { releaseCodex = resolve; });
    resolver.plannerCatalog = async (provider) => {
      if (provider === 'codex') await codexHeld;
      return catalog(provider);
    };
    // The first publication's readiness checks answer only after the second pick has had every chance to publish.
    const backends = selection.backends.bind(selection);
    let releaseFirstState!: () => void;
    const firstStateHeld = new Promise<void>((resolve) => { releaseFirstState = resolve; });
    let calls = 0;
    selection.backends = async () => {
      if (calls++ === 0) await firstStateHeld;
      return backends();
    };

    const first = selection.apply('codex');
    const second = selection.apply('claude-code');
    await Promise.resolve();
    releaseCodex();
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseFirstState();
    await Promise.all([first, second]);

    expect(new VsCodeConfig().aiProvider).toBe('claude-code');
    expect(setPlannerBackends.mock.calls.at(-1)?.[1]).toBe('claude-code');
  });

  it('leaves the webview on a completed pick when an older state refresh answers last', async () => {
    __setConfig({ aiProvider: 'codex', orchestratorModel: 'gpt-5-codex', plannerThinkingEffort: '' });
    const { selection, setPlannerBackends } = setup({ 'claude-code': [{ modelId: 'claude-a', variants: [] }] });
    // The refresh's readiness checks answer only after the pick has applied and published.
    const backends = selection.backends.bind(selection);
    let releaseRefresh!: () => void;
    const refreshHeld = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let calls = 0;
    selection.backends = async () => {
      if (calls++ === 0) await refreshHeld;
      return backends();
    };

    const refresh = selection.sendState();
    await selection.apply('claude-code');
    releaseRefresh();
    await refresh;

    expect(new VsCodeConfig().aiProvider).toBe('claude-code');
    expect(setPlannerBackends.mock.calls.at(-1)?.slice(1, 3)).toEqual(['claude-code', 'claude-code']);
  });

  it('keeps the model of the planner already in use rather than re-recalling it', async () => {
    const { selection, memory } = setup({ 'claude-code': [{ modelId: 'claude-b', variants: [] }] });
    memory.remember('claude-code', 'claude-b');

    await selection.apply('claude-code');

    expect(configUpdates).toEqual([]);
  });
});

describe('PlannerSelection.backends', () => {
  beforeEach(() => {
    __resetConfig();
    __setConfig({ aiProvider: 'claude-code', orchestratorModel: 'claude-a', plannerThinkingEffort: '' });
  });

  it('carries the runner login verdict to a signed-out agent without making it unusable', async () => {
    const auth: RunnerAuth = { state: 'signed-out', loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' };
    const { selection } = setup({}, auth);

    const claude = (await selection.backends()).find((b) => b.id === 'claude-code');

    expect(claude?.auth).toEqual(auth);
    expect(claude?.usable).toBe(true);
  });

  it('lists an agent the preflight refuses with the reason it cannot start', async () => {
    const reason = 'GitHub Copilot CLI is too old for Ordewell: found 1.0.104, needs 1.0.105 or later.';
    const { selection } = setup({}, undefined, { usable: false, reason });

    const backends = await selection.backends();
    const copilot = backends.find((b) => b.id === 'copilot-cli');

    expect(copilot).toMatchObject({ kind: 'harness', usable: false, reason });
  });
});

describe('PlannerSelection with a detected default planner', () => {
  beforeEach(() => {
    __resetConfig();
    // Nothing chosen: Codex is the effective planner only because it is the one installed agent.
    __setConfig({ aiProvider: '', orchestratorModel: '', plannerThinkingEffort: '' });
    recordInstalledPlanner('codex');
  });
  afterEach(() => resetInstalledPlanner());

  // A key in the extension host's environment does not take planning from the agent (ADR-0076); the chat's first screen says so.
  it('tells the webview which found key the detected agent plans past, and stops once the agent is picked', async () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-openai-test';
    try {
      const { selection, setPlannerBackends } = setup({ codex: [{ modelId: 'gpt-5-codex', variants: [] }] });

      await selection.sendState();
      expect(setPlannerBackends.mock.calls.at(-1)?.slice(1)).toEqual(['codex', 'codex', undefined, 'openai']);

      await selection.applyChoice('codex', 'gpt-5-codex', '');
      expect(setPlannerBackends.mock.calls.at(-1)?.[4]).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved;
    }
  });

  it('saves the provider when the user explicitly picks the detected agent', async () => {
    const { selection } = setup({ codex: [{ modelId: 'gpt-5-codex', variants: [] }] });

    await selection.applyChoice('codex', 'gpt-5-codex', '');

    expect(configUpdates).toContainEqual({ key: 'aiProvider', value: 'codex' });
  });

  it('keeps the explicit pick when a later activation detects another agent', async () => {
    const { selection } = setup({ codex: [{ modelId: 'gpt-5-codex', variants: [] }] });
    await selection.applyChoice('codex', 'gpt-5-codex', '');

    // Claude Code is installed afterwards, so the next activation detects it.
    resetInstalledPlanner();
    recordInstalledPlanner('claude-code');

    const next = new VsCodeConfig();
    expect(next.aiProvider).toBe('codex');
    expect(next.orchestratorModel).toBe('gpt-5-codex');
  });

  it('saves the provider for a bare pick of the detected agent', async () => {
    const { selection, memory } = setup({ codex: [{ modelId: 'gpt-5-codex', variants: [] }] });
    memory.remember('codex', 'gpt-5-codex');

    await selection.apply('codex');

    expect(configUpdates).toContainEqual({ key: 'aiProvider', value: 'codex' });
  });

  // The /model command sends the model alone: picking one for the agent
  // planning now is no choice of the vendor whose key is in the environment.
  it.each([
    ['claude-code', 'opus'],
    ['codex', 'gpt-5.5'],
  ] as const)('keeps %s planning when the user picks %s with a key in the environment', async (agent, model) => {
    resetInstalledPlanner();
    recordInstalledPlanner(agent);
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-openai-test';
    try {
      const { selection } = setup({}, undefined, undefined, new SettingsService());
      expect(new VsCodeConfig().aiProvider).toBe(agent);

      await selection.setModel(model);

      const after = new VsCodeConfig();
      expect([after.aiProvider, after.orchestratorModel]).toEqual([agent, model]);
    } finally {
      if (saved === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved;
    }
  });

  it('leaves the provider unsaved when only the model changes', async () => {
    const { selection } = setup();

    await selection.setModel('gpt-5-codex');

    expect(configUpdates.map((u) => u.key)).not.toContain('aiProvider');
  });
});

describe('PlannerSelection with a runner account (ADR-0082)', () => {
  beforeEach(() => {
    __resetConfig();
    __setConfig({ aiProvider: 'claude-code', orchestratorModel: '', plannerThinkingEffort: '' });
  });
  afterEach(() => fs.rmSync(runnerAccountsFile(), { force: true }));

  it("offers the account's planner right after its agent's, labelled and judged as its own", async () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    const { selection } = setup();

    const backends = await selection.backends();

    expect(backends.map((b) => b.id).slice(0, 3)).toEqual(['claude-code', 'claude-code:work', 'codex']);
    expect(backends[1]).toMatchObject({ label: 'Claude Code · Work', kind: 'harness', runner: 'claude-code:work', usable: true });
    expect(backends[1].readiness).toBeDefined();
  });

  it('plans with the account once picked', async () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    const { selection, setPlannerBackends } = setup();

    await selection.apply('claude-code:work');

    expect(configUpdates).toContainEqual({ key: 'aiProvider', value: 'claude-code:work' });
    expect(setPlannerBackends.mock.calls.at(-1)!.slice(1, 3)).toEqual(['claude-code:work', 'claude-code:work']);
  });
});
