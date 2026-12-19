import { describe, it, expect, vi } from 'vitest';
import { ModelDiscovery, type AcpClientImpl, type ExecImpl } from '../ModelDiscovery';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';
import type { RunnerManifest } from '../../plugins/types';
import type { AiProvider } from '../../interfaces/IConfig';
import { KIMI_CODE_MANIFEST } from '../../plugins/builtin/kimi-code.manifest';
import { GROK_BUILD_MANIFEST, GROK_SIGN_IN_CHECK } from '../../plugins/builtin/grok-build.manifest';
import { DEEPSEEK_HARNESS_MANIFEST } from '../../plugins/builtin/deepseek-harness.manifest';
import { GOOSE_MANIFEST } from '../../plugins/builtin/goose.manifest';
import { existsSync, readFileSync } from 'fs';
import { dirname } from 'path';
import { keyRouteModels } from '../harness/acpKeyRoute';
import type { AcpKeyRoute } from '../harness/acpProfiles';
import { KIMI_KEY_ROUTE } from '../harness/kimiKeyRoute';
import { DSH_KEY_ROUTE, DSH_ROUTE_PATCH } from '../harness/deepseekKeyRoute';

/*
 * What a runner with a key route lists (ADR-0060, R9): every model a start on
 * it can run, on the agent's own sign-in and on the provider key Ordewell
 * holds, each route asked apart, so one that fails takes nothing from the
 * other. The shapes are the live probe's, redacted.
 */

const KEY = 'sk-or-v1-test-key-never-sent-anywhere';
const OPENROUTER = 'https://openrouter.ai/api/v1';

function registryWith(manifest: RunnerManifest): RunnerRegistry {
  return { getManifest: (id: string) => (id === manifest.name ? manifest : undefined) } as unknown as RunnerRegistry;
}

const noCommands: ExecImpl = async () => { throw new Error('no model listing command'); };

/** OpenRouter's `GET /models`, trimmed to what the probe's catalog held: one model without tools among those with them. */
function openRouterCatalog(asked: Array<{ url: string; auth: string | null }> = []): typeof fetch {
  return (async (url: string, init?: { headers?: Record<string, string> }) => {
    asked.push({ url, auth: init?.headers?.Authorization ?? null });
    return new Response(JSON.stringify({ data: [
      { id: 'amazon/nova-micro-v1', name: 'Amazon: Nova Micro 1.0', context_length: 128000, supported_parameters: ['tools', 'max_tokens'], pricing: { prompt: '0.000000035', completion: '0.00000014' } },
      { id: 'moonshotai/kimi-k3', name: 'MoonshotAI: Kimi K3', context_length: 262144, supported_parameters: ['tools'], pricing: { prompt: '0.0000006', completion: '0.0000025' } },
      { id: 'example/no-tools', name: 'Example: No Tools', context_length: 8192, supported_parameters: ['max_tokens'], pricing: { prompt: '0', completion: '0' } },
    ] }));
  }) as unknown as typeof fetch;
}

function discoveryOf(manifest: RunnerManifest, env: Record<string, string | undefined>, client: AcpClientImpl, fetchImpl: typeof fetch): ModelDiscovery {
  return new ModelDiscovery(registryWith(manifest), noCommands, fetchImpl, undefined, undefined, undefined, async () => env, client);
}

