import { describe, expect, it, vi, type Mock } from 'vitest';
import type { RunnersResponse } from '../../apiClient';
import { DaemonRefusal } from '@ordewell/core';
import type { SessionSocket } from '../../apiClient';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import type { TuiState } from '../state';

/**
 * The enabled-runner list belongs to a session (ADR-0086): what the TUI shows
 * and toggles is the list of the session on screen, and a toggle made before
 * there is one goes with the message that opens it, and with no other.
 */

const NAMES: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
const ALL = Object.keys(NAMES);

/** The daemon's side of the contract: a default, and a list per session it holds. */
function fakeDaemon({ defaults = ALL, sessions = {} }: { defaults?: string[]; sessions?: Record<string, string[]> } = {}) {
  const held = new Map(Object.entries(sessions));
  let fallback = [...defaults];
  const answer = (sessionId?: string): RunnersResponse => {
    const list = (sessionId ? held.get(sessionId) : undefined) ?? fallback;
    return { runners: ALL.map((id) => ({ id, name: NAMES[id], enabled: list.includes(id) })), orchestratorModel: '' } as unknown as RunnersResponse;
  };
  const getRunners = vi.fn(async (_workspace?: string, options?: { sessionId?: string; cached?: boolean }) => answer(options?.sessionId));
  const setRunnerEnabled = vi.fn(async (runner: string, enabled: boolean, sessionId?: string) => {
    const list = (sessionId ? held.get(sessionId) : undefined) ?? fallback;
    fallback = ALL.filter((id) => (id === runner ? enabled : list.includes(id)));
    if (sessionId && held.has(sessionId)) held.set(sessionId, fallback);
    return { ok: true as const };
  });
  const startConversation = vi.fn(async (sessionId: string, ...rest: unknown[]) => {
    held.set(sessionId, (rest[5] as string[] | undefined) ?? [...fallback]);
    return { tasks: [], conversationHistory: [] };
  });
  return {
    answer,
    held,
    get fallback() { return fallback; },
    /** Another client's write: the default moves without this TUI asking. */
    moveDefault(list: string[]) { fallback = list; },
    api: { getRunners, setRunnerEnabled, startConversation },
  };
}

/** The reducer and the effect runner wired as `app.ts` wires them: every effect a step returns is run. */
function tui(api: Partial<Record<keyof OrdewellApi, Mock>>, initial: Partial<TuiState> = {}) {
  let state: TuiState = initialState({ workspace: '/ws', ...initial });
  const running = new Set<Promise<void>>();
  const methods = {
    getSettings: vi.fn(async () => ({})),
    updateSettings: vi.fn(async () => ({})),
    getModels: vi.fn(async () => ({ models: [] })),
    getIsolationPreview: vi.fn(async () => ({ preview: { status: 'no-repo', repos: [], shared: [] } })),
    adoptSession: vi.fn(async () => ({ plan: { tasks: [] }, goal: 'Loaded' })),
    recordSessionOpen: vi.fn(async () => ({})),
    closeSession: vi.fn(async () => ({})),
    followSession: vi.fn(() => ({ ready: Promise.resolve(true), ended: new Promise(() => {}), close: () => {} }) as SessionSocket),
    ...api,
  };
  let minted = 0;
  const deps: EffectDeps = {
    api: methods as unknown as OrdewellApi,
    workspace: '/ws',
    port: 3742,
    dispatch: (action: Action) => apply(action),
    newSessionId: () => `session-${++minted}`,
    setEnvVar: () => {},
    saveAutonomy: () => ({ overridden: false }),
    setMouseCapture: () => {},
    hasBin: () => true,
    pipeToClipboard: () => {},
    writeTerminal: () => {},
    reviveDaemon: vi.fn().mockResolvedValue(true),
    login: async () => ({ kind: 'exited' as const, code: 0 }),
    exit: () => {},
  };
  function fire(effect: Effect): void {
    const run = runEffect(effect, deps).finally(() => running.delete(run));
    running.add(run);
  }
  function apply(action: Action): void {
    const step = reduce(state, action);
    state = step.state;
    for (const effect of step.effects) fire(effect);
  }
  const settle = async (): Promise<void> => {
    while (running.size > 0) await Promise.allSettled([...running]);
  };
  return {
    api: methods,
    apply,
    get state() { return state; },
    type(text: string): void {
      state = { ...state, editor: { ...state.editor, text, cursor: text.length } };
      apply({ type: 'key', key: { name: 'enter' } });
    },
    async send(text: string): Promise<void> {
      this.type(text);
      await settle();
    },
    async open(sessionId: string): Promise<void> {
      apply({ type: 'rejoin', sessionId });
      await settle();
    },
    /** `/new`, confirming it where the session on screen holds something. */
    async startOver(): Promise<void> {
      this.type('/new');
      if (state.overlay?.kind === 'confirm') apply({ type: 'key', key: { name: 'enter' } });
      await settle();
    },
    settle,
  };
}

