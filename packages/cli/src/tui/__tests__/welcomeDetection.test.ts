import { describe, it, expect, beforeAll } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, type AiProvider, type PlannerBackendId } from '@ordewell/core';
import { render } from '../render';
import { stripAnsi, style } from '../ansi';
import { initialState, type TuiState } from '../state';
import { reduce, type Action } from '../reducer';

beforeAll(() => {
  style.enabled = false;
});

/** The daemon's answers as the launch refresh dispatches them, applied in order. */
function after(...actions: Action[]): TuiState {
  return actions.reduce((state, action) => reduce(state, action).state, initialState({ rows: 40, cols: 100 }));
}

const rows = (state: TuiState): string[] => render(state).map(stripAnsi);
const row = (state: TuiState, name: string): string => rows(state).find((l) => l.trimStart().startsWith(name)) ?? '';
const NOTICE = 'Ordewell needs a coding agent or an API key to start.';

const settings = (aiProvider: PlannerBackendId): Action => ({
  type: 'settingsLoaded',
  settings: { aiProvider, orchestratorModel: '', plannerThinkingEffort: '', maxParallel: 3, modelAllowlist: undefined, plannerModels: undefined, run: { ...RUN_SETTINGS_DEFAULTS } },
});
const runners = (...ids: Array<[string, string]>): Action => ({ type: 'runnersLoaded', runners: ids.map(([id, name]) => ({ id, name, enabled: true })) });
const models = (providers: AiProvider[] = []): Action => ({ type: 'modelsLoaded', models: [], providers });

/**
 * The first frames of a launch: the agent probe answers through the daemon's
 * settings and runner list, so until both land the welcome has not looked yet
 * and must not say nothing was found.
 */
describe('the welcome while the coding agents are detected', () => {
  // The first frame can wait a while on a cold machine's probe: say what it is doing, once (F4).
  it('says what the probe does while it runs, and drops the line once the agents are in', () => {
    const detail = 'Looking for coding agents on your PATH, then asking each one whether it is signed in.';
    expect(rows(after()).join(' ').replace(/\s+/g, ' ')).toContain(detail);
    expect(rows(after(settings('claude-code'), runners(['claude-code', 'Claude Code']))).join(' ')).not.toContain(detail);
  });

  it('keeps detecting until both the planner and the runner list are in', () => {
    for (const state of [after(), after(settings('claude-code')), after(runners(['claude-code', 'Claude Code']))]) {
      expect(rows(state).join('\n').split('Detecting coding agents…')).toHaveLength(2);
      expect(row(state, 'Planner')).toBe('');
      expect(rows(state).join('\n')).not.toContain(NOTICE);
    }
  });

  it('settles on the detected agent', () => {
    const state = after(settings('claude-code'), runners(['claude-code', 'Claude Code']));

    expect(row(state, 'Planner').trimEnd()).toBe('Planner: Claude Code · agent default');
    expect(rows(state).join('\n')).not.toContain(NOTICE);
    expect(rows(state).join('\n')).not.toContain('Detecting');
  });

  // An agent with no model picked plans with its own default: a working state, not a warning.
  it('paints an agent planner\'s own default model plainly, and only a vendor\'s missing model in yellow', () => {
    style.enabled = true;
    try {
      const agent = render(after(settings('claude-code'), runners(['claude-code', 'Claude Code']))).find((l) => stripAnsi(l).trimStart().startsWith('Planner')) ?? '';
      expect(agent).toContain('agent default');
      expect(agent).not.toContain(style.yellow('agent default'));
      const vendor = render(after(settings('openai'), runners(['claude-code', 'Claude Code']), models(['openai']))).find((l) => stripAnsi(l).trimStart().startsWith('Planner')) ?? '';
      expect(vendor).toContain(style.yellow('no model'));
    } finally {
      style.enabled = false;
    }
  });

  const none = (...more: Action[]) => after(settings('openrouter'), runners(), models(), ...more);
  const words = (state: TuiState): string => rows(state).map((l) => l.trim()).join(' ').replace(/\s+/g, ' ');

  // The desktop's start screen in the terminal: one sentence and the two ways in.
  it('says what is missing and the two ways to it, and names no agent and no provider', () => {
    const text = words(none());
    expect(text).toContain(`${NOTICE} /planner Choose a coding agent /key-set Add an API key`);
    expect(text).not.toMatch(/OpenRouter|Claude|Codex|curl|What would you like/);
  });

  it('offers the demo as this copy is run', () => {
    expect(words(none())).toContain('Just looking? Run `ordewell demo` in another terminal.');
    expect(words({ ...none(), demoCommand: '/home/me/.local/bin/ordewell demo' })).toContain('Run `/home/me/.local/bin/ordewell demo`');
  });

  const send = (state: TuiState, name: string): TuiState => reduce(state, { type: 'key', key: { name } }).state;
  const typed = (state: TuiState, text: string): TuiState => send({ ...state, editor: { ...state.editor, text, cursor: text.length } }, 'enter');

  it('lists every agent with the account it needs on /planner, and says how to install the one chosen', () => {
    const open = typed(none(), '/planner');
    const list = words(open);
    expect(list).toContain('Choose a coding agent');
    for (const row of ['Claude Code Paid Claude plan or API key', 'OpenCode Free models, no account needed', 'Kimi Code API key']) expect(list).toContain(row);

    const chosen = words(send(send(send(open, 'down'), 'down'), 'enter'));
    expect(chosen).toContain('OpenCode: Free models, no account needed.');
    expect(chosen).toContain(process.platform === 'win32' ? 'npm install -g @opencode/cli' : 'curl -fsSL https://opencode.ai/v2/install | bash');
    expect(chosen).toContain('sign in if it asks. Then /refresh here.');
  });

  it('gives the install steps of the machine --ssh reached, and names it', () => {
    const there: TuiState = { ...none(), remoteHost: 'build-box', reachedAs: { ...none().reachedAs, platform: 'win32' } };
    const loaded = reduce(there, { type: 'runnersLoaded', runners: [], platform: 'linux' }).state;
    const chosen = words(send(typed(loaded, '/planner'), 'enter'));
    expect(chosen).toContain('Install it on build-box, where the tasks run.');
    expect(chosen).toContain('curl -fsSL https://claude.ai/install.sh | bash');
    expect(words(send(typed(none(), '/planner'), 'enter'))).not.toContain('Install it on');
  });

  it('never cuts an install command, however narrow the pane', () => {
    const open = typed(none({ type: 'resize', rows: 40, cols: 50 }), '/planner');
    const text = rows(send(open, 'enter')).map((l) => l.trim()).join('').replace(/\s+/g, '');
    expect(text).toContain((process.platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash').replace(/\s+/g, ''));
  });

  it('keeps naming a planner that cannot plan while something else can', () => {
    const state = after(settings('openrouter'), runners(['claude-code', 'Claude Code']), models());
    expect(rows(state).join('\n')).toContain('OpenRouter cannot plan here. Pick one with /planner.');
  });

  it('waits for the configured providers before saying a key is missing', () => {
    expect(rows(after(settings('openrouter'), runners())).join('\n')).not.toContain(NOTICE);
    expect(rows(after(settings('openrouter'), runners(), models(['openrouter']))).join('\n')).not.toContain(NOTICE);
  });
});