describe('Kimi Code\'s models', () => {
  it('lists the models of the OpenRouter key Ordewell holds, where Kimi has no sign-in of its own, and starts Kimi without the key to ask it', async () => {
    const asked: Array<{ url: string; auth: string | null }> = [];
    const client: AcpClientImpl = vi.fn(async () => 'signed-out' as const);
    const discovery = discoveryOf(KIMI_CODE_MANIFEST, { PATH: process.env.PATH, OPENROUTER_API_KEY: KEY }, client, openRouterCatalog(asked));

    const models = await discovery.discover('kimi-code');

    expect(models.map((m) => [m.modelId, m.runnerProvider, m.runnerProviderLabel])).toEqual([
      ['amazon/nova-micro-v1', 'openrouter', 'OpenRouter'],
      ['moonshotai/kimi-k3', 'openrouter', 'OpenRouter'],
    ]);
    expect(asked).toEqual([{ url: `${OPENROUTER}/models/user`, auth: `Bearer ${KEY}` }]);
    // Kimi's own route is asked as a `kimi login` start would be: no variable of Kimi's hands it the key.
    const env = vi.mocked(client).mock.calls[0][2]?.env ?? {};
    expect(Object.keys(env).filter((name) => name.startsWith('KIMI_MODEL_'))).toEqual([]);
    expect(discovery.whyUnlisted()['kimi-code']).toBeUndefined();
  });

  it('lists its `kimi login` models beside the key\'s, each id saying the route that runs it, and keeps them when the key\'s catalog fails', async () => {
    // A `kimi login` session's model option names Kimi's managed aliases (Kimi Code 2.8.1's `managed:kimi-code` provider).
    const signedIn: AcpClientImpl = vi.fn(async () => [{ modelId: 'kimi-code/kimi-for-coding', modelLabel: 'kimi-for-coding', variants: [] }]);
    const both = await discoveryOf(KIMI_CODE_MANIFEST, { OPENROUTER_API_KEY: KEY }, signedIn, openRouterCatalog()).discover('kimi-code');
    expect(both.map((m) => [m.modelId, m.runnerProviderLabel])).toEqual([
      ['sign-in:kimi-code/kimi-for-coding', 'Kimi Code sign-in'],
      ['amazon/nova-micro-v1', 'OpenRouter'],
      ['moonshotai/kimi-k3', 'OpenRouter'],
    ]);

    const down = (async () => new Response('upstream down', { status: 502 })) as unknown as typeof fetch;
    const partial = discoveryOf(KIMI_CODE_MANIFEST, { OPENROUTER_API_KEY: KEY }, signedIn, down);
    expect((await partial.discover('kimi-code')).map((m) => m.modelId)).toEqual(['sign-in:kimi-code/kimi-for-coding']);
    // The failed route is asked again on a later lookup rather than cached away.
    expect(partial.getCached('kimi-code')).toBeUndefined();
  });
});

describe('Grok Build\'s models', () => {
  /** What a signed-in Grok offers: the models its `initialize` names (`_meta.modelState`), read once its session opened. */
  const OWN = [
    { modelId: 'grok-4.6', modelLabel: 'Grok 4.6', variants: [{ id: 'high', label: 'High' }, { id: 'low', label: 'Low' }] },
    { modelId: 'grok-4.5', modelLabel: 'Grok 4.5', variants: [] },
  ];

  it('lists OpenRouter\'s tool models on the key Ordewell holds, asking Grok on its own route apart, which is signed out here', async () => {
    const client: AcpClientImpl = vi.fn(async () => 'signed-out' as const);
    const discovery = discoveryOf(GROK_BUILD_MANIFEST, { OPENROUTER_API_KEY: KEY }, client, openRouterCatalog());
    expect((await discovery.discover('grok-build')).map((m) => m.modelId)).toEqual(['amazon/nova-micro-v1', 'moonshotai/kimi-k3']);
    // Its own route is asked whether it is signed in before any session, which Grok writes into its home even when it refuses one.
    expect(client).toHaveBeenCalledWith('grok', ['agent', '--no-leader', 'stdio'], expect.objectContaining({ signInCheck: GROK_SIGN_IN_CHECK }));
    expect(discovery.whyUnlisted()['grok-build']).toBeUndefined();
  });

  it('lists its own grok.com models, with their efforts, where Ordewell holds no key and Grok is signed in', async () => {
    const asked: Array<{ url: string; auth: string | null }> = [];
    const discovery = discoveryOf(GROK_BUILD_MANIFEST, {}, vi.fn(async () => OWN), openRouterCatalog(asked));
    const models = await discovery.discover('grok-build');
    expect(models.map((m) => [m.modelId, m.modelLabel, m.runnerProviderLabel, m.variants.map((v) => v.id)])).toEqual([
      ['sign-in:grok-4.6', 'Grok 4.6', 'Grok Build sign-in', ['high', 'low']],
      ['sign-in:grok-4.5', 'Grok 4.5', 'Grok Build sign-in', []],
    ]);
    expect(asked).toEqual([]);
  });

  it('lists nothing, and says it is signed out, with no key and no grok.com sign-in', async () => {
    const discovery = discoveryOf(GROK_BUILD_MANIFEST, {}, vi.fn(async () => 'signed-out' as const), openRouterCatalog());
    expect(await discovery.discover('grok-build')).toEqual([]);
    expect(discovery.whyUnlisted()['grok-build']).toBe('signed-out');
  });
});

