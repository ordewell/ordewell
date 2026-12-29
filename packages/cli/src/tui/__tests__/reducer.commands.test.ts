import { describe, it, expect, afterEach } from 'vitest';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import { registerSkillCommands } from '../slash';
import type { RunnerView, TaskView, TuiState } from '../state';
import { chatOf, lastMessage, messagesOf } from './chat';

function run(text: string, overrides: Partial<TuiState> = {}) {
  const base = initialState(overrides);
  const state = { ...base, editor: { ...base.editor, text, cursor: text.length } };
  return reduce(state, { type: 'key', key: { name: 'enter' } });
}

const task = (over: Partial<TaskView>): TaskView => ({
  id: 'task-1', order: 1, title: 'Do the thing', type: 'ai', status: 'pending', dependencies: [], attempted: true, ...over,
});

const planned: Partial<TuiState> = {
  sessionId: 'session-1',
  tasks: [task({ id: 'task-a', order: 1 }), task({ id: 'task-b', order: 2, title: 'Second' })],
};

it.each([['/retry 2.1', 'child', 'taskAction'], ['/open #2', 'parent', 'openTaskLog'], ['/skip #2', 'parent', 'taskAction'], ['/retry chi', 'child', 'taskAction']])('resolves %s through the shared task reference grammar', (command, taskId, type) => {
  const tasks = [task({ id: 'parent', order: 2, subtasks: [task({ id: 'child', order: 1 })] })];

  expect(run(command, { sessionId: 'session-1', tasks }).effects).toEqual([
    expect.objectContaining({ type, taskId }),
  ]);
});

describe('retired mode toggles', () => {
  it.each(['/tdd on', '/verify on', '/transport terminal', '/terminal task-a'])('%s is no longer a command and goes to the planner as typed', (line) => {
    expect(run(line).effects).toEqual([{ type: 'startConversation', goal: line }]);
  });
});

describe('retired run-setting and planner-step commands', () => {
  // /settings and /planner are the one place each value is set; the headless
  // CLI keeps the one-value commands for scripts.
  it.each([
    '/auto full', '/supervisor act', '/automerge on', '/autorun on', '/parallel 8',
    '/planner-effort high',
  ])('%s is no longer a command and goes to the planner as typed', (line) => {
    expect(run(line).effects).toEqual([{ type: 'startConversation', goal: line }]);
  });
});

