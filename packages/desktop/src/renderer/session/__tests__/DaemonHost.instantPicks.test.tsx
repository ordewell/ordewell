import { act } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { HostToWebview } from '@ordewell/ui/protocol';
import type { DaemonCallResult } from '../../../shared/bridge';
import { DaemonHost } from '../DaemonHost';
import { fakeDaemon, ok, surfacePlan } from './fakeDaemon';

/**
 * Planner, model and runner picks are instant: what is drawn stays drawn while
 * the catalog is read again, the read after a pick asks the daemon for what it
 * already holds, and a pick is answered once it is saved. Only a saved key, an
 * account change and the user's own Refresh ask every agent anew.
 */
const WORKSPACE = '/work/acme';
const SETTINGS = {
  orchestratorModel: 'sonnet', aiProvider: 'claude-code', plannerThinkingEffort: '',
  autonomousMode: false, maxParallel: 3, modelAllowlist: {}, run: { ...RUN_SETTINGS_DEFAULTS },
};
const RUNNERS = ok({ runners: [
  { id: 'claude-code', name: 'Claude Code', enabled: true },
  { id: 'codex', name: 'Codex', enabled: true },
], orchestratorModel: '' });
const MODELS = ok({
  models: [], modesByRunner: {}, providers: ['anthropic', 'openrouter'], orchestratorModels: [], providerErrors: {}, orchestratorModel: 'sonnet',
  modelsByRunner: {
    'claude-code': [{ modelId: 'sonnet', modelLabel: 'Sonnet', variants: [] }],
    codex: [{ modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex', variants: [] }],
  },
});

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

let hosts: DaemonHost[] = [];
afterEach(() => { for (const h of hosts) h.dispose(); hosts = []; });

/** A host on session s1 whose first detection answered; `modelsGate` holds each later models.list until released. */
async function settled(options: ConstructorParameters<typeof DaemonHost>[2] = {}) {
  let provider = 'claude-code';
  const held: Array<(value: DaemonCallResult) => void> = [];
  let gated = false;
  const daemon = fakeDaemon({
    'runners.list': RUNNERS,
    'models.list': () => {
      if (!gated) return MODELS;
      return new Promise<DaemonCallResult>((resolve) => { held.push(resolve); });
    },
    'sessions.load': () => ok({ ok: true, plan: surfacePlan([]), goal: 'Ship the parser' }),
    'settings.get': () => ok({ ...SETTINGS, aiProvider: provider }),
    'settings.update': (_params, body) => {
      const env = (body as { env?: Record<string, string> }).env;
      if (env?.AI_PROVIDER) provider = env.AI_PROVIDER;
      return ok({ ...SETTINGS, aiProvider: provider });
    },
  });
  const host = new DaemonHost(WORKSPACE, async () => null, options);
  hosts.push(host);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((m) => seen.push(m));
  await act(() => host.handle({ type: 'ready' }));
  await act(() => host.open('s1'));
  await flush();
  seen.length = 0;
  daemon.call.mockClear();
  return {
    daemon, host, seen,
    gateModels: () => { gated = true; },
    releaseModels: async () => { gated = false; for (const resolve of held.splice(0)) resolve(MODELS); await flush(); },
  };
}

const vendorIds = (msg: HostToWebview) => (msg.type === 'setPlannerBackends' ? msg.backends.filter((b) => b.kind === 'vendor' && b.usable).map((b) => b.id).sort() : []);

describe('instant planner and runner picks', () => {
  // Bug: a pick re-read the catalog without the vendors until models.list answered, so the API-key planners left the pill bar.
  it('keeps the API-key planners drawn across a planner pick, even while the models are being read', async () => {
    const { host, seen, gateModels, releaseModels } = await settled();
    gateModels();

    const picking = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' });
    await flush();

    const drawn = seen.filter((m) => m.type === 'setPlannerBackends');
    expect(drawn.length).toBeGreaterThan(0);
    for (const msg of drawn) expect(vendorIds(msg), JSON.stringify(msg)).toEqual(['anthropic', 'openrouter']);
    expect(seen.filter((m) => m.type === 'setConfiguredProviders' && m.providers.length === 0)).toEqual([]);

    await releaseModels();
    await act(() => picking);
    for (const msg of seen.filter((m) => m.type === 'setPlannerBackends')) expect(vendorIds(msg)).toEqual(['anthropic', 'openrouter']);
    expect(seen.filter((m) => m.type === 'setPlannerBackends').at(-1)).toMatchObject({ provider: 'codex' });
  });

  it('reads the pick back from what the daemon holds, with no detecting or loading state and no model refresh', async () => {
    const { daemon, host, seen } = await settled();

    await act(() => host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }));

    expect(daemon.calls('runners.list').map(([params]) => params)).toEqual([expect.objectContaining({ cached: '1', sessionId: 's1' })]);
    expect(daemon.calls('models.list').map(([params]) => params)).toEqual([{ workspace: WORKSPACE, partial: '1', sessionId: 's1' }]);
    expect(seen.filter((m) => m.type === 'agentDetection')).toEqual([]);
    expect(seen.filter((m) => m.type === 'modelDiscovery' && m.state === 'loading')).toEqual([]);
  });

  it('answers the pick once it is saved, without waiting for the model catalog', async () => {
    const { host, seen, gateModels, releaseModels } = await settled();
    gateModels();

    const picking = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' });
    await flush();

    expect(seen.some((m) => m.type === 'plannerChoiceSaved' && m.requestId === 'r1')).toBe(true);
    // The planner it saved is drawn before the answer, so the pill does not fall back to the old one.
    const order = seen.map((m) => (m.type === 'setPlannerBackends' ? `planner(${m.provider})` : m.type));
    expect(order.indexOf('plannerChoiceSaved')).toBeGreaterThan(order.lastIndexOf('planner(codex)'));

    await releaseModels();
    await act(() => picking);
  });

  // Bug: the pick waited for the sweep a Refresh had under way, up to the detection's 20 s.
  it('answers the pick while a Refresh of every agent is still waiting on the catalog', async () => {
    const { host, seen, gateModels, releaseModels } = await settled();
    gateModels();

    const refreshing = host.handle({ type: 'refreshModels', rediscover: true });
    await flush();
    const picking = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' });
    await flush();

    expect(seen.some((m) => m.type === 'plannerChoiceSaved' && m.requestId === 'r1')).toBe(true);
    expect(seen.filter((m) => m.type === 'setPlannerBackends').at(-1)).toMatchObject({ provider: 'codex' });

    await releaseModels();
    await act(async () => { await Promise.all([refreshing, picking]); });
  });

  it('reads the catalog quietly after a planner model pick and after a runner switch', async () => {
    const { daemon, host, seen } = await settled();

    await act(() => host.handle({ type: 'setPlannerModel', modelId: 'sonnet', effort: undefined } as never));
    await act(() => host.handle({ type: 'setRunnerEnabled', runnerId: 'codex', enabled: false, requestId: 'q1' } as never));

    for (const [params] of daemon.calls('runners.list').filter(([p]) => p && 'partial' in p)) expect(params).toMatchObject({ cached: '1' });
    expect(seen.filter((m) => m.type === 'agentDetection')).toEqual([]);
    expect(seen.filter((m) => m.type === 'modelDiscovery' && m.state === 'loading')).toEqual([]);
  });

  it('still asks every agent anew after a saved key and for the user\'s own Refresh, drawing the vendors meanwhile', async () => {
    const { daemon, host, seen } = await settled({ askForKey: async () => ({ provider: 'openrouter', key: 'sk-or-1' }) });

    await act(() => host.enterApiKey('openrouter'));

    const listed = () => daemon.calls('runners.list').map(([params]) => params);
    expect(listed()[0]).not.toHaveProperty('cached');
    expect(seen.filter((m) => m.type === 'agentDetection')).toEqual([{ type: 'agentDetection', state: 'detecting' }]);
    for (const msg of seen.filter((m) => m.type === 'setPlannerBackends')) expect(vendorIds(msg)).toEqual(['anthropic', 'openrouter']);

    daemon.call.mockClear();
    await act(() => host.handle({ type: 'refreshModels', rediscover: true }));
    expect(daemon.calls('models.list').map(([params]) => params)).toEqual([expect.objectContaining({ refresh: '1' })]);
  });

  it('keeps the API-key planners drawn when a sent message moves the default planner and the settings are read again', async () => {
    const { host, seen, gateModels, releaseModels, daemon } = await settled();
    gateModels();

    daemon.push('s1', { type: 'settings_changed', changedKeys: ['maxParallel'] });
    await flush();

    for (const msg of seen.filter((m) => m.type === 'setPlannerBackends')) expect(vendorIds(msg)).toEqual(['anthropic', 'openrouter']);
    expect(seen.filter((m) => m.type === 'setConfiguredProviders' && m.providers.length === 0)).toEqual([]);
    await releaseModels();
    expect(host).toBeDefined();
  });
});
