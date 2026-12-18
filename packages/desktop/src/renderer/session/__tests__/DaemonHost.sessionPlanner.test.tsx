import { act } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { HostToWebview } from '@ordewell/ui/protocol';
import type { RouteParams } from '../../../shared/routes';
import { DaemonHost } from '../DaemonHost';
import { fakeDaemon, ok, surfacePlan } from './fakeDaemon';

/**
 * Each session plans with its own planner choice (ADR-0085): the daemon below
 * keeps one per session it holds, and a default for a request that names none
 * it holds, as the contract-8 daemon does. What a window shows is read from
 * the messages its chat is sent.
 */
interface Choice { provider: string; model: string; effort: string }

const WORKSPACE = '/work/acme';
const RUNNERS = ok({ runners: [
  { id: 'claude-code', name: 'Claude Code', enabled: true },
  { id: 'codex', name: 'Codex', enabled: true },
], orchestratorModel: '' });
const CATALOG = {
  'claude-code': [{ modelId: 'sonnet', modelLabel: 'Sonnet', variants: [{ id: 'high', label: 'High' }] }, { modelId: 'opus', modelLabel: 'Opus', variants: [] }],
  codex: [{ modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex', variants: [{ id: 'minimal', label: 'Minimal' }] }],
};
/** What the daemon remembers each planner last ran with, recalled for a pick that names no model. */
const REMEMBERED = { codex: { model: 'gpt-5-codex', effort: 'minimal' }, 'claude-code': { model: 'sonnet', effort: 'high' } };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}
const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });

let hosts: DaemonHost[] = [];
afterEach(() => { for (const h of hosts) h.dispose(); hosts = []; });