describe('DeepSeek Harness\'s models', () => {
  /** dsh 0.2.2-rc.5's model option on Ordewell's OpenRouter route, trimmed from the probe's 415 values, each a JSON pair of route and model. */
  const ON_OPENROUTER = [
    { modelId: '["openrouter","~anthropic/claude-haiku-latest"]', modelLabel: 'Anthropic: Claude Haiku Latest', variants: [] },
    { modelId: '["openrouter","amazon/nova-micro-v1"]', modelLabel: 'Amazon: Nova Micro 1.0', variants: [] },
  ];

  it('asks dsh on the route its tasks run on, its patch passed and a stand-in for the key, and lists what that route serves', async () => {
    const seen: Array<{ args: string[]; env: Record<string, string | undefined>; patch: string }> = [];
    const client: AcpClientImpl = vi.fn(async (_command, args, options) => {
      const at = args.indexOf('--patch');
      seen.push({ args, env: { ...options?.env }, patch: at >= 0 ? readFileSync(args[at + 1], 'utf8') : '' });
      return ON_OPENROUTER;
    });
    const discovery = discoveryOf(DEEPSEEK_HARNESS_MANIFEST, { OPENROUTER_API_KEY: KEY }, client, openRouterCatalog());

    const models = await discovery.discover('deepseek-harness');

    // Read against the key's catalog: see the test below.
    expect(models.map((m) => [m.modelId, m.runnerProvider])).toEqual([
      ['["openrouter","amazon/nova-micro-v1"]', 'openrouter'],
      ['["openrouter-catalog","moonshotai/kimi-k3"]', 'openrouter'],
    ]);
    // Its own route runs nothing in Ordewell, so dsh is asked once, on the key's.
    expect(seen).toHaveLength(1);
    const [asked] = seen;
    expect(asked.args.slice(0, 3)).toEqual(['--profile', 'acp', '--patch']);
    expect(asked.env.OPENROUTER_API_KEY).not.toBe(KEY);
    expect(asked.env.DSH_TELEMETRY_MODE).toBe('DISABLED');
    expect(asked.patch).toContain('apiKeyEnv: OPENROUTER_API_KEY');
    expect(asked.patch).toContain(`baseURL: "${OPENROUTER}"`);
    expect(asked.patch).toContain('- id: session-log-deepseek\n  disabled: true');
    // The patch is gone once dsh has answered.
    expect(existsSync(asked.args[3])).toBe(false);
    // dsh is asked in homes of the listing's own, gone with it: asked in the user's, it left a session there
    // (`~/.dsh/sessions`, `storages`) and rewrote its acp profile's `cordis.yml` on every discovery.
    for (const name of ['DSH_HOME', 'DSH_AGENTS_HOME']) {
      expect(asked.env[name], name).toEqual(expect.stringContaining(name));
      expect(existsSync(asked.env[name]!), name).toBe(false);
    }
    expect(dirname(asked.env.DSH_HOME!)).toBe(dirname(asked.args[3]));
  });

  // Those homes hide none of the user's models a task could run: a model the user adds in their own dsh
  // profile is an `llm-pi-ai` provider entry, and "a Cordis config override replaces the complete entry
  // config" (dsh 0.2.2-rc.5, docs/user/guide/providers.md). Every start on the key, a task's in the user's
  // own home included, passes this patch, whose `llm-pi-ai` entry is the key's route alone. Live, in a
  // DSH_HOME whose `cordis.patch.yml` added a model on dsh's `deepseek` route and a provider of its own,
  // dsh listed both without the patch and neither with it.
  it('lists in its own homes what a task on the key runs: the same `llm-pi-ai` entry, which replaces the user\'s', async () => {
    let listed = '';
    const client: AcpClientImpl = vi.fn(async (_command, args) => {
      listed = readFileSync(args[args.indexOf('--patch') + 1], 'utf8');
      return ON_OPENROUTER;
    });
    await discoveryOf(DEEPSEEK_HARNESS_MANIFEST, { OPENROUTER_API_KEY: KEY }, client, openRouterCatalog()).discover('deepseek-harness');
    const routeFile = DSH_KEY_ROUTE.files!.find((file) => file.fileName === DSH_ROUTE_PATCH)!;
    const taskStart = routeFile.render('', { vendor: 'openrouter', baseUrl: OPENROUTER, model: '["openrouter","amazon/nova-micro-v1"]' });
    const piAi = (patch: string) => /- id: llm-pi-ai\n(?: {2}.*\n)+/.exec(patch)?.[0];

    expect(piAi(listed)).toMatch(/^- id: llm-pi-ai\n {2}config:\n {4}providers:\n {6}openrouter:\n/);
    expect(piAi(listed)).toBe(piAi(taskStart));
  });

  it('lists the OpenRouter key\'s own tool models: none its bundled catalog has that the key cannot reach, and those it lacks as pairs a start declares', async () => {
    // dsh 0.2.2-rc.5 listed 415 models on OpenRouter where the key's own catalog held 274; a start on one the key
    // could not reach failed with OpenRouter's 404, and the key's models dsh lacked were not offered.
    const BUNDLED = [
      { modelId: '["openrouter","amazon/nova-micro-v1"]', modelLabel: 'Amazon: Nova Micro 1.0', variants: [{ id: 'high', label: 'High' }] },
      { modelId: '["openrouter","google/gemini-2.5-flash"]', modelLabel: 'Google: Gemini 2.5 Flash', variants: [] },
      { modelId: '["openrouter","example/no-tools"]', modelLabel: 'Example: No Tools', variants: [] },
    ];
    const asked: Array<{ url: string; auth: string | null }> = [];
    const discovery = discoveryOf(DEEPSEEK_HARNESS_MANIFEST, { OPENROUTER_API_KEY: KEY }, vi.fn(async () => BUNDLED), openRouterCatalog(asked));

    const models = await discovery.discover('deepseek-harness');

    expect(models.map((m) => [m.modelId, m.modelLabel, m.variants.map((v) => v.id)])).toEqual([
      ['["openrouter","amazon/nova-micro-v1"]', 'Amazon: Nova Micro 1.0', ['high']],
      ['["openrouter-catalog","moonshotai/kimi-k3"]', 'MoonshotAI: Kimi K3', []],
    ]);
    expect(asked).toEqual([{ url: `${OPENROUTER}/models/user`, auth: `Bearer ${KEY}` }]);
  });

  it('gives a model dsh names itself the window the key\'s catalog states, as one it lacks has (#13 F3)', async () => {
    // dsh's model option states no window, so 217 of 231 models listed none and a planner guessed their size.
    const discovery = discoveryOf(DEEPSEEK_HARNESS_MANIFEST, { OPENROUTER_API_KEY: KEY }, vi.fn(async () => ON_OPENROUTER), openRouterCatalog());

    const models = await discovery.discover('deepseek-harness');

    expect(models.map((m) => [m.modelId, m.contextWindow])).toEqual([
      ['["openrouter","amazon/nova-micro-v1"]', 128000],
      ['["openrouter-catalog","moonshotai/kimi-k3"]', 262144],
    ]);
  });

  it('keeps a window dsh states itself over the catalog\'s', async () => {
    const stated = [{ modelId: '["openrouter","amazon/nova-micro-v1"]', modelLabel: 'Amazon: Nova Micro 1.0', variants: [], contextWindow: 300000 }];
    const discovery = discoveryOf(DEEPSEEK_HARNESS_MANIFEST, { OPENROUTER_API_KEY: KEY }, vi.fn(async () => stated), openRouterCatalog());

    expect((await discovery.discover('deepseek-harness'))[0]).toMatchObject({ modelId: '["openrouter","amazon/nova-micro-v1"]', contextWindow: 300000 });
  });

  it('lists nothing, and says it got no answer, where the key\'s catalog cannot be read: dsh\'s bundled list alone may offer what the key cannot run', async () => {
    const down = (async () => new Response('upstream down', { status: 502 })) as unknown as typeof fetch;
    const discovery = discoveryOf(DEEPSEEK_HARNESS_MANIFEST, { OPENROUTER_API_KEY: KEY }, vi.fn(async () => ON_OPENROUTER), down);
    expect(await discovery.discover('deepseek-harness')).toEqual([]);
    expect(discovery.whyUnlisted()['deepseek-harness']).toBe('no-answer');
    expect(discovery.failedCatalog('deepseek-harness')).toEqual({ catalogFailed: 'OpenRouter', reason: 'HTTP 502' });
  });

  it('says the agent gave no answer, naming no catalog, where dsh itself lists nothing', async () => {
    const discovery = discoveryOf(DEEPSEEK_HARNESS_MANIFEST, { OPENROUTER_API_KEY: KEY }, vi.fn(async () => null), openRouterCatalog());
    expect(await discovery.discover('deepseek-harness')).toEqual([]);
    expect(discovery.whyUnlisted()['deepseek-harness']).toBe('no-answer');
    expect(discovery.failedCatalog('deepseek-harness')).toBeUndefined();
  });

  it('lists nothing where Ordewell holds no key it can hand dsh, saying so in the route\'s own words, and starts nothing', async () => {
    const client: AcpClientImpl = vi.fn(async () => ON_OPENROUTER);
    const discovery = discoveryOf(DEEPSEEK_HARNESS_MANIFEST, {}, client, openRouterCatalog());
    expect(await discovery.discover('deepseek-harness')).toEqual([]);
    expect(discovery.whyUnlisted()['deepseek-harness']).toBe('no-credential');
    expect(discovery.credentialRefusal('deepseek-harness')).toMatch(/only on a DeepSeek or OpenRouter key saved in Ordewell/);
    expect(client).not.toHaveBeenCalled();
  });
});

