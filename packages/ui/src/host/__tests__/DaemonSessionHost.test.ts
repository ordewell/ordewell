import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTask, RUN_SETTINGS_DEFAULTS, type DaemonRouteId, type SurfacePlan, type SurfaceTask } from '@ordewell/core';
import type { HostToWebview } from '../../protocol';
import type { ConfirmationRequest } from '../confirmations';
import { DaemonSessionHost } from '../DaemonSessionHost';
import type { DaemonCallResult, DaemonRouteParams, DaemonTransport, StreamEvent } from '../daemonTransport';
import type { HostEnv } from '../hostEnv';

/*
 * The lifted host against nothing but its two seams: no window, no Electron,
 * no DOM. What it asks of the daemon goes through the fake transport, and
 * what only a host can do (a dialog, a link, storage) through the fake env.
 */

const WORKSPACE = '/work/acme';

function task(fields: Partial<SurfaceTask> & { id: string; order: number; title: string }): SurfaceTask {
  return { ...createTask({ id: fields.id, order: fields.order, title: fields.title }), subtasks: [], ...fields };
}

function plan(tasks: SurfaceTask[], status: SurfacePlan['status'] = 'approved'): SurfacePlan {
  return { tasks, generatedAt: '', lastUpdated: '', status, runners: ['claude-code'] };
}

