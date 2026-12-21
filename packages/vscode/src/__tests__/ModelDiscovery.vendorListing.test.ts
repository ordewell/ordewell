import { describe, expect, it, vi } from 'vitest';
import { RunnerRegistry, type DiscoveredModel } from '@ordewell/core';
import { ModelDiscovery, type ModelDiscoveryDeps } from '../ModelDiscovery';

/*
 * VS Code's toast for a vendor list that failed, as Desktop's banner: on main
 * at 639095447 it tells the user to check the key and base URL whatever
 * failed, a network that was down included.
 */

function anything<T>(named: Partial<Record<keyof T, unknown>> = {}): T {
  return new Proxy(named as object, {
    get: (target, key) => (key in target ? Reflect.get(target, key) : (key === 'then' ? undefined : vi.fn())),
  }) as T;
}

function discoveryWithVendorErrors(errors: Record<string, string>) {
  const showWarningMessage = vi.fn();
  const models: DiscoveredModel[] = [{ modelId: 'm', modelLabel: 'M', variants: [] }];
  const discovery = new ModelDiscovery(anything<ModelDiscoveryDeps>({
    vscodeApi: { window: { showWarningMessage } },
    codexSandbox: undefined,
    enabledRunners: () => [],
    config: anything({ configuredProviders: ['openrouter'], orchestratorModel: '', rawOrchestratorModel: '', aiProvider: 'openrouter' }),
    runnerRegistry: new RunnerRegistry(),
    runnerInstallation: anything({
      plannerUsability: async () => ({ usable: false }),
      runnerUsability: async () => ({ usable: true }),
      filterInstalled: async () => ['claude-code'],
    }),
    modelResolver: anything({
      modelsForRunners: async (runners: string[]) => Object.fromEntries(runners.map((r) => [r, models])),
      pickerOptions: async () => [],
      refresh: async () => {},
      getDiscoveryErrors: () => errors,
      getRunnerDiscoveryErrors: () => ({}),
      getPlannerDiscoveryErrors: () => ({}),
      getRunnerUnlisted: () => ({}),
      getCachedPickerOptions: () => [], getCachedRunnerModels: () => [],
    }),
    chatProvider: anything(),
    modelAllowlist: () => ({}),
    refreshPlannerState: async () => {},
  }));
  return { discovery, showWarningMessage };
}

describe('the vendor-catalog warning', () => {
  it('does not send the user to their key or base URL when the network failed', async () => {
    const { discovery, showWarningMessage } = discoveryWithVendorErrors({ openrouter: 'fetch failed (getaddrinfo ENOTFOUND openrouter.ai)' });

    await discovery.refresh();

    const said = showWarningMessage.mock.calls.map(([text]) => String(text)).find((text) => text.includes('OpenRouter'));
    expect(said).toBeDefined();
    expect(said).not.toMatch(/Check the API key/i);
  });
});
