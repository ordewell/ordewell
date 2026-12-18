import { act } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, type RunnerReadiness } from '@ordewell/core';
import { runnerChoiceRefusal } from '@ordewell/core/plan-utils';
import type { HostToWebview } from '@ordewell/ui/protocol';
import type { RouteParams } from '../../../shared/routes';
import { DaemonHost } from '../DaemonHost';
import { fakeDaemon, ok, surfacePlan } from './fakeDaemon';

/**
 * Each session holds its own list of enabled runners (ADR-0086): the daemon
 * below keeps one per session it holds, and a default for a request that
 * names none it holds, which follows the session last changed, as the
 * contract-9 daemon does. What a window shows is the list its chat was sent.
 */
const WORKSPACE = '/work/acme';
const INSTALLED = [
  { id: 'claude-code', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'opencode', name: 'OpenCode' },
];
const SINCE = '2026-12-14T09:00:00.000Z';
const TUI_HELD = { holder: { hostId: 'h1', pid: 48200, host: { kind: 'daemon', port: 49213, ownerPid: 48120 }, since: SINCE, heartbeatAt: SINCE, runnerGroups: [] } };
const HOLDER = { port: 49213, pid: 48200, ownerPid: 48120, version: '0.12.3', contract: 9, since: SINCE };
const heldBy = { ok: false, status: 409, error: 'Conflict', data: { ok: false, error: 'held', code: 'session_held', sessionHeld: TUI_HELD } } as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}
const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });

let hosts: DaemonHost[] = [];
afterEach(() => { for (const h of hosts) h.dispose(); hosts = []; });

type Gate = 'list' | 'toggle';

function runnersDaemon() {
  const sessions = new Map<string, string[]>([
    ['s1', ['claude-code', 'codex']],
    ['s2', ['claude-code', 'opencode']],
  ]);
  let fallback = ['claude-code', 'codex', 'opencode'];
  const held: Partial<Record<Gate, { sessionId: string; gate: ReturnType<typeof deferred> }>> = {};
  const waitFor = async (route: Gate, sessionId: unknown): Promise<void> => {
    const gate = held[route];
    if (gate && (gate.sessionId === sessionId || gate.sessionId === '*')) await gate.gate.promise;
  };
  const listOf = (sessionId: unknown): string[] => sessions.get(String(sessionId ?? '')) ?? fallback;
  const daemon = fakeDaemon({
    'runners.list': async (params) => {
      const list = listOf(params?.sessionId);
      await waitFor('list', params?.sessionId);
      return ok({ runners: INSTALLED.map((runner) => ({ ...runner, enabled: list.includes(runner.id) })), orchestratorModel: '' });
    },
    'runners.setEnabled': async (params, raw) => {
      const body = raw as { enabled: boolean; sessionId?: string };
      await waitFor('toggle', body.sessionId);
      const id = String(params?.id);
      const change = (list: string[]): string[] => (body.enabled ? [...new Set([...list, id])] : list.filter((on) => on !== id));
      const own = body.sessionId !== undefined && sessions.has(body.sessionId);
      if (own) sessions.set(body.sessionId!, change(sessions.get(body.sessionId!)!));
      fallback = own ? [...sessions.get(body.sessionId!)!] : change(fallback);
      return ok({ ok: true });
    },
    'sessions.load': (params) => ok({ ok: true, plan: surfacePlan([]), goal: `Goal of ${String(params?.id)}` }),
    'settings.get': ok({
      aiProvider: 'claude-code', orchestratorModel: 'sonnet', plannerThinkingEffort: '',
      autonomousMode: false, maxParallel: 3, modelAllowlist: {}, plannerModels: {}, run: { ...RUN_SETTINGS_DEFAULTS },
    }),
    'models.list': ok({ models: [], modesByRunner: {}, providers: [], orchestratorModels: [], providerErrors: {}, modelsByRunner: {}, orchestratorModel: 'sonnet' }),
    'plans.converseStart': (params: RouteParams | undefined, raw) => {
      const body = raw as { enabledRunners?: string[] };
      const sessionId = String(params?.sessionId);
      sessions.set(sessionId, body.enabledRunners ? [...body.enabledRunners] : [...fallback]);
      fallback = [...sessions.get(sessionId)!];
      return ok({ ok: true, sessionId, turnId: 'turn-1', plan: surfacePlan([], 'draft') });
    },
  });
  return {
    daemon,
    sessions,
    get fallback(): string[] { return fallback; },
    /** Hold `route`'s answers for `sessionId` (`*`: any) until the returned release is called. */
    hold(route: Gate, sessionId: string): () => Promise<void> {
      const gate = deferred();
      held[route] = { sessionId, gate };
      return async () => { delete held[route]; gate.resolve(); await flush(); };
    },
  };
}

