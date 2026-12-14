import { describe, expect, it, vi, type Mock } from 'vitest';
import { DaemonRefusal, type SettingsResponse } from '@ordewell/core';
import type { SessionSocket } from '../../apiClient';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import type { TuiState } from '../state';

/**
 * The planner choice belongs to a session (ADR-0085): a pick made in the TUI
 * names the session on screen, and one made before there is a session goes with
 * the message that opens it, and with no other.
 */

/** The planner part of a settings answer, which is all these tests read. */
const planner = (aiProvider: string, orchestratorModel: string, plannerThinkingEffort = ''): SettingsResponse =>
  ({ aiProvider, orchestratorModel, plannerThinkingEffort }) as SettingsResponse;

/** The reducer and the effect runner wired as `app.ts` wires them: every effect a step returns is run. */
function tui(api: Partial<Record<keyof OrdewellApi, Mock>> = {}, initial: Partial<TuiState> = {}) {
  let state: TuiState = initialState({ workspace: '/ws', ...initial });
  const running = new Set<Promise<void>>();
  const env: Record<string, string> = {};
  const methods = {
    startConversation: vi.fn(async () => ({ tasks: [], conversationHistory: [] })),
    getSettings: vi.fn(async () => ({})),
    updateSettings: vi.fn(async () => ({})),
    getRunners: vi.fn(async () => ({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }, { id: 'codex', name: 'Codex', enabled: true }] })),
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
    setEnvVar: (key, value) => { env[key] = value; },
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
  return {
    api: methods,
    env,
    apply,
    get state() { return state; },
    type(text: string): void {
      state = { ...state, editor: { ...state.editor, text, cursor: text.length } };
      apply({ type: 'key', key: { name: 'enter' } });
    },
    async settle(): Promise<void> {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
  };
}

describe('a planner picked with a session open', () => {
  it('goes to the daemon for that session, and is still saved as the default for new ones', async () => {
    const h = tui(
      { updateSettings: vi.fn(async () => planner('claude-code', 'opus', 'high')) },
      { sessionId: 's1' },
    );

    h.type('/planner claude-code');
    await h.settle();

    expect(h.api.updateSettings).toHaveBeenCalledWith({ env: { AI_PROVIDER: 'claude-code' }, sessionId: 's1' });
    expect(h.env).toEqual({ AI_PROVIDER: 'claude-code', ORCHESTRATOR_MODEL: 'opus', ORDEWELL_PLANNER_EFFORT: 'high' });
  });
});

describe('a planner pick\'s confirmation', () => {
  /** What the conversation pane says, as text. */
  const said = (h: ReturnType<typeof tui>): string => JSON.stringify(h.state.conversation.blocks);

  it.each([
    ['in a session', { sessionId: 'X' }],
    ['before there is a session', {}],
  ])('made %s is not said in a session loaded before the daemon answered', async (_where, initial) => {
    let answer!: (value: SettingsResponse) => void;
    const h = tui(
      {
        updateSettings: vi.fn(() => new Promise<SettingsResponse>((resolve) => { answer = resolve; })),
        getSettings: vi.fn(async () => planner('claude-code', 'opus')),
      },
      initial,
    );

    h.type('/planner codex');
    await vi.waitFor(() => expect(h.api.updateSettings).toHaveBeenCalled());
    h.apply({ type: 'rejoin', sessionId: 'Y' });
    await vi.waitFor(() => expect(h.api.getSettings).toHaveBeenCalledWith('Y'));
    await vi.waitFor(() => expect(h.state.plannerProvider).toBe('claude-code'));
    answer(planner('codex', 'gpt'));
    await h.settle();

    expect(h.state.sessionId).toBe('Y');
    expect(said(h)).not.toMatch(/Codex/);
  });

  it('is said in the session it was made in', async () => {
    const h = tui({ updateSettings: vi.fn(async () => planner('codex', 'gpt')) }, { sessionId: 'X' });

    await send(h, '/planner codex');

    expect(said(h)).toMatch(/Codex/);
  });
});