function plannerDaemon() {
  const sessions = new Map<string, Choice>([
    ['s1', { provider: 'claude-code', model: 'sonnet', effort: 'high' }],
    ['s2', { provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' }],
  ]);
  let fallback: Choice = { provider: 'claude-code', model: 'opus', effort: '' };
  /** Per route, a session whose answers wait for the test to let them through. */
  const held: Partial<Record<'settings' | 'models' | 'update', { sessionId: string; gate: ReturnType<typeof deferred> }>> = {};
  const choiceOf = (sessionId: unknown): Choice => sessions.get(String(sessionId ?? '')) ?? fallback;
  const settingsOf = (choice: Choice) => ({
    aiProvider: choice.provider, orchestratorModel: choice.model, plannerThinkingEffort: choice.effort,
    autonomousMode: false, maxParallel: 3, modelAllowlist: {}, plannerModels: REMEMBERED, run: { ...RUN_SETTINGS_DEFAULTS },
  });
  const waitFor = async (route: 'settings' | 'models' | 'update', sessionId: unknown): Promise<void> => {
    const gate = held[route];
    if (gate && (gate.sessionId === sessionId || gate.sessionId === '*')) await gate.gate.promise;
  };
  const daemon = fakeDaemon({
    'runners.list': RUNNERS,
    'sessions.load': (params) => ok({ ok: true, plan: surfacePlan([]), goal: `Goal of ${String(params?.id)}` }),
    'settings.get': async (params) => {
      const choice = choiceOf(params?.sessionId);
      await waitFor('settings', params?.sessionId);
      return ok(settingsOf(choice));
    },
    'models.list': async (params) => {
      const choice = choiceOf(params?.sessionId);
      await waitFor('models', params?.sessionId);
      return ok({ models: [], modesByRunner: {}, providers: [], orchestratorModels: [], providerErrors: {}, modelsByRunner: CATALOG, orchestratorModel: choice.model });
    },
    'settings.update': async (_params, raw) => {
      const body = raw as { sessionId?: string; env?: Record<string, string>; orchestratorModel?: string; plannerThinkingEffort?: string };
      await waitFor('update', body.sessionId);
      const was = choiceOf(body.sessionId);
      const provider = body.env?.AI_PROVIDER;
      // A planner with a model of its own takes it; one with none recalls its last.
      const next: Choice = provider
        ? body.orchestratorModel !== undefined
          ? { provider, model: body.orchestratorModel, effort: body.plannerThinkingEffort ?? '' }
          : { provider, model: REMEMBERED[provider as keyof typeof REMEMBERED]?.model ?? '', effort: REMEMBERED[provider as keyof typeof REMEMBERED]?.effort ?? '' }
        : { ...was, ...(body.orchestratorModel !== undefined ? { model: body.orchestratorModel } : {}), ...(body.plannerThinkingEffort !== undefined ? { effort: body.plannerThinkingEffort } : {}) };
      if (body.sessionId && sessions.has(body.sessionId)) sessions.set(body.sessionId, next);
      fallback = next;
      return ok(settingsOf(next));
    },
    'plans.converseStart': (params: RouteParams | undefined, raw) => {
      const body = raw as { planner?: { provider: string; model?: string; effort?: string } };
      const sessionId = String(params?.sessionId);
      const planner = body.planner;
      sessions.set(sessionId, planner
        ? { provider: planner.provider, model: planner.model ?? REMEMBERED[planner.provider as keyof typeof REMEMBERED]?.model ?? '', effort: planner.effort ?? '' }
        : { ...fallback });
      return ok({ ok: true, sessionId, turnId: 'turn-1', plan: surfacePlan([], 'draft') });
    },
  });
  return {
    daemon,
    sessions,
    get fallback(): Choice { return fallback; },
    /** Hold `route`'s answers for `sessionId` (`*`: any) until the returned release is called. */
    hold(route: 'settings' | 'models' | 'update', sessionId: string): () => Promise<void> {
      const gate = deferred();
      held[route] = { sessionId, gate };
      return async () => { delete held[route]; gate.resolve(); await flush(); };
    },
  };
}

type World = ReturnType<typeof plannerDaemon>;

/** A window whose chat is up, and what its planner pickers show from the messages it was sent. */
async function window_(): Promise<{ host: DaemonHost; seen: HostToWebview[]; shown(): Choice }> {
  const host = new DaemonHost(WORKSPACE, async () => null, {});
  hosts.push(host);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((m) => seen.push(m));
  await act(() => host.handle({ type: 'ready' }));
  await flush();
  const shown = (): Choice => {
    let provider = '';
    let effort = '';
    let model = '';
    for (const msg of seen) {
      if (msg.type === 'setPlannerBackends') { provider = msg.provider; effort = msg.effort ?? ''; }
      if (msg.type === 'setModelConfig') model = msg.modelConfig?.orchestrator ?? '';
    }
    return { provider, model, effort };
  };
  return { host, seen, shown };
}

const open = async (host: DaemonHost, sessionId: string) => { await act(() => host.open(sessionId)); await flush(); };
const planner = (world: World) => world.daemon.calls('settings.update').map(([, body]) => body as Record<string, unknown>);

describe('the planner pickers follow the open session (ADR-0085)', () => {
  it('shows each session its own planner, model and effort, again when it comes back', async () => {
    plannerDaemon();
    const { host, shown } = await window_();

    await open(host, 's1');
    expect(shown()).toEqual({ provider: 'claude-code', model: 'sonnet', effort: 'high' });
    await open(host, 's2');
    expect(shown()).toEqual({ provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' });
    await open(host, 's1');
    expect(shown()).toEqual({ provider: 'claude-code', model: 'sonnet', effort: 'high' });
  });

  it('reads the catalog\'s planner model for the open session', async () => {
    const world = plannerDaemon();
    const { host } = await window_();

    await open(host, 's2');

    expect(world.daemon.calls('models.list').at(-1)?.[0]).toMatchObject({ workspace: WORKSPACE, sessionId: 's2' });
  });

  it('changes only the session the pick was made in', async () => {
    const world = plannerDaemon();
    const { host, shown } = await window_();
    await open(host, 's1');

    await act(() => host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }));
    await act(() => host.handle({ type: 'setPlannerModel', modelId: 'gpt-5-codex', effort: 'minimal' }));

    expect(planner(world).map((body) => body.sessionId)).toEqual(['s1', 's1']);
    expect(shown().provider).toBe('codex');
    await open(host, 's2');
    expect(shown()).toEqual({ provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' });
    expect(world.sessions.get('s2')).toEqual({ provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' });
  });

  it('never paints a session left meanwhile with its late settings answer', async () => {
    const world = plannerDaemon();
    const { host, shown } = await window_();
    const release = world.hold('settings', 's1');

    await act(async () => { void host.open('s1'); });
    await flush();
    await open(host, 's2');
    await release();

    expect(shown()).toEqual({ provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' });
  });

  it('never paints a session left meanwhile with its late catalog answer', async () => {
    const world = plannerDaemon();
    const { host, shown } = await window_();
    const release = world.hold('models', 's1');

    await act(async () => { void host.open('s1'); });
    await flush();
    await open(host, 's2');
    await release();

    expect(shown().model).toBe('gpt-5-codex');
  });

  it('saves a pick to the session it was made in, though the window has moved on before the write', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    await open(host, 's1');
    const release = world.hold('update', 's1');

    const first = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' });
    await flush();
    const second = host.handle({ type: 'setPlanner', provider: 'claude-code', requestId: 'r2' });
    await flush();
    await open(host, 's2');
    await release();
    await act(() => Promise.allSettled([first, second]));

    expect(planner(world).map((body) => [body.sessionId, (body.env as Record<string, string> | undefined)?.AI_PROVIDER]))
      .toEqual([['s1', 'codex'], ['s1', 'claude-code']]);
    expect(world.sessions.get('s2')?.provider).toBe('codex');
  });
});

describe('a new session\'s planner pick (ADR-0085)', () => {
  it('shows the default the daemon answers when no held session is named', async () => {
    plannerDaemon();
    const { shown } = await window_();

    expect(shown()).toEqual({ provider: 'claude-code', model: 'opus', effort: '' });
  });

  it('holds a pick made before the first message, shows it, and starts the session with it', async () => {
    const world = plannerDaemon();
    const { host, seen, shown } = await window_();

    await act(() => host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }));

    expect(planner(world)).toEqual([]);
    expect(seen.some((m) => m.type === 'plannerChoiceSaved' && m.requestId === 'r1')).toBe(true);
    // The model the daemon recalls for a planner picked with none.
    expect(shown()).toEqual({ provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' });
    expect(world.fallback.provider).toBe('claude-code');

    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ goal: 'Add a parser', planner: { provider: 'codex' } });
    expect(world.sessions.get(host.sessionId)?.provider).toBe('codex');
  });

  it('starts the session with a model and effort picked before the first message', async () => {
    const world = plannerDaemon();
    const { host, shown } = await window_();

    await act(() => host.handle({ type: 'setPlannerModel', modelId: 'sonnet', effort: 'high' }));
    expect(shown()).toEqual({ provider: 'claude-code', model: 'sonnet', effort: 'high' });
    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(planner(world)).toEqual([]);
    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ planner: { provider: 'claude-code', model: 'sonnet', effort: 'high' } });
  });

  it('pairs a model with the planner it was listed for, never the one shown (ADR-0009)', async () => {
    const world = plannerDaemon();
    const { host, shown } = await window_();

    await act(() => host.handle({ type: 'setPlannerModel', provider: 'codex', modelId: 'gpt-5-codex', effort: 'minimal' }));
    expect(shown()).toEqual({ provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' });
    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));
    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ planner: { provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' } });

    await act(() => host.handle({ type: 'setPlannerModel', provider: 'claude-code', modelId: 'opus', effort: 'high' }));
    expect(world.sessions.get(host.sessionId)).toEqual({ provider: 'claude-code', model: 'opus', effort: 'high' });
  });

  it('sends no planner when none was picked, so the session takes the default', async () => {
    const world = plannerDaemon();
    const { host } = await window_();

    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).not.toHaveProperty('planner');
  });

  it('saves a pick made while the first message is starting the session to that session', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    const start = world.daemon.answers['plans.converseStart'] as (params: RouteParams | undefined, body: unknown) => ReturnType<typeof ok>;
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => { admit = resolve; });
    world.daemon.answers['plans.converseStart'] = async (params, body) => { await admitted; return start(params, body); };

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    const picking = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' });
    await flush();
    admit();
    await act(() => Promise.all([sending, picking]));
    await flush();

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).not.toHaveProperty('planner');
    expect(planner(world)).toEqual([expect.objectContaining({ sessionId: host.sessionId, env: { AI_PROVIDER: 'codex' } })]);
    expect(world.sessions.get(host.sessionId)?.provider).toBe('codex');
  });

  it('leaves the pick behind when the window moves to another session, and a newer new session starts from the default', async () => {
    const world = plannerDaemon();
    const { host, shown } = await window_();
    await act(() => host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }));

    await open(host, 's1');
    expect(shown()).toEqual({ provider: 'claude-code', model: 'sonnet', effort: 'high' });
    act(() => host.newSession());
    await flush();
    expect(shown()).toEqual({ provider: 'claude-code', model: 'opus', effort: '' });
    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).not.toHaveProperty('planner');
    expect(world.sessions.get('s1')?.provider).toBe('claude-code');
  });
});

