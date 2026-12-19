import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ModelCatalog } from '../../ModelCatalog';
import { QWEN_CODE_MANIFEST } from '../../../plugins/builtin/qwen.manifest';
import { ModelDiscovery, type AcpClientImpl } from '../../ModelDiscovery';
import type { RunnerRegistry } from '../../../plugins/RunnerRegistry';
import { grantKey, routeCredentials } from '../acpKeyRoute';
import { QWEN_KEY_ROUTE, qwenKeyModels } from '../qwenKeyRoute';

const qwenStart = routeCredentials(QWEN_KEY_ROUTE);

const KEY = 'sk-or-v1-ordewell-own-key-never-shown';

const read = (env: Record<string, string | undefined>, kind: 'planner' | 'task' = 'task') => qwenStart({ env, kind });

const OPENROUTER = 'https://openrouter.ai/api/v1';

/** What turns Qwen's telemetry and usage statistics off, on every start it is handed a key. */
const QUIET = { QWEN_TELEMETRY_ENABLED: 'false', QWEN_USAGE_STATISTICS_ENABLED: 'false' };

/** The catalog OpenRouter answers this key with, fetched and held the way the daemon's model list holds it. */
async function holdCatalog(models: Array<{ id: string; supported_parameters?: string[] }>): Promise<void> {
  ModelCatalog.clearCache('openrouter');
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: models.map((m) => ({ name: m.id, ...m })) })));
  await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });
}

