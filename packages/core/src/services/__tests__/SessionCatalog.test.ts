import { afterEach, describe, it, expect, vi } from 'vitest';
import { DISCOVERY_WAIT_MS, SessionCatalog, type SessionCatalogDeps } from '../SessionCatalog';
import { resolveAssignments } from '../TaskAssignment';
import { createTask, type DiscoveredModel, type RunnerId } from '../../models/Task';
import type { PlannerBackendId } from '../../interfaces/IConfig';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeEnv, setEnv } from '../../testEnv';
import { addRunnerAccount } from '../RunnerAccounts';

const model = (modelId: string, variants: string[] = []): DiscoveredModel =>
  ({ modelId, modelLabel: modelId, variants: variants.map((id) => ({ id, label: id })) });

const MODES = [{ id: 'build', label: 'Build', description: '' }, { id: 'agent', label: 'Agent', description: '', autonomous: true }];

function setup(opts: {
  discovered?: Record<RunnerId, DiscoveredModel[]>;
  resolverCache?: Record<RunnerId, DiscoveredModel[]>;
  settings?: ReturnType<SessionCatalogDeps['settings']>;
  planRunners?: RunnerId[];
  aiProvider?: PlannerBackendId;
  held?: SessionCatalogDeps['held'];
  withheld?: SessionCatalogDeps['withheld'];
} = {}) {
  let settings = opts.settings ?? { enabledRunners: ['claude-code'] };
  let planRunners = opts.planRunners ?? [];
  const discovered = opts.discovered ?? {};
  const resolver = {
    modelsForRunners: vi.fn(async (runners: RunnerId[]) => Object.fromEntries(runners.map((r) => [r, discovered[r] ?? []]))),
    getCachedRunnerModels: vi.fn((runner: RunnerId) => opts.resolverCache?.[runner] ?? []),
  };
  const catalog = new SessionCatalog({
    config: { enabledRunners: ['claude-code', 'codex'], autonomousMode: true, aiProvider: opts.aiProvider ?? 'openrouter' },
    registry: { getManifest: (id: string) => ['claude-code', 'codex', 'opencode', 'claude-code:work'].includes(id)
      ? { name: id, displayName: id, runner: { command: id }, features: {}, modelDiscovery: { method: 'hardcoded' }, modes: MODES }
      : undefined },
    modelResolver: resolver,
    settings: () => settings,
    planRunners: () => planRunners,
    ...(opts.held ? { held: opts.held } : {}),
    ...(opts.withheld ? { withheld: opts.withheld } : {}),
  });
  return {
    catalog,
    resolver,
    setSettings: (next: typeof settings) => { settings = next; },
    setPlanRunners: (next: RunnerId[]) => { planRunners = next; },
  };
}

const ids = (models: DiscoveredModel[] | undefined) => models?.map((m) => m.modelId);

describe('SessionCatalog enabled runners and allowlist', () => {
  it('falls back to the host defaults until the user chooses runners', () => {
    const { catalog, setSettings } = setup({ settings: {} });
    expect(catalog.enabledRunners()).toEqual(['claude-code', 'codex']);

    setSettings({ enabledRunners: ['codex'] });
    expect(catalog.enabledRunners()).toEqual(['codex']);
  });

  it('excludes retired runner ids from settings and a saved plan catalog', () => {
    const { catalog } = setup({ settings: { enabledRunners: ['retired-runner', 'codex'] } });
    expect(catalog.enabledRunners()).toEqual(['codex']);
    expect(catalog.queryCatalog(['retired-runner', 'claude-code']).runners).toEqual(['claude-code']);
    expect(catalog.queryCatalog(['retired-runner']).modes).toEqual({});
  });

  it('reads the allowlist live, and unset means no restriction', () => {
    const { catalog, setSettings } = setup({ settings: { modelAllowlist: { codex: ['gpt-5'] } } });
    expect(catalog.allowlist()).toEqual({ codex: ['gpt-5'] });

    setSettings({});
    expect(catalog.allowlist()).toEqual({});
  });
});

