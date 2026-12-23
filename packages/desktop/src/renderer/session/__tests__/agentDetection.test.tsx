import { describe, it, expect } from 'vitest';
import type { HostToWebview } from '@ordewell/ui/protocol';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import { AgentDetection } from '../agentDetection';
import { HeldPlannerChoice } from '@ordewell/ui/host';
import { fakeDaemon, ok } from './fakeDaemon';

const model = (modelId: string) => ({ modelId, modelLabel: modelId, variants: [] });

const catalog = (modelsByRunner: Record<string, unknown[]>, pendingRunners?: string[]) => ok({
  models: [], modelsByRunner, modesByRunner: {}, orchestratorModel: '', providers: [], orchestratorModels: [], runnerErrors: {},
  ...(pendingRunners ? { pendingRunners } : {}),
});

function detection(emitted: HostToWebview[]): AgentDetection {
  return new AgentDetection('/work', (msg) => { emitted.push(msg); }, 5_000, undefined, 1);
}

const states = (emitted: HostToWebview[]) => emitted.flatMap((msg) => (msg.type === 'modelDiscovery' ? [msg.state] : []));
const catalogs = (emitted: HostToWebview[]) => emitted.flatMap((msg) => (msg.type === 'setModelsByRunner' ? [msg.modelsByRunner] : []));

