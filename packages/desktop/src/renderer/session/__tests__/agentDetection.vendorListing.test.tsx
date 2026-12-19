import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostToWebview } from '@ordewell/ui/protocol';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import { AgentDetection } from '../agentDetection';
import { fakeDaemon, ok } from './fakeDaemon';

/*
 * The owner's Desktop after a reboot: OpenRouter planned, its key saved, and
 * the OpenRouter pill went missing from the planner picker for a while, with
 * "Couldn't load models for OpenRouter (fetch failed)" until something else
 * made the window read again. Fails on main at 639095447.
 */

const claude = ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }] });
const openrouterPlans = ok({
  aiProvider: 'openrouter', orchestratorModel: 'deepseek/deepseek-chat', plannerThinkingEffort: '', autonomousMode: false, maxParallel: 3,
  modelAllowlist: {}, plannerModels: {}, run: { ...RUN_SETTINGS_DEFAULTS },
});
const catalog = (providerErrors: Record<string, string>, orchestratorModels: unknown[] = []) => ok({
  models: [], modelsByRunner: {}, modesByRunner: {}, orchestratorModel: 'deepseek/deepseek-chat', providers: ['openrouter'],
  orchestratorModels, providerErrors, runnerErrors: {},
});

const vendorPills = (emitted: HostToWebview[]) => emitted.flatMap((msg) => (
  msg.type === 'setPlannerBackends' ? [msg.backends.filter((b) => b.kind === 'vendor').map((b) => b.id)] : []
));
const providerErrors = (emitted: HostToWebview[]) => emitted.flatMap((msg) => (msg.type === 'setModelDiscoveryErrors' ? [msg.errors] : []));

afterEach(() => {
  vi.useRealTimers();
});

describe('the desktop\'s planner picker when the catalog cannot be read', () => {
  it('keeps the planner in effect, OpenRouter on a saved key, in the pill bar when the first catalog read fails', async () => {
    fakeDaemon({
      'runners.list': claude,
      'settings.get': openrouterPlans,
      // The daemon did not answer the catalog: it was still starting, or listing past the window's bound.
      'models.list': { ok: false, error: 'the daemon did not list its models within 20 s' },
    });
    const emitted: HostToWebview[] = [];

    await new AgentDetection('/work', (msg) => { emitted.push(msg); }, 5_000, undefined, 1).detect();

    expect(vendorPills(emitted).at(-1)).toContain('openrouter');
  });

  it('reads the catalog again on its own after it named a vendor whose list failed, so a later success clears the warning', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const answers = [
      catalog({ openrouter: 'fetch failed' }),
      catalog({}, [{ id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat', provider: 'Deepseek', apiProvider: 'openrouter' }]),
    ];
    const daemon = fakeDaemon({
      'runners.list': claude,
      'settings.get': openrouterPlans,
      'models.list': () => (answers.length > 1 ? answers.shift()! : answers[0]!),
    });
    const emitted: HostToWebview[] = [];

    await new AgentDetection('/work', (msg) => { emitted.push(msg); }, 5_000, undefined, 1).detect();
    expect(providerErrors(emitted).at(-1)).toEqual({ openrouter: 'fetch failed' });

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(daemon.calls('models.list').length).toBeGreaterThan(1);
    expect(providerErrors(emitted).at(-1)).toEqual({});
  });

  it('reads the catalog again when the window comes to the front after a vendor\'s list failed, and passes on since when a stale list is from', async () => {
    const loadedAt = Date.UTC(2026, 11, 19, 1, 0);
    const answers = [
      ok({ ...(catalog({ openrouter: 'could not reach openrouter.ai (ENOTFOUND)' }) as { data: object }).data, providerStale: { openrouter: loadedAt } }),
      catalog({}),
    ];
    const daemon = fakeDaemon({
      'runners.list': claude,
      'settings.get': openrouterPlans,
      'models.list': () => (answers.length > 1 ? answers.shift()! : answers[0]!),
    });
    const emitted: HostToWebview[] = [];
    const detection = new AgentDetection('/work', (msg) => { emitted.push(msg); }, 5_000, undefined, 1);
    await detection.detect();
    const stale = emitted.flatMap((msg) => (msg.type === 'setModelDiscoveryErrors' ? [msg.stale] : []));
    expect(stale.at(-1)).toEqual({ openrouter: loadedAt });

    detection.windowFocused();
    await vi.waitFor(() => expect(providerErrors(emitted).at(-1)).toEqual({}));

    expect(daemon.calls('models.list').length).toBe(2);
    // Every list loaded: focus reads nothing more.
    detection.windowFocused();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(daemon.calls('models.list').length).toBe(2);
    detection.dispose();
  });
});