describe('a switch and the planner it shows (ADR-0085)', () => {
  it('builds a pick made before a new session\'s planner is read on that session\'s planner, not the last one\'s', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    await open(host, 's2');
    const settings = world.hold('settings', '*');
    const models = world.hold('models', '*');

    act(() => host.newSession());
    await flush();
    const picking = host.handle({ type: 'setPlannerModel', modelId: 'sonnet', effort: 'high' });
    await flush();
    await settings();
    await models();
    await act(() => picking);
    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ planner: { provider: 'claude-code', model: 'sonnet', effort: 'high' } });
  });

  it('says so when the planner of the session switched to cannot be read', async () => {
    const world = plannerDaemon();
    const { host, seen } = await window_();
    const answer = world.daemon.answers['settings.get'] as (params: RouteParams | undefined, body: unknown) => unknown;
    world.daemon.answers['settings.get'] = (params, body) => (params?.sessionId === 's2'
      ? { ok: false, status: 500, error: 'daemon busy', data: { error: 'daemon busy' } }
      : answer(params, body)) as ReturnType<typeof ok>;
    await open(host, 's1');

    await open(host, 's2');

    expect(seen.filter((m) => m.type === 'showError').map((m) => (m as { error: string }).error).join('\n')).toMatch(/planner/);
  });

  it('has the Settings tab read the session again once it is taken over here', async () => {
    plannerDaemon();
    const { host } = await window_();
    await open(host, 's1');
    const told: unknown[] = [];
    host.onCatalogChange((why) => { told.push(why); });

    await act(() => host.takeOver());
    await flush();

    expect(told).toContain('settings');
  });
});