describe('the desktop\'s agent detection', () => {
  it('has the daemon ask every runner again only for a Detect again', async () => {
    const daemon = fakeDaemon({ 'runners.list': ok({ runners: [] }), 'models.list': catalog({}) });
    const agents = detection([]);

    await agents.detect();
    await agents.detect({ refresh: true });

    expect(daemon.calls('models.list').map(([params]) => params)).toEqual([
      { workspace: '/work', partial: '1' },
      { workspace: '/work', partial: '1', refresh: '1' },
    ]);
  });

  it('looks for an agent installed or signed in outside the window, drawing only what changed', async () => {
    const codex = (auth: string) => ({ runners: [{ id: 'codex', name: 'Codex', enabled: true, auth: { state: auth } }] });
    const answers = [{ runners: [] }, { runners: [] }, codex('signed-out')];
    const daemon = fakeDaemon({ 'runners.list': () => ok(answers.length > 1 ? answers.shift()! : answers[0]), 'models.list': catalog({}) });
    const emitted: HostToWebview[] = [];
    const agents = detection(emitted);
    const planners = () => emitted.flatMap((msg) => (msg.type === 'setPlannerBackends' ? [msg.backends.find((b) => b.id === 'codex')] : []));
    await agents.detect();
    emitted.length = 0;

    await agents.look();
    expect(emitted).toEqual([]);

    await agents.look();
    expect(planners().at(-1)).toMatchObject({ usable: true, auth: { state: 'signed-out' } });
    expect(emitted.some((msg) => msg.type === 'agentDetection')).toBe(false);

    answers[0] = codex('signed-in');
    await agents.look();
    expect(planners().at(-1)).toMatchObject({ auth: { state: 'signed-in' } });
    // Asked afresh: a cached "not installed" would hide the install for its minute.
    expect(daemon.calls('runners.list')[1]![0]).toEqual({ workspace: '/work', partial: '1' });
  });

  it('draws an agent that answered while a slower one is still asked, and drops none for being slow', async () => {
    const row = (id: string, auth: string) => ({ id, name: id, enabled: true, auth: { state: auth } });
    let answer: { runners: unknown[]; pendingRunners?: string[] } = { runners: [row('codex', 'signed-out')] };
    fakeDaemon({ 'runners.list': (params?: Record<string, string>) => ok(params?.cached ? { runners: answer.runners } : answer), 'models.list': catalog({}) });
    const emitted: HostToWebview[] = [];
    const agents = detection(emitted);
    await agents.detect();
    emitted.length = 0;

    answer = { runners: [], pendingRunners: ['codex'] };
    await agents.look();
    expect(emitted).toEqual([]);

    answer = { runners: [row('codex', 'signed-out'), row('claude-code', 'signed-in')], pendingRunners: ['opencode'] };
    await agents.look();
    expect(emitted.some((msg) => msg.type === 'setPlannerBackends' && msg.backends.some((b) => b.id === 'claude-code' && b.usable))).toBe(true);
  });

  it('asks once at a time, and leaves what is shown when the daemon does not answer', async () => {
    let release: (() => void) | undefined;
    let reads = 0;
    fakeDaemon({
      'runners.list': async () => {
        reads += 1;
        if (reads === 1) return ok({ runners: [] });
        await new Promise<void>((resolve) => { release = resolve; });
        throw new Error('the daemon went away');
      },
      'models.list': catalog({}),
    });
    const emitted: HostToWebview[] = [];
    const agents = detection(emitted);
    await agents.detect();
    emitted.length = 0;

    const first = agents.look();
    await agents.look();
    await expect.poll(() => release).toBeDefined();
    release!();
    await first;
    expect(reads).toBe(2);
    expect(emitted).toEqual([]);
  });

  it('reads the runners again after a Detect again, whose readiness was read while they were being asked', async () => {
    const readiness = (state: string) => ok({ runners: [{ id: 'codex', name: 'Codex', enabled: true, readiness: { state } }] });
    const answers = [readiness('checking'), readiness('ready')];
    const daemon = fakeDaemon({ 'runners.list': () => answers.shift()!, 'models.list': catalog({ codex: [model('gpt-5')] }) });
    const emitted: HostToWebview[] = [];

    await detection(emitted).detect({ refresh: true });

    await expect.poll(() => daemon.calls('runners.list').map(([params]) => params)).toEqual([
      { workspace: '/work', partial: '1' },
      { workspace: '/work', cached: '1', partial: '1' },
    ]);
    await expect.poll(() => emitted.flatMap((msg) => (msg.type === 'setRunners' ? [msg.runners[0]?.readiness] : [])).at(-1)).toEqual({ state: 'ready' });
  });

  it('shows what has answered while a slow runner is still listing, then its models without a user step', async () => {
    const answers = [
      catalog({ codex: [model('gpt-5')], opencode: [] }, ['opencode']),
      catalog({ codex: [model('gpt-5')], opencode: [] }, ['opencode']),
      catalog({ codex: [model('gpt-5')], opencode: [model('opencode/x')] }),
    ];
    const daemon = fakeDaemon({
      'runners.list': ok({ runners: [{ id: 'opencode', name: 'OpenCode', enabled: true }] }),
      'models.list': () => answers.shift()!,
    });
    const emitted: HostToWebview[] = [];

    await detection(emitted).detect({ refresh: true });

    expect(catalogs(emitted)[0]).toEqual({ codex: [model('gpt-5')], opencode: [] });
    expect(states(emitted).slice(0, 2)).not.toContain('ready');

    await expect.poll(() => states(emitted).at(-1)).toBe('ready');
    expect(catalogs(emitted).at(-1)).toEqual({ codex: [model('gpt-5')], opencode: [model('opencode/x')] });
    // Only the first read is the user's Refresh: asking again would start the slow runner over.
    expect(daemon.calls('models.list').slice(1).map(([params]) => params)).toEqual([
      { workspace: '/work', partial: '1' },
      { workspace: '/work', partial: '1' },
    ]);
    // The runners' readiness was read while one was still being asked.
    await expect.poll(() => daemon.calls('runners.list').map(([params]) => params)).toEqual([
      { workspace: '/work', partial: '1' },
      { workspace: '/work', cached: '1', partial: '1' },
    ]);
  });

  // Bug: on a slow machine the list waited for every agent's probe, past the window's 20 s, and the chat said "Couldn't detect coding agents".
  it('draws the agents that have answered while one is still being probed, then the rest without a user step', async () => {
    const codex = { id: 'codex', name: 'Codex', enabled: true };
    const claude = { id: 'claude-code', name: 'Claude Code', enabled: true };
    const lists = [
      ok({ runners: [codex], orchestratorModel: '', pendingRunners: ['claude-code'] }),
      ok({ runners: [codex], orchestratorModel: '', pendingRunners: ['claude-code'] }),
      ok({ runners: [claude, codex], orchestratorModel: '' }),
    ];
    const daemon = fakeDaemon({ 'runners.list': () => lists.shift()!, 'models.list': catalog({}) });
    const emitted: HostToWebview[] = [];

    await detection(emitted).detect();

    const drawn = () => emitted.flatMap((msg) => (msg.type === 'setRunners' ? [msg.runners.map((runner) => runner.id)] : []));
    expect(drawn()[0]).toEqual(['codex']);
    expect(emitted.some((msg) => msg.type === 'agentDetection' && msg.state === 'failed')).toBe(false);
    await expect.poll(() => drawn().at(-1)).toEqual(['claude-code', 'codex']);
    // Read again from what the probes hold: asking every agent anew would start the slow one over.
    expect(daemon.calls('runners.list').map(([params]) => params)).toEqual([
      { workspace: '/work', partial: '1' },
      { workspace: '/work', cached: '1', partial: '1' },
      { workspace: '/work', cached: '1', partial: '1' },
    ]);
  });

  it('keeps detecting, rather than drawing no agents, while every agent is still being probed', async () => {
    const codex = { id: 'codex', name: 'Codex', enabled: true };
    const lists = [
      ok({ runners: [], orchestratorModel: '', pendingRunners: ['codex'] }),
      ok({ runners: [codex], orchestratorModel: '' }),
    ];
    fakeDaemon({ 'runners.list': () => lists.shift()!, 'models.list': catalog({}) });
    const emitted: HostToWebview[] = [];

    await detection(emitted).detect();

    const drawn = () => emitted.flatMap((msg) => (msg.type === 'setRunners' ? [msg.runners.map((runner) => runner.id)] : []));
    await expect.poll(() => drawn()).toEqual([['codex']]);
  });

  describe('the vendors a read draws before the catalog answers', () => {
    const claude = ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }] });
    const withVendors = ok({ ...(catalog({}).data as object), providers: ['anthropic', 'openrouter'] });
    const vendors = (emitted: HostToWebview[]) => emitted.flatMap((msg) => (
      msg.type === 'setPlannerBackends' ? [msg.backends.filter((b) => b.kind === 'vendor' && b.usable).map((b) => b.id).sort()] : []
    ));

    for (const [name, again] of [
      ['a quiet read', (agents: AgentDetection) => agents.reread()],
      ['a full read', (agents: AgentDetection) => agents.detect()],
    ] as const) {
      // Bug: the runner list answered before the catalog, and was drawn with no vendor, so the API-key planners left the pill bar.
      it(`keeps the last known vendors in ${name} that has not heard from the catalog yet`, async () => {
        const emitted: HostToWebview[] = [];
        let release: (() => void) | undefined;
        let held = false;
        fakeDaemon({
          'runners.list': claude,
          'models.list': () => (held ? new Promise((resolve) => { release = () => resolve(withVendors); }) : withVendors),
        });
        const agents = detection(emitted);
        await agents.detect();
        emitted.length = 0;
        held = true;

        const reading = again(agents);
        await expect.poll(() => vendors(emitted).length).toBeGreaterThan(0);
        expect(vendors(emitted).every((ids) => ids.join() === 'anthropic,openrouter')).toBe(true);
        expect(emitted.filter((msg) => msg.type === 'setConfiguredProviders' && msg.providers.length === 0)).toEqual([]);

        await expect.poll(() => release).toBeDefined();
        release!();
        await reading;
      });
    }

    it('lets the catalog take a vendor away once it says so', async () => {
      const emitted: HostToWebview[] = [];
      let answer = withVendors;
      fakeDaemon({ 'runners.list': claude, 'models.list': () => answer });
      const agents = detection(emitted);
      await agents.detect();
      answer = ok({ ...(catalog({}).data as object), providers: ['anthropic'] });

      await agents.reread();

      expect(vendors(emitted).at(-1)).toEqual(['anthropic']);
    });

    it('a key-change generation supersedes an in-flight catalog and withholds only the changed provider', async () => {
      const emitted: HostToWebview[] = [];
      let releaseStale: (() => void) | undefined;
      let releaseCurrent: (() => void) | undefined;
      let calls = 0;
      fakeDaemon({
        'runners.list': claude,
        'models.list': () => {
          calls += 1;
          if (calls === 1) return withVendors;
          if (calls === 2) return new Promise((resolve) => { releaseStale = () => resolve(withVendors); });
          return new Promise((resolve) => { releaseCurrent = () => resolve(ok({ ...(catalog({}).data as object), providers: ['openrouter'] })); });
        },
      });
      const agents = detection(emitted);
      await agents.detect();
      emitted.length = 0;

      const stale = agents.detect();
      await expect.poll(() => releaseStale).toBeDefined();
      const current = agents.reread({ keys: true, changedKeys: ['ANTHROPIC_API_KEY'] });
      await expect.poll(() => releaseCurrent).toBeDefined();
      await expect.poll(() => vendors(emitted).length).toBeGreaterThan(0);
      expect(vendors(emitted).at(-1)).toEqual(['openrouter']);

      releaseStale!();
      await stale;
      expect(vendors(emitted).at(-1)).toEqual(['openrouter']);
      releaseCurrent!();
      await current;
      expect(vendors(emitted).at(-1)).toEqual(['openrouter']);
    });

    // Bug: a settings change from another client can be a removed key; the last catalog's vendor was drawn as usable until the new answer.
    it('never draws a vendor as usable on the last catalog after a change that may have moved a key', async () => {
      const emitted: HostToWebview[] = [];
      let release: (() => void) | undefined;
      let held = false;
      fakeDaemon({
        'runners.list': claude,
        'models.list': () => (held ? new Promise((resolve) => { release = () => resolve(ok({ ...(catalog({}).data as object), providers: [] })); }) : withVendors),
      });
      const agents = detection(emitted);
      await agents.detect();
      emitted.length = 0;
      held = true;

      const reading = agents.reread({ keys: true });
      await expect.poll(() => release).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(vendors(emitted).flat()).toEqual([]);
      release!();
      await reading;

      expect(vendors(emitted).every((ids) => ids.length === 0)).toBe(true);
      expect(emitted.some((msg) => msg.type === 'setPlannerBackends')).toBe(true);
    });

    // Bug: the quiet read held its draw until models.list answered, so the renderer kept the removed key's vendors usable meanwhile.
    it('draws the vendors as gone at once after a change that may have removed a key, while the catalog is pending', async () => {
      const emitted: HostToWebview[] = [];
      let release: (() => void) | undefined;
      let held = false;
      fakeDaemon({
        'runners.list': claude,
        'models.list': () => (held ? new Promise((resolve) => { release = () => resolve(ok({ ...(catalog({}).data as object), providers: [] })); }) : withVendors),
      });
      const agents = detection(emitted);
      await agents.detect();
      emitted.length = 0;
      held = true;

      const reading = agents.reread({ keys: true });
      await expect.poll(() => release).toBeDefined();
      await expect.poll(() => vendors(emitted).length).toBeGreaterThan(0);
      expect(vendors(emitted).at(-1)).toEqual([]);
      expect(emitted.filter((msg) => msg.type === 'setConfiguredProviders').at(-1)).toMatchObject({ providers: [] });
      release!();
      await reading;
    });

    it('clears the vendors even when no agent can plan without a key', async () => {
      const emitted: HostToWebview[] = [];
      let release: (() => void) | undefined;
      let held = false;
      fakeDaemon({
        'runners.list': ok({ runners: [] }),
        'models.list': () => (held ? new Promise((resolve) => { release = () => resolve(ok({ ...(catalog({}).data as object), providers: [] })); }) : withVendors),
      });
      const agents = detection(emitted);
      await agents.detect();
      emitted.length = 0;
      held = true;

      const reading = agents.reread({ keys: true });
      await expect.poll(() => release).toBeDefined();
      await expect.poll(() => emitted.some((msg) => msg.type === 'setConfiguredProviders')).toBe(true);
      expect(emitted.filter((msg) => msg.type === 'setConfiguredProviders').at(-1)).toMatchObject({ providers: [] });
      release!();
      await reading;
    });

    // Bug: a pick's read overtook the keys read and, with no keys flag, kept the last catalog's vendors when models.list failed.
    it('keeps a key change pending across a pick read that overtakes it, when the catalog cannot be read', async () => {
      const emitted: HostToWebview[] = [];
      let fail = false;
      fakeDaemon({
        'runners.list': claude,
        'models.list': () => (fail ? Promise.reject(new Error('models.list failed')) : withVendors),
      });
      const agents = detection(emitted);
      await agents.detect();
      emitted.length = 0;
      fail = true;

      const keyed = agents.reread({ keys: true });
      const pick = agents.reread({ overtake: true });
      await Promise.allSettled([keyed, pick]);

      expect(vendors(emitted).length).toBeGreaterThan(0);
      expect(vendors(emitted).every((ids) => ids.length === 0)).toBe(true);
    });

    it('draws the vendors the catalog names after such a change, and none when the catalog cannot be read', async () => {
      const emitted: HostToWebview[] = [];
      let answer: () => unknown = () => withVendors;
      fakeDaemon({ 'runners.list': claude, 'models.list': () => answer() as never });
      const agents = detection(emitted);
      await agents.detect();
      emitted.length = 0;

      await agents.reread({ keys: true });
      expect(vendors(emitted).at(-1)).toEqual(['anthropic', 'openrouter']);

      emitted.length = 0;
      answer = () => Promise.reject(new Error('models.list failed'));
      await agents.reread({ keys: true });
      expect(vendors(emitted).at(-1)).toEqual([]);
      // The failure is not remembered as a catalog: a later pick draws none either, rather than the stale vendors.
      emitted.length = 0;
      await agents.reread({ overtake: true });
      expect(vendors(emitted).every((ids) => ids.length === 0)).toBe(true);
    });

    // Bug: a pick read behind the sweep a Refresh had under way, until its catalog came.
    it('lets a pick read overtake a full read still waiting on the catalog, drawing from what the daemon holds', async () => {
      const emitted: HostToWebview[] = [];
      let releaseSweep: (() => void) | undefined;
      let calls = 0;
      const daemon = fakeDaemon({
        'runners.list': claude,
        'models.list': () => (calls++ === 0 ? new Promise((resolve) => { releaseSweep = () => resolve(withVendors); }) : withVendors),
      });
      const agents = detection(emitted);
      const sweeping = agents.detect({ refresh: true });
      await expect.poll(() => releaseSweep).toBeDefined();
      daemon.call.mockClear();
      emitted.length = 0;

      let drawn = false;
      const read = agents.reread({ overtake: true, plannerDrawn: () => { drawn = true; } });
      // Well within the sweep's own bound: it is not waited out.
      await Promise.race([read, new Promise((_, reject) => setTimeout(() => reject(new Error('the pick read waited for the sweep')), 500))]);

      expect(drawn).toBe(true);
      // The sweep's loading stays shown by the read that overtook it, which asks the daemon only for what it holds.
      expect(daemon.calls('runners.list').map(([params]) => params)).toEqual([{ workspace: '/work', cached: '1', partial: '1' }]);
      expect(vendors(emitted).at(-1)).toEqual(['anthropic', 'openrouter']);
      releaseSweep!();
      await sweeping;
    });
  });

  describe('the open session\'s planner (ADR-0085)', () => {
    const settings = (aiProvider: string, orchestratorModel: string, plannerThinkingEffort = '') => ok({
      aiProvider, orchestratorModel, plannerThinkingEffort, autonomousMode: false, maxParallel: 3, modelAllowlist: {},
      plannerModels: { codex: { model: 'gpt-5-codex', effort: 'minimal' } }, run: { ...RUN_SETTINGS_DEFAULTS },
    });
    const runners = ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }, { id: 'codex', name: 'Codex', enabled: true }] });
    const shown = (emitted: HostToWebview[]) => ({
      provider: emitted.flatMap((msg) => (msg.type === 'setPlannerBackends' ? [msg.provider] : [])).at(-1),
      effort: emitted.flatMap((msg) => (msg.type === 'setPlannerBackends' ? [msg.effort ?? ''] : [])).at(-1),
      model: emitted.flatMap((msg) => (msg.type === 'setModelConfig' ? [msg.modelConfig?.orchestrator] : [])).at(-1),
    });

    it('asks the catalog and the settings for the open session', async () => {
      const daemon = fakeDaemon({ 'runners.list': runners, 'models.list': catalog({}), 'settings.get': settings('codex', 'gpt-5-codex') });

      await new AgentDetection('/work', () => undefined, 5_000, () => 's1', 1).detect();

      expect(daemon.calls('models.list').map(([params]) => params)).toEqual([{ workspace: '/work', partial: '1', sessionId: 's1' }]);
      expect(daemon.calls('settings.get').map(([params]) => params)).toEqual([{ workspace: '/work', sessionId: 's1' }]);
    });

    it('drops what was read for a session the window has left, and reads the new one', async () => {
      let open = 's1';
      let late: (() => void) | undefined;
      fakeDaemon({
        'runners.list': runners,
        'models.list': (params) => ok({ ...(catalog({}).data as object), orchestratorModel: params?.sessionId === 's1' ? 'sonnet' : 'gpt-5-codex' }),
        'settings.get': (params) => (params?.sessionId === 's1'
          ? new Promise((resolve) => { late = () => resolve(settings('claude-code', 'sonnet', 'high')); })
          : settings('codex', 'gpt-5-codex', 'minimal')),
      });
      const emitted: HostToWebview[] = [];
      const agents = new AgentDetection('/work', (msg) => { emitted.push(msg); }, 5_000, () => open, 1);

      const first = agents.detect();
      await expect.poll(() => late).toBeDefined();
      open = 's2';
      await agents.sessionChanged();
      late!();
      await first;

      expect(shown(emitted)).toEqual({ provider: 'codex', effort: 'minimal', model: 'gpt-5-codex' });
    });

    it('shows a new session\'s held pick over the default, with the model the daemon recalls for it', async () => {
      fakeDaemon({ 'runners.list': runners, 'models.list': ok({ ...(catalog({}).data as object), orchestratorModel: 'sonnet' }), 'settings.get': settings('claude-code', 'sonnet', 'high') });
      const held = new HeldPlannerChoice();
      held.pick({ aiProvider: 'claude-code', orchestratorModel: 'sonnet', plannerThinkingEffort: 'high' }, { provider: 'codex' });
      const emitted: HostToWebview[] = [];

      await new AgentDetection('/work', (msg) => { emitted.push(msg); }, 5_000, () => 'fresh', 1, () => held).detect();

      expect(shown(emitted)).toEqual({ provider: 'codex', effort: 'minimal', model: 'gpt-5-codex' });
    });
  });
});