describe('the planner of a session opened', () => {
  it('is its own, though a read made with no session after it answers first', () => {
    let state: TuiState = { ...initialState({ workspace: '/ws' }), sessionId: 'X' };
    // The opened session's read is #1; a read made with no session, #2, answers first.
    state = reduce(state, { type: 'settingsLoaded', settings: planner('claude-code', 'opus'), read: 2 }).state;
    state = reduce(state, { type: 'settingsLoaded', settings: planner('codex', 'gpt'), read: 1, sessionId: 'X' }).state;

    expect(state).toMatchObject({ plannerProvider: 'codex', orchestratorModel: 'gpt' });
  });

  it('is not the last session\'s when its own cannot be read, and says so', async () => {
    const h = tui(
      { getSettings: vi.fn(async () => { throw new Error('daemon busy'); }) },
      { sessionId: 'A', plannerProvider: 'codex', orchestratorModel: 'gpt', plannerKnown: true },
    );

    h.apply({ type: 'rejoin', sessionId: 'B' });
    await h.settle();

    expect(h.state.sessionId).toBe('B');
    expect(h.state).not.toMatchObject({ plannerProvider: 'codex', orchestratorModel: 'gpt' });
    expect(JSON.stringify(h.state.conversation.blocks)).toMatch(/planner/i);
  });
});

/** Types `text` at the welcome and waits for the turn it opens. */
async function send(h: ReturnType<typeof tui>, text: string): Promise<void> {
  h.type(text);
  await h.settle();
}

/** `/new` over a session with something in it asks first. */
async function newSession(h: ReturnType<typeof tui>): Promise<void> {
  await send(h, '/new');
  h.apply({ type: 'key', key: { name: 'enter' } });
  await h.settle();
}

const openings = (h: ReturnType<typeof tui>): unknown[] => h.api.startConversation.mock.calls.map((call) => (call as unknown[])[5]);

describe('the planner shown', () => {
  it('is not repainted by the runner list, which names the default\'s model', async () => {
    const h = tui(
      { getRunners: vi.fn(async () => ({ runners: [], orchestratorModel: 'default-model' })) },
      { sessionId: 's1', plannerProvider: 'claude-code', orchestratorModel: 'opus' },
    );

    h.apply({ type: 'accountsChanged' });
    await h.settle();

    expect(h.state.orchestratorModel).toBe('opus');
  });

  it('is read again for a session loaded from /sessions, and a late answer for another leaves it', async () => {
    const h = tui(
      { getSettings: vi.fn(async (sessionId?: string) => (sessionId === 'B' ? planner('codex', 'gpt') : planner('claude-code', 'opus'))) },
      { sessionId: 'A', plannerProvider: 'claude-code', orchestratorModel: 'opus', plannerKnown: true },
    );

    h.apply({ type: 'rejoin', sessionId: 'B' });
    await h.settle();
    expect(h.state).toMatchObject({ sessionId: 'B', plannerProvider: 'codex', orchestratorModel: 'gpt' });

    h.apply({ type: 'settingsLoaded', settings: planner('claude-code', 'opus'), read: 99, sessionId: 'A' });

    expect(h.state).toMatchObject({ plannerProvider: 'codex', orchestratorModel: 'gpt' });
  });

  it.each<[string, Effect]>([
    ['a key', { type: 'setApiKey', provider: 'openrouter', key: 'sk-or-1' }],
    ['a search backend', { type: 'setSearchBackend', backend: 'brave', key: 'BSA-1' }],
    ['an allowlist', { type: 'setAllowlist', runner: 'opencode', modelIds: ['a/b'] }],
  ])('stays the session\'s after %s is saved', async (_what, effect) => {
    const h = tui(
      { updateSettings: vi.fn(async (body: { sessionId?: string }) => (body.sessionId === 's1' ? planner('codex', 'gpt') : planner('claude-code', 'opus'))) },
      { sessionId: 's1', plannerProvider: 'codex', orchestratorModel: 'gpt' },
    );

    await runSettingsCommand(h, effect);

    expect(h.api.updateSettings.mock.calls[0][0]).toMatchObject({ sessionId: 's1' });
    expect(h.state).toMatchObject({ plannerProvider: 'codex', orchestratorModel: 'gpt' });
  });
});

/** The command that emits each settings write, so the reducer is the one naming the session. */
async function runSettingsCommand(h: ReturnType<typeof tui>, effect: Effect): Promise<void> {
  if (effect.type === 'setApiKey') h.type(`/key-set ${effect.provider} ${effect.key}`);
  else if (effect.type === 'setSearchBackend') h.type(`/key-set brave ${effect.key}`);
  else if (effect.type === 'setAllowlist') h.type(`/allowlist set ${effect.runner} ${effect.modelIds.join(',')}`);
  await h.settle();
}