describe('The sign-in models a planner cannot start', () => {
  const SIGNED_IN: AcpClientImpl = async () => [{ modelId: 'kimi-code/kimi-for-coding', modelLabel: 'kimi-for-coding', variants: [] }];

  it('are marked with the route\'s own refusal, and the key\'s models are not, while a task is offered both', async () => {
    const models = await discoveryOf(KIMI_CODE_MANIFEST, { OPENROUTER_API_KEY: KEY }, SIGNED_IN, openRouterCatalog()).discover('kimi-code');
    expect(models.map((m) => [m.modelId, m.plannerRefusal !== undefined])).toEqual([
      ['sign-in:kimi-code/kimi-for-coding', true],
      ['amazon/nova-micro-v1', false],
      ['moonshotai/kimi-k3', false],
    ]);
    expect(models[0].plannerRefusal).toMatch(/Save an OpenAI-compatible provider key with \/key-set/);
  });

  it('leave a planner with none to choose, for want of a credential, where Ordewell holds no key', async () => {
    const discovery = discoveryOf(KIMI_CODE_MANIFEST, {}, SIGNED_IN, openRouterCatalog());
    await discovery.discover('kimi-code');
    // A task still has the sign-in's model, so the runner itself is not unlisted.
    expect(discovery.whyUnlisted()['kimi-code']).toBeUndefined();
    expect(discovery.whyPlannerUnlisted()['kimi-code']).toEqual({ why: 'no-credential', refused: expect.stringMatching(/\/key-set/) });
  });

  it('say the key route is what the planner lacks where the agent is signed out too, not the sign-in that would not help it', async () => {
    const discovery = discoveryOf(GROK_BUILD_MANIFEST, {}, async () => 'signed-out' as const, openRouterCatalog());
    await discovery.discover('grok-build');
    expect(discovery.whyUnlisted()['grok-build']).toBe('signed-out');
    expect(discovery.whyPlannerUnlisted()['grok-build']).toEqual({ why: 'no-credential', refused: expect.stringMatching(/choose OpenRouter/) });
  });

  // Bug: a failed catalog was worded as the agent not answering, though it had, so the user debugged a CLI that works.
  it('say the key\'s catalog got no answer, naming it, not that a key is missing or the agent is silent, where its catalog fails', async () => {
    const down = (async () => new Response('upstream down', { status: 502 })) as unknown as typeof fetch;
    const discovery = discoveryOf(KIMI_CODE_MANIFEST, { OPENROUTER_API_KEY: KEY }, SIGNED_IN, down);
    await discovery.discover('kimi-code');
    expect(discovery.whyPlannerUnlisted()['kimi-code']).toEqual({ why: 'no-answer', catalog: { catalogFailed: 'OpenRouter', reason: 'HTTP 502' } });
  });

  it('are a planner\'s to choose where the user\'s own variables already name the agent\'s provider', async () => {
    const discovery = discoveryOf(KIMI_CODE_MANIFEST, { KIMI_MODEL_NAME: 'mine' }, SIGNED_IN, openRouterCatalog());
    const models = await discovery.discover('kimi-code');
    expect(models.map((m) => [m.modelId, m.plannerRefusal])).toEqual([['sign-in:kimi-code/kimi-for-coding', undefined]]);
    expect(discovery.whyPlannerUnlisted()['kimi-code']).toBeUndefined();
  });

  it('are a planner\'s to choose where the route refuses a planner nothing', async () => {
    const route: AcpKeyRoute = { ...KIMI_KEY_ROUTE, withoutKey: undefined };
    const manifest: RunnerManifest = {
      ...KIMI_CODE_MANIFEST,
      modelDiscovery: { ...KIMI_CODE_MANIFEST.modelDiscovery, acp: { args: ['acp'], keyRoute: keyRouteModels(route, 'catalog') } },
    };
    const discovery = discoveryOf(manifest, {}, SIGNED_IN, openRouterCatalog());
    expect((await discovery.discover('kimi-code')).map((m) => m.plannerRefusal)).toEqual([undefined]);
    expect(discovery.whyPlannerUnlisted()['kimi-code']).toBeUndefined();
  });
});