const enabled = (h: ReturnType<typeof tui>): string[] => h.state.runners.filter((r) => r.enabled).map((r) => r.id);

/** A TUI on the welcome with the default list read, as it is after launch. */
async function launched(daemon: ReturnType<typeof fakeDaemon>): Promise<ReturnType<typeof tui>> {
  const h = tui(daemon.api);
  h.apply({ type: 'runnersLoaded', runners: daemon.answer().runners, sessionId: null });
  return h;
}

describe('the runner list of the session on screen', () => {
  it('is that session\'s when another session is opened', async () => {
    const daemon = fakeDaemon({ sessions: { A: ['claude-code'], B: ['codex', 'opencode'] } });
    const h = await launched(daemon);

    await h.open('A');
    expect(enabled(h)).toEqual(['claude-code']);
    await h.open('B');

    expect(enabled(h)).toEqual(['codex', 'opencode']);
  });

  it('is what a toggle changes, leaving every other session\'s alone', async () => {
    const daemon = fakeDaemon({ sessions: { A: ['claude-code', 'codex'], B: ['claude-code', 'codex'] } });
    const h = await launched(daemon);
    await h.open('A');

    await h.send('/runners codex off');

    expect(daemon.api.setRunnerEnabled).toHaveBeenCalledWith('codex', false, 'A');
    expect(enabled(h)).toEqual(['claude-code']);
    expect(daemon.held.get('B')).toEqual(['claude-code', 'codex']);
  });

  it('is what the picker ticks and changes', async () => {
    const daemon = fakeDaemon({ sessions: { A: ['codex'] } });
    const h = await launched(daemon);
    await h.open('A');

    await h.send('/runners');
    expect(h.state.overlay).toMatchObject({ kind: 'picker', picker: { chosen: ['codex'] } });
    h.apply({ type: 'key', key: { name: 'char', char: ' ' } });
    h.apply({ type: 'key', key: { name: 'enter' } });
    await h.settle();

    expect(daemon.api.setRunnerEnabled.mock.calls.map((call) => call[2])).toEqual(['A']);
    expect(daemon.held.get('A')).toEqual(enabled(h));
  });

  it('drops an answer about a session that has since been left', async () => {
    const daemon = fakeDaemon({ sessions: { A: ['claude-code'], B: ['codex'] } });
    const h = await launched(daemon);
    await h.open('A');
    let late!: (value: RunnersResponse) => void;
    daemon.api.getRunners.mockImplementationOnce(() => new Promise<RunnersResponse>((resolve) => { late = resolve; }));
    h.apply({ type: 'sharedSettingsChanged' });
    h.apply({ type: 'rejoin', sessionId: 'B' });
    await vi.waitFor(() => expect(enabled(h)).toEqual(['codex']));

    late(daemon.answer('A'));
    await h.settle();

    expect(enabled(h)).toEqual(['codex']);
  });

  it('is read with its own id when the daemon says something changed', async () => {
    const daemon = fakeDaemon({ sessions: { A: ['claude-code'] } });
    const h = await launched(daemon);
    await h.open('A');
    daemon.moveDefault(['opencode']);
    daemon.api.getRunners.mockClear();

    h.apply({ type: 'sharedSettingsChanged' });
    await h.settle();

    expect(daemon.api.getRunners.mock.calls.map((call) => call[1]?.sessionId)).toEqual(['A']);
    expect(enabled(h)).toEqual(['claude-code']);
  });

  it('is the default again on the welcome a session is left for', async () => {
    const daemon = fakeDaemon({ sessions: { A: ['claude-code'] } });
    const h = await launched(daemon);
    await h.open('A');
    daemon.moveDefault(['codex']);
    h.apply({ type: 'sessionDeleted', sessionId: 'A' });
    await h.settle();

    expect(h.state.sessionId).toBeNull();
    expect(enabled(h)).toEqual(['codex']);
  });
});