type World = ReturnType<typeof runnersDaemon>;

/**
 * Codex with a recorded sign-out. The daemon's judgment of a pick
 * (`runners.judgePick`) asks its sign-in again, which answers `afterRecheck`:
 * signed in lets it through, signed out is the write's own 409.
 */
function codexSignedOut(world: World, { afterRecheck }: { afterRecheck: 'signed-in' | 'signed-out' }): World {
  const signIn = { runner: 'codex', label: 'Codex', login: ['codex', 'login'] };
  const readiness: RunnerReadiness = { kind: 'blocked', why: 'signed-out', signIn };
  world.daemon.answers['runners.judgePick'] = (params) => (params?.id !== 'codex' || afterRecheck === 'signed-in' ? ok({ ok: true }) : {
    ok: false, status: 409, error: 'Conflict',
    data: { ok: false, error: runnerChoiceRefusal('Codex', readiness), code: 'runner_not_ready', runnerNotReady: { runner: 'codex', readiness } },
  });
  return world;
}

/** A window whose chat is up, and the runners its pills show on. */
async function window_(): Promise<{ host: DaemonHost; seen: HostToWebview[]; shown(): string[] }> {
  const host = new DaemonHost(WORKSPACE, async () => null, {});
  hosts.push(host);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((m) => seen.push(m));
  await act(() => host.handle({ type: 'ready' }));
  await flush();
  return { host, seen, shown: () => [...host.getSnapshot().state.enabledRunnerIds].sort() };
}

const open = async (host: DaemonHost, sessionId: string) => { await act(() => host.open(sessionId)); await flush(); };
const toggle = (host: DaemonHost, runnerId: string, enabled: boolean, requestId = 'r1') =>
  host.handle({ type: 'setRunnerEnabled', runnerId: runnerId as never, enabled, requestId });
const toggles = (world: World) => world.daemon.calls('runners.setEnabled').map(([params, body]) => ({ id: params?.id, ...(body as object) }));