describe('models and providers', () => {
  it('/planner with no argument opens the planner stepper', () => {
    const { state } = run('/planner');
    expect(state.overlay).toMatchObject({ kind: 'stepper' });
  });

  it('/model opens the planner stepper, as /planner does', () => {
    expect(run('/model').state.overlay).toMatchObject({ kind: 'stepper' });
  });

  it('/model <provider> sets the planner with the same arguments as /planner', () => {
    expect(run('/model opencode').effects).toEqual(run('/planner opencode').effects);
    expect(run('/model opencode', { plannerEnvOverride: 'claude-code' }).effects).toEqual(
      run('/planner opencode', { plannerEnvOverride: 'claude-code' }).effects,
    );
  });

  it('/planner names a runner that runs tasks but cannot plan, rather than calling it unknown', () => {
    const runners: RunnerView[] = [{ id: 'acme', name: 'Acme Agent', enabled: true }];
    const { state, effects } = run('/planner acme', { runners });
    expect(effects).toEqual([]);
    expect(lastMessage(state)).toMatchObject({ role: 'error' });
    expect(JSON.stringify(lastMessage(state))).toContain('Acme Agent runs tasks but cannot plan in Ordewell yet.');
    expect(JSON.stringify(lastMessage(state))).not.toContain('Unknown planner');
  });

  it('/planner says when a shell AI_PROVIDER overrides the planner just chosen', () => {
    const { effects } = run('/planner opencode', { plannerEnvOverride: 'claude-code' });
    expect(effects).toEqual([{
      type: 'setPlanner',
      provider: 'opencode',
      overrideNotice: 'Saved OpenCode as your planner, but AI_PROVIDER=claude-code in this environment takes precedence: unset it to plan with OpenCode.',
    }]);
  });

  it('/planner keeps the plain confirmation when AI_PROVIDER names the planner just chosen', () => {
    expect(run('/planner opencode', { plannerEnvOverride: 'opencode' }).effects).toEqual([{ type: 'setPlanner', provider: 'opencode' }]);
  });

  it('/key-set stores a provider key', () => {
    expect(run('/key-set openrouter sk-or-123').effects).toEqual([
      { type: 'setApiKey', provider: 'openrouter', key: 'sk-or-123' },
    ]);
  });

  it('/key-set brave stores the Brave Search key and sends web searches there (ADR-0027)', () => {
    expect(run('/key-set brave BSA-123').effects).toEqual([{ type: 'setSearchBackend', backend: 'brave', key: 'BSA-123' }]);
  });

  it('/key-set brave with no key asks for it in a masked prompt', () => {
    const asked = run('/key-set brave').state;
    expect(asked.overlay).toMatchObject({ kind: 'prompt', title: 'Brave Search API key', action: { kind: 'search-key', backend: 'brave' } });

    const typed = [...'BSA-9'].reduce((s, char) => reduce(s, { type: 'key', key: { name: 'char', char } }).state, asked);
    expect(reduce(typed, { type: 'key', key: { name: 'enter' } }).effects).toEqual([{ type: 'setSearchBackend', backend: 'brave', key: 'BSA-9' }]);
  });

  it('/key-set searxng takes the instance URL and an optional key, and refuses anything but an http(s) URL', () => {
    expect(run('/key-set searxng http://localhost:8888').effects).toEqual([{ type: 'setSearchBackend', backend: 'searxng', url: 'http://localhost:8888', key: '' }]);
    expect(run('/key-set searxng https://search.example.org tok').effects).toEqual([{ type: 'setSearchBackend', backend: 'searxng', url: 'https://search.example.org', key: 'tok' }]);
    for (const line of ['/key-set searxng', '/key-set searxng localhost:8888']) {
      const { state, effects } = run(line);
      expect(effects).toEqual([]);
      expect(JSON.stringify(lastMessage(state))).toContain('Usage: /key-set searxng <url> [<key>]');
    }
  });

  it('/key-set with a provider and no key asks for that provider\'s key', () => {
    const { state, effects } = run('/key-set anthropic');
    expect(effects).toEqual([]);
    expect(state.overlay).toMatchObject({ kind: 'prompt', title: 'Anthropic API key', action: { kind: 'api-key', provider: 'anthropic', envVar: 'ANTHROPIC_API_KEY' } });
  });

  // Bug: Custom's key was asked for alone, and a key lists no Custom planner or runner: its endpoint does.
  it('/key-set for Custom asks for its endpoint first, then a key it may go without', () => {
    const asked = run('/key-set openai_compatible').state;
    expect(asked.overlay).toMatchObject({ kind: 'prompt', title: 'Custom endpoint URL', action: { kind: 'api-base-url', provider: 'openai_compatible', envVar: 'OPENAI_COMPATIBLE_BASE_URL' } });

    const typed = (state: TuiState, text: string): TuiState => [...text].reduce((s, char) => reduce(s, { type: 'key', key: { name: 'char', char } }).state, state);
    const enter = (state: TuiState) => reduce(state, { type: 'key', key: { name: 'enter' } });

    // A mistyped URL keeps the prompt open and says why.
    const refused = enter(typed(asked, 'localhost:8000'));
    expect(refused.effects).toEqual([]);
    expect(refused.state.overlay).toMatchObject({ kind: 'prompt', action: { kind: 'api-base-url' }, hint: 'Enter the endpoint URL, starting with http:// or https://.' });

    const keyAsked = enter(typed(asked, 'http://localhost:8000/v1')).state;
    expect(keyAsked.overlay).toMatchObject({ kind: 'prompt', title: 'Custom API key (optional)', action: { kind: 'api-key', provider: 'openai_compatible', baseUrl: 'http://localhost:8000/v1' } });
    expect(enter(typed(keyAsked, 'sk-local')).effects).toEqual([{ type: 'setApiKey', provider: 'openai_compatible', key: 'sk-local', baseUrl: 'http://localhost:8000/v1' }]);
    // No key is an answer here, not a cancel.
    expect(enter(keyAsked).effects).toEqual([{ type: 'setApiKey', provider: 'openai_compatible', key: '', baseUrl: 'http://localhost:8000/v1' }]);
  });

  // Bug: the endpoint prompt always started empty, so changing Custom's key meant typing its endpoint out again.
  it('/key-set for Custom offers the endpoint it has, and holds the one saved for the next time', () => {
    const enter = (state: TuiState) => reduce(state, { type: 'key', key: { name: 'enter' } });
    const asked = run('/key-set openai_compatible', { customEndpoint: 'http://localhost:11434/v1' }).state;
    expect(asked.overlay).toMatchObject({ kind: 'prompt', action: { kind: 'api-base-url' }, value: 'http://localhost:11434/v1' });

    // Chosen from the provider list too.
    let picked = run('/key-set', { customEndpoint: 'http://localhost:11434/v1' }).state;
    const items = picked.overlay?.kind === 'picker' ? picked.overlay.picker.items : [];
    for (let row = 0; row < items.findIndex((item) => item.id === 'openai_compatible'); row++) picked = reduce(picked, { type: 'key', key: { name: 'down' } }).state;
    expect(enter(picked).state.overlay).toMatchObject({ kind: 'prompt', action: { kind: 'api-base-url' }, value: 'http://localhost:11434/v1' });

    const keyAsked = enter(asked).state;
    const saved = enter(keyAsked);
    expect(saved.effects).toEqual([{ type: 'setApiKey', provider: 'openai_compatible', key: '', baseUrl: 'http://localhost:11434/v1' }]);
    expect(run('/key-set openai_compatible http://localhost:8000/v1').state.customEndpoint).toBe('http://localhost:8000/v1');
    expect(saved.state.customEndpoint).toBe('http://localhost:11434/v1');
  });

  it('/key-set for Custom takes its endpoint inline before the key, and refuses a key where the endpoint goes', () => {
    expect(run('/key-set openai_compatible http://localhost:8000/v1 sk-local').effects).toEqual([
      { type: 'setApiKey', provider: 'openai_compatible', key: 'sk-local', baseUrl: 'http://localhost:8000/v1' },
    ]);
    expect(run('/key-set openai_compatible http://localhost:8000/v1').effects).toEqual([
      { type: 'setApiKey', provider: 'openai_compatible', key: '', baseUrl: 'http://localhost:8000/v1' },
    ]);
    const { state, effects } = run('/key-set openai_compatible sk-local');
    expect(effects).toEqual([]);
    expect(lastMessage(state)).toMatchObject({ role: 'error', text: 'Usage: /key-set openai_compatible <base-url> [<key>]' });
  });

  it('/key-set with no argument opens the provider picker', () => {
    const { state } = run('/key-set');
    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'set-key' } } });
  });

  it('/key-set marks a provider whose key only plans, and names Custom by its endpoint', () => {
    const { state } = run('/key-set');
    const items = state.overlay?.kind === 'picker' ? state.overlay.picker.items : [];
    // Perplexity lists no models, so its key adds no built-in runner.
    expect(items.find((item) => item.id === 'perplexity')).toMatchObject({ label: 'Perplexity (planner only)' });
    expect(items.find((item) => item.id === 'openrouter')).toMatchObject({ label: 'OpenRouter', detail: 'OPENROUTER_API_KEY' });
    expect(items.find((item) => item.id === 'openai_compatible')).toMatchObject({ label: 'Custom', detail: 'OPENAI_COMPATIBLE_BASE_URL' });
  });

  it('/key-set rejects a provider it does not know', () => {
    const { state, effects } = run('/key-set notaprovider sk-1');
    expect(effects).toEqual([]);
    expect(lastMessage(state)).toMatchObject({ role: 'error', text: 'Unknown provider: notaprovider. Run /key-set with no arguments to see the list.' });
  });

  it('the deprecated /key still sets a key, its old `set` read past, and says to use /key-set', () => {
    const { state, effects } = run('/key set openrouter sk-or-123');
    expect(effects).toEqual([{ type: 'setApiKey', provider: 'openrouter', key: 'sk-or-123' }]);
    expect(lastMessage(state)?.text).toBe('`/key` is now `/key-set`.');
    expect(run('/key').state.overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'set-key' } } });
    expect(run('/key set google').state.overlay).toMatchObject({ kind: 'prompt', action: { provider: 'google' } });
  });

  it('/refresh re-discovers runners and catalogs', () => {
    expect(run('/refresh').effects).toEqual([{ type: 'refresh', announce: true }]);
  });

  it('/refresh rechecks each signed-out agent\'s sign-in, and only those (ADR-0052)', () => {
    const cursor: RunnerView = { id: 'cursor-agent', name: 'Cursor', enabled: true, auth: { state: 'signed-out', loginCommand: ['cursor-agent', 'login'] } };
    const qwen: RunnerView = { id: 'qwen-code', name: 'Qwen Code', enabled: true, auth: { state: 'signed-out' } };
    const claude: RunnerView = { id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'unknown' } };
    const { effects } = run('/refresh', { runners: [cursor, claude, qwen] });
    expect(effects).toEqual([{ type: 'refresh', announce: true, recheck: ['cursor-agent', 'qwen-code'] }]);
  });
});