describe('two windows and the planner (ADR-0085)', () => {
  it('redraws a window on the same session with its new choice, and leaves a window on another session as it was', async () => {
    const world = plannerDaemon();
    const a = await window_();
    const b = await window_();
    const c = await window_();
    await open(a.host, 's1');
    await open(b.host, 's2');
    await open(c.host, 's1');

    await act(() => a.host.handle({ type: 'setPlannerModel', modelId: 'opus', effort: undefined }));
    // The daemon tells every socket of a settings write.
    await act(async () => {
      world.daemon.push('s1', { type: 'settings_changed' });
      world.daemon.push('s2', { type: 'settings_changed' });
    });
    await flush();

    expect(c.shown()).toEqual({ provider: 'claude-code', model: 'opus', effort: '' });
    expect(b.shown()).toEqual({ provider: 'codex', model: 'gpt-5-codex', effort: 'minimal' });
  });

  it('keeps a pick held for a new session out of every other window', async () => {
    const world = plannerDaemon();
    const a = await window_();
    const b = await window_();
    await open(b.host, 's1');

    await act(() => a.host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }));
    await act(async () => { world.daemon.push('s1', { type: 'settings_changed' }); });
    await flush();

    expect(planner(world)).toEqual([]);
    expect(b.shown()).toEqual({ provider: 'claude-code', model: 'sonnet', effort: 'high' });
  });
});