describe('a planner picked before there is a session', () => {
  const daemon = () => ({ updateSettings: vi.fn(async () => planner('codex', 'gpt', 'high')) });

  it('changes the default alone and goes with the message that opens the session', async () => {
    const h = tui(daemon());

    await send(h, '/planner codex');
    expect(h.api.updateSettings).toHaveBeenCalledWith({ env: { AI_PROVIDER: 'codex' } });
    await send(h, 'Add rate limiting');

    expect(openings(h)).toEqual([{ provider: 'codex', model: 'gpt', effort: 'high' }]);
  });

  it('goes with no other session\'s opening', async () => {
    const h = tui(daemon());

    await send(h, '/planner codex');
    await send(h, 'Add rate limiting');
    await newSession(h);
    await send(h, 'Fix the flaky test');

    expect(openings(h)).toEqual([{ provider: 'codex', model: 'gpt', effort: 'high' }, undefined]);
  });

  it('is not sent after a saved session was loaded in between', async () => {
    const h = tui(daemon());

    await send(h, '/planner codex');
    h.apply({ type: 'rejoin', sessionId: 'B' });
    await h.settle();
    await newSession(h);
    await send(h, 'Fix the flaky test');

    expect(openings(h)).toEqual([undefined]);
  });

  it('stays through /new on the welcome, and through an opening that was refused', async () => {
    const h = tui({
      ...daemon(),
      startConversation: vi.fn()
        .mockRejectedValueOnce(new DaemonRefusal('No runner enabled', 409, { code: 'planner_not_ready' }))
        .mockResolvedValue({ tasks: [], conversationHistory: [] }),
    });

    await send(h, '/planner codex');
    await send(h, '/new');
    await send(h, 'Add rate limiting');
    await send(h, 'Add rate limiting');

    const picked = { provider: 'codex', model: 'gpt', effort: 'high' };
    expect(openings(h)).toEqual([picked, picked]);
  });

  it('goes with the retry of an opening whose daemon had stopped', async () => {
    const h = tui({
      ...daemon(),
      startConversation: vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
        .mockResolvedValue({ tasks: [], conversationHistory: [] }),
    });

    await send(h, '/planner codex');
    await send(h, 'Add rate limiting');

    const picked = { provider: 'codex', model: 'gpt', effort: 'high' };
    expect(openings(h)).toEqual([picked, picked]);
  });

  it('goes with an opening sent before the daemon has answered the pick', async () => {
    let answer!: (value: SettingsResponse) => void;
    const h = tui({ updateSettings: vi.fn(() => new Promise<SettingsResponse>((resolve) => { answer = resolve; })) });

    h.type('/planner codex');
    await vi.waitFor(() => expect(h.api.updateSettings).toHaveBeenCalled());
    h.type('Add rate limiting');
    answer(planner('codex', 'gpt'));
    await h.settle();

    // The model is the daemon's to recall: it has not said yet which it is.
    expect(openings(h)).toEqual([{ provider: 'codex' }]);
  });

  it('is shown over a default another client moved since', async () => {
    const h = tui({ ...daemon(), getSettings: vi.fn(async () => planner('claude-code', 'opus')) });

    await send(h, '/planner codex');
    h.apply({ type: 'sharedSettingsChanged' });
    await h.settle();

    expect(h.state).toMatchObject({ plannerProvider: 'codex', orchestratorModel: 'gpt', plannerEffort: 'high' });
  });

  it('is not held when the daemon refuses it, and the one before it is again', async () => {
    const h = tui({
      updateSettings: vi.fn()
        .mockResolvedValueOnce(planner('codex', 'gpt'))
        .mockRejectedValue(new DaemonRefusal('Claude Code is not signed in.', 409, { code: 'runner_not_ready' })),
    });

    await send(h, '/planner codex');
    await send(h, '/planner claude-code');
    await send(h, 'Add rate limiting');

    expect(openings(h)).toEqual([{ provider: 'codex', model: 'gpt', effort: '' }]);
  });

  it('is not held for an agent that is not installed', async () => {
    const h = tui({ getRunners: vi.fn(async () => ({ runners: [] })) });

    await send(h, '/planner codex');
    await send(h, 'Add rate limiting');

    expect(openings(h)).toEqual([undefined]);
  });

  it('carries the model and effort chosen in the picker, one Enter per step', async () => {
    const h = tui(
      { getModels: vi.fn(async () => ({ models: [{ modelId: 'opus', modelLabel: 'Opus' }], modelsByRunner: { 'claude-code': [{ modelId: 'opus' }] } })) },
      { plannerProvider: 'claude-code', plannerKnown: true, runnersKnown: true, runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }, { id: 'codex', name: 'Codex', enabled: true }] },
    );

    await send(h, '/planner');
    h.apply({ type: 'key', key: { name: 'enter' } });
    h.apply({ type: 'key', key: { name: 'enter' } });
    await h.settle();
    await send(h, 'Add rate limiting');

    expect(openings(h)).toEqual([{ provider: 'claude-code', model: 'opus', effort: '' }]);
  });
});