describe('login', () => {
  const claude: RunnerView = {
    id: 'claude-code', name: 'Claude Code', enabled: true,
    auth: { state: 'signed-out', loginCommand: ['claude', 'login'] },
  };
  const codex: RunnerView = {
    id: 'codex', name: 'Codex', enabled: true,
    auth: { state: 'signed-out', loginCommand: ['codex', 'login'] },
  };
  const opencode: RunnerView = { id: 'opencode', name: 'OpenCode', enabled: true, auth: { state: 'unknown' } };

  it("signs the active planner in through the command its manifest declares", () => {
    const { state, effects } = run('/login', { plannerProvider: 'claude-code', runners: [claude], runnersKnown: true });

    expect(effects).toEqual([{ type: 'plannerLogin', command: ['claude', 'login'], label: 'Claude Code', runner: 'claude-code' }]);
    expect(state.plannerProvider).toBe('claude-code');
  });

  it('signs in a named runner without making it the planner', () => {
    const { state, effects } = run('/login codex', { plannerProvider: 'claude-code', runners: [claude, codex], runnersKnown: true });

    expect(effects).toEqual([{ type: 'plannerLogin', command: ['codex', 'login'], label: 'Codex', runner: 'codex' }]);
    expect(state.plannerProvider).toBe('claude-code');
  });

  it("signs in a task-only agent through its manifest's login, though no probe can confirm it", () => {
    const copilot: RunnerView = {
      id: 'copilot-cli', name: 'GitHub Copilot CLI', enabled: true,
      auth: { state: 'unknown', loginCommand: ['copilot', 'login'] },
    };
    const { state, effects } = run('/login copilot-cli', { plannerProvider: 'claude-code', runners: [claude, copilot], runnersKnown: true });

    expect(effects).toEqual([{ type: 'plannerLogin', command: ['copilot', 'login'], label: 'GitHub Copilot CLI', runner: 'copilot-cli' }]);
    expect(state.plannerProvider).toBe('claude-code');
  });

  it('matches a named runner by its display label too', () => {
    const { effects } = run('/login Claude Code', { plannerProvider: 'codex', runners: [claude, codex], runnersKnown: true });

    expect(effects).toEqual([{ type: 'plannerLogin', command: ['claude', 'login'], label: 'Claude Code', runner: 'claude-code' }]);
  });

  it('offers a signed-in agent its login again, since an explicit /login may re-authenticate', () => {
    const signedIn: RunnerView = { ...claude, auth: { state: 'signed-in', loginCommand: ['claude', 'login'] } };

    expect(run('/login', { plannerProvider: 'claude-code', runners: [signedIn], runnersKnown: true }).effects).toEqual([
      { type: 'plannerLogin', command: ['claude', 'login'], label: 'Claude Code', runner: 'claude-code' },
    ]);
  });

  it.each([
    [
      'qwen-code', 'Qwen Code',
      { runner: 'qwen-code', label: 'Qwen Code', key: { provider: 'openrouter' as const, label: 'OpenRouter', others: 'any OpenAI-compatible provider' }, byHand: 'run qwen and sign in there' },
      'Qwen Code has no login Ordewell can run. Run /key-set and choose OpenRouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.',
    ],
    [
      'opencode', 'OpenCode',
      { runner: 'opencode', label: 'OpenCode', byHand: 'run opencode auth login and choose a provider' },
      'OpenCode has no login Ordewell can run. Run opencode auth login and choose a provider.',
    ],
  ])('names the way %s does sign in when Ordewell has no login to run', (id, name, signIn, said) => {
    const row: RunnerView = { id, name, enabled: true, auth: { state: 'signed-out', signIn } };
    const { effects, state } = run(`/login ${id}`, { plannerProvider: 'claude-code', runners: [claude, row], runnersKnown: true });

    expect(effects).toEqual([]);
    expect(lastMessage(state)?.text).toBe(said);
  });

  it('lists the agents that can sign in when the name matches none, and runs nothing', () => {
    const { state, effects } = run('/login nobody', { plannerProvider: 'claude-code', runners: [claude, codex, opencode], runnersKnown: true });

    expect(effects).toEqual([]);
    expect(lastMessage(state)?.text).toContain('claude-code, codex');
  });

  it('says a vendor planner has no coding agent to sign in', () => {
    const { state, effects } = run('/login', { plannerProvider: 'openrouter', runners: [claude], runnersKnown: true });
    expect(effects).toEqual([]);
    expect(lastMessage(state)?.text).toContain('not a coding agent');
  });

  it('says an active planner that is not installed has nothing to sign in', () => {
    const { state, effects } = run('/login', { plannerProvider: 'claude-code', runners: [codex], runnersKnown: true });

    expect(effects).toEqual([]);
    expect(lastMessage(state)?.text).toContain('Claude Code is not installed');
  });

  it('points a provider runner at its key, the only sign-in it has, and runs nothing', () => {
    const openrouter: RunnerView = { id: 'openrouter', name: 'OpenRouter', enabled: true, auth: { state: 'signed-in' }, plans: false, provider: 'openrouter' };
    const { state, effects } = run('/login OpenRouter', { plannerProvider: 'claude-code', runners: [claude, openrouter], runnersKnown: true });

    expect(effects).toEqual([]);
    expect(lastMessage(state)?.text).toBe('OpenRouter has no login: it runs on its API key, which /key-set openrouter replaces.');
  });

  it('points Custom at its endpoint, which may take no key at all', () => {
    const custom: RunnerView = { id: 'openai_compatible', name: 'Custom', enabled: true, auth: { state: 'signed-in' }, plans: false, provider: 'openai_compatible' };
    const { state } = run('/login custom', { plannerProvider: 'claude-code', runners: [claude, custom], runnersKnown: true });

    expect(lastMessage(state)?.text).toBe('Custom has no login: it runs on the endpoint OPENAI_COMPATIBLE_BASE_URL names, which /key-set openai_compatible replaces.');
  });

  // Bug: a provider runner with no key yet has no row, so its /login said no installed coding agent matched.
  it.each([true, false])('points a provider runner with no key at its key too, the runner list known: %s', (runnersKnown) => {
    const { state, effects } = run('/login Anthropic', { plannerProvider: 'claude-code', runners: [claude], runnersKnown });

    expect(effects).toEqual([]);
    expect(lastMessage(state)?.text).toBe('Anthropic has no login: it runs on its API key, which /key-set anthropic replaces.');
  });

  // Before the daemon answers, an empty runner list is not evidence that the
  // agent is missing: /login would otherwise tell a first-run user to install
  // the agent they already have.
  it('waits for the runner list instead of claiming the active agent is not installed', () => {
    const { state, effects } = run('/login', { plannerProvider: 'claude-code', runners: [], runnersKnown: false });

    expect(effects).toEqual([{ type: 'loadRunners' }]);
    expect(lastMessage(state)?.text).toMatch(/still checking which .* installed/i);
    expect(lastMessage(state)?.text).not.toContain('not installed');
  });

});