describe('SessionCatalog of a child, held to its mandate (ADR-0056 M3)', () => {
  const held = (runners: RunnerId[], models: Record<RunnerId, string[]> = {}) => () => ({ runners, models });

  it('offers only the runners the mandate holds, whatever the settings enable since', () => {
    const { catalog, setSettings } = setup({ settings: { enabledRunners: ['claude-code', 'codex'] }, held: held(['codex']) });
    expect(catalog.enabledRunners()).toEqual(['codex']);
    expect(catalog.runnersFor('plan')).toEqual(['codex']);
    expect(catalog.current().runners).toEqual(['codex']);

    setSettings({ enabledRunners: ['claude-code', 'codex', 'opencode'] });
    expect(catalog.enabledRunners()).toEqual(['codex']);
    setSettings({ enabledRunners: ['claude-code'] });
    expect(catalog.enabledRunners()).toEqual([]);
  });

  it('reads the settings file as it reads them for a root when nothing holds it', () => {
    const { catalog } = setup({ settings: { enabledRunners: ['codex'], modelAllowlist: { codex: ['g1'] } } });
    expect(catalog.enabledRunners()).toEqual(['codex']);
    expect(catalog.allowlist()).toEqual({ codex: ['g1'] });
  });

  it('keeps the models both the mandate and the live allowlist allow', () => {
    const { catalog, setSettings } = setup({ settings: { enabledRunners: ['claude-code', 'codex'] }, held: held(['claude-code', 'codex'], { codex: ['g1', 'g2'] }) });
    expect(catalog.allowlist()).toEqual({ codex: ['g1', 'g2'] });

    setSettings({ enabledRunners: ['claude-code', 'codex'], modelAllowlist: { codex: ['g2', 'g3'], 'claude-code': ['m1'] } });
    expect(catalog.allowlist()).toEqual({ codex: ['g2'], 'claude-code': ['m1'] });
    expect(catalog.scope().allowlist).toEqual({ codex: ['g2'], 'claude-code': ['m1'] });
    expect(catalog.edit().perRunnerAllowlist).toEqual({ codex: ['g2'], 'claude-code': ['m1'] });

    // Clearing the setting frees the root; it cannot free what a mandate was carved with.
    setSettings({ enabledRunners: ['claude-code', 'codex'], modelAllowlist: {} });
    expect(catalog.allowlist()).toEqual({ codex: ['g1', 'g2'] });
  });

  it('takes a runner away rather than leave it an empty list, which allows any model', () => {
    const { catalog } = setup({
      settings: { enabledRunners: ['claude-code', 'codex'], modelAllowlist: { codex: ['g3'] } },
      held: held(['claude-code', 'codex'], { codex: ['g1'] }),
    });
    expect(catalog.enabledRunners()).toEqual(['claude-code']);
    expect(catalog.allowlist().codex).not.toEqual([]);
  });

  it('shows a planner no model past the mandate', () => {
    const models = { codex: [model('g1'), model('g2')] };
    const { catalog } = setup({ resolverCache: models, settings: { enabledRunners: ['codex'] }, held: held(['codex'], { codex: ['g1'] }) });
    expect(ids(catalog.current().models.codex)).toEqual(['g1']);
  });
});

describe('SessionCatalog of a signed-out agent (ADR-0052)', () => {
  it('leaves it out of what a planner may assign, says why, and keeps it in the user\'s scope', async () => {
    let signedOut = true;
    const { catalog } = setup({
      settings: { enabledRunners: ['claude-code', 'codex'] },
      discovered: { 'claude-code': [model('sonnet')], codex: [model('gpt-5')] },
      withheld: (runner) => (runner === 'codex' && signedOut ? 'signed out' : undefined),
    });
    expect(catalog.offeredRunners()).toEqual(['claude-code']);
    expect(catalog.runnersFor('plan')).toEqual(['claude-code']);
    expect(catalog.runnersFor('edit')).toEqual(['claude-code']);
    const live = await catalog.live();
    expect(live.runners).toEqual(['claude-code']);
    expect(live.withheld).toEqual([{ runner: 'codex', reason: 'Codex: signed out, not offered until signed in' }]);
    // The user enabled it: a task on it is not flagged as switched off.
    expect(catalog.scope().enabledRunners).toEqual(['claude-code', 'codex']);

    signedOut = false;
    expect(catalog.offeredRunners()).toEqual(['claude-code', 'codex']);
    expect(catalog.current().withheld).toBeUndefined();
  });
});

describe('SessionCatalog of a signed-out account (ADR-0082)', () => {
  it("names the account's runner by its agent and label, not its id", async () => {
    const restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-catalog-accounts-'))));
    try {
      addRunnerAccount({ runner: 'claude-code', label: 'Work' });
      const { catalog } = setup({
        settings: { enabledRunners: ['claude-code', 'claude-code:work'] },
        discovered: { 'claude-code': [model('sonnet')] },
        withheld: (runner) => (runner === 'claude-code:work' ? 'signed out' : undefined),
      });
      expect((await catalog.live()).withheld).toEqual([{ runner: 'claude-code:work', reason: 'Claude Code · Work: signed out, not offered until signed in' }]);
    } finally {
      restore();
    }
  });
});