describe('the runner pills follow the open session (ADR-0086)', () => {
  it('shows each session its own list, again when it comes back, read for that session', async () => {
    const world = runnersDaemon();
    const { host, shown } = await window_();

    await open(host, 's1');
    expect(shown()).toEqual(['claude-code', 'codex']);
    expect(world.daemon.calls('runners.list').at(-1)?.[0]).toMatchObject({ workspace: WORKSPACE, sessionId: 's1' });
    await open(host, 's2');
    expect(shown()).toEqual(['claude-code', 'opencode']);
    await open(host, 's1');
    expect(shown()).toEqual(['claude-code', 'codex']);
  });

  it('never paints a session left meanwhile with its late runner list', async () => {
    const world = runnersDaemon();
    const { host, shown } = await window_();
    const release = world.hold('list', 's1');

    await act(async () => { void host.open('s1'); });
    await flush();
    await open(host, 's2');
    await release();

    expect(shown()).toEqual(['claude-code', 'opencode']);
  });

  it('changes only the session the pill was clicked in', async () => {
    const world = runnersDaemon();
    const { host, seen, shown } = await window_();
    await open(host, 's1');

    await act(() => toggle(host, 'opencode', true));

    expect(toggles(world)).toEqual([{ id: 'opencode', enabled: true, sessionId: 's1' }]);
    expect(seen).toContainEqual({ type: 'runnerChoiceSaved', requestId: 'r1', runnerId: 'opencode', enabled: true });
    expect(shown()).toEqual(['claude-code', 'codex', 'opencode']);
    await open(host, 's2');
    expect(shown()).toEqual(['claude-code', 'opencode']);
    expect(world.sessions.get('s2')).toEqual(['claude-code', 'opencode']);
  });

  it('settles a click answered after the window moved on without painting the session it moved to', async () => {
    const world = runnersDaemon();
    const { host, seen, shown } = await window_();
    await open(host, 's1');
    const release = world.hold('toggle', 's1');

    const clicking = toggle(host, 'codex', false);
    await flush();
    await open(host, 's2');
    await release();
    await act(() => clicking);
    await flush();

    expect(world.sessions.get('s1')).toEqual(['claude-code']);
    // The click is settled, with what the open session holds, not what s1 now holds.
    expect(seen.filter((m) => m.type === 'runnerChoiceSaved')).toEqual([{ type: 'runnerChoiceSaved', requestId: 'r1', runnerId: 'codex', enabled: false }]);
    expect(shown()).toEqual(['claude-code', 'opencode']);
  });
});