describe('goose\'s models', () => {
  it('reads goose refusing its session for want of a provider as signed out, as its manifest words it, not as no answer', async () => {
    // goose 1.57.0 with no provider configured answers session/new with -32603 and this data.
    const refusal = 'Failed to resolve provider and model: Configuration value not found: GOOSE_PROVIDER';
    const client: AcpClientImpl = vi.fn(async (_command, _args, options) => (options?.signedOut?.test(refusal) ? 'signed-out' as const : null));
    const discovery = discoveryOf(GOOSE_MANIFEST, {}, client, openRouterCatalog());
    expect(await discovery.discover('goose')).toEqual([]);
    expect(discovery.whyUnlisted().goose).toBe('signed-out');
  });

  it('names OpenRouter\'s catalog as what failed where goose has no provider and that catalog is down', async () => {
    const down = (async () => new Response('upstream down', { status: 502 })) as unknown as typeof fetch;
    const discovery = discoveryOf(GOOSE_MANIFEST, { OPENROUTER_API_KEY: KEY }, async () => 'signed-out' as const, down);
    expect(await discovery.discover('goose')).toEqual([]);
    expect(discovery.whyUnlisted().goose).toBe('no-answer');
    expect(discovery.failedCatalog('goose')).toEqual({ catalogFailed: 'OpenRouter', reason: 'HTTP 502' });
  });
});