describe('SessionCatalog discovery cache', () => {
  it('merges a later discovery into what is known instead of replacing it', async () => {
    const { catalog } = setup({ discovered: { 'claude-code': [model('sonnet')], codex: [model('gpt-5')] } });

    await catalog.discover(['claude-code']);
    await catalog.discover(['codex']);

    expect(ids(catalog.models()['claude-code'])).toEqual(['sonnet']);
    expect(ids(catalog.models().codex)).toEqual(['gpt-5']);
  });

  it('prefers what the resolver holds now over its own snapshot, for runners it knows or the plan names', async () => {
    const { catalog, setPlanRunners } = setup({
      discovered: { 'claude-code': [model('sonnet')] },
      resolverCache: { 'claude-code': [model('sonnet', ['low', 'high'])], codex: [model('gpt-5')] },
    });
    await catalog.discover(['claude-code']);

    expect(catalog.models()['claude-code']?.[0].variants).toHaveLength(2);
    expect(catalog.models().codex).toBeUndefined();

    setPlanRunners(['codex']);
    expect(ids(catalog.models().codex)).toEqual(['gpt-5']);
  });

  it('discovers the planning agent\'s own catalog with the runners it plans for, without offering it', async () => {
    const { catalog, resolver } = setup({ aiProvider: 'opencode', discovered: { 'claude-code': [model('sonnet')], opencode: [model('opencode/deepseek-v4.1-flash')] } });

    const { modelsByRunner } = await catalog.planning(['claude-code']);

    expect(resolver.modelsForRunners).toHaveBeenCalledWith(['opencode']);
    expect(Object.keys(modelsByRunner)).toEqual(['claude-code']);
    expect(Object.keys(catalog.queryCatalog(['claude-code']).models)).toEqual(['claude-code']);
  });

  it('forgets everything on reset', async () => {
    const { catalog } = setup({ discovered: { 'claude-code': [model('sonnet')] } });
    await catalog.discover(['claude-code']);

    catalog.reset();

    expect(catalog.models()).toEqual({});
    expect(catalog.known('claude-code')).toEqual([]);
  });
});

/**
 * One enabled CLI that hangs while listing its models (as a cold or broken
 * `opencode` did, for minutes) must not hold a planner's read or planning's
 * start: what the others offer is answered after the wait, and what the slow
 * one finds is kept when it lands.
 */