describe('a runner toggled before the first message', () => {
  it('goes to the new session with the request that creates it', async () => {
    const daemon = fakeDaemon();
    const h = await launched(daemon);
    await h.send('/runners codex off');
    expect(daemon.api.setRunnerEnabled).toHaveBeenCalledWith('codex', false);
    // Another client moves the default before the goal is sent.
    daemon.moveDefault(['codex']);

    await h.send('Build it');

    expect(daemon.held.get('session-1')).toEqual(['claude-code', 'opencode']);
    expect(enabled(h)).toEqual(['claude-code', 'opencode']);
  });

  it('stands over a default read made meanwhile', async () => {
    const daemon = fakeDaemon();
    const h = await launched(daemon);
    await h.send('/runners codex off');
    daemon.moveDefault(ALL);

    h.apply({ type: 'sharedSettingsChanged' });
    await h.settle();

    expect(enabled(h)).toEqual(['claude-code', 'opencode']);
  });

  it('is kept through /new with no session yet, and reaches no session opened later', async () => {
    const daemon = fakeDaemon();
    const h = await launched(daemon);
    await h.send('/runners codex off');
    await h.startOver();
    await h.send('First');
    await h.startOver();
    daemon.moveDefault(ALL);
    h.apply({ type: 'sharedSettingsChanged' });
    await h.settle();

    await h.send('Second');

    expect(daemon.held.get('session-1')).toEqual(['claude-code', 'opencode']);
    expect(daemon.held.get('session-2')).toEqual(ALL);
    expect(daemon.api.startConversation.mock.calls[1]).toHaveLength(4);
  });

  it('is dropped when another session is opened instead', async () => {
    const daemon = fakeDaemon({ sessions: { A: ['opencode'] } });
    const h = await launched(daemon);
    await h.send('/runners codex off');
    await h.open('A');
    await h.startOver();

    await h.send('Build it');

    expect(daemon.api.startConversation.mock.calls[0]).toHaveLength(4);
    expect(daemon.held.get('A')).toEqual(['opencode']);
  });

  it('goes again with the next message when the daemon refused the first', async () => {
    const daemon = fakeDaemon();
    const h = await launched(daemon);
    await h.send('/runners codex off');
    daemon.api.startConversation.mockRejectedValueOnce(new DaemonRefusal('The planner is not ready', 409, { code: 'planner_not_ready' }));
    await h.send('Build it');
    daemon.moveDefault(ALL);

    await h.send('Build it');

    expect(daemon.held.get('session-2')).toEqual(['claude-code', 'opencode']);
  });

  it('is let go when the daemon refuses it', async () => {
    const daemon = fakeDaemon();
    const h = await launched(daemon);
    daemon.api.setRunnerEnabled.mockRejectedValueOnce(new DaemonRefusal('Codex cannot be switched on', 400));
    await h.send('/runners codex off');

    await h.send('Build it');

    expect(daemon.api.startConversation.mock.calls[0]).toHaveLength(4);
    expect(daemon.held.get('session-1')).toEqual(ALL);
  });
});