describe('model allowlist', () => {
  it('/allowlist set limits a runner to the listed models', () => {
    expect(run('/allowlist set opencode a/b, c/d').effects).toEqual([
      { type: 'setAllowlist', runner: 'opencode', modelIds: ['a/b', 'c/d'] },
    ]);
  });

  // #483: the allowlist binds what the planner writes, not the user's own word: an id no runner lists is allowed as typed.
  it('/allowlist set allows an id the runner does not list', () => {
    const models = [{ id: 'a/b', label: 'A', provider: 'x', runners: ['opencode'] }];
    expect(run('/allowlist set opencode a/b, ep-1', { models, runners: [{ id: 'opencode', name: 'OpenCode', enabled: true }] }).effects).toEqual([
      { type: 'setAllowlist', runner: 'opencode', modelIds: ['a/b', 'ep-1'] },
    ]);
  });

  // A provider runner starts only <provider>:<model>, so a bare id is joined to its runner's.
  it('/allowlist set allows an id for a provider runner under its prefix', () => {
    expect(run('/allowlist set doubao ep-1, doubao:ep-2').effects).toEqual([
      { type: 'setAllowlist', runner: 'doubao', modelIds: ['doubao:ep-1', 'doubao:ep-2'] },
    ]);
  });

  it('/allowlist clear lifts the restriction', () => {
    expect(run('/allowlist clear opencode').effects).toEqual([
      { type: 'setAllowlist', runner: 'opencode', modelIds: [] },
    ]);
  });

  it('/allowlist with no argument asks which runner to limit', () => {
    const { state } = run('/allowlist', { runners: [{ id: 'opencode', name: 'OpenCode', enabled: true }] });
    expect(state.overlay).toMatchObject({
      kind: 'picker',
      picker: { action: { kind: 'choose-allowlist-runner' } },
    });
  });
});

