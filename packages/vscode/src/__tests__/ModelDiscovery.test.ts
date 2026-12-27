import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { getProviderMeta, ModelResolver, resetInstalledPlanner, RunnerInstallation, RunnerRegistry, type DiscoveredModel } from '@ordewell/core';
import { ModelDiscovery, type ModelDiscoveryDeps } from '../ModelDiscovery';
import type { ApiKeyValidation } from '../adapters/ApiKeyValidator';

const validateApiKey = vi.hoisted(() => vi.fn<(provider: string, key: string, opts?: { baseUrl?: string }) => Promise<ApiKeyValidation>>());
vi.mock('../adapters/ApiKeyValidator', () => ({ validateApiKey }));

/** Any method a test does not name answers nothing, so only what a case is about needs a fake. */
function anything<T>(named: Partial<Record<keyof T, unknown>> = {}): T {
  return new Proxy(named as object, {
    get: (target, key) => (key in target ? Reflect.get(target, key) : (key === 'then' ? undefined : vi.fn())),
  }) as T;
}

function harness(options: { inputs?: (string | undefined)[]; baseUrls?: Record<string, string>; customUrl?: string } = {}) {
  const inputs = [...(options.inputs ?? [])];
  const window = {
    showQuickPick: vi.fn(),
    showInputBox: vi.fn(async () => inputs.shift()),
    withProgress: vi.fn(async (_opts: unknown, task: () => Promise<unknown>) => task()),
    showErrorMessage: vi.fn(async () => undefined),
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
  };
  const config = {
    getProviderBaseUrl: vi.fn((provider: string) => options.baseUrls?.[provider] ?? ''),
    openaiCompatibleBaseUrl: options.customUrl ?? '',
    update: vi.fn(async () => {}),
  };
  const secretStore = { set: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
  const onApiKeySaved = vi.fn(async () => {});
  const discovery = new ModelDiscovery(anything<ModelDiscoveryDeps>({
    vscodeApi: { window, ProgressLocation: { Notification: 15 } },
    config,
    secretStore,
    onApiKeySaved,
  }));
  vi.spyOn(discovery, 'refresh').mockResolvedValue();
  const show = vi.spyOn(discovery, 'show').mockResolvedValue();
  return { discovery, show, window, config, secretStore, onApiKeySaved };
}

afterEach(() => {
  validateApiKey.mockReset();
  resetInstalledPlanner();
});

describe('the key wizard', () => {
  // Bug: every OpenAI-style key was checked at the provider's public host, so a gateway's key was refused and never saved.
  it('checks a key at the endpoint the provider is configured with', async () => {
    validateApiKey.mockResolvedValue({ status: 'valid' });
    const h = harness({ inputs: ['sk-gw'], baseUrls: { openai: 'https://gateway.example/v1' } });

    await h.discovery.runApiKeyWizard('openai');

    expect(validateApiKey).toHaveBeenCalledWith('openai', 'sk-gw', { baseUrl: 'https://gateway.example/v1' });
    expect(h.secretStore.set).toHaveBeenCalledWith('openaiKey', 'sk-gw');
    expect(h.window.showInformationMessage).toHaveBeenCalledWith('API key configured for OpenAI.');
  });

  // A key changes one vendor's catalog: the others', and every agent's, stay as they were.
  it('invalidates only the vendor whose key it saved, and draws the lists without asking every agent again', async () => {
    validateApiKey.mockResolvedValue({ status: 'valid' });
    const h = harness({ inputs: ['sk-gw'] });

    await h.discovery.runApiKeyWizard('openai');

    expect(h.onApiKeySaved).toHaveBeenCalledWith(['openai']);
    expect(h.show).toHaveBeenCalledTimes(1);
  });

  // Bug: Perplexity has no model list to check a key against, so every key read as invalid and the wizard asked again until Escape.
  it('saves a key it has no way to check, and says it was not checked', async () => {
    validateApiKey.mockResolvedValue({ status: 'unchecked' });
    const h = harness({ inputs: ['pplx-1'] });

    await h.discovery.runApiKeyWizard('perplexity');

    expect(h.window.showInputBox).toHaveBeenCalledTimes(1);
    expect(h.secretStore.set).toHaveBeenCalledWith('perplexityKey', 'pplx-1');
    expect(h.window.showWarningMessage).toHaveBeenCalledWith('Perplexity lists no models to check a key against: saved the key without checking it.');
  });

  // Bug: Custom's key was stored alone, and Custom is configured by its endpoint, so no Custom planner or runner appeared.
  it('asks Custom for its endpoint first, checks the key there, and saves both', async () => {
    validateApiKey.mockResolvedValue({ status: 'valid' });
    const h = harness({ inputs: ['http://localhost:8000/v1', 'sk-local'], customUrl: 'http://localhost:11434/v1' });

    await h.discovery.runApiKeyWizard('openai_compatible');

    const endpointBox = h.window.showInputBox.mock.calls[0] as unknown as [{ value?: string; validateInput: (value: string) => string | undefined }];
    expect(endpointBox[0].value).toBe('http://localhost:11434/v1');
    expect(endpointBox[0].validateInput('localhost:8000')).toBe('Enter the endpoint URL, starting with http:// or https://.');
    expect(endpointBox[0].validateInput('http://localhost:8000/v1')).toBeUndefined();
    expect(validateApiKey).toHaveBeenCalledWith('openai_compatible', 'sk-local', { baseUrl: 'http://localhost:8000/v1' });
    expect(h.config.update).toHaveBeenCalledWith('openaiCompatibleBaseUrl', 'http://localhost:8000/v1');
    expect(h.secretStore.set).toHaveBeenCalledWith('openaiCompatibleKey', 'sk-local');
    expect(h.onApiKeySaved).toHaveBeenCalled();
    expect(h.window.showInformationMessage).toHaveBeenCalledWith('Endpoint and API key configured for Custom.');
  });

  // Bug: saved with no key, Custom kept the key stored before, which was then sent to the new endpoint.
  it('saves Custom\'s endpoint alone when it takes no key, and removes the key stored before', async () => {
    validateApiKey.mockResolvedValue({ status: 'valid' });
    const h = harness({ inputs: ['http://localhost:11434/v1', ''] });

    await h.discovery.runApiKeyWizard('openai_compatible');

    expect(validateApiKey).toHaveBeenCalledWith('openai_compatible', '', { baseUrl: 'http://localhost:11434/v1' });
    expect(h.config.update).toHaveBeenCalledWith('openaiCompatibleBaseUrl', 'http://localhost:11434/v1');
    expect(h.secretStore.set).not.toHaveBeenCalled();
    expect(h.secretStore.delete).toHaveBeenCalledWith('openaiCompatibleKey');
    expect(h.window.showInformationMessage).toHaveBeenCalledWith('Endpoint configured for Custom.');
  });

  // Bug: VS Code refuses to write a setting the extension does not declare, so Custom's endpoint was never saved.
  it('writes Custom\'s endpoint to a setting the extension declares, a user one, which is the one it reads', async () => {
    validateApiKey.mockResolvedValue({ status: 'valid' });
    const h = harness({ inputs: ['http://localhost:11434/v1', ''] });

    await h.discovery.runApiKeyWizard('openai_compatible');

    const manifest = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as {
      contributes: { configuration: { properties: Record<string, { type?: string; scope?: string }> } };
    };
    const [written] = h.config.update.mock.calls[0] as unknown as [string];
    expect(manifest.contributes.configuration.properties[`ordewell.${written}`]).toMatchObject({ type: 'string', scope: 'application' });
    expect(getProviderMeta('openai_compatible')?.vscodeBaseUrlKey).toBe(written);
  });

  // Bug: a refused check said "Invalid API key" with no key given, and asked for the key alone, though the endpoint was what was wrong.
  it('asks Custom for its endpoint again when the check is refused, and words the refusal as the endpoint\'s', async () => {
    validateApiKey.mockResolvedValueOnce({ status: 'invalid', message: 'HTTP 404' }).mockResolvedValueOnce({ status: 'valid' });
    const h = harness({ inputs: ['http://localhost:9/v1', '', 'http://localhost:11434/v1', ''], customUrl: 'http://old.example/v1' });

    await h.discovery.runApiKeyWizard('openai_compatible');

    expect(h.window.showErrorMessage).toHaveBeenCalledWith('The Custom endpoint did not list its models: HTTP 404');
    const boxes = h.window.showInputBox.mock.calls as unknown as [{ value?: string; password?: boolean }][];
    expect(boxes.map(([box]) => [box.password ?? false, box.value])).toEqual([
      [false, 'http://old.example/v1'], [true, undefined],
      // What was typed, not the setting, so a near miss is fixed rather than retyped.
      [false, 'http://localhost:9/v1'], [true, undefined],
    ]);
    expect(h.config.update).toHaveBeenCalledTimes(1);
    expect(h.config.update).toHaveBeenCalledWith('openaiCompatibleBaseUrl', 'http://localhost:11434/v1');
  });

  it('words a refused check with a key as the endpoint\'s or the key\'s', async () => {
    validateApiKey.mockResolvedValueOnce({ status: 'invalid', message: 'API rejected the key (HTTP 401)' });
    const h = harness({ inputs: ['http://localhost:8000/v1', 'sk-bad', undefined] });

    await h.discovery.runApiKeyWizard('openai_compatible');

    expect(h.window.showErrorMessage).toHaveBeenCalledWith('The Custom endpoint or its key was refused: API rejected the key (HTTP 401)');
    expect(h.secretStore.set).not.toHaveBeenCalled();
    expect(h.secretStore.delete).not.toHaveBeenCalled();
  });

  it('saves nothing of Custom when the key step is cancelled', async () => {
    const h = harness({ inputs: ['http://localhost:11434/v1', undefined] });

    await h.discovery.runApiKeyWizard('openai_compatible');

    expect(validateApiKey).not.toHaveBeenCalled();
    expect(h.config.update).not.toHaveBeenCalled();
    expect(h.secretStore.set).not.toHaveBeenCalled();
  });
});

function discoveryOver(empty: string[], errors: Record<string, string> = {}, unlisted: Record<string, string> = {}) {
  const registry = new RunnerRegistry();
  const showWarningMessage = vi.fn();
  const models: DiscoveredModel[] = [{ modelId: 'm', modelLabel: 'M', variants: [] }];
  const discovery = new ModelDiscovery(anything<ModelDiscoveryDeps>({
    vscodeApi: { window: { showWarningMessage } },
    codexSandbox: undefined,
    log: () => {},
    enabledRunners: () => [],
    config: anything({ configuredProviders: [], orchestratorModel: '', rawOrchestratorModel: '', aiProvider: 'claude-code' }),
    runnerRegistry: registry,
    runnerInstallation: anything({
      plannerUsability: async () => ({ usable: false }),
      runnerUsability: async () => ({ usable: true }),
      filterInstalled: async () => ['claude-code', 'codex', 'openrouter', 'hunyuan'],
    }),
    modelResolver: anything({
      modelsForRunners: async (runners: string[]) => Object.fromEntries(runners.map((r) => [r, empty.includes(r) ? [] : models])),
      pickerOptions: async () => [],
      refresh: async () => {},
      getDiscoveryErrors: () => ({}), getStaleListings: () => ({}),
      getRunnerDiscoveryErrors: () => errors,
      getPlannerDiscoveryErrors: () => ({}),
      getRunnerUnlisted: () => unlisted,
      getCachedPickerOptions: () => [], getCachedRunnerModels: () => [],
    }),
    chatProvider: anything(),
    modelAllowlist: () => ({}),
    refreshPlannerState: async () => {},
  }));
  return { discovery, showWarningMessage };
}

describe('the empty-catalog warning', () => {
  // Bug: a provider runner whose catalog came back empty was told its CLI might be cold, and to rebuild core.
  it('words an empty provider runner catalog as its listing that failed, not a cold CLI, and leaves the cause to the provider\'s own warning', async () => {
    const { discovery, showWarningMessage } = discoveryOver(['openrouter']);

    await discovery.refresh();

    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    const [said] = showWarningMessage.mock.calls[0] as [string];
    expect(said).toContain('Ordewell could not list the models of the built-in runner on OpenRouter.');
    expect(said).not.toMatch(/check the API key/i);
    expect(said).not.toContain('CLI');
    expect(said).not.toContain('build:core');
  });

  it('keeps the cold-CLI wording for a coding agent', async () => {
    const { discovery, showWarningMessage } = discoveryOver(['codex']);

    await discovery.refresh();

    const [said] = showWarningMessage.mock.calls[0] as [string];
    expect(said).toContain('Ordewell discovered no models for installed runner: codex.');
    expect(said).toContain('The CLI may be cold');
    expect(said).not.toContain('built-in runner');
    // An installed extension has no repo or npm script to run.
    expect(said).not.toContain('npm run');
  });
});

describe('the empty-catalog warning with the runner\'s own reason', () => {
  it('says why the runner listed nothing in place of the cold-CLI guess', async () => {
    const reason = 'Codex is not signed in. Run codex login.';
    const { discovery, showWarningMessage } = discoveryOver(['codex'], { codex: reason }, { codex: 'signed-out' });

    await discovery.refresh();

    const [said] = showWarningMessage.mock.calls[0] as [string];
    expect(said).toContain(`Ordewell discovered no models for installed runner: codex. ${reason}`);
    expect(said).not.toContain('The CLI may be cold');
  });

  it('warns of nothing for an agent that runs on its own default model', async () => {
    const { discovery, showWarningMessage } = discoveryOver(['codex'], { codex: 'Codex offers no model to choose.' }, { codex: 'no-choice' });

    await discovery.refresh();

    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  // Bug (#482): a provider whose API has no model list is empty by design, yet its key was told to check the key and base URL on every refresh.
  it('warns of nothing for a provider runner whose API has no model list', async () => {
    const { discovery, showWarningMessage } = discoveryOver(['hunyuan'], { hunyuan: 'Tencent Hunyuan has no model list: type a model id to use one.' }, { hunyuan: 'no-list' });

    await discovery.refresh();

    expect(showWarningMessage).not.toHaveBeenCalled();
  });
});

describe('reading the runners again after a change', () => {
  // Bug it guards: a refresh already running had listed the runners before an account was added, and joining it left the account out.
  it('does not settle for a refresh that was already running', async () => {
    const releases: (() => void)[] = [];
    const filterInstalled = vi.fn(() => new Promise<string[]>((resolve) => releases.push(() => resolve([]))));
    const discovery = new ModelDiscovery(anything<ModelDiscoveryDeps>({
      enabledRunners: () => [],
      config: { configuredProviders: [], reloadSavedCredentials: () => false },
      runnerInstallation: { plannerUsability: async () => ({ usable: false }), filterInstalled, refresh: () => {}, isInstalled: async () => false },
      runnerRegistry: { list: () => new RunnerRegistry().list().slice(0, 1) },
      modelResolver: { refreshRunnerModels: () => {}, modelsForRunners: async () => ({}), getRunnerUnlisted: () => ({}), pickerOptions: async () => [], refresh: async () => {}, getDiscoveryErrors: () => ({}), getStaleListings: () => ({}), getRunnerDiscoveryErrors: () => ({}), getPlannerDiscoveryErrors: () => ({}), getCachedPickerOptions: () => [], getCachedRunnerModels: () => [] },
      chatProvider: anything(),
      refreshPlannerState: async () => {},
      modelAllowlist: () => ({}),
      codexSandbox: undefined,
      log: () => {},
    }));
    const first = discovery.refresh();
    await vi.waitFor(() => expect(releases).toHaveLength(1));

    const anew = discovery.refreshAnew();
    releases[0]();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]();
    await Promise.all([first, anew]);

    expect(filterInstalled).toHaveBeenCalledTimes(2);
  });
});

describe('a catalog with one slow runner', () => {
  // Bug: the model picker and the runner list waited for the slowest runner's CLI before showing anything.
  it('shows the runners and the models that have answered while a slow runner still lists, then its models', async () => {
    const posted: { type: string; value: unknown }[] = [];
    const record = (type: string) => (value: unknown) => { posted.push({ type, value }); };
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const gpt = { modelId: 'gpt-5', modelLabel: 'GPT-5', variants: [] };
    const sonnet = { modelId: 'sonnet', modelLabel: 'Sonnet', variants: [] };
    const discovery = new ModelDiscovery(anything<ModelDiscoveryDeps>({
      vscodeApi: { window: { showWarningMessage: vi.fn() } },
      codexSandbox: undefined,
      enabledRunners: () => [],
      config: anything({ configuredProviders: [], orchestratorModel: '', rawOrchestratorModel: '', aiProvider: 'codex', reloadSavedCredentials: () => false }),
      runnerRegistry: new RunnerRegistry(),
      runnerInstallation: anything({
        plannerUsability: async () => ({ usable: false }),
        runnerUsability: async () => ({ usable: true }),
        filterInstalled: async () => ['claude-code', 'codex'],
      }),
      modelResolver: anything({
        modelsForRunners: async (runners: string[]) => {
          if (runners.includes('claude-code')) await slow;
          return Object.fromEntries(runners.map((r) => [r, r === 'codex' ? [gpt] : [sonnet]]));
        },
        pickerOptions: async () => [],
        refresh: async () => {},
        getDiscoveryErrors: () => ({}), getStaleListings: () => ({}),
        getRunnerDiscoveryErrors: () => ({}),
        getPlannerDiscoveryErrors: () => ({}),
        getRunnerUnlisted: () => ({}),
        getCachedPickerOptions: () => [], getCachedRunnerModels: () => [],
      }),
      chatProvider: anything({
        setModelsByRunner: record('modelsByRunner'),
        setRunnerList: record('runners'),
        setModelDiscovery: record('discovery'),
      }),
      modelAllowlist: () => ({}),
      refreshPlannerState: async () => {},
      log: () => {},
    }));
    const of = (type: string) => posted.filter((p) => p.type === type).map((p) => p.value);

    const done = discovery.refresh();

    await vi.waitFor(() => expect(of('modelsByRunner').at(-1)).toEqual({ codex: [gpt] }));
    expect((of('runners').at(-1) as { id: string }[]).map((r) => r.id)).toEqual(['claude-code', 'codex']);
    expect(of('discovery')).toEqual(['loading']);

    release();
    await done;

    expect(of('modelsByRunner').at(-1)).toEqual({ codex: [gpt], 'claude-code': [sonnet] });
    expect(of('discovery').at(-1)).toBe('ready');
  });
});

describe('a runner whose check fails', () => {
  it('leaves the others listed', async () => {
    const h = discoveryOver([]);
    const lists: { id: string }[][] = [];
    const { deps } = h.discovery as unknown as { deps: ModelDiscoveryDeps };
    Object.assign(deps, {
      chatProvider: anything({ setRunnerList: (list: { id: string }[]) => lists.push(list) }),
      runnerInstallation: anything({
        plannerUsability: async () => ({ usable: false }),
        runnerUsability: async (runner: string) => { if (runner === 'claude-code') throw new Error('broken'); return { usable: true }; },
        filterInstalled: async (runners: string[]) => runners.filter((r) => r === 'claude-code' || r === 'codex'),
      }),
    });

    await h.discovery.refresh();

    expect(lists.at(-1)?.map((r) => r.id)).toEqual(['codex']);
  });
});

describe('the discovery reasons of a slow runner', () => {
  // Bug: the reasons went out once, when the provider catalogs came back, while a
  // runner was still being asked: its sign-in hint and its planner's reason never followed.
  it('sends the runner and planner reasons again once the runner has answered', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    let answered = false;
    const sent: { runnerErrors: Record<string, string>; plannerErrors: Record<string, string> }[] = [];
    const discovery = new ModelDiscovery(anything<ModelDiscoveryDeps>({
      vscodeApi: { window: { showWarningMessage: vi.fn() } },
      codexSandbox: undefined,
      enabledRunners: () => [],
      config: anything({ configuredProviders: [], orchestratorModel: '', rawOrchestratorModel: '', aiProvider: 'kimi-code', reloadSavedCredentials: () => false }),
      runnerRegistry: new RunnerRegistry(),
      runnerInstallation: anything({
        plannerUsability: async () => ({ usable: false }),
        runnerUsability: async () => ({ usable: true }),
        filterInstalled: async () => ['kimi-code'],
      }),
      modelResolver: anything({
        modelsForRunners: async () => {
          await slow;
          answered = true;
          return { 'kimi-code': [{ modelId: 'sign-in:kimi-k2', modelLabel: 'Kimi K2', variants: [] }] };
        },
        pickerOptions: async () => [],
        refresh: async () => {},
        getDiscoveryErrors: () => ({}), getStaleListings: () => ({}),
        getRunnerDiscoveryErrors: () => (answered ? {} : { 'kimi-code': 'Kimi Code is still being asked for its models.' }),
        getPlannerDiscoveryErrors: () => (answered ? { 'kimi-code': 'Kimi Code plans only on a key.' } : {}),
        getRunnerUnlisted: () => ({}),
        getCachedPickerOptions: () => [], getCachedRunnerModels: () => [],
      }),
      chatProvider: anything({
        setModelDiscoveryErrors: (_errors: unknown, runnerErrors: Record<string, string>, plannerErrors: Record<string, string>) => {
          sent.push({ runnerErrors, plannerErrors });
        },
      }),
      modelAllowlist: () => ({}),
      refreshPlannerState: async () => {},
      log: () => {},
    }));

    const done = discovery.refresh();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ runnerErrors: { 'kimi-code': 'Kimi Code is still being asked for its models.' }, plannerErrors: {} });

    release();
    await done;

    expect(sent.at(-1)).toEqual({ runnerErrors: {}, plannerErrors: { 'kimi-code': 'Kimi Code plans only on a key.' } });
  });
});