describe('a new session\'s runner list (ADR-0086)', () => {
  it('shows the default the daemon answers when no held session is named', async () => {
    runnersDaemon();
    const { shown } = await window_();

    expect(shown()).toEqual(['claude-code', 'codex', 'opencode']);
  });

  it('holds a toggle made before the first message, shows it, and starts that session with it alone', async () => {
    const world = runnersDaemon();
    const a = await window_();
    const b = await window_();
    await open(b.host, 's1');

    await act(() => toggle(a.host, 'codex', false));

    expect(toggles(world)).toEqual([]);
    expect(a.seen).toContainEqual({ type: 'runnerChoiceSaved', requestId: 'r1', runnerId: 'codex', enabled: false });
    expect(a.shown()).toEqual(['claude-code', 'opencode']);
    expect(world.fallback).toEqual(['claude-code', 'codex', 'opencode']);
    await act(async () => { world.daemon.push('s1', { type: 'settings_changed' }); });
    await flush();
    expect(b.shown()).toEqual(['claude-code', 'codex']);

    await act(() => a.host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ goal: 'Add a parser', enabledRunners: ['claude-code', 'opencode'] });
    expect(world.sessions.get(a.host.sessionId)).toEqual(['claude-code', 'opencode']);
    expect(world.sessions.get('s1')).toEqual(['claude-code', 'codex']);
  });

  // No write judges a held toggle, so the daemon judges it on its own, as its write would (ADR-0052).
  it('refuses switching on a runner signed out in this workspace, as the daemon judges it, holding nothing', async () => {
    const world = codexSignedOut(runnersDaemon(), { afterRecheck: 'signed-out' });
    const { host, seen, shown } = await window_();
    await act(() => toggle(host, 'codex', false, 'r1'));

    await act(() => toggle(host, 'codex', true, 'r2'));

    expect(world.daemon.calls('runners.judgePick').map(([params]) => params)).toEqual([{ id: 'codex', workspace: WORKSPACE }]);
    expect(seen).toContainEqual({ type: 'runnerChoiceSaved', requestId: 'r2', runnerId: 'codex', enabled: false });
    expect(seen.filter((m) => m.type === 'showError').map((m) => (m as { error: string }).error).join('\n')).toMatch(/codex login/);
    expect(shown()).toEqual(['claude-code', 'opencode']);
    expect(toggles(world)).toEqual([]);
  });

  it('switches on a runner whose recorded sign-out a sign-in has ended since', async () => {
    codexSignedOut(runnersDaemon(), { afterRecheck: 'signed-in' });
    const { host, seen, shown } = await window_();
    await act(() => toggle(host, 'codex', false, 'r1'));

    await act(() => toggle(host, 'codex', true, 'r2'));

    expect(seen).toContainEqual({ type: 'runnerChoiceSaved', requestId: 'r2', runnerId: 'codex', enabled: true });
    expect(seen.filter((m) => m.type === 'showError')).toEqual([]);
    expect(shown()).toEqual(['claude-code', 'codex', 'opencode']);
  });

  // #463: a list, cached or not, waits on every agent's usability, and a sign-in
  // status past its 30 s cache is asked again; the switched runner alone is judged.
  it("settles a switch-on without waiting for any agent's probe, reading no runner list for it", async () => {
    const world = runnersDaemon();
    const list = world.daemon.answers['runners.list'] as (params: RouteParams | undefined, body: unknown) => Promise<ReturnType<typeof ok>>;
    // A slow agent: from here every list, cached or not, answers only once that agent's probe does.
    const probe = deferred();
    let slow = false;
    world.daemon.answers['runners.list'] = async (params, body) => {
      if (slow) await probe.promise;
      return list(params, body);
    };
    const { host, shown } = await window_();
    await act(() => toggle(host, 'codex', false, 'r1'));
    slow = true;
    const listsBefore = world.daemon.calls('runners.list').length;

    // The Settings tab's switch, which shows the row busy until this answers.
    let answer: boolean | undefined;
    const choosing = host.chooseRunner(host.sessionId, 'codex', true).then((on) => { answer = on; });
    await act(() => Promise.race([choosing, new Promise((resolve) => setTimeout(resolve, 500))]));

    try {
      expect(answer).toBe(true);
      expect(shown()).toEqual(['claude-code', 'codex', 'opencode']);
      expect(world.daemon.calls('runners.judgePick').map(([params]) => params)).toEqual([{ id: 'codex', workspace: WORKSPACE }]);
      expect(world.daemon.calls('runners.list').slice(listsBefore)).toEqual([]);
    } finally {
      probe.resolve();
      await act(() => choosing);
    }
  });

  // The held switch waits for the runners and settings a new session's list is
  // built on, never for the model catalog a sweep under way is still reading.
  it('settles a switch-on in a new session while a Refresh still waits on the model catalog', async () => {
    const world = runnersDaemon();
    const models = world.daemon.answers['models.list'] as ReturnType<typeof ok>;
    const catalog = deferred();
    const { host, shown } = await window_();
    // Codex starts off, so the pick below is a switch on, which is the one a judged pick holds.
    await act(() => toggle(host, 'codex', false, 'r1'));
    expect(shown()).toEqual(['claude-code', 'opencode']);
    world.daemon.answers['models.list'] = async () => {
      await catalog.promise;
      return models;
    };
    const refreshing = host.handle({ type: 'refreshModels', rediscover: true });
    await flush();

    let answer: boolean | undefined;
    const choosing = host.chooseRunner(host.sessionId, 'codex', true).then((on) => { answer = on; });
    await act(() => Promise.race([choosing, new Promise((resolve) => setTimeout(resolve, 500))]));

    try {
      expect(answer).toBe(true);
      expect(shown()).toEqual(['claude-code', 'codex', 'opencode']);
    } finally {
      catalog.resolve();
      await act(async () => { await Promise.all([refreshing, choosing]); });
    }
  });

  it('sends no list when none was toggled, so the session takes the default', async () => {
    const world = runnersDaemon();
    const { host } = await window_();

    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).not.toHaveProperty('enabledRunners');
  });

  it('builds a toggle made before a new session\'s list is read on that list, not the last session\'s, and its first message carries it', async () => {
    const world = runnersDaemon();
    const { host } = await window_();
    await open(host, 's2');
    const release = world.hold('list', '*');

    act(() => host.newSession());
    await flush();
    const clicking = toggle(host, 'claude-code', false);
    await flush();
    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await release();
    await act(() => clicking);
    await act(() => sending);

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ enabledRunners: ['codex', 'opencode'] });
  });

  it('saves a toggle made while the first message is starting the session to that session', async () => {
    const world = runnersDaemon();
    const { host } = await window_();
    const start = world.daemon.answers['plans.converseStart'] as (params: RouteParams | undefined, body: unknown) => ReturnType<typeof ok>;
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => { admit = resolve; });
    world.daemon.answers['plans.converseStart'] = async (params, body) => { await admitted; return start(params, body); };

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    const clicking = toggle(host, 'opencode', false);
    await flush();
    admit();
    await act(() => Promise.all([sending, clicking]));
    await flush();

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).not.toHaveProperty('enabledRunners');
    expect(toggles(world)).toEqual([{ id: 'opencode', enabled: false, sessionId: host.sessionId }]);
    expect(world.sessions.get(host.sessionId)).toEqual(['claude-code', 'codex']);
  });

  it('saves a first-turn toggle when the window moves away before the turn ends', async () => {
    const world = runnersDaemon();
    const { host } = await window_();
    const start = world.daemon.answers['plans.converseStart'] as (p: RouteParams | undefined, b: unknown) => ReturnType<typeof ok>;
    let admit!: () => void;
    const admitted = new Promise<void>((r) => { admit = r; });
    world.daemon.answers['plans.converseStart'] = async (p, b) => { await admitted; return start(p, b); };
    const fresh = host.sessionId;

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await act(() => toggle(host, 'opencode', false));
    await flush();
    await open(host, 's1');
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    expect(world.sessions.get(fresh)).toEqual(['claude-code', 'codex']);
    expect(world.sessions.get('s1')).toEqual(['claude-code', 'codex']);
  });

  it('saves a switch-on whose sign-in recheck answers after the first turn ended to the new session', async () => {
    const world = runnersDaemon();
    const { host, shown } = await window_();
    await act(() => toggle(host, 'codex', false, 'r1'));
    const begin = world.daemon.answers['plans.converseStart'] as (p: RouteParams | undefined, b: unknown) => ReturnType<typeof ok>;
    let admit!: () => void;
    const admitted = new Promise<void>((r) => { admit = r; });
    world.daemon.answers['plans.converseStart'] = async (p, b) => { await admitted; return begin(p, b); };
    const fresh = host.sessionId;

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    const release = world.hold('list', '*');
    const clicking = toggle(host, 'codex', true, 'r2');
    await flush();
    admit();
    await act(() => sending);
    await flush();
    await release();
    await act(() => clicking);
    await flush();

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ enabledRunners: ['claude-code', 'opencode'] });
    expect(world.sessions.get(fresh)).toEqual(['claude-code', 'opencode', 'codex']);
    expect(shown()).toEqual(['claude-code', 'codex', 'opencode']);
  });

  it('saves a toggle made during a first turn that failed after the daemon kept the session, and only that toggle', async () => {
    const world = runnersDaemon();
    const { host } = await window_();
    await act(() => toggle(host, 'codex', false, 'r1'));
    let admit!: () => void;
    const admitted = new Promise<void>((r) => { admit = r; });
    world.daemon.answers['plans.converseStart'] = async () => { await admitted; return { ok: false, status: 500, error: 'planner crashed', data: { ok: false, error: 'planner crashed', code: 'internal' } }; };
    world.daemon.answers['sessions.get'] = ok({ meta: { id: host.sessionId, goal: 'Add a parser' }, plan: { status: 'draft', phase: 'planning', pendingTasks: [] } });
    const fresh = host.sessionId;

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await act(() => toggle(host, 'opencode', false, 'r2'));
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ enabledRunners: ['claude-code', 'opencode'] });
    expect(toggles(world)).toEqual([{ id: 'opencode', enabled: false, sessionId: fresh }]);
  });

  it('keeps a runner whose probe had not answered when a toggle was held', async () => {
    const world = runnersDaemon();
    const list = world.daemon.answers['runners.list'] as (p: RouteParams | undefined, b: unknown) => Promise<ReturnType<typeof ok>>;
    let slow = true;
    world.daemon.answers['runners.list'] = async (p, b) => {
      const a = await list(p, b) as { ok: true; data: { runners: Array<{ id: string }> } };
      if (!slow) return a as ReturnType<typeof ok>;
      return { ...a, data: { ...a.data, runners: a.data.runners.filter((r) => r.id !== 'opencode'), pendingRunners: ['opencode'] } } as ReturnType<typeof ok>;
    };
    const { host } = await window_();

    await act(() => toggle(host, 'codex', false));
    slow = false;
    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ enabledRunners: ['claude-code', 'opencode'] });
  });

  it('keeps the last of two quick clicks on one pill before the first message', async () => {
    const world = runnersDaemon();
    const { host, shown } = await window_();
    await act(() => toggle(host, 'codex', false, 'r1'));
    const release = world.hold('list', '*');

    const on = toggle(host, 'codex', true, 'r2');
    await flush();
    const off = toggle(host, 'codex', false, 'r3');
    await flush();
    await release();
    await act(() => Promise.all([on, off]));
    await flush();

    expect(shown()).toEqual(['claude-code', 'opencode']);
    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));
    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ enabledRunners: ['claude-code', 'opencode'] });
  });

  it('leaves the held list behind when the window moves on, and a newer new session starts from the default', async () => {
    const world = runnersDaemon();
    const { host, shown } = await window_();
    await act(() => toggle(host, 'codex', false));

    await open(host, 's1');
    expect(shown()).toEqual(['claude-code', 'codex']);
    act(() => host.newSession());
    await flush();
    expect(shown()).toEqual(['claude-code', 'codex', 'opencode']);
    await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));

    expect(world.daemon.calls('plans.converseStart')[0]?.[1]).not.toHaveProperty('enabledRunners');
    expect(toggles(world)).toEqual([]);
  });
});