describe('runners and mouse', () => {
  it('/runners <id> off disables a runner', () => {
    expect(run('/runners opencode off').effects).toEqual([
      { type: 'setRunnerEnabled', runner: 'opencode', enabled: false },
    ]);
  });

  it('/runners with no argument opens a multi-select seeded with the enabled ones', () => {
    const { state } = run('/runners', {
      runners: [
        { id: 'opencode', name: 'OpenCode', enabled: true },
        { id: 'codex', name: 'Codex', enabled: false },
      ],
    });
    expect(state.overlay).toMatchObject({
      kind: 'picker',
      picker: { action: { kind: 'set-runners' }, multi: true, chosen: ['opencode'] },
    });
  });

  // ADR-0052: a blocked row says its status and the usual command, below the choosable ones.
  it('/runners names the way in on each row whose agent is signed out, or whose sign-in nobody could read', () => {
    const { state } = run('/runners', {
      runners: [
        {
          id: 'cursor-agent', name: 'Cursor', enabled: true,
          auth: { state: 'signed-out', loginCommand: ['cursor-agent', 'login'], signIn: { runner: 'cursor-agent', label: 'Cursor', login: ['cursor-agent', 'login'] } },
        },
        {
          id: 'qwen-code', name: 'Qwen Code', enabled: true,
          auth: {
            state: 'signed-out',
            signIn: { runner: 'qwen-code', label: 'Qwen Code', key: { provider: 'openrouter', label: 'OpenRouter', others: 'any OpenAI-compatible provider' }, byHand: 'run qwen and sign in there' },
          },
        },
        { id: 'copilot-cli', name: 'GitHub Copilot CLI', enabled: true, auth: { state: 'unknown', loginCommand: ['copilot', 'login'] } },
        { id: 'codex', name: 'Codex', enabled: true, auth: { state: 'signed-in', loginCommand: ['codex', 'login'] } },
      ],
    });
    const items = state.overlay?.kind === 'picker' ? state.overlay.picker.items : [];
    expect(items).toEqual([
      { id: 'copilot-cli', label: 'GitHub Copilot CLI', detail: 'Sign in with /login copilot-cli, or run copilot login.' },
      { id: 'codex', label: 'Codex' },
      // Both are on already, so they stay tickable: the user can switch them off.
      { id: 'cursor-agent', label: 'Cursor', detail: 'Signed out · /login cursor-agent', warn: true },
      { id: 'qwen-code', label: 'Qwen Code', detail: 'Signed out · /key-set', warn: true },
    ]);
  });

  it('/runners says why an installed agent cannot start, and will not offer to switch it on', () => {
    const reason = 'GitHub Copilot CLI is too old for Ordewell: found 1.0.104, needs 1.0.105 or later.';
    const { state } = run('/runners', {
      runners: [
        { id: 'claude-code', name: 'Claude Code', enabled: true },
        { id: 'copilot-cli', name: 'GitHub Copilot CLI', enabled: false, usable: false, reason },
      ],
    });

    const items = state.overlay?.kind === 'picker' ? state.overlay.picker.items : [];
    expect(items).toEqual([
      { id: 'claude-code', label: 'Claude Code', detail: 'Sign-in not checked' },
      { id: 'copilot-cli', label: 'GitHub Copilot CLI', detail: reason, disabled: true },
    ]);
  });

  it('/runners lists a provider runner by its provider\'s name, as the built-in runner, with no way in to flag', () => {
    const { state } = run('/runners', {
      runners: [
        { id: 'claude-code', name: 'Claude Code', enabled: true },
        { id: 'openrouter', name: 'OpenRouter', enabled: true, auth: { state: 'signed-in' }, plans: false, provider: 'openrouter' },
      ],
    });

    const items = state.overlay?.kind === 'picker' ? state.overlay.picker.items : [];
    expect(items).toEqual([
      { id: 'claude-code', label: 'Claude Code', detail: 'Sign-in not checked' },
      { id: 'openrouter', label: 'OpenRouter', detail: 'built-in runner, on its API key' },
    ]);
  });

  it('/runners asks the daemon for the saved choice as it opens, since another surface may have changed it', () => {
    const { effects } = run('/runners', { runners: [{ id: 'opencode', name: 'OpenCode', enabled: true }] });
    expect(effects).toEqual([{ type: 'loadRunners' }]);
  });

  it('the saved choice, when it lands, replaces the ticks of a picker the user has not touched', () => {
    const stale = [
      { id: 'opencode', name: 'OpenCode', enabled: true },
      { id: 'codex', name: 'Codex', enabled: false },
    ];
    const opened = run('/runners', { runners: stale }).state;

    const { state } = reduce(opened, { type: 'runnersLoaded', runners: [
      { id: 'opencode', name: 'OpenCode', enabled: true },
      { id: 'codex', name: 'Codex', enabled: true },
    ] });

    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { chosen: ['opencode', 'codex'] } });
  });

  it('keeps what the user has already ticked when the saved choice lands', () => {
    const stale = [
      { id: 'opencode', name: 'OpenCode', enabled: true },
      { id: 'codex', name: 'Codex', enabled: false },
    ];
    const opened = run('/runners', { runners: stale }).state;
    const ticked = reduce(opened, { type: 'key', key: { name: 'char', char: ' ' } }).state;
    const chosenBefore = (ticked.overlay as { picker: { chosen: string[] } }).picker.chosen;
    expect(chosenBefore).not.toEqual(['opencode']);

    const { state } = reduce(ticked, { type: 'runnersLoaded', runners: stale });

    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { chosen: chosenBefore } });
  });

  it('/auto full and /auto guarded are gone; /settings owns the level', () => {
    expect(run('/auto full', { autonomous: false }).effects).toEqual([{ type: 'startConversation', goal: '/auto full' }]);
    expect(run('/auto guarded', { autonomous: true }).effects).toEqual([{ type: 'startConversation', goal: '/auto guarded' }]);
  });

  // Capture used to cost the user drag-select outright; now the app does the
  // selecting itself, one pane at a time, so the notice must not still say the
  // trade is text selection.
  it('/mouse on takes the wheel and the selection, and says both', () => {
    const { state, effects } = run('/mouse on');
    expect(effects).toEqual([{ type: 'setMouseCapture', enabled: true }]);
    expect(state.mouseCapture).toBe(true);
    const said = lastMessage(state)!.text;
    expect(said).toContain('wheel');
    expect(said).toMatch(/selects?/);
    expect(said).not.toContain('no longer selects text');
  });

  it('a bare /mouse hands the mouse back to the terminal', () => {
    const { state, effects } = run('/mouse', { mouseCapture: true });
    expect(effects).toEqual([{ type: 'setMouseCapture', enabled: false }]);
    expect(state.mouseCapture).toBe(false);
    expect(lastMessage(state)!.text).toContain("terminal's own");
  });

  it('/mouse rejects an argument that is neither on nor off', () => {
    const { state, effects } = run('/mouse sometimes');
    expect(effects).toEqual([]);
    expect(lastMessage(state)).toMatchObject({ role: 'error' });
  });
});

describe('sessions', () => {
  it('/sessions loads the session list into a picker', () => {
    const { state, effects } = run('/sessions');
    expect(effects).toEqual([{ type: 'loadSessions' }]);
    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'load-session' } } });
  });

  it('/resume opens the same saved-session picker as /sessions', () => {
    const { state, effects } = run('/resume');
    expect(effects).toEqual([{ type: 'loadSessions' }]);
    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'load-session' } } });
  });

  // Not a built-in any more, so it reaches the planner as the chat text it is, and edits nothing.
  it.each(['/load session-9', '/save'])('%s is no longer a command: /sessions loads one and a session saves itself', (text) => {
    expect(run(text, planned).effects.every((e) => e.type === 'sendMessage')).toBe(true);
  });

  it('/delete removes a session by id', () => {
    expect(run('/delete session-9').effects).toEqual([{ type: 'deleteSession', sessionId: 'session-9' }]);
    expect(run('/delete session-9 --discard-unmerged').effects).toEqual([{ type: 'deleteSession', sessionId: 'session-9', discardUnmerged: true }]);
  });

  it('/delete with no id opens the list of saved sessions', () => {
    const { state, effects } = run('/delete');
    expect(effects).toEqual([{ type: 'loadSessions' }]);
    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'delete-session' } } });
  });

  it('/delete --discard-unmerged with no id shows the usage line', () => {
    const { state, effects } = run('/delete --discard-unmerged');
    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
    expect(JSON.stringify(state.conversation)).toContain('Usage: /delete <session-id>');
  });

  it('/new asks for confirmation when there is a plan to lose', () => {
    const { state } = run('/new', { ...planned, conversation: chatOf(['user', 'x']) });
    expect(state.overlay).toMatchObject({ kind: 'confirm', action: { kind: 'new-session' } });
    expect(state.sessionId).toBe('session-1');
  });

  it('/new confirmed clears the plan and transcript, and stops the old session', () => {
    const { state } = run('/new', { ...planned, conversation: chatOf(['user', 'x']) });
    const confirmed = reduce(state, { type: 'key', key: { name: 'enter' } });
    expect(confirmed.state.overlay).toBeNull();
    expect(confirmed.state.sessionId).toBeNull();
    expect(confirmed.state.tasks).toEqual([]);
    expect(messagesOf(confirmed.state)).toEqual([]);
    // The welcome it opens onto names the commit runs fork from, which may have moved since launch.
    expect(confirmed.effects).toEqual([{ type: 'closeSession', sessionId: 'session-1' }, { type: 'loadIsolationPreview' }]);
  });

  it('/new cancelled with escape leaves the session untouched', () => {
    const { state } = run('/new', { ...planned, conversation: chatOf(['user', 'x']) });
    const cancelled = reduce(state, { type: 'key', key: { name: 'escape' } });
    expect(cancelled.state.overlay).toBeNull();
    expect(cancelled.state.sessionId).toBe('session-1');
    expect(cancelled.state.tasks).toEqual(planned.tasks);
  });

  it('/new resets immediately when there is nothing to lose', () => {
    const { state, effects } = run('/new');
    expect(state.sessionId).toBeNull();
    expect(effects).toEqual([{ type: 'loadIsolationPreview' }]);
  });
});

