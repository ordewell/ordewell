import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeDir, setEnv } from '../../testEnv';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { PROVIDER_PRIORITY, VENDORS, hasModelList } from '../apiProviders';
import { fetchAllProviderModels, toOrchestratorOptions } from '../ProviderRouting';
import { ModelDetailsStore, resetModelDetails, trimModelsDev, type DetailsTable } from '../ModelDetails';
import { PROVIDER_RUNNER_IDS } from '../providerRunners';
import { discoverProviderModels } from '../harness/ordewell/models';
import { ModelResolver } from '../ModelResolver';
import type { IConfig } from '../../interfaces/IConfig';
import { runnerChoice, runnerChoiceRefusal, runnerReadiness } from '../runnerChoice';
import { KIMI_CODE_MANIFEST } from '../../plugins/builtin/kimi-code.manifest';
import type { AcpClientImpl, ExecImpl } from '../ModelDiscovery';
import { keyRouteModels } from '../harness/acpKeyRoute';
import type { AcpKeyRoute } from '../harness/acpProfiles';

/*
 * Providers whose API has no list-models endpoint (#481, #482): never asked
 * for one, never reported as failing one, and where models.dev knows them,
 * offered its tool-capable chat models as labelled suggestions. Whether a
 * provider lists models is one fact and whether it has a built-in runner
 * another (ADR-0070).
 */

const NO_LIST = ['zhipu', 'qwen', 'hunyuan', 'doubao', 'baichuan', 'yi', 'perplexity'] as const;
const SUGGESTED = ['zhipu', 'qwen', 'doubao'] as const;

let restoreEnv: () => void = () => {};
let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'no-list-'));
  restoreEnv = setEnv({ ORDEWELL_NO_MODELS_DEV: '1' });
  resetModelDetails();
});

afterEach(() => {
  restoreEnv();
  resetModelDetails();
  removeDir(dir);
});

