import { describe, expect, it } from 'vitest';
import { BUILTIN_MANIFESTS } from '../builtin';
import { CLI_PROVIDERS, PROVIDER_LABEL } from '../../services/ProviderRegistry';
import { RUNNER_CATALOG, RUNNER_INSTALL_DOCS, RUNNER_LABELS } from '../../services/runnerCatalog';
import { builtinPlannerBackends } from '../../services/plannerBackends';
import { PROVIDER_RUNNER_IDS, isProviderRunner, providerRunnerLabel } from '../../plan-utils';
import { inProcessProvider } from '../types';
import { connectorFor } from '../../services/harness/connectors';
import { VENDORS } from '../../services/apiProviders';
import { DSH_KEY_ROUTE } from '../../services/harness/deepseekKeyRoute';
import { GROK_KEY_ROUTE } from '../../services/harness/grokKeyRoute';
import { KIMI_KEY_ROUTE } from '../../services/harness/kimiKeyRoute';
import type { AiProvider } from '../../interfaces/IConfig';

// The catalog a renderer can read (the manifests carry Node-only readers) must
// say what every built-in manifest says, or a surface would offer a runner the
// host cannot start under another name.
describe('the built-in runner catalog', () => {
  it('names every harness planner, with its label and an https install page', () => {
    expect(CLI_PROVIDERS).toHaveLength(14);
    expect(RUNNER_CATALOG.filter((runner) => !runner.taskOnly).map((runner) => runner.id)).toEqual(CLI_PROVIDERS);
    for (const id of CLI_PROVIDERS) {
      expect(RUNNER_LABELS[id]).toBe(PROVIDER_LABEL[id]);
      expect(RUNNER_INSTALL_DOCS[id]).toMatch(/^https:\/\/\S+$/);
    }
  });

  // The vendor's own pages now install a unified CLI on which Ordewell plans with neither, and its legacy
  // installers are raw shell scripts, so these two link the Ordewell section that gives the command.
  // DeepSeek Harness's own page only starts its web page, and never puts `dsh` on PATH.
  it('links Cursor, Grok Build and DeepSeek Harness to the sections that give the tested installers', () => {
    expect(RUNNER_INSTALL_DOCS['deepseek-harness']).toBe('https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md#deepseek-harness');
    expect(RUNNER_INSTALL_DOCS['cursor-agent']).toBe('https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md#supported-agents');
    expect(RUNNER_INSTALL_DOCS['grok-build']).toBe('https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md#grok-build');
  });

  it('lists every one as a planner, a missing one greyed with its reason', () => {
    const backends = builtinPlannerBackends({}, []);
    expect(backends.map((backend) => backend.id)).toEqual(CLI_PROVIDERS);
    for (const backend of backends) {
      expect(backend.usable).toBe(false);
      expect(backend.reason).toBe('not available');
    }
  });

  it('agrees with the manifest that declares the runner', () => {
    // An in-process runner ships inside Ordewell: there is nothing to install and no planner to offer (ADR-0070).
    for (const manifest of BUILTIN_MANIFESTS.filter((m) => !m.runner.inProcess)) {
      const entry = RUNNER_CATALOG.find((runner) => runner.id === manifest.name);
      expect(entry?.label, manifest.name).toBe(manifest.displayName);
      expect(entry?.installDocs, manifest.name).toMatch(/^https:\/\//);
      // A task-only runner is listed, and never offered as a planner (ADR-0060, R3).
      expect(entry?.taskOnly === true, manifest.name).toBe(connectorFor(manifest.name)?.plans === false);
      expect(isProviderRunner(manifest.name), manifest.name).toBe(false);
    }
  });

  it('says an agent plans on a key exactly where its key route starts no planner without one', () => {
    for (const manifest of BUILTIN_MANIFESTS) {
      const keyOnly = manifest.modelDiscovery.acp?.keyRoute?.signInPlannerRefusal?.({}) !== undefined;
      const entry = RUNNER_CATALOG.find((runner) => runner.id === manifest.name);
      expect(entry?.plansOnKey !== undefined, manifest.name).toBe(keyOnly);
    }
  });

  it('names for each of those the vendors its key route can be pinned to', () => {
    const routes = { 'deepseek-harness': DSH_KEY_ROUTE, 'grok-build': GROK_KEY_ROUTE, 'kimi-code': KIMI_KEY_ROUTE };
    const keyed = RUNNER_CATALOG.filter((runner) => runner.plansOnKey);
    expect(keyed.map((runner) => runner.id).sort()).toEqual(Object.keys(routes).sort());
    for (const runner of keyed) {
      const route = routes[runner.id as keyof typeof routes];
      const reached = (Object.keys(VENDORS) as AiProvider[]).filter((vendor) => route.reaches(vendor, VENDORS[vendor].defaultBaseUrl));
      expect([...runner.plansOnKey!].sort(), runner.id).toEqual(reached.sort());
    }
  });

  it('tells a renderer every provider runner by id and name, as their manifests declare them', () => {
    const inProcess = BUILTIN_MANIFESTS.filter((m) => m.runner.inProcess);
    expect(inProcess.map((m) => m.name)).toEqual([...PROVIDER_RUNNER_IDS]);
    for (const manifest of inProcess) {
      expect(isProviderRunner(manifest.name), manifest.name).toBe(true);
      expect(providerRunnerLabel(manifest.name), manifest.name).toBe(manifest.displayName);
      expect(inProcessProvider(manifest), manifest.name).toBe(manifest.name);
      expect(RUNNER_LABELS[manifest.name], manifest.name).toBeUndefined();
    }
    expect(providerRunnerLabel('claude-code')).toBeUndefined();
    expect(providerRunnerLabel('ordewell')).toBeUndefined();
  });
});