describe('execution', () => {
  it('/run executes the plan', () => {
    expect(run('/run', planned).effects).toEqual([{ type: 'execute', sessionId: 'session-1' }]);
  });

  it('/run refuses when there is no plan yet', () => {
    const { state, effects } = run('/run');
    expect(effects).toEqual([]);
    expect(lastMessage(state)?.role).toBe('error');
  });

  it('/approve still starts the plan, as /run does, and says it is now /run', () => {
    const { state, effects } = run('/approve', planned);
    expect(effects).toEqual([{ type: 'execute', sessionId: 'session-1' }]);
    expect(lastMessage(state)).toMatchObject({ role: 'system', text: '`/approve` is now `/run`.' });
  });

  it('/stop halts the run', () => {
    expect(run('/stop', planned).effects).toEqual([{ type: 'stopExecution', sessionId: 'session-1' }]);
  });

  it('/stop cancels the planner instead, while a planning turn is in flight', () => {
    expect(run('/stop', { ...planned, planner: 'planning' }).effects).toEqual([
      { type: 'cancelPlanning', sessionId: 'session-1' },
    ]);
  });
});

describe('/resume-run', () => {
  it('asks the daemon to resume the session on screen', () => {
    expect(run('/resume-run', planned).effects).toEqual([{ type: 'resumeRun', sessionId: 'session-1' }]);
  });

  it('is not /resume, which opens the saved sessions', () => {
    expect(run('/resume', planned).effects).not.toContainEqual(expect.objectContaining({ type: 'resumeRun' }));
  });

  it('says there is no plan to resume when no session is open', () => {
    const { state, effects } = run('/resume-run');
    expect(effects).toEqual([]);
    expect(lastMessage(state)?.text).toMatch(/No active plan/);
  });
});

describe('task control', () => {
  const cases: [string, Effect][] = [
    ['/skip task-a', { type: 'taskAction', sessionId: 'session-1', taskId: 'task-a', action: 'skip' }],
    ['/retry task-a', { type: 'taskAction', sessionId: 'session-1', taskId: 'task-a', action: 'retry', watch: true }],
    ['/cancel task-a', { type: 'taskAction', sessionId: 'session-1', taskId: 'task-a', action: 'cancel' }],
    ['/force-start task-a', { type: 'taskAction', sessionId: 'session-1', taskId: 'task-a', action: 'force-start', watch: true }],
  ];

  it.each(cases)('%s targets the task', (text, effect) => {
    expect(run(text, planned).effects).toEqual([effect]);
  });

  it('accepts a plan order number in place of a task id', () => {
    expect(run('/retry 2', planned).effects).toEqual([
      { type: 'taskAction', sessionId: 'session-1', taskId: 'task-b', action: 'retry', watch: true },
    ]);
  });

  it('reports a task id that is not in the plan', () => {
    const { state, effects } = run('/retry nope', planned);
    expect(effects).toEqual([]);
    expect(lastMessage(state)?.role).toBe('error');
  });

  // One value, one route: the plan pane's keys (R o e M D K O, a, d) set and edit a task.
  it.each([
    '/task-runner task-a codex', '/task-model task-a gpt-5', '/task-effort task-a high', '/task-mode task-a plan',
    '/task-deps task-a', '/task-skills task-a none', '/task-ops task-a on', '/remove-task task-a',
  ])('%s is no longer a command', (text) => {
    expect(run(text, planned).effects.every((e) => e.type === 'sendMessage')).toBe(true);
  });

  it('/add-task adds a task with the given title', () => {
    expect(run('/add-task Write the docs', planned).effects).toEqual([
      { type: 'addTask', sessionId: 'session-1', title: 'Write the docs' },
    ]);
  });

  it('/add-task with no title asks for one', () => {
    const { state } = run('/add-task', planned);
    expect(state.overlay).toMatchObject({ kind: 'prompt', action: { kind: 'add-task' } });
  });

  const plan = (char: string) => reduce({ ...initialState(planned), focus: 'plan', selectedTask: 0 }, { type: 'key', key: { name: 'char', char } });

  it('the plan pane`s a key asks for a title, and enter adds the task with it', () => {
    const asked = plan('a');
    expect(asked.state.overlay).toMatchObject({ kind: 'prompt', action: { kind: 'add-task' } });
    const typed = [...'Write the docs'].reduce((s, char) => reduce(s, { type: 'key', key: { name: 'char', char } }).state, asked.state);
    expect(reduce(typed, { type: 'key', key: { name: 'enter' } }).effects).toEqual([
      { type: 'addTask', sessionId: 'session-1', title: 'Write the docs' },
    ]);
  });

  it('the plan pane`s d key asks first, and yes removes the selected task', () => {
    const asked = plan('d');
    expect(asked.effects).toEqual([]);
    expect(asked.state.overlay).toMatchObject({ kind: 'confirm', action: { kind: 'remove-task', taskId: 'task-a' } });
    expect(reduce(asked.state, { type: 'key', key: { name: 'enter' } }).effects).toEqual([{ type: 'removeTask', sessionId: 'session-1', taskId: 'task-a' }]);
  });
});