describe('SessionCatalog while one runner\'s discovery hangs', () => {
  afterEach(() => { vi.useRealTimers(); });

  function hungOpencode() {
    const { catalog, resolver } = setup({ settings: { enabledRunners: ['codex', 'opencode'] }, aiProvider: 'codex' });
    let land: (models: DiscoveredModel[]) => void = () => {};
    const hung = new Promise<DiscoveredModel[]>((resolve) => { land = resolve; });
    resolver.modelsForRunners.mockImplementation(async (runners: RunnerId[]) => Object.fromEntries(await Promise.all(runners.map(async (r) => [r, r === 'opencode' ? await hung : [model('gpt-5')]] as const))));
    return { catalog, land };
  }

  async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
    let settled = false;
    void promise.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(ms);
    return settled;
  }

  it('answers a read of every runner after the wait, with what the others offer, and keeps the slow one\'s models once found', async () => {
    vi.useFakeTimers();
    const { catalog, land } = hungOpencode();

    const read = catalog.live();
    expect(await settledWithin(read, DISCOVERY_WAIT_MS - 1)).toBe(false);
    expect(await settledWithin(read, 1)).toBe(true);
    const live = await read;
    expect(live.runners).toEqual(['codex', 'opencode']);
    expect(ids(live.models.codex)).toEqual(['gpt-5']);
    expect(live.models.opencode).toBeUndefined();
    expect(live.discovering).toEqual(['opencode']);

    land([model('opencode/big-pickle')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(ids(catalog.current().models.opencode)).toEqual(['opencode/big-pickle']);
    expect(catalog.current().discovering).toBeUndefined();
  });

  it('starts planning after the wait with what the others offer', async () => {
    vi.useFakeTimers();
    const { catalog } = hungOpencode();

    const planning = catalog.planning(['codex', 'opencode']);
    expect(await settledWithin(planning, DISCOVERY_WAIT_MS)).toBe(true);
    const { modelsByRunner, runnerModes } = await planning;
    expect(Object.keys(modelsByRunner)).toEqual(['codex']);
    expect(Object.keys(runnerModes)).toEqual(['codex', 'opencode']);
  });
});

describe('SessionCatalog views', () => {
  it('shows the planner only allowlisted models, but checks edits against the whole catalog', async () => {
    const { catalog } = setup({
      discovered: { 'claude-code': [model('sonnet'), model('haiku')] },
      settings: { enabledRunners: ['claude-code'], modelAllowlist: { 'claude-code': ['haiku'] } },
    });

    const live = await catalog.live();
    const edit = catalog.edit(['claude-code']);

    expect(live.runners).toEqual(['claude-code']);
    expect(ids(live.models['claude-code'])).toEqual(['haiku']);
    expect(ids(edit.modelsByRunner['claude-code'])).toEqual(['sonnet', 'haiku']);
    expect(edit.perRunnerAllowlist).toEqual({ 'claude-code': ['haiku'] });
    expect(edit.runnerModes['claude-code']).toEqual(MODES);
  });

  it('reads a runner enabled since the catalog was built', async () => {
    const { catalog, setSettings } = setup({ discovered: { codex: [model('gpt-5')] } });
    setSettings({ enabledRunners: ['claude-code', 'codex'] });

    const live = await catalog.live();

    expect(live.runners).toEqual(['claude-code', 'codex']);
    expect(ids(live.models.codex)).toEqual(['gpt-5']);
  });

  it('keeps the whole catalog for coercion while filtering the prompt view', async () => {
    const { catalog } = setup({
      discovered: { 'claude-code': [model('sonnet', ['low']), model('haiku')] },
      settings: { modelAllowlist: { 'claude-code': ['sonnet'] } },
    });

    const planning = await catalog.planning(['claude-code']);

    expect(ids(planning.modelsByRunner['claude-code'])).toEqual(['sonnet', 'haiku']);
    expect(ids(planning.filteredModels['claude-code'])).toEqual(['sonnet']);
    expect(planning.runnerModes['claude-code']).toEqual(MODES);
    expect(ids(catalog.known('claude-code'))).toEqual(['sonnet', 'haiku']);
  });

  it('describes one runner with its models and modes, without remembering it', async () => {
    const { catalog } = setup({ discovered: { codex: [model('gpt-5')] } });

    const runner = await catalog.runner('codex');

    expect(ids(runner!.models)).toEqual(['gpt-5']);
    expect(runner!.modes).toEqual(MODES);
    expect(catalog.known('codex')).toEqual([]);
  });

  it('asks nothing of a runner no manifest declares', async () => {
    const { catalog } = setup();

    expect(await catalog.runner('not-a-runner')).toBeNull();
    expect(catalog.cached('not-a-runner')).toBeNull();
  });

  it('describes one runner from its cache at once, a switched-off one too, and lists one with none cached in the background', async () => {
    const { catalog, resolver } = setup({ resolverCache: { opencode: [model('zen/kimi')] }, discovered: { codex: [model('gpt-5')] } });

    const opencode = catalog.cached('opencode');
    expect(ids(opencode!.models)).toEqual(['zen/kimi']);
    expect(opencode!.modes).toEqual(MODES);
    expect(resolver.modelsForRunners).not.toHaveBeenCalled();

    // Nothing cached: answered empty now, and the discovery it starts lands for the next read.
    expect(catalog.cached('codex')!.models).toEqual([]);
    expect(resolver.modelsForRunners).toHaveBeenCalledWith(['codex']);
    await vi.waitFor(() => expect(ids(catalog.cached('codex')!.models)).toEqual(['gpt-5']));
  });
});

describe('SessionCatalog.admit', () => {
  it('keeps an admitted runner\'s models alongside the others', async () => {
    const { catalog } = setup({ discovered: { 'claude-code': [model('sonnet')] } });
    await catalog.discover(['claude-code']);

    catalog.admit('codex', [model('gpt-5')]);

    expect(ids(catalog.models()['claude-code'])).toEqual(['sonnet']);
    expect(ids(catalog.models().codex)).toEqual(['gpt-5']);
  });

  it('never lets an empty discovery displace what is known', () => {
    const { catalog } = setup();
    catalog.admit('codex', [model('gpt-5')]);

    catalog.admit('codex', []);

    expect(ids(catalog.known('codex'))).toEqual(['gpt-5']);
  });

  it('gives the resolver the variants it clamps an admitted runner\'s effort against', () => {
    const { catalog } = setup();
    const task = createTask({
      id: 't1', order: 1, title: 'T', prompt: 'p', assignedRunner: 'codex',
      assignedModel: { modelId: 'gpt-5', modelLabel: 'gpt-5', thinkingEffort: 'xhigh' },
    });

    const unadmitted = resolveAssignments([task], [], catalog.edit()).tasks;
    expect(unadmitted[0].assignedModel?.thinkingEffort).toBe('xhigh');

    catalog.admit('codex', [model('gpt-5', ['low', 'high'])]);
    const admitted = resolveAssignments([task], [], catalog.edit()).tasks;
    expect(admitted[0].assignedModel?.thinkingEffort).toBe('high');
    expect(admitted[0].assignedModel?.availableVariants).toEqual(['low', 'high']);
  });
});