/** A fetch that records every URL it is asked and answers none: a list request would show. */
function recording(): { fetchImpl: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    asked.push(String(input instanceof Request ? input.url : input));
    return new Response('{"error":"not found"}', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}

describe('the flag split', () => {
  it('lists models only for the vendors whose API has a list endpoint', () => {
    expect(PROVIDER_PRIORITY.filter((provider) => !hasModelList(provider))).toEqual(['perplexity', 'zhipu', 'doubao', 'qwen', 'hunyuan', 'baichuan', 'yi']);
  });

  it('keeps every built-in runner the roster had before: all vendors but Perplexity, in priority order', () => {
    // Written out, not derived: the roster as it stood when providers were split from runners.
    expect(PROVIDER_RUNNER_IDS).toEqual([
      'openrouter', 'google', 'openai', 'anthropic', 'mistral', 'xai', 'groq', 'deepseek', 'together', 'fireworks',
      'cerebras', 'deepinfra', 'cohere', 'novita', 'zhipu', 'kimi', 'doubao', 'qwen', 'hunyuan', 'baichuan', 'minimax', 'yi', 'stepfun', 'siliconflow',
      'openai_compatible',
    ]);
  });

  it('gives every runner its manifest, a no-list provider\'s included, and Perplexity none', () => {
    const registry = new RunnerRegistry();
    for (const provider of PROVIDER_RUNNER_IDS) {
      expect(registry.getManifest(provider)?.runner, provider).toEqual({ inProcess: true, provider });
    }
    for (const provider of ['zhipu', 'qwen', 'hunyuan', 'doubao', 'baichuan', 'yi']) expect(registry.getManifest(provider), provider).toBeDefined();
    expect(registry.getManifest('perplexity')).toBeUndefined();
  });
});

describe('a key for a provider with no model list', () => {
  it.each(NO_LIST)('%s: asks no endpoint and reports no failure', async (provider) => {
    const { fetchImpl, asked } = recording();
    const result = await fetchAllProviderModels({ apiKeys: { [provider]: 'sk-test' }, baseUrls: {}, fetchImpl });
    expect(asked).toEqual([]);
    expect(result.errors).toEqual({});
  });

  it.each(NO_LIST)('%s: its built-in runner discovery asks no endpoint either', async (provider) => {
    if (provider === 'perplexity') return; // no runner, nothing to discover
    const { fetchImpl, asked } = recording();
    const env = { [VENDORS[provider].apiKeyEnvVar]: 'sk-test' };
    await expect(discoverProviderModels(env, provider, fetchImpl)).resolves.toBeDefined();
    expect(asked).toEqual([]);
  });

  it('still asks a provider whose API lists, beside them', async () => {
    const { fetchImpl, asked } = recording();
    await fetchAllProviderModels({ apiKeys: { zhipu: 'k', groq: 'k' }, baseUrls: {}, fetchImpl });
    expect(asked).toEqual(['https://api.groq.com/openai/v1/models']);
  });
});

describe('suggestions from the bundled models.dev snapshot', () => {
  it.each(SUGGESTED)('%s: offers canonical, tool-capable chat models, marked as suggestions', async (provider) => {
    const { models, errors } = await fetchAllProviderModels({ apiKeys: { [provider]: 'sk-test' }, baseUrls: {}, fetchImpl: recording().fetchImpl });
    const suggested = models[provider];
    expect(errors).toEqual({});
    expect(suggested.length).toBeGreaterThan(3);
    expect(suggested.every((model) => model.suggested === true)).toBe(true);
    const ids = suggested.map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
    // models.dev spells a dotted id twice (`glm-4.7`, and `glm-4-7` as the alias key); the snapshot keeps both keys, the pick list one.
    expect(ids.filter((id) => /\d-\d/.test(id) && ids.includes(id.replace(/(\d)-(\d)/, '$1.$2')))).toEqual([]);
    expect(suggested.every((model) => model.tools === true)).toBe(true);
  });

  it('zhipu: names GLM-4.7 once, by its dotted id', async () => {
    const { models } = await fetchAllProviderModels({ apiKeys: { zhipu: 'k' }, baseUrls: {} });
    const ids = models.zhipu.map((model) => model.id);
    expect(ids).toContain('glm-4.7');
    expect(ids).not.toContain('glm-4-7');
  });

  it('qwen: leaves out the models that take no tools and the speech and OCR ones', async () => {
    const { models } = await fetchAllProviderModels({ apiKeys: { qwen: 'k' }, baseUrls: {} });
    const ids = models.qwen.map((model) => model.id);
    expect(ids).toContain('qwen-plus');
    for (const left of ['qwen3-asr-flash', 'qwen-vl-ocr', 'qwen-long', 'qwen-mt-turbo']) expect(ids, left).not.toContain(left);
  });

  it('doubao: offers its dated ids as models.dev states them', async () => {
    const { models } = await fetchAllProviderModels({ apiKeys: { doubao: 'k' }, baseUrls: {} });
    expect(models.doubao.map((model) => model.id)).toContain('doubao-seed-2-1-pro-260628');
  });

  it.each(['hunyuan', 'baichuan', 'yi', 'perplexity'])('%s: has none, and says nothing failed', async (provider) => {
    const { models, errors } = await fetchAllProviderModels({ apiKeys: { [provider]: 'k' }, baseUrls: {} });
    expect(models[provider] ?? []).toEqual([]);
    expect(errors).toEqual({});
  });

  it('offers none without a key', async () => {
    const { models } = await fetchAllProviderModels({ apiKeys: {}, baseUrls: {} });
    expect(models).toEqual({});
  });

  it('reaches the picker options with the label that they are suggestions', async () => {
    const { models } = await fetchAllProviderModels({ apiKeys: { zhipu: 'k' }, baseUrls: {} });
    const option = toOrchestratorOptions(models, []).find((o) => o.id === 'zhipu:glm-4.7');
    expect(option).toMatchObject({ apiProvider: 'zhipu', suggested: true });
    expect(option?.description).toMatch(/suggest/i);
  });

  it('never replaces a real listing: a failed fetch of a listing provider offers nothing from models.dev', async () => {
    const fetchImpl = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    const { models, errors } = await fetchAllProviderModels({ apiKeys: { groq: 'k' }, baseUrls: {}, fetchImpl });
    expect(models.groq).toEqual([]);
    expect(Object.keys(errors)).toEqual(['groq']);
  });
});

describe('the store\'s suggestions', () => {
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({
    id, name: id.toUpperCase(), tools: true, inputs: ['text'], outputs: ['text'], contextWindow: 8000, ...extra,
  });
  const snapshot: DetailsTable = {
    zhipu: {
      'glm-9.1': entry('glm-9.1'),
      'glm-9-1': entry('glm-9.1'),
      'glm-notools': entry('glm-notools', { tools: false }),
      'glm-unknown': entry('glm-unknown', { tools: undefined }),
      'glm-asr': entry('glm-asr', { inputs: ['audio'] }),
      'glm-image': entry('glm-image', { outputs: ['image'] }),
      'glm-noid': { name: 'No id', tools: true },
    },
  };

  it('keeps one entry per canonical id, tool-capable and text in, text out', () => {
    const store = new ModelDetailsStore({ snapshot, cacheDir: () => dir, env: { ORDEWELL_NO_MODELS_DEV: '1' } });
    expect(store.suggestions('zhipu').map((model) => model.id)).toEqual(['glm-9.1']);
  });

  it('answers from the cache when it holds the provider, the snapshot otherwise', async () => {
    const cached = { fetchedAt: 1, format: 3, table: { qwen: { 'qwen-new': entry('qwen-new') } } };
    const { writeFileSync } = await import('fs');
    writeFileSync(join(dir, 'models-dev.json'), JSON.stringify(cached));
    const store = new ModelDetailsStore({ snapshot: { ...snapshot, qwen: { 'qwen-old': entry('qwen-old') } }, cacheDir: () => dir, env: { ORDEWELL_NO_MODELS_DEV: '1' }, now: () => 2 });
    expect(store.suggestions('qwen').map((model) => model.id)).toEqual(['qwen-new']);
    expect(store.suggestions('zhipu').map((model) => model.id)).toEqual(['glm-9.1']);
  });

  it('gives none for a provider that lists its models, or one models.dev does not know', () => {
    const store = new ModelDetailsStore({ snapshot: { ...snapshot, groq: { 'x': entry('x') } }, cacheDir: () => dir, env: { ORDEWELL_NO_MODELS_DEV: '1' } });
    expect(store.suggestions('groq')).toEqual([]);
    expect(store.suggestions('hunyuan')).toEqual([]);
  });
});

describe('trimModelsDev keeps the canonical id', () => {
  it('records the id models.dev states on the entry and on its alias key, and the output modalities', () => {
    const table = trimModelsDev({
      zhipuai: { models: { 'glm-4.7': { id: 'glm-4.7', tool_call: true, modalities: { input: ['text'], output: ['text'] } } } },
    });
    expect(table.zhipu['glm-4.7']).toMatchObject({ id: 'glm-4.7', outputs: ['text'] });
    expect(table.zhipu['glm-4-7']).toMatchObject({ id: 'glm-4.7' });
  });
});

describe('a no-list provider with a built-in runner', () => {
  it('has runner models from the same suggestions', async () => {
    const env = { ZHIPU_API_KEY: 'k' };
    const found = await discoverProviderModels(env, 'zhipu', recording().fetchImpl);
    expect(found.map((m) => m.modelId)).toContain('zhipu:glm-4.7');
  });

  it('words an empty list as "has no model list", never as a failed load', async () => {
    const restore = setEnv({ HUNYUAN_API_KEY: 'k' });
    try {
      const resolver = new ModelResolver(new RunnerRegistry(), {} as IConfig);
      await resolver.modelsForRunners(['hunyuan']);
      const said = resolver.getRunnerDiscoveryErrors().hunyuan ?? '';
      expect(said).toMatch(/no model list/i);
      expect(said).not.toMatch(/couldn.t load|did not answer/i);
    } finally {
      restore();
    }
  });

  // Bug: the empty list was cached as 'no-models', so the runner read "No usable model" and a new pick of it was refused, though a refresh can never fill it.
  it('leaves the runner choosable and neutral: no blocker, no refresh to offer', async () => {
    const restore = setEnv({ HUNYUAN_API_KEY: 'k' });
    try {
      const resolver = new ModelResolver(new RunnerRegistry(), {} as IConfig);
      await resolver.modelsForRunners(['hunyuan']);
      const unlisted = resolver.getRunnerUnlisted().hunyuan;
      expect(unlisted).toBe('no-list');
      const readiness = runnerReadiness({ usable: true }, unlisted);
      expect(readiness.kind).not.toBe('no-usable-model');
      expect(runnerChoice(readiness)).toMatchObject({ blocksNewChoice: false, group: 'choosable' });
      expect(runnerChoice(readiness).recovery).toBeUndefined();
      expect(runnerChoiceRefusal('Tencent Hunyuan', readiness)).toBeNull();
    } finally {
      restore();
    }
  });
});

describe('a key route handed a no-list vendor\'s key', () => {
  const noCommands: ExecImpl = async () => { throw new Error('no model listing command'); };
  const signedOut: AcpClientImpl = async () => 'signed-out' as const;

  // Bug: the planner of Kimi Code read the generic "lists no model it can run. Set one up in Kimi Code", blaming the agent for a vendor with no list.
  it('words the planner\'s empty list with the vendor, not the agent', async () => {
    const recorded = recording();
    const registry = { getManifest: (id: string) => (id === 'kimi-code' ? KIMI_CODE_MANIFEST : undefined) } as unknown as RunnerRegistry;
    const kimi = new ModelResolver(registry, {} as IConfig, { execImpl: noCommands, fetchImpl: recorded.fetchImpl, acpClient: signedOut, env: async () => ({ HUNYUAN_API_KEY: 'k' }) });
    await kimi.modelsForRunners(['kimi-code']);
    expect(kimi.getPlannerDiscoveryErrors()['kimi-code']).toBe('Tencent Hunyuan has no model list: type a model id to use one.');
    expect(recorded.asked).toEqual([]);
  });

  // The vendor is the one the route's key grant would hand a start (`grantKey`), so no saved key is read where the agent's own provider wins.
  it('names the vendor only where the key grant would hand that vendor\'s key', () => {
    const route: AcpKeyRoute = {
      userVariables: ['AGENT_OWN_KEY'],
      reaches: (vendor) => vendor !== 'yi',
      env: (key, endpoint) => ({ AGENT_KEY: key, AGENT_URL: endpoint.baseUrl }),
      telemetryOff: { env: { AGENT_TELEMETRY: 'off' } },
      withoutKey: () => 'Sign in to the agent.',
    };
    const noList = keyRouteModels(route, 'catalog').noModelList!;
    expect(noList({ HUNYUAN_API_KEY: 'k' })).toBe(VENDORS.hunyuan.label);
    // The agent's own variables name its provider: the grant hands nothing, so no saved key's vendor is named.
    expect(noList({ HUNYUAN_API_KEY: 'k', AGENT_OWN_KEY: 'own' })).toBeUndefined();
    // A vendor the route does not reach is no key it hands.
    expect(noList({ YI_API_KEY: 'k' })).toBeUndefined();
    // No key to hand: the grant's refusal is the listing's to report.
    expect(noList({})).toBeUndefined();
    expect(noList({ OPENROUTER_API_KEY: 'k' })).toBeUndefined();
  });
});