describe('a change frame and two windows (ADR-0086)', () => {
  it('redraws a window on the same session with its new list, and leaves a window on another session as it was', async () => {
    const world = runnersDaemon();
    const a = await window_();
    const b = await window_();
    const c = await window_();
    await open(a.host, 's1');
    await open(b.host, 's2');
    await open(c.host, 's1');

    await act(() => toggle(a.host, 'opencode', true));
    // The daemon tells every socket of a list change, naming no session.
    await act(async () => {
      world.daemon.push('s1', { type: 'settings_changed' });
      world.daemon.push('s2', { type: 'settings_changed' });
    });
    await flush();

    expect(c.shown()).toEqual(['claude-code', 'codex', 'opencode']);
    expect(b.shown()).toEqual(['claude-code', 'opencode']);
    expect(world.daemon.calls('runners.list').filter(([params]) => !params?.sessionId)).toEqual([]);
  });
});

describe('a window joined to a session another process holds (ADR-0086)', () => {
  it('reads and toggles the list naming that session, so main routes both to the holder', async () => {
    const world = runnersDaemon();
    world.daemon.answers['sessions.load'] = heldBy;
    world.daemon.answers['sessions.get'] = ok({ meta: { id: 's1', goal: 'Add SSO login' }, plan: { status: 'approved', phase: 'planning', pendingTasks: [] } });
    world.daemon.joinWith({ ok: true, holder: HOLDER });
    const { host, shown } = await window_();

    await open(host, 's1');
    expect(host.getSnapshot().link).toMatchObject({ kind: 'joined' });
    expect(shown()).toEqual(['claude-code', 'codex']);
    await act(() => toggle(host, 'codex', false));

    expect(world.daemon.calls('runners.list').at(-1)?.[0]).toMatchObject({ sessionId: 's1' });
    expect(toggles(world)).toEqual([{ id: 'codex', enabled: false, sessionId: 's1' }]);
    expect(shown()).toEqual(['claude-code']);
  });

  // The app's own daemon adds the account, machine-wide, but cannot switch it on in a session it does not hold.
  it('switches an account added there on in that session, at its holder', async () => {
    const world = runnersDaemon();
    world.daemon.answers['sessions.load'] = heldBy;
    world.daemon.answers['sessions.get'] = ok({ meta: { id: 's1', goal: 'Add SSO login' }, plan: { status: 'approved', phase: 'planning', pendingTasks: [] } });
    world.daemon.joinWith({ ok: true, holder: HOLDER });
    world.daemon.answers['accounts.add'] = ok({ accounts: [], agents: [], account: { runner: 'codex', id: 'work', runnerId: 'codex:work', label: 'Work' } });
    const { host } = await window_();
    await open(host, 's1');

    await act(() => host.addAccount('s1', { runner: 'codex', label: 'Work' }));

    expect(world.daemon.calls('accounts.add')).toEqual([[{ workspace: WORKSPACE }, { runner: 'codex', label: 'Work', sessionId: 's1' }]]);
    expect(toggles(world)).toEqual([{ id: 'codex:work', enabled: true, sessionId: 's1' }]);
  });

  it('leaves an account added in a session this daemon holds to the add itself', async () => {
    const world = runnersDaemon();
    world.daemon.answers['accounts.add'] = ok({ accounts: [], agents: [], account: { runner: 'codex', id: 'work', runnerId: 'codex:work', label: 'Work' } });
    const { host } = await window_();
    await open(host, 's1');

    await act(() => host.addAccount('s1', { runner: 'codex', label: 'Work' }));

    expect(world.daemon.calls('accounts.add')).toHaveLength(1);
    expect(toggles(world)).toEqual([]);
  });
});