describe('/resend', () => {
  const tab = (over: Partial<TuiState>) => {
    const base = initialState(over);
    return reduce({ ...base, editor: { ...base.editor, text: '/rese', cursor: 5 } }, { type: 'key', key: { name: 'tab' } }).state.editor.text;
  };

  it('Tab completes it only while a turn waits on the usage limit', () => {
    expect(tab({})).toBe('/rese');
    expect(tab({ plannerResend: { at: '2030-01-01T00:00:00Z' } })).toBe('/resend ');
  });

  it('runs when typed with nothing waiting, and says what it is for', () => {
    expect(lastMessage(run('/resend').state)?.text).toContain('/resend cancel');
  });
});

describe('/compact arguments', () => {
  const session: Partial<TuiState> = { sessionId: 'session-1' };
  const types = (text: string) => run(text, session).effects.map((e) => e.type);

  it('compacts with no argument, and retries the compaction with retry', () => {
    expect(types('/compact')).toEqual(['compactConversation']);
    expect(types('/compact retry')).toEqual(['retryPlannerCompaction']);
  });

  it.each(['/compact retyr', '/compact now', '/compact retry extra'])('%s says the usage and starts nothing', (text) => {
    const { state, effects } = run(text, session);

    expect(effects).toEqual([]);
    expect(state.planner).toBe('idle');
    expect(lastMessage(state)).toMatchObject({ role: 'error', text: 'Usage: /compact [retry]' });
  });
});

describe('skill commands', () => {
  afterEach(() => registerSkillCommands([]));

  it('Tab completes a registered skill prefix', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    const base = initialState();
    const state = { ...base, editor: { ...base.editor, text: '/gri', cursor: 4 } };
    const { state: completed } = reduce(state, { type: 'key', key: { name: 'tab' } });
    expect(completed.editor.text).toBe('/grilling ');
  });

  it('Tab completes a skill token typed mid-prompt, keeping the rest of the text', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    const base = initialState();
    const text = 'explain this bug /gri then summarize';
    const cursor = text.indexOf('/gri') + '/gri'.length;
    const state = { ...base, editor: { ...base.editor, text, cursor } };
    const { state: completed } = reduce(state, { type: 'key', key: { name: 'tab' } });
    expect(completed.editor.text).toBe('explain this bug /grilling  then summarize');
    expect(completed.editor.cursor).toBe('explain this bug /grilling '.length);
  });

  it('dispatches a skill command to the planner instead of reporting it unknown', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    const { state, effects } = run('/grilling');
    expect(effects).toEqual([{ type: 'startConversation', goal: '/grilling' }]);
    expect(lastMessage(state)).toMatchObject({ role: 'user', text: '/grilling' });
  });

  it('sends a skill command to an existing session as a message, not a command', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    expect(run('/grilling', planned).effects).toEqual([
      { type: 'sendMessage', sessionId: 'session-1', message: '/grilling' },
    ]);
  });

  it('a skill name colliding with a built-in still dispatches the built-in', () => {
    registerSkillCommands([{ name: 'help', description: 'A skill pretending to be help' }]);
    expect(run('/help').state.overlay).toEqual({ kind: 'help', scroll: 0 });
  });
});

describe('system commands', () => {
  it('/help opens the help overlay', () => {
    expect(run('/help').state.overlay).toEqual({ kind: 'help', scroll: 0 });
  });

  it('/quit asks the runtime to exit', () => {
    const { state, effects } = run('/quit');
    expect(state.exiting).toBe(true);
    expect(effects).toEqual([{ type: 'exit' }]);
  });

  it('sends an unregistered /name to the planner as typed, without an error', () => {
    const { state, effects } = run('/nonsense');
    expect(effects).toEqual([{ type: 'startConversation', goal: '/nonsense' }]);
    expect(messagesOf(state).some((m) => m.role === 'error')).toBe(false);
  });

  it('never echoes a command into the transcript as a user turn', () => {
    const { state } = run('/help');
    expect(messagesOf(state).some((m) => m.role === 'user')).toBe(false);
  });
});

describe('a runner mode this host cannot run', () => {
  const REASON = "Codex's sandbox cannot start on this host.";
  const codexTask = task({ id: 'task-a', order: 1, assignedRunner: 'codex', taskMode: 'fullAccess' });
  const hosted: Partial<TuiState> = {
    sessionId: 'session-1',
    tasks: [codexTask],
    modesByRunner: {
      codex: [
        { id: 'agent', label: 'Agent', unavailable: REASON },
        { id: 'plan', label: 'Plan', unavailable: REASON },
        { id: 'fullAccess', label: 'Full access', autonomous: true },
      ],
    },
  };

  const modePicker = () => reduce({ ...initialState(hosted), focus: 'plan', selectedTask: 0 }, { type: 'key', key: { name: 'char', char: 'M' } });

  it('is listed greyed out in the mode picker, with the one-line notice for the host', () => {
    const { state } = modePicker();

    expect(state.overlay).toMatchObject({
      kind: 'picker',
      picker: {
        hint: expect.stringContaining('Codex sandbox unavailable on this host: Guarded mode is off'),
        items: [
          expect.objectContaining({ id: 'agent', disabled: true }),
          expect.objectContaining({ id: 'plan', disabled: true }),
          expect.not.objectContaining({ disabled: true }),
        ],
      },
    });
  });
});


