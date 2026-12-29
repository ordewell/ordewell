import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claimSubplannerNote, RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import type { RunnerView, TuiState } from '../state';
import { messagesOf } from './chat';

/** The note to who may pay per token that subplanners are on (ADR-0055 D22), as the terminal UI says it. */

const NOTE = 'Subplanners are on. They can use many tokens, and OpenRouter may be billed per token. Each one stops and asks you at 200M tokens. Fine as it is, or turn them off or change the limit: /settings subplanners';
const claude: RunnerView = { id: 'claude-code', name: 'Claude Code', enabled: true };
const router: RunnerView = { id: 'openrouter', name: 'OpenRouter', enabled: true, perToken: true };
const settings = (run: Partial<typeof RUN_SETTINGS_DEFAULTS> = {}, offered = true) => ({ run: { ...RUN_SETTINGS_DEFAULTS, ...run }, delegationOffered: offered });

let stateDir: string;
beforeEach(() => { stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-tui-note-')); });
/** The computer's real record, in a directory of the test's own. */
const computer = async (runners: string[]): Promise<boolean> => claimSubplannerNote(runners, { stateDir });

function terminalUi(over: Partial<TuiState> = {}, claim: (runners: string[]) => Promise<boolean> = computer) {
  let state = initialState({ runSettingsKnown: false, ...over });
  const effects: Effect[] = [];
  const dispatch = (action: Action): void => {
    const next = reduce(state, action);
    state = next.state;
    effects.push(...next.effects.filter((effect) => effect.type === 'subplannerNote'));
  };
  const deps = { api: {} as OrdewellApi, workspace: '/ws', dispatch, claimSubplannerNote: claim } as unknown as EffectDeps;
  const hear = async (...actions: Action[]): Promise<void> => {
    for (const action of actions) dispatch(action);
    while (effects.length > 0) await runEffect(effects.shift()!, deps);
  };
  return {
    hear,
    runners: (runners: RunnerView[]) => hear({ type: 'runnersLoaded', runners, sessionId: state.sessionId }),
    settings: (given = settings()) => hear({ type: 'settingsLoaded', settings: given, ...(state.sessionId ? { sessionId: state.sessionId } : {}) }),
    set: (change: Partial<TuiState>) => { state = { ...state, ...change }; },
    notes: () => messagesOf(state).map((m) => m.text).filter((text) => text.startsWith('Subplanners are on')),
    get state() { return state; },
  };
}

describe('the note on subplanners in the terminal UI', () => {
  it('is a line in the conversation as it opens with an agent on that may be billed per token', async () => {
    const tui = terminalUi();
    await tui.runners([claude, router]);
    expect(tui.notes()).toEqual([]);
    await tui.settings();
    expect(tui.notes()).toEqual([NOTE]);
    expect(tui.state.overlay).toBeNull();
  });

  it('is said once on the computer: not at the next list, in another session, or in another window', async () => {
    const tui = terminalUi();
    await tui.runners([router]);
    await tui.settings();
    await tui.runners([router]);
    tui.set({ sessionId: 's2' });
    await tui.runners([router]);
    expect(tui.notes()).toHaveLength(1);
    const another = terminalUi();
    await another.runners([router]);
    await another.settings();
    expect(another.notes()).toEqual([]);
  });

  it.each([
    ['only subscriptions are on', [claude, { ...router, enabled: false }], settings()],
    ['subplanners are off', [router], settings({ delegationTokens: 0 })],
    ['the daemon offers none', [router], settings({}, false)],
  ])('asks nothing of the computer while %s', async (_name, runners, given) => {
    const claim = vi.fn(computer);
    const tui = terminalUi({}, claim);
    await tui.runners(runners);
    await tui.settings(given);
    expect(claim).not.toHaveBeenCalled();
  });

  it('comes again as a further agent billed per token is switched on, in a run too: that person is at the keyboard', async () => {
    const tui = terminalUi();
    await tui.runners([router, { ...router, id: 'openai', name: 'OpenAI', enabled: false }]);
    await tui.settings();
    tui.set({ status: 'executing' });
    await tui.runners([router, { ...router, id: 'openai', name: 'OpenAI' }]);
    expect(tui.notes()).toHaveLength(2);
    expect(tui.notes()[1]).toContain('OpenRouter and OpenAI may be billed per token');
  });

  it('never comes later in a run: an agent found to be billed by then waits for the next session opened', async () => {
    const tui = terminalUi({ sessionId: 's1' });
    await tui.runners([claude]);
    await tui.settings();
    tui.set({ status: 'executing' });
    await tui.runners([{ ...claude, perToken: true }]);
    expect(tui.notes()).toEqual([]);
    tui.set({ sessionId: 's2', status: 'idle' });
    await tui.runners([{ ...claude, perToken: true }]);
    expect(tui.notes()).toHaveLength(1);
  });

  it('does not come as a session is opened whose run is under way', async () => {
    const tui = terminalUi({ sessionId: 's1', status: 'executing' });
    await tui.runners([router]);
    await tui.settings();
    expect(tui.notes()).toEqual([]);
  });

  it('opens its choice with the command it names, on that very step, whose hint names the agent too', () => {
    const typed = '/settings subplanners';
    const state = initialState({ focus: 'chat', delegationOffered: true, runSettings: { ...RUN_SETTINGS_DEFAULTS }, runners: [router] });
    const { state: open } = reduce({ ...state, editor: { ...state.editor, text: typed, cursor: typed.length } }, { type: 'key', key: { name: 'enter' } });
    if (open.overlay?.kind !== 'stepper') throw new Error('no stepper');
    const { definition, current } = open.overlay.stepper;
    expect(definition.steps[current].id).toBe('subplanners');
    expect(definition.steps[current].hintFor?.(open)).toContain('OpenRouter may be billed per token.');
  });

  it.each(['/settings subplanners off', '/settings nowhere'])('leaves %s refused, as any words /settings does not know', (typed) => {
    const state = initialState({ focus: 'chat', delegationOffered: true, runSettings: { ...RUN_SETTINGS_DEFAULTS }, runners: [router] });
    const { state: after } = reduce({ ...state, editor: { ...state.editor, text: typed, cursor: typed.length } }, { type: 'key', key: { name: 'enter' } });
    expect(after.overlay).toBeNull();
    expect(messagesOf(after).at(-1)).toMatchObject({ role: 'error', text: 'Usage: /settings' });
  });
});