describe('a fresh session pick and an early send', () => {
  it('a pick made in a new session reaches its first message though that is sent before the session\'s planner is read', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    await open(host, 's2');
    const settings = world.hold('settings', '*');
    const models = world.hold('models', '*');
    act(() => host.newSession());
    await flush();
    const picking = host.handle({ type: 'setPlannerModel', modelId: 'sonnet', effort: 'high' });
    await flush();
    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await settings();
    await act(() => picking);
    await act(() => sending);
    await models();
    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ planner: { provider: 'claude-code', model: 'sonnet', effort: 'high' } });
  });

  it('a planner picked in a new session reaches its first message sent while the pick waits', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    await open(host, 's2');
    const settings = world.hold('settings', '*');
    const models = world.hold('models', '*');
    act(() => host.newSession());
    await flush();
    const picking = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' });
    await flush();
    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await settings();
    await act(() => picking);
    await act(() => sending);
    await models();
    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ planner: { provider: 'codex' } });
  });
});

describe('a pick made during a new session\'s first turn and a window that moves on (ADR-0085)', () => {
  /** A daemon that holds the session as soon as its first message arrives, and answers when the turn's start is let through. */
  function startedAtOnce(world: World): () => void {
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => { admit = resolve; });
    world.daemon.answers['plans.converseStart'] = async (params) => {
      const sessionId = String(params?.sessionId);
      world.sessions.set(sessionId, { ...world.fallback });
      await admitted;
      return ok({ ok: true, sessionId, turnId: 'turn-1', plan: surfacePlan([], 'draft') });
    };
    return admit;
  }

  it('saves the pick to that session when the window has left it before the turn ends', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    const start = world.daemon.answers['plans.converseStart'] as (p: RouteParams | undefined, b: unknown) => ReturnType<typeof ok>;
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => { admit = resolve; });
    world.daemon.answers['plans.converseStart'] = async (p, b) => { await admitted; return start(p, b); };
    const fresh = host.sessionId;

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await act(() => host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }));
    await flush();
    await open(host, 's1');
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    expect(world.sessions.get(fresh)?.provider).toBe('codex');
    expect(planner(world)).toEqual([expect.objectContaining({ sessionId: fresh, env: { AI_PROVIDER: 'codex' } })]);
    expect(world.sessions.get('s1')?.provider).toBe('claude-code');
  });

  it('lets a pick made once the window came back to the session win over the one its first turn held', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    const admit = startedAtOnce(world);
    const fresh = host.sessionId;

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await act(() => host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }));
    await flush();
    await open(host, 's1');
    await open(host, fresh);
    await act(() => host.handle({ type: 'setPlanner', provider: 'claude-code', requestId: 'r2' }));
    await flush();
    expect(world.sessions.get(fresh)?.provider).toBe('claude-code');
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    expect(world.sessions.get(fresh)?.provider).toBe('claude-code');
    expect(planner(world).filter((body) => body.sessionId === fresh)).toEqual([expect.objectContaining({ env: { AI_PROVIDER: 'claude-code' } })]);
  });

  /** The first message sent from a new session, its start held until the returned admit is called. */
  async function sentAndHeld(world: World, host: DaemonHost): Promise<{ admit: () => void; sending: Promise<void> }> {
    const start = world.daemon.answers['plans.converseStart'] as (p: RouteParams | undefined, b: unknown) => ReturnType<typeof ok>;
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => { admit = resolve; });
    world.daemon.answers['plans.converseStart'] = async (p, b) => { await admitted; return start(p, b); };
    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    return { admit, sending };
  }

  it('saves the last of two picks when the window leaves while the second is still queued behind the first', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    const fresh = host.sessionId;
    const { admit, sending } = await sentAndHeld(world, host);

    // The first pick's catalog read is slow, so the second waits behind it.
    const letModels = world.hold('models', fresh);
    const first = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' });
    await flush();
    const second = host.handle({ type: 'setPlanner', provider: 'claude-code', requestId: 'r2' });
    await flush();
    await open(host, 's1');
    await letModels();
    await act(() => Promise.all([first, second]).then(() => undefined, () => undefined));
    await flush();
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    expect(world.sessions.get(fresh)?.provider).toBe('claude-code');
    expect(world.sessions.get('s1')?.provider).toBe('claude-code');
    expect(world.fallback.provider).toBe('claude-code');
  });

  it('keeps the latest fresh-session pick while its model list is pending', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    const fresh = host.sessionId;
    const { admit, sending } = await sentAndHeld(world, host);

    const letModels = world.hold('models', fresh);
    let completed = 0;
    const first = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }).then(() => { completed++; });
    await flush();
    const second = host.handle({ type: 'setPlanner', provider: 'gemini', requestId: 'r2' }).then(() => { completed++; });
    await flush();
    await open(host, 's1');
    await flush();
    expect(completed).toBe(2);

    admit();
    await act(() => sending.catch(() => undefined));
    await flush();
    expect(planner(world).filter((body) => body.sessionId === fresh).map((body) => body.env)).toEqual([{ AI_PROVIDER: 'gemini' }]);
    expect(world.sessions.get(fresh)?.provider).toBe('gemini');
    expect(world.sessions.get('s1')?.provider).toBe('claude-code');

    await letModels();
    await act(() => Promise.all([first, second]));
  });

  it('starts a fresh session with the latest pick while its model list is pending', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    const fresh = host.sessionId;
    const { admit, sending } = await sentAndHeld(world, host);

    const letModels = world.hold('models', fresh);
    let completed = 0;
    const first = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }).then(() => { completed++; });
    await flush();
    const second = host.handle({ type: 'setPlanner', provider: 'claude-code', requestId: 'r2' }).then(() => { completed++; });
    await flush();
    await open(host, 's1');
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    expect(world.sessions.get(fresh)?.provider).toBe('claude-code');
    expect(completed).toBe(2);
    await letModels();
    await act(() => Promise.all([first, second]));
    await flush();

    expect(world.sessions.get(fresh)?.provider).toBe('claude-code');
    expect(world.sessions.get('s1')?.provider).toBe('claude-code');
  });

  it('saves a model picked during the first turn to that session on its own planner, though the window left before the pick could be taken', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    await open(host, 's2');
    // The new session's planner is still being read, so a pick made in it waits for that.
    const settings = world.hold('settings', '*');
    const models = world.hold('models', '*');
    act(() => host.newSession());
    await flush();
    const fresh = host.sessionId;
    const { admit, sending } = await sentAndHeld(world, host);
    const picking = host.handle({ type: 'setPlannerModel', modelId: 'sonnet', effort: 'high' });
    await flush();
    await open(host, 's1');
    await settings();
    await models();
    await act(() => picking.catch(() => undefined));
    await flush();
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    // Started with the default (Claude Code), never taken over s2's Codex, which the pickers still showed.
    expect(world.sessions.get(fresh)).toEqual({ provider: 'claude-code', model: 'sonnet', effort: 'high' });
    expect(world.sessions.get('s2')?.provider).toBe('codex');
  });

  it('drops a pick still waiting when the window leaves a new session whose first message was never sent', async () => {
    const world = plannerDaemon();
    const { host } = await window_();
    const fresh = host.sessionId;
    const letModels = world.hold('models', fresh);
    const first = host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' });
    await flush();
    const second = host.handle({ type: 'setPlanner', provider: 'claude-code', requestId: 'r2' });
    await flush();
    await open(host, 's1');
    await letModels();
    await act(() => Promise.all([first, second]).then(() => undefined, () => undefined));
    await flush();

    expect(world.sessions.has(fresh)).toBe(false);
    expect(planner(world)).toEqual([]);
  });
});