const PLAN = plan([
  task({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code' }),
  task({ id: 't2', order: 2, title: 'Wire the CLI', dependencies: ['t1'] }),
]);

const SETTINGS = {
  orchestratorModel: 'gpt-5', aiProvider: 'codex', plannerThinkingEffort: '', autonomousMode: false, maxParallel: 3, modelAllowlist: {},
  run: { ...RUN_SETTINGS_DEFAULTS },
};

const ok = (data: unknown): DaemonCallResult => ({ ok: true, status: 200, data });

type Answer = DaemonCallResult | ((params: DaemonRouteParams | undefined, body: unknown) => DaemonCallResult | Promise<DaemonCallResult>);

/** A daemon behind a transport: each route answers what the test said, and each session's socket is pushed frames by hand. */
function fakeTransport(answers: Partial<Record<DaemonRouteId, Answer>> = {}) {
  const calls: Array<[DaemonRouteId, DaemonRouteParams | undefined, unknown]> = [];
  const sockets = new Map<string, Set<(event: StreamEvent) => void>>();
  const statusListeners = new Set<(status: { state: string }) => void>();
  const transport: DaemonTransport = {
    call: async (route, params, body) => {
      calls.push([route, params, body]);
      const answer = answers[route];
      if (typeof answer === 'function') return answer(params, body);
      return answer ?? ok({ ok: true });
    },
    subscribe: vi.fn((sessionId: string, listener: (event: StreamEvent) => void) => {
      const set = sockets.get(sessionId) ?? new Set();
      set.add(listener);
      sockets.set(sessionId, set);
      return () => { set.delete(listener); };
    }),
    status: async () => ({ state: 'connected' }),
    onStatus: (listener) => { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
    join: vi.fn(async () => ({ ok: false as const, reason: 'free' as const, message: 'Nothing holds this session now.' })),
    leave: vi.fn(async () => undefined),
  };
  return {
    transport,
    calls(route: DaemonRouteId): Array<[DaemonRouteParams | undefined, unknown]> {
      return calls.filter(([r]) => r === route).map(([, params, body]) => [params, body]);
    },
    push(sessionId: string, ...frames: unknown[]): void {
      for (const frame of frames) for (const listener of [...(sockets.get(sessionId) ?? [])]) listener({ kind: 'frame', frame });
    },
    setStatus(state: string): void {
      for (const listener of [...statusListeners]) listener({ state });
    },
  };
}

/** A host's own powers, each recorded: `confirm` answers with `answer`. */
function fakeEnv(answer: (request: ConfirmationRequest<string>) => string | null = () => null) {
  const stored = new Map<string, string>();
  const asked: Array<ConfirmationRequest<string>> = [];
  const env: HostEnv = {
    surface: 'vscode',
    appName: 'the test host',
    confirm: async <C extends string>(request: ConfirmationRequest<C>) => { asked.push(request); return answer(request) as C | null; },
    askForKey: vi.fn(async () => null),
    openLogin: vi.fn(async () => { throw new Error('no terminal here'); }),
    openExternal: vi.fn(),
    storage: { get: (key) => stored.get(key) ?? null, set: (key, value) => { stored.set(key, value); } },
    onFocus: () => () => undefined,
  };
  return { env, asked, stored };
}

let hosts: DaemonSessionHost[] = [];
afterEach(() => {
  for (const host of hosts) host.release();
  hosts = [];
});

function hostOn(transport: DaemonTransport, env: HostEnv): DaemonSessionHost {
  const host = new DaemonSessionHost(WORKSPACE, transport, env);
  hosts.push(host);
  return host;
}

/** Every message the host sends a mounted planner chat. */
function watch(host: DaemonSessionHost): HostToWebview[] {
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((msg) => seen.push(msg));
  return seen;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function opened(daemon: ReturnType<typeof fakeTransport>, host: DaemonSessionHost): Promise<void> {
  await host.open('s1');
  daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: { tasks: PLAN.tasks, runMerge: null, handoff: null, mergeResult: null }, stream: 'd1', seq: 0 });
  await settle();
}

describe('DaemonSessionHost', () => {
  it('says an opened session is still being read until its plan comes', async () => {
    const daemon = fakeTransport({ 'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }) });
    const host = hostOn(daemon.transport, fakeEnv().env);
    const seen = watch(host);
    await opened(daemon, host);
    const said = seen.map(({ type }) => type);
    expect(seen[said.indexOf('restoreChat')]).toEqual({ type: 'restoreChat', loading: true });
    expect(said.indexOf('planUpdated')).toBeGreaterThan(said.indexOf('restoreChat'));
    expect(host.getSnapshot().state.sessionLoading).toBe(false);
  });

  it('loads a saved session through the transport and follows its socket', async () => {
    const daemon = fakeTransport({ 'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }) });
    const host = hostOn(daemon.transport, fakeEnv().env);
    const seen = watch(host);

    await opened(daemon, host);

    expect(daemon.calls('sessions.load')[0]).toEqual([{ id: 's1', workspace: WORKSPACE }, undefined]);
    expect(host.sessionId).toBe('s1');
    expect(host.getSnapshot().goal).toBe('Ship the parser');
    expect(daemon.transport.subscribe).toHaveBeenLastCalledWith('s1', expect.any(Function));
    expect(seen).toContainEqual(expect.objectContaining({ type: 'planUpdated', plan: expect.objectContaining({ tasks: PLAN.tasks }) }));
    expect(host.getSnapshot().state.run.tasks.map((t) => t.id)).toEqual(['t1', 't2']);
  });

  it('starts a planner turn with the host\'s surface and draws the frames its socket streams', async () => {
    const daemon = fakeTransport({
      'plans.converseStart': ok({ ok: true, plan: plan([], 'draft') }),
      // Started, the session is the daemon's: its socket's first frame reads it.
      'sessions.load': ok({ ok: true, plan: plan([], 'draft'), goal: 'Add a parser' }),
    });
    const host = hostOn(daemon.transport, fakeEnv().env);
    const seen = watch(host);
    const sessionId = host.sessionId;

    await host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true });

    expect(daemon.calls('plans.converseStart')).toEqual([[{ sessionId, workspace: WORKSPACE }, expect.objectContaining({ goal: 'Add a parser', surface: 'vscode' })]]);
    expect(host.getSnapshot().goal).toBe('Add a parser');

    daemon.push(sessionId,
      { type: 'connected', sessionId },
      { type: 'planner_turn_started', turnId: 'turn-1', prompt: 'Add a parser', stream: 'd1', seq: 1 },
      { type: 'planner_text_delta', turnId: 'turn-1', segmentId: 'a', text: 'Reading the code.', stream: 'd1', seq: 2 },
      { type: 'planner_message', content: 'Reading the code.', timestamp: '2026-01-01T00:00:00.000Z', turnId: 'turn-1', stream: 'd1', seq: 3 },
      { type: 'planner_turn_ended', turnId: 'turn-1', outcome: 'message', stream: 'd1', seq: 4 },
    );
    await settle();

    expect(JSON.stringify(seen)).toContain('Reading the code.');
    expect(host.getSnapshot().state.isResearchActive).toBe(false);
  });

  it.each([
    [true, ['stash', 'last_commit', 'shared_root', 'cancel'], 'last_commit', 'plans.isolationFromLastCommit'],
    // An older daemon says nothing of the last commit, and has no route for it.
    [undefined, ['stash', 'shared_root', 'cancel'], 'stash', 'plans.isolationStash'],
  ] as const)('answers a start a dirty checkout turned away, last commit offered: %s', async (fromLastCommit, offered, choice, route) => {
    const daemon = fakeTransport({ 'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }), [route]: ok({ ok: true }) });
    const { env, asked } = fakeEnv(() => choice);
    const host = hostOn(daemon.transport, env);
    await opened(daemon, host);

    daemon.push('s1', { type: 'isolation_blocked', reason: 'dirty', ...(fromLastCommit ? { fromLastCommit } : {}), message: 'You have uncommitted changes.', stream: 'd1', seq: 1 });
    await settle();

    expect(asked.map((request) => request.choices.map((c) => c.id))).toEqual([offered]);
    expect(daemon.calls(route).map(([params]) => params)).toEqual([expect.objectContaining({ sessionId: 's1' })]);
  });

  it('tells the chat which system the daemon runs its agents on', async () => {
    const daemon = fakeTransport({
      'runners.list': ok({ runners: [], orchestratorModel: '', platform: 'linux' }),
      'settings.get': ok(SETTINGS),
      'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }),
    });
    const host = hostOn(daemon.transport, fakeEnv().env);
    const seen = watch(host);
    await opened(daemon, host);

    await host.handle({ type: 'ready' });

    await vi.waitFor(() => expect(seen).toContainEqual({ type: 'setRunners', runners: [], platform: 'linux' }));
  });

  it('answers an approval card through the daemon\'s approvals route', async () => {
    const daemon = fakeTransport({ 'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }) });
    const host = hostOn(daemon.transport, fakeEnv().env);
    await opened(daemon, host);

    await host.handle({ type: 'resolveApproval', id: 'a1', granted: true });

    expect(daemon.calls('approvals.decide')).toEqual([[{ sessionId: 's1', approvalId: 'a1' }, { granted: true }]]);
  });

  it('runs, stops and retries through the daemon\'s plan routes', async () => {
    const daemon = fakeTransport({ 'sessions.load': ok({ ok: true, plan: plan(PLAN.tasks, 'draft'), goal: 'Ship the parser' }) });
    const host = hostOn(daemon.transport, fakeEnv().env);
    const seen = watch(host);
    await opened(daemon, host);

    await host.handle({ type: 'sendSystemCommand', command: 'executePlan' });
    expect(daemon.calls('plans.execute')).toEqual([[{ sessionId: 's1' }, undefined]]);
    expect(seen).toContainEqual({ type: 'setState', state: 'approved' });

    await host.handle({ type: 'sendSystemCommand', command: 'stopExecution' });
    expect(daemon.calls('plans.executeCommand')).toContainEqual([{ sessionId: 's1' }, { command: 'stop_run' }]);
    expect(seen.at(-1)).toEqual({ type: 'setState', state: 'planDraft' });

    await host.handle({ type: 'sendSystemCommand', command: 'retry', taskId: 't1' });
    expect(daemon.calls('plans.executeCommand')).toContainEqual([{ sessionId: 's1' }, expect.objectContaining({ task: 't1' })]);
  });

  it('saves a planner pick to the open session and answers the picker once saved', async () => {
    const daemon = fakeTransport({
      'runners.list': ok({ runners: [], orchestratorModel: '' }),
      'settings.get': ok(SETTINGS),
      'settings.update': ok({ ...SETTINGS, aiProvider: 'claude-code' }),
      'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }),
    });
    const host = hostOn(daemon.transport, fakeEnv().env);
    const seen = watch(host);
    await opened(daemon, host);

    await host.handle({ type: 'setPlanner', provider: 'claude-code', requestId: 'r1' });

    expect(daemon.calls('settings.update')).toContainEqual([undefined, expect.objectContaining({ env: { AI_PROVIDER: 'claude-code' }, workspace: WORKSPACE, sessionId: 's1' })]);
    expect(seen).toContainEqual({ type: 'plannerChoiceSaved', requestId: 'r1' });
  });

  it('asks the host before a risky Run setting, and writes it only on a yes', async () => {
    let current = { ...SETTINGS };
    const daemon = fakeTransport({
      'settings.get': () => ok({ ...current }),
      'settings.update': (_params, body) => {
        const change = body as { run?: Record<string, unknown> };
        if (change.run) current = { ...current, run: { ...current.run, ...change.run } as typeof current.run };
        return ok({ ...current });
      },
    });
    let yes = false;
    const { env, asked } = fakeEnv((request) => (yes ? request.choices[0]?.id ?? null : null));
    const host = hostOn(daemon.transport, env);
    const seen = watch(host);

    await host.handle({ type: 'changeSettings', change: { run: { autorun: true } } });
    expect(asked).toHaveLength(1);
    expect(daemon.calls('settings.update')).toEqual([]);
    expect(seen.at(-1)).toMatchObject({ type: 'setRunSettings', run: { autorun: false } });

    yes = true;
    await host.handle({ type: 'changeSettings', change: { run: { autorun: true } } });
    expect(daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { autorun: true }, workspace: WORKSPACE });
    expect(seen.at(-1)).toMatchObject({ type: 'setRunSettings', run: { autorun: true } });
  });

  describe('subplanners, by what the daemon says it offers (ADR-0056 M9)', () => {
    const writes = (offered: boolean | undefined) => {
      let current = { ...SETTINGS, run: { ...SETTINGS.run, delegationTokens: 0 }, delegationOffered: offered };
      const daemon = fakeTransport({
        'settings.get': () => ok({ ...current }),
        'settings.update': (_params, body) => {
          const change = body as { run?: Record<string, unknown> };
          if (change.run) current = { ...current, run: { ...current.run, ...change.run } as typeof current.run };
          return ok({ ...current });
        },
      });
      return daemon;
    };

    it('names the line Ordewell ends its commits with in the merge\'s confirmation, once the daemon says this computer owes it (ADR-0030)', async () => {
      const daemon = fakeTransport({ 'settings.trailerNote': ok({ line: 'This commit will end with Planned-with: Ordewell. `ordewell trailer off` removes it.' }) });
      const { env, asked } = fakeEnv(() => null);
      const host = hostOn(daemon.transport, env);
      await host.handle({ type: 'isolationAction', action: 'merge' });
      expect(asked.at(-1)!.message).toContain('This commit will end with Planned-with: Ordewell. `ordewell trailer off` removes it.');
      expect(daemon.calls('plans.isolationMerge')).toEqual([]);
    });

    it('asks the daemon whether this computer still owes the note on them, and shows none for a daemon that does not know it', async () => {
      const claimed = async (answer: DaemonCallResult) => {
        const daemon = fakeTransport({ 'settings.subplannerNote': () => answer });
        const host = hostOn(daemon.transport, fakeEnv(() => null).env);
        const seen = watch(host);
        await host.handle({ type: 'claimSubplannerNote', runners: ['openrouter'], requestId: 'n1' });
        expect(daemon.calls('settings.subplannerNote').at(-1)?.[1]).toEqual({ runners: ['openrouter'] });
        return seen.at(-1);
      };
      expect(await claimed(ok({ show: true }))).toEqual({ type: 'subplannerNoteClaimed', requestId: 'n1', show: true });
      expect(await claimed({ ok: false, status: 404, error: 'Not found', data: {} })).toEqual({ type: 'subplannerNoteClaimed', requestId: 'n1', show: false });
    });

    it('asks before a budget turns them on, and tells the chat they are offered', async () => {
      const daemon = writes(true);
      const { env, asked } = fakeEnv((request) => request.choices[0]?.id ?? null);
      const host = hostOn(daemon.transport, env);
      const seen = watch(host);

      await host.handle({ type: 'changeSettings', change: { run: { delegationTokens: 400000 } } });

      expect(asked.map((request) => request.message)).toEqual(['Turn Subplanners on?']);
      expect(daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { delegationTokens: 400000 } });
      expect(seen.at(-1)).toMatchObject({ type: 'setRunSettings', delegationOffered: true, run: { delegationTokens: 400000 } });
    });

    it('tells the chat a change waits for the next message, and that it no longer does once the daemon says the settings moved', async () => {
      let pending = true;
      const daemon = fakeTransport({ 'settings.get': () => ok({ ...SETTINGS, delegationOffered: true, ...(pending ? { delegationPending: true } : {}) }) });
      const host = hostOn(daemon.transport, fakeEnv().env);
      const seen = watch(host);
      const last = () => seen.filter((message) => message.type === 'setRunSettings').at(-1);
      await host.handle({ type: 'ready' });
      await vi.waitFor(() => expect(last()).toMatchObject({ delegationPending: true }));

      pending = false;
      daemon.push(host.sessionId, { type: 'settings_changed', changedKeys: ['delegationTokens'] });
      await vi.waitFor(() => expect(last()).toMatchObject({ delegationPending: false }));
    });

    it('writes nothing about them where the daemon does not offer them, and says so', async () => {
      const daemon = writes(false);
      const { env, asked } = fakeEnv((request) => request.choices[0]?.id ?? null);
      const host = hostOn(daemon.transport, env);
      const seen = watch(host);

      await host.handle({ type: 'changeSettings', change: { run: { delegationTokens: 400000, autorun: false } } });

      expect(asked).toEqual([]);
      expect(daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { autorun: false } });
      expect(daemon.calls('settings.update').at(-1)?.[1]).not.toMatchObject({ run: { delegationTokens: expect.anything() } });
      expect(seen.at(-1)).toMatchObject({ type: 'setRunSettings', delegationOffered: false });
    });

    it('reads a daemon that does not say as not offering them', async () => {
      const daemon = writes(undefined);
      const host = hostOn(daemon.transport, fakeEnv().env);
      const seen = watch(host);

      await host.handle({ type: 'changeSettings', change: { run: { autorun: false } } });

      expect(seen.at(-1)).toMatchObject({ type: 'setRunSettings', delegationOffered: false });
    });
  });

  it('opens a chat link and keeps the plan dock height through the host env', async () => {
    const daemon = fakeTransport();
    const { env, stored } = fakeEnv();
    const host = hostOn(daemon.transport, env);

    await host.handle({ type: 'openLink', url: 'https://ordewell.ai/docs' });
    await host.handle({ type: 'setPlanDockHeight', height: 240 });

    expect(env.openExternal).toHaveBeenCalledWith('https://ordewell.ai/docs');
    expect([...stored.values()]).toEqual(['240']);
  });

  describe('Run plan again after a Stop', () => {
    it('keeps the mark of a task that had already landed', async () => {
      const isolation = { state: 'integrated' as const, branch: 'ordewell/r/1', worktree: '/w', repos: ['.'] };
      const daemon = fakeTransport({ 'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }) });
      const host = hostOn(daemon.transport, fakeEnv().env);
      watch(host);
      await opened(daemon, host);
      // t1 landed, then the run was stopped.
      daemon.push('s1', { type: 'status_update', tasks: [{ id: 't1', status: 'completed', verdict: null, isolation }], stream: 'd1', seq: 1 });
      await settle();
      expect(host.getSnapshot().state.run.tasks[0].isolation?.state).toBe('integrated');

      await host.handle({ type: 'sendSystemCommand', command: 'executePlan' });
      // The daemon sends only the tasks that moved, and t1 did not.
      daemon.push('s1', { type: 'status_update', tasks: [{ id: 't2', status: 'in_progress', verdict: null }], stream: 'd1', seq: 2 });
      await settle();

      expect(host.getSnapshot().state.run.tasks[0].isolation?.state).toBe('integrated');
    });
  });
});