describe('/update', () => {
  it.each([
    ['a run is executing', { sessionId: 'session-1', status: 'executing' as const }],
    ['a run is starting', { sessionId: 'session-1', status: 'starting' as const }],
    ['the planner is answering', { sessionId: 'session-1', planner: 'planning' as const }],
  ])('is refused while %s, and nothing runs', (_, overrides) => {
    const { state, effects } = run('/update', overrides);

    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
    expect(lastMessage(state)).toMatchObject({ role: 'error' });
    expect(JSON.stringify(lastMessage(state))).toContain('/stop');
  });

  it('otherwise works out how this copy updates before asking anything', () => {
    const { state, effects } = run('/update', { sessionId: 'session-1' });

    expect(effects).toEqual([{ type: 'planUpdate' }]);
    expect(state.overlay).toBeNull();
  });

  const planned = (plan: Extract<Action, { type: 'updatePlanned' }>['plan'], overrides: Partial<TuiState> = {}) =>
    reduce(initialState({ sessionId: 'session-1', ...overrides }), { type: 'updatePlanned', plan });

  it('asks before running the command it names, saying the TUI exits for it', () => {
    const shown = 'brew upgrade ordewell';
    const { state, effects } = planned({ kind: 'run', shown });

    expect(effects).toEqual([]);
    expect(state.overlay).toMatchObject({ kind: 'confirm', action: { kind: 'update' } });
    expect(JSON.stringify(state.overlay)).toContain(shown);
    expect(JSON.stringify(state.overlay)).toContain('exit');
  });

  it('says what would update a copy no command can, and stays open', () => {
    const message = 'This copy runs through npx, so there is no install to update: `npx ordewell@latest` runs the latest. Nothing was run.';
    const { state, effects } = planned({ kind: 'none', message, status: 0 });

    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
    expect(state.exiting).toBe(false);
    expect(lastMessage(state)).toMatchObject({ role: 'system' });
    expect(JSON.stringify(lastMessage(state))).toContain('npx ordewell@latest');
  });

  it('shows a copy that cannot replace itself as an error', () => {
    const { state } = planned({ kind: 'none', message: '/usr/local/bin is not writable', status: 1 });

    expect(lastMessage(state)).toMatchObject({ role: 'error' });
  });

  it('asks nothing when a run started while the copy was being looked at', () => {
    const { state } = planned({ kind: 'run', shown: 'brew upgrade ordewell' }, { status: 'executing' });

    expect(state.overlay).toBeNull();
    expect(lastMessage(state)).toMatchObject({ role: 'error' });
  });
});

describe('Tab completes command arguments', () => {
  const runners: RunnerView[] = [
    { id: 'claude-code', name: 'Claude Code', enabled: true },
    { id: 'codex', name: 'Codex', enabled: true },
  ];
  const tab = (text: string, over: Partial<TuiState> = {}, cursor = text.length) => {
    const base = initialState({ runners, ...over });
    return reduce({ ...base, editor: { ...base.editor, text, cursor } }, { type: 'key', key: { name: 'tab' } }).state;
  };

  it('replaces the last word with the first match and leaves the caret after it', () => {
    const done = tab('/login cl');
    expect(done.editor.text).toBe('/login claude-code ');
    expect(done.editor.cursor).toBe('/login claude-code '.length);
  });

  it('goes through an alias, and completes the second argument', () => {
    expect(tab('/model anth').editor.text).toBe('/model anthropic ');
    expect(tab('/runners codex o').editor.text).toBe('/runners codex on ');
  });

  it('keeps text after the caret and adds no second space', () => {
    expect(tab('/login cl later', {}, '/login cl'.length).editor.text).toBe('/login claude-code later');
  });

  it('completes a task by the number the plan pane shows', () => {
    const task = (id: string, order: number, status: string): TaskView => ({ id, order, title: `T${order}`, status, dependencies: [], type: 'ai' } as TaskView);
    expect(tab('/retry ', { tasks: [task('a-1', 1, 'completed'), task('b-2', 2, 'failed')] }).editor.text).toBe('/retry 2 ');
  });

  it('never completes past /key-set\'s provider: the next word is a secret key', () => {
    const typed = '/key-set openai sk-';
    const done = tab(typed);
    expect(done.editor.text).toBe(typed);
  });

  it('adds nothing inside a task view, where the slash namespace is the runner\'s', () => {
    const inTask = { taskView: { taskId: 'a', view: { entries: [], working: false }, attempts: [1], attempt: 1, pending: [], loaded: true, followLatest: true, queuedIndex: 0 } } as unknown as Partial<TuiState>;
    expect(tab('/login cl', inTask).editor.text).toBe('/login cl');
  });

  it('with nothing to complete, Tab still moves focus to the plan', () => {
    const task = { id: 'a-1', order: 1, title: 'T', status: 'pending', dependencies: [], type: 'ai' } as TaskView;
    expect(tab('/accounts ', { tasks: [task] }).focus).toBe('plan');
  });
});

describe('commands that take no argument', () => {
  it.each(['/stop 2', '/run 2', '/new add dark mode', '/refresh the plan', '/help delete'])('%s does nothing and says how it is written', (typed) => {
    const { state, effects } = run(typed, planned);
    const name = typed.split(' ')[0];

    expect(effects).toEqual([]);
    expect(state.sessionId).toBe('session-1');
    expect(state.overlay).toBeNull();
    expect(lastMessage(state)?.role).toBe('error');
    expect(lastMessage(state)?.text).toContain(`Usage: ${name}`);
  });

  it.each(['resume-run', 'inbox', 'settings', 'sessions', 'plans', 'fork', 'update', 'feedback', 'star'])('/%s refuses extra words too', (name) => {
    const { state, effects } = run(`/${name} now`, planned);

    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
    expect(lastMessage(state)).toMatchObject({ role: 'error', text: `Usage: /${name}` });
  });

  it.each([
    ['/stop 2', 'Usage: /stop. To stop one task, use /cancel <id>.'],
    ['/new add dark mode', 'Usage: /new. Type your goal after it.'],
    ['/resume last', 'Usage: /sessions'],
    ['/approve 2', 'Usage: /run'],
  ])('%s answers "%s"', (typed, text) => {
    const { state, effects } = run(typed, planned);

    expect(effects).toEqual([]);
    expect(lastMessage(state)).toMatchObject({ role: 'error', text });
  });

  it('keeps the refused line in history', () => {
    expect(run('/stop 2', planned).state.editor).toMatchObject({ text: '', history: ['/stop 2'] });
  });

  it('leaves /quit, /accounts and the bare commands as they were', () => {
    expect(run('/quit now', planned).effects).toEqual(run('/quit', planned).effects);
    expect(lastMessage(run('/accounts work', planned).state)?.text).toContain('pick the account');
    expect(run('/run', planned).effects).toEqual([{ type: 'execute', sessionId: 'session-1' }]);
    expect(run('/stop', planned).effects).toEqual([{ type: 'stopExecution', sessionId: 'session-1' }]);
  });
});