describe('a toggle held during a new session\'s first turn and a window that comes back to it (ADR-0086)', () => {
  /** A daemon that holds the session as soon as its first message arrives, and answers when the turn's start is let through. */
  function startedAtOnce(world: World): () => void {
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => { admit = resolve; });
    world.daemon.answers['plans.converseStart'] = async (params, raw) => {
      const sessionId = String(params?.sessionId);
      const body = raw as { enabledRunners?: string[] };
      world.sessions.set(sessionId, body.enabledRunners ? [...body.enabledRunners] : [...world.fallback]);
      await admitted;
      return ok({ ok: true, sessionId, turnId: 'turn-1', plan: surfacePlan([], 'draft') });
    };
    return admit;
  }

  it('keeps the newer toggle made on the session over the held one its first turn saves after', async () => {
    const world = runnersDaemon();
    const { host } = await window_();
    const admit = startedAtOnce(world);
    const fresh = host.sessionId;

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await act(() => toggle(host, 'opencode', false, 'r1'));
    await flush();
    await open(host, 's1');
    await open(host, fresh);
    await act(() => toggle(host, 'opencode', true, 'r2'));
    await flush();
    expect(world.sessions.get(fresh)).toContain('opencode');
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    expect(world.sessions.get(fresh)).toContain('opencode');
    expect(toggles(world)).toEqual([{ id: 'opencode', enabled: true, sessionId: fresh }]);
  });

  it('shows a held toggle that failed to save in no session the window has moved to', async () => {
    const world = runnersDaemon();
    const { host, seen } = await window_();
    const admit = startedAtOnce(world);

    const sending = host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });
    await flush();
    await act(() => toggle(host, 'opencode', false, 'r1'));
    await flush();
    await open(host, 's1');
    world.daemon.answers['runners.setEnabled'] = { ok: false, status: 500, error: 'Internal Server Error', data: { ok: false, error: 'disk full' } };
    admit();
    await act(() => sending.catch(() => undefined));
    await flush();

    expect(world.daemon.calls('runners.setEnabled')).toHaveLength(1);
    expect(seen.filter((m) => m.type === 'showError')).toEqual([]);
  });
});