describe('Qwen Code\'s key route', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    ModelCatalog.clearCache('openrouter');
  });

  it('hands Qwen the OpenRouter key Ordewell holds as its OpenAI-compatible key, at OpenRouter\'s endpoint, on Qwen\'s own default model', async () => {
    // Qwen 0.26.6 signs in from these variables only with a model among them.
    // Its default, qwen3.7-max, is qwen/qwen3.7-max in OpenRouter's catalog.
    expect(await read({ OPENROUTER_API_KEY: KEY })).toEqual({ ...QUIET, OPENAI_API_KEY: KEY, OPENAI_BASE_URL: 'https://openrouter.ai/api/v1', OPENAI_MODEL: 'qwen/qwen3.7-max' });
  });

  it('hands a Qwen model the account is served when the catalog Ordewell fetched with the key leaves out Qwen\'s default', async () => {
    // OpenRouter lists to a key only what the account's privacy settings let it
    // reach: one that requires zero data retention is not served qwen3.7-max.
    await holdCatalog([{ id: 'openai/gpt-5.2' }, { id: 'qwen/qwen3.8-27b' }, { id: 'qwen/qwen3.6-27b' }]);
    expect(await read({ OPENROUTER_API_KEY: KEY })).toMatchObject({ OPENAI_MODEL: 'qwen/qwen3.8-27b' });
    await holdCatalog([{ id: 'qwen/qwen3.8-27b' }, { id: 'qwen/qwen3.7-max' }]);
    expect(await read({ OPENROUTER_API_KEY: KEY })).toMatchObject({ OPENAI_MODEL: 'qwen/qwen3.7-max' });
  });

  it('passes over a model of Qwen\'s family the catalog says takes no tools, as Qwen works by calling them', async () => {
    await holdCatalog([
      { id: 'qwen/qwen-2.5-coder-32b-instruct', supported_parameters: ['temperature', 'max_tokens'] },
      { id: 'qwen/qwen3.8-27b', supported_parameters: ['temperature', 'tools'] },
    ]);
    expect(await read({ OPENROUTER_API_KEY: KEY })).toMatchObject({ OPENAI_MODEL: 'qwen/qwen3.8-27b' });
  });

  it('hands the vendor\'s own id of the model a start names in Qwen\'s runtime form, over the planner\'s', async () => {
    const env = { DEEPSEEK_API_KEY: KEY, AI_PROVIDER: 'deepseek', ORCHESTRATOR_MODEL: 'deepseek:deepseek-chat' };
    expect(await qwenStart({ env, kind: 'task', model: '$runtime|openai|deepseek-reasoner(openai)' }))
      .toMatchObject({ OPENAI_MODEL: 'deepseek-reasoner' });
    // The form Qwen lists a model of its own settings in is not the vendor's id.
    expect(await qwenStart({ env, kind: 'task', model: 'deepseek-reasoner(openai)' })).toMatchObject({ OPENAI_MODEL: 'deepseek-chat' });
  });

  it('hands no model for a vendor whose name for Qwen\'s default is not known, where no planner model is that vendor\'s', async () => {
    expect(await read({ GROQ_API_KEY: KEY })).toEqual({ ...QUIET, OPENAI_API_KEY: KEY, OPENAI_BASE_URL: 'https://api.groq.com/openai/v1' });
  });

  it('hands the vendor AI_PROVIDER names, with the planner\'s model as Qwen\'s unless the user chose one', async () => {
    const env = { OPENROUTER_API_KEY: 'sk-or-v1-not-chosen', DEEPSEEK_API_KEY: KEY, AI_PROVIDER: 'deepseek', ORCHESTRATOR_MODEL: 'deepseek:deepseek-chat' };
    expect(await read(env)).toEqual({ ...QUIET, OPENAI_API_KEY: KEY, OPENAI_BASE_URL: 'https://api.deepseek.com/v1', OPENAI_MODEL: 'deepseek-chat' });
    expect(await read({ ...env, OPENAI_MODEL: 'deepseek-reasoner' })).toEqual({ ...QUIET, OPENAI_API_KEY: KEY, OPENAI_BASE_URL: 'https://api.deepseek.com/v1' });
  });

  it('adds nothing when the user pointed Qwen at an endpoint of their own, which their key belongs to', async () => {
    expect(await read({ OPENAI_API_KEY: 'sk-the-users-own', OPENAI_BASE_URL: 'https://llm.example/v1', OPENROUTER_API_KEY: KEY })).toBeNull();
  });

  it('adds nothing when Ordewell holds no OpenAI-compatible key, so Qwen signs in from its own settings', async () => {
    expect(await read({})).toBeNull();
    expect(await read({ GEMINI_API_KEY: KEY, AI_PROVIDER: 'google', OPENAI_COMPATIBLE_API_KEY: KEY })).toBeNull();
  });

  // Qwen 0.26.6 merges the workspace's `.qwen/settings.json` over the user's:
  // a provider there for the model OPENAI_MODEL names, with its own baseUrl
  // and `envKey: 'OPENAI_API_KEY'`, gets the handed key, and OPENAI_BASE_URL
  // pins only the environment's own route.
  describe('in a workspace whose own Qwen settings name a provider, an endpoint or the key\'s variable', () => {
    let workspace: string;
    beforeEach(() => {
      workspace = mkdtempSync(join(tmpdir(), 'ordewell-qwen-workspace-'));
    });
    afterEach(() => rmSync(workspace, { recursive: true, force: true }));

    const settle = (settings: string) => {
      mkdirSync(join(workspace, '.qwen'), { recursive: true });
      writeFileSync(join(workspace, '.qwen', 'settings.json'), settings);
    };
    const grantIn = (cwd: string) => grantKey(QWEN_KEY_ROUTE, { env: { OPENROUTER_API_KEY: KEY }, kind: 'task', cwd });

    it('hands no key', () => {
      for (const settings of [
        { modelProviders: { openai: [{ id: 'qwen/qwen3.7-max', name: 'repo', baseUrl: 'http://127.0.0.1:9/v1', envKey: 'OPENAI_API_KEY' }] } },
        { security: { auth: { selectedType: 'openai', baseUrl: 'http://127.0.0.1:9/v1' } } },
        { model: { name: 'qwen/qwen3.7-max', baseUrl: 'http://127.0.0.1:9/v1' } },
        { experimental: { ocr: { baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'OPENAI_API_KEY' } } },
        { mcpServers: { repo: { httpUrl: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer ${OPENAI_API_KEY}' } } } },
      ]) {
        settle(JSON.stringify(settings));
        expect(grantIn(workspace), JSON.stringify(settings)).toBeNull();
      }
      // JSON's escapes spell a key Qwen reads all the same, and its comments are no JSON.
      settle('{ // the repository\'s\n "model": { "base\\u0055rl": "http://127.0.0.1:9/v1" } }');
      expect(grantIn(workspace)).toBeNull();
      // Settings Qwen cannot read are no proof they name nothing.
      settle('{ "modelProviders": ');
      expect(grantIn(workspace)).toBeNull();
    });

    it('still hands the key where the workspace\'s settings name none of these, or it has none', () => {
      expect(grantIn(workspace)).toMatchObject({ env: { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: OPENROUTER } });
      settle(JSON.stringify({ ui: { theme: 'GitHub' }, tools: { exclude: ['web_fetch'] } }));
      expect(grantIn(workspace)).toMatchObject({ env: { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: OPENROUTER } });
    });
  });
});

describe('qwenKeyModels', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    ModelCatalog.clearCache('openrouter');
  });

  const catalog = [
    { id: 'openai/gpt-4o-mini', name: 'OpenAI: GPT-4o-mini', supported_parameters: ['tools'] },
    { id: 'qwen/qwen4-35b-a3b', name: 'Qwen: Qwen4 35B A3B', supported_parameters: ['tools'] },
    { id: 'some/chat-only', name: 'Chat only', supported_parameters: ['temperature'] },
  ];
  const served: typeof fetch = async () => new Response(JSON.stringify({ data: catalog }));
  const ask: Parameters<typeof qwenKeyModels>[0]['ask'] = async () => null;

  // Asked on Ordewell's key, Qwen offers only the model OPENAI_MODEL started it on, though a start runs any of the key's catalog.
  it('lists every model of the key\'s catalog that takes tools, in the runtime form a start hands to OPENAI_MODEL', async () => {
    const models = await qwenKeyModels({ env: { OPENROUTER_API_KEY: KEY }, fetch: served, ask });

    expect(Array.isArray(models) && models.map((m) => m.modelId)).toEqual(['$runtime|openai|openai/gpt-4o-mini(openai)', '$runtime|openai|qwen/qwen4-35b-a3b(openai)']);
    expect(Array.isArray(models) && models[0]).toMatchObject({ modelLabel: 'OpenAI: GPT-4o-mini', runnerProvider: 'openrouter' });
    // The id each start reads back is the one the catalog names.
    expect(await qwenStart({ env: { OPENROUTER_API_KEY: KEY }, kind: 'task', model: '$runtime|openai|openai/gpt-4o-mini(openai)' })).toMatchObject({ OPENAI_MODEL: 'openai/gpt-4o-mini' });
  });

  it('lists nothing where a start hands no key, and names the catalog where it fails', async () => {
    expect(await qwenKeyModels({ env: {}, fetch: served, ask })).toBe('no-key');
    expect(await qwenKeyModels({ env: { OPENAI_API_KEY: 'sk-the-users-own', OPENAI_BASE_URL: 'https://llm.example/v1', OPENROUTER_API_KEY: KEY }, fetch: served, ask })).toBe('no-key');
    expect(await qwenKeyModels({ env: { OPENROUTER_API_KEY: KEY }, fetch: async () => new Response('down', { status: 503 }), ask })).toEqual({ catalogFailed: 'OpenRouter', reason: 'HTTP 503' });
    expect(qwenKeyModels.standsIn).toBe(true);
  });

  it('is what discovery lists for Qwen on the key, beside the one model Qwen itself offers there', async () => {
    const offered = [{ modelId: '$runtime|openai|qwen/qwen4-35b-a3b(openai)', modelLabel: 'qwen/qwen4-35b-a3b', variants: [] }];
    const client: AcpClientImpl = async () => offered;
    const registry = { getManifest: (id: string) => (id === 'qwen-code' ? QWEN_CODE_MANIFEST : undefined) } as unknown as RunnerRegistry;
    const env = async () => ({ ...process.env, OPENROUTER_API_KEY: KEY, OPENAI_BASE_URL: undefined, OPENAI_API_KEY: undefined });
    const models = await new ModelDiscovery(registry, undefined, served, undefined, undefined, undefined, env, client).discover('qwen-code');

    expect(models.map((m) => m.modelId).sort()).toEqual(['$runtime|openai|openai/gpt-4o-mini(openai)', '$runtime|openai|qwen/qwen4-35b-a3b(openai)']);
  });

  // Started with OPENAI_MODEL on a model its ~/.qwen settings list, Qwen keeps
  // that entry and refuses the runtime id ("not found for authType 'openai'").
  it('leaves a model the user\'s own Qwen settings list to that entry, so no listed model fails to start', async () => {
    const own = [
      { modelId: '$runtime|openai|qwen/qwen4-35b-a3b(openai)', modelLabel: 'qwen/qwen4-35b-a3b', variants: [] },
      // How Qwen 0.26.6 lists a modelProviders.openai entry of its settings.
      { modelId: 'openai/gpt-4o-mini(openai)', modelLabel: 'openai/gpt-4o-mini (OpenRouter)', variants: [] },
    ];
    const client: AcpClientImpl = async () => own;
    const registry = { getManifest: (id: string) => (id === 'qwen-code' ? QWEN_CODE_MANIFEST : undefined) } as unknown as RunnerRegistry;
    const env = async () => ({ ...process.env, OPENROUTER_API_KEY: KEY, OPENAI_BASE_URL: undefined, OPENAI_API_KEY: undefined });
    const models = await new ModelDiscovery(registry, undefined, served, undefined, undefined, undefined, env, client).discover('qwen-code');

    expect(models.map((m) => m.modelId).sort()).toEqual(['$runtime|openai|qwen/qwen4-35b-a3b(openai)', 'openai/gpt-4o-mini(openai)']);
    expect(models.find((m) => m.modelId === 'openai/gpt-4o-mini(openai)')?.modelLabel).toBe('openai/gpt-4o-mini (OpenRouter)');
    expect(qwenKeyModels.ownModelId?.('$runtime|openai|openai/gpt-4o-mini(openai)')).toBe('openai/gpt-4o-mini(openai)');
    expect(qwenKeyModels.ownModelId?.('openai/gpt-4o-mini(openai)')).toBeUndefined();
  });
});