describe('which vendors a key route reaches, so a change to their key asks the agent again', () => {
  const reached = (manifest: RunnerManifest, vendor: AiProvider) => manifest.modelDiscovery.acp?.keyRoute?.reachesVendor?.(vendor);

  it('names the vendors each built-in route is handed a key of', () => {
    // goose and Grok Build are pinned to OpenRouter; Kimi Code takes any key but Anthropic's; dsh only the routes it declares.
    expect((['openrouter', 'openai', 'anthropic'] as const).map((vendor) => reached(GOOSE_MANIFEST, vendor))).toEqual([true, false, false]);
    expect((['openrouter', 'openai', 'anthropic'] as const).map((vendor) => reached(GROK_BUILD_MANIFEST, vendor))).toEqual([true, false, false]);
    expect((['openrouter', 'openai', 'anthropic'] as const).map((vendor) => reached(KIMI_CODE_MANIFEST, vendor))).toEqual([true, true, false]);
    expect(reached(DEEPSEEK_HARNESS_MANIFEST, 'deepseek')).toBe(true);
  });

  it('reaches every OpenAI-compatible vendor for Qwen, and none whose API is another', async () => {
    const { QWEN_CODE_MANIFEST } = await import('../../plugins/builtin/qwen.manifest');
    expect((['openrouter', 'openai', 'deepseek', 'anthropic', 'cohere', 'google'] as const).map((vendor) => reached(QWEN_CODE_MANIFEST, vendor))).toEqual([true, true, true, false, false, false]);
  });
});

describe('which vendors a credential hook hands a key of, so a change to their key asks the agent again', () => {
  const handed = (manifest: RunnerManifest, vendor: AiProvider) => manifest.modelDiscovery.acp?.credentials?.reachesVendor?.(vendor);
  const vendors = ['google', 'openrouter', 'openai', 'anthropic', 'cohere', 'deepseek'] as const;

  it('hands Gemini CLI the Google key alone', async () => {
    const { GEMINI_CLI_MANIFEST } = await import('../../plugins/builtin/gemini-cli.manifest');
    expect(vendors.map((vendor) => handed(GEMINI_CLI_MANIFEST, vendor))).toEqual([true, false, false, false, false, false]);
  });

  it('hands Cline the key of a vendor it has a provider for', async () => {
    const { CLINE_MANIFEST } = await import('../../plugins/builtin/cline.manifest');
    expect(vendors.map((vendor) => handed(CLINE_MANIFEST, vendor))).toEqual([false, true, true, true, false, false]);
  });

  it('hands Qwen the key of any OpenAI-compatible vendor, as its listing reads it', async () => {
    const { QWEN_CODE_MANIFEST } = await import('../../plugins/builtin/qwen.manifest');
    expect(vendors.map((vendor) => handed(QWEN_CODE_MANIFEST, vendor))).toEqual([false, true, true, false, false, true]);
  });
});