describe('drawing the lists again after a pick, a key or a Refresh', () => {
  /** A resolver that holds each runner's list once asked, as the real one does, and counts the asks. */
  function holding(picker: { cached?: () => unknown[]; load?: () => Promise<unknown[]> } = {}, installation?: RunnerInstallation, registry = new RunnerRegistry()) {
    const held = new Map<string, DiscoveredModel[]>();
    const asked: string[] = [];
    const wiped = vi.fn(() => held.clear());
    const resolver = anything({
      modelsForRunners: async (runners: string[]) => {
        for (const runner of runners) {
          if (!held.has(runner)) { asked.push(runner); held.set(runner, [{ modelId: `${runner}-model`, modelLabel: runner, variants: [] }]); }
        }
        return Object.fromEntries(runners.map((runner) => [runner, held.get(runner)]));
      },
      getCachedRunnerModels: (runner: string) => held.get(runner) ?? [],
      refreshRunnerModels: wiped,
      pickerOptions: picker.load ?? (async () => []),
      refresh: async () => {},
      getDiscoveryErrors: () => ({}), getStaleListings: () => ({}),
      getRunnerDiscoveryErrors: () => ({}),
      getPlannerDiscoveryErrors: () => ({}),
      getRunnerUnlisted: () => ({}),
      getCachedPickerOptions: picker.cached ?? (() => []),
    });
    const states: unknown[] = [];
    const optionSets: unknown[][] = [];
    const lists: Record<string, unknown>[] = [];
    const discovery = new ModelDiscovery(anything<ModelDiscoveryDeps>({
      vscodeApi: { window: { showWarningMessage: vi.fn() } },
      codexSandbox: undefined,
      enabledRunners: () => [],
      config: anything({ configuredProviders: [], orchestratorModel: '', rawOrchestratorModel: '', aiProvider: 'codex', reloadSavedCredentials: () => false }),
      runnerRegistry: registry,
      runnerInstallation: installation ?? anything({ plannerUsability: async () => ({ usable: false }), runnerUsability: async () => ({ usable: true }), filterInstalled: async () => ['claude-code', 'codex'] }),
      modelResolver: resolver,
      chatProvider: anything({ setModelDiscovery: (state: unknown) => states.push(state), setModelsByRunner: (byRunner: Record<string, unknown>) => lists.push(byRunner), setModelOptions: (options: unknown[]) => optionSets.push(options) }),
      modelAllowlist: () => ({}),
      refreshPlannerState: async () => {},
      log: () => {},
    }));
    return { discovery, asked, wiped, states, lists, optionSets };
  }

  it('asks no agent again for show(), shows no spinner for it, and never draws a list blank', async () => {
    const h = holding();
    await h.discovery.show();
    h.asked.length = 0;
    h.states.length = 0;
    h.lists.length = 0;

    await h.discovery.show();

    expect(h.asked).toEqual([]);
    expect(h.wiped).not.toHaveBeenCalled();
    expect(h.states).toEqual(['ready']);
    expect(h.lists.every((list) => Object.keys(list).length > 0)).toBe(true);
  });

  // A dropdown opening, a runner pill and a key change all draw through show(): none may spawn an agent's --version or sign-in probe again.
  it('spawns no agent CLI for a show() once the install verdicts are held, and spawns them all again for a Refresh', async () => {
    const spawned: string[] = [];
    const registry = new RunnerRegistry();
    const installation = new RunnerInstallation(registry, async (command) => { spawned.push(command); return { stdout: '1.0.0' }; });
    const h = holding({}, installation, registry);
    await h.discovery.show();
    expect(spawned.length).toBeGreaterThan(0);
    spawned.length = 0;

    await h.discovery.show();
    expect(spawned).toEqual([]);

    await h.discovery.refresh();
    expect(spawned.length).toBeGreaterThan(0);
  });

  it('asks the host\'s Codex sandbox modes again for a Refresh only, never for show()', async () => {
    const refresh = vi.fn(async () => {});
    const h = holding();
    (h.discovery as unknown as { deps: { codexSandbox: unknown } }).deps.codexSandbox = { refresh };
    await h.discovery.show();
    expect(refresh).not.toHaveBeenCalled();

    await h.discovery.refresh();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('asks every agent afresh for a Refresh, with the spinner, drawing the held lists until each answers', async () => {
    const h = holding();
    await h.discovery.show();
    h.asked.length = 0;
    h.states.length = 0;
    h.lists.length = 0;

    await h.discovery.refresh();

    expect(h.wiped).toHaveBeenCalledTimes(1);
    expect(h.asked.sort()).toEqual(['claude-code', 'codex']);
    expect(h.states).toEqual(['loading', 'ready']);
    expect(Object.keys(h.lists[0]).sort()).toEqual(['claude-code', 'codex']);
  });

  it('keeps every other vendor\'s planner options drawn while the vendor whose key changed is listed again', async () => {
    const openrouter = { id: 'vendor/model', label: 'Model', provider: 'OpenRouter', apiProvider: 'openrouter' };
    let release!: () => void;
    const h = holding({ cached: () => [openrouter], load: () => new Promise<unknown[]>((resolve) => { release = () => resolve([openrouter]); }) });

    const shown = h.discovery.show();
    await vi.waitFor(() => expect(h.optionSets.length).toBeGreaterThan(0));
    // The vendor that changed is still listing: what the others hold is drawn, never the built-ins alone.
    expect(h.optionSets.every((options) => options.length > 0 && options.every((option) => (option as { apiProvider?: string }).apiProvider === 'openrouter'))).toBe(true);

    release();
    await shown;
    expect(h.optionSets.at(-1)).toEqual([openrouter]);
  });

  it('draws the built-in options on a cold start, when no vendor holds a list yet', async () => {
    const h = holding({ load: async () => [] });

    await h.discovery.show();

    expect(h.optionSets[0]).toEqual(ModelResolver.builtinOptions());
  });
});
