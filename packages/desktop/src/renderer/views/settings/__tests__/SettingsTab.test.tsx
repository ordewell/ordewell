import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAX_PARALLEL, RUN_SETTINGS_DEFAULTS, type SettingsResponse } from '@ordewell/core';
import { DEFAULT_AUTONOMOUS_MODE, RUNNER_CATALOG } from '@ordewell/core/plan-utils';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { daemonHost, resetDaemonHosts } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { CATALOG_POLL_MS } from '@ordewell/ui/host';
import { register } from '../SettingsTab';
import { SETTINGS_TIMEOUT_MS } from '../useSettings';

vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

const WORKSPACE = '/work/acme';

const SETTINGS: SettingsResponse = {
  orchestratorModel: 'claude-sonnet',
  aiProvider: 'claude-code',
  plannerThinkingEffort: '',
  autonomousMode: false,
  maxParallel: 3,
  modelAllowlist: { codex: ['o4-mini'] },
  plannerModels: undefined,
  run: { ...RUN_SETTINGS_DEFAULTS },
  // The daemon says whether it offers delegation (ADR-0056): every daemon but a kill-switched one.
  delegationOffered: true,
};

const RUNNERS = {
  runners: [
    { id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-in' } },
    {
      id: 'codex', name: 'Codex', enabled: false,
      auth: {
        state: 'signed-out', loginCommand: ['codex', 'login'],
        signIn: { runner: 'codex', label: 'Codex', login: ['codex', 'login'] },
      },
    },
    {
      id: 'gemini-cli', name: 'Gemini CLI', enabled: true,
      auth: { state: 'signed-out', signIn: { runner: 'gemini-cli', label: 'Gemini CLI', key: { provider: 'google', label: 'Google Gemini' } } },
    },
  ],
  orchestratorModel: 'claude-sonnet',
};

type Model = { modelId: string; modelLabel: string; variants: Array<{ id: string; label: string }>; plannerRefusal?: string };

/** Keyed by any runner id, so a case may add one runner's catalog. */
const MODELS_BY_RUNNER: Record<string, Model[]> = {
  'claude-code': [
    { modelId: 'claude-sonnet', modelLabel: 'Claude Sonnet', variants: [{ id: 'high', label: 'High' }] },
    { modelId: 'claude-opus', modelLabel: 'Claude Opus', variants: [] },
    { modelId: 'claude-haiku', modelLabel: 'Claude Haiku', variants: [] },
  ],
  codex: [{ modelId: 'o4-mini', modelLabel: 'o4-mini', variants: [] }, { modelId: 'o3', modelLabel: 'o3', variants: [] }],
};

const MODELS = {
  models: [],
  modelsByRunner: MODELS_BY_RUNNER,
  modesByRunner: {},
  orchestratorModel: 'claude-sonnet',
  providers: ['openrouter'],
  orchestratorModels: [{ id: 'openai/gpt-5', label: 'GPT-5', provider: 'openai', apiProvider: 'openai' }],
  providerErrors: {},
  runnerErrors: {},
};

let offs: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const off of offs) off();
  offs = [];
  vi.restoreAllMocks();
  resetDaemonHosts();
});

type Held = 'runners.list' | 'runners.setEnabled' | 'settings.update' | 'models.list';

interface World {
  daemon: ReturnType<typeof fakeDaemon>;
  prefs: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
  /** Hold each later call to `route` until {@link release}: its answer is the one the daemon had when it was asked. */
  hold(route: Held): void;
  /** Answer every held call to `route`, in order, and answer the ones after at once. */
  release(route: Held): Promise<void>;
}

interface WorldOptions {
  /** What the daemon holds before the test starts. */
  settings?: Partial<SettingsResponse>;
  /** The saved open state of Advanced. */
  advancedOpen?: boolean;
  /** Refuse every settings write with this sentence. */
  refuse?: string;
  models?: Partial<typeof MODELS> & { pendingRunners?: string[]; plannerErrors?: Record<string, string> };
  runners?: { runners: Array<Record<string, unknown>>; orchestratorModel?: string };
  /** A route that never answers, to prove a read is bounded. */
  hang?: 'settings' | 'runners' | 'models' | 'prefs' | 'accounts';
  /** A runner the daemon holds signed out in this workspace: switching it on there is refused, as ADR-0052 says. */
  signedOutIn?: { runner: string; workspace: string; error: string };
  /** Sessions the daemon holds, each with its own planner choice over the default (ADR-0085). */
  sessions?: Record<string, Partial<SettingsResponse>>;
  /** Sessions the daemon holds, each with its own runner list over the default (ADR-0086). */
  runnerLists?: Record<string, string[]>;
  /** The computer the window runs on, as process.platform names it. */
  platform?: string;
}

function world(theme: 'system' | 'light' | 'dark' = 'dark', options: WorldOptions = {}): World {
  let settings = { ...SETTINGS, ...options.settings };
  // What the daemon holds of each runner: a toggle it saves is in the next list.
  let runners: NonNullable<WorldOptions['runners']> = structuredClone(options.runners ?? RUNNERS);
  const never = <T,>(): Promise<T> => new Promise<T>(() => undefined);
  const holding = new Set<Held>();
  const waiting: Array<{ route: Held; answer: () => void }> = [];
  const held = <T,>(route: Held, answer: T): T | Promise<T> => {
    if (!holding.has(route)) return answer;
    return new Promise<T>((resolve) => { waiting.push({ route, answer: () => resolve(answer) }); });
  };
  const sessions = new Map(Object.entries(options.sessions ?? {}).map(([id, own]) => [id, own]));
  const sessionOf = (id: unknown): Partial<SettingsResponse> | undefined => sessions.get(String(id ?? ''));
  const runnerLists = new Map(Object.entries(options.runnerLists ?? {}));
  const daemon = fakeDaemon({
    'settings.get': (params) => options.hang === 'settings' ? never() : ok({ ...settings, ...sessionOf(params?.sessionId) }),
    'runners.list': (params) => {
      if (options.hang === 'runners') return never();
      const own = runnerLists.get(String(params?.sessionId ?? ''));
      const answer = own ? { ...runners, runners: runners.runners.map((runner) => ({ ...runner, enabled: own.includes(String(runner.id)) })) } : runners;
      return held('runners.list', ok(structuredClone(answer)));
    },
    'models.list': () => options.hang === 'models' ? never() : held('models.list', ok({ ...MODELS, ...options.models })),
    'accounts.list': () => options.hang === 'accounts' ? never() : ok({ accounts: [], agents: [] }),
    'settings.update': (_params, body) => {
      if (options.refuse) return { ok: false, status: 400, error: options.refuse, data: { error: options.refuse } };
      const change = body as { autonomousMode?: boolean; orchestratorModel?: string; plannerThinkingEffort?: string; run?: Record<string, unknown>; env?: Record<string, string>; modelAllowlist?: Record<string, string[] | null> };
      if (change.autonomousMode !== undefined) settings = { ...settings, autonomousMode: change.autonomousMode };
      if (change.orchestratorModel !== undefined) settings = { ...settings, orchestratorModel: change.orchestratorModel };
      if (change.plannerThinkingEffort !== undefined) settings = { ...settings, plannerThinkingEffort: change.plannerThinkingEffort };
      if (change.run) settings = { ...settings, run: { ...settings.run, ...change.run } as SettingsResponse['run'] };
      if (change.env?.ORDEWELL_MAX_PARALLEL) settings = { ...settings, maxParallel: Number(change.env.ORDEWELL_MAX_PARALLEL) };
      if (settings.traces && change.env) {
        const env = change.env;
        settings = { ...settings, traces: {
          enabled: env.ORDEWELL_TRACES === undefined ? settings.traces.enabled : env.ORDEWELL_TRACES === 'true',
          port: Number(env.ORDEWELL_TRACES_PORT ?? settings.traces.port),
          path: env.ORDEWELL_TRACES_PATH ?? settings.traces.path,
        } };
      }
      if (change.env?.AI_PROVIDER) settings = { ...settings, aiProvider: change.env.AI_PROVIDER as SettingsResponse['aiProvider'] };
      if (change.modelAllowlist) settings = { ...settings, modelAllowlist: { ...settings.modelAllowlist, ...change.modelAllowlist } as SettingsResponse['modelAllowlist'] };
      // A held session's planner write is that session's, and the default follows it.
      const own = sessionOf((body as { sessionId?: string }).sessionId);
      if (own && (change.env?.AI_PROVIDER || change.orchestratorModel !== undefined || change.plannerThinkingEffort !== undefined)) {
        const was = { ...settings, ...own };
        Object.assign(own, {
          aiProvider: change.env?.AI_PROVIDER ?? was.aiProvider,
          orchestratorModel: change.orchestratorModel ?? was.orchestratorModel,
          plannerThinkingEffort: change.plannerThinkingEffort ?? was.plannerThinkingEffort,
        });
        settings = { ...settings, ...own };
      }
      return held('settings.update', ok({ ...settings, ...own }));
    },
    'sessions.load': (params) => ok({ ok: true, plan: surfacePlan([]), goal: `Goal of ${String(params?.id)}` }),
    'plans.converseStart': (params) => ok({ ok: true, sessionId: String(params?.sessionId), turnId: 'turn-1' }),
    'runners.setEnabled': (params, body) => {
      const out = options.signedOutIn;
      const { enabled, sessionId } = body as { enabled: boolean; sessionId?: string };
      if (out && params?.id === out.runner && params.workspace === out.workspace && enabled) {
        return held('runners.setEnabled', { ok: false, status: 409, error: out.error, data: { error: out.error } });
      }
      // Applied as it answers: a held write is one the daemon has not made yet.
      // A held session's list changes, and the default follows it (ADR-0086).
      const apply = () => {
        const own = runnerLists.get(String(sessionId ?? ''));
        if (own) {
          const next = enabled ? [...new Set([...own, String(params?.id)])] : own.filter((id) => id !== params?.id);
          runnerLists.set(String(sessionId), next);
          runners = { ...runners, runners: runners.runners.map((runner) => ({ ...runner, enabled: next.includes(String(runner.id)) })) };
        } else {
          runners = { ...runners, runners: runners.runners.map((runner) => (runner.id === params?.id ? { ...runner, enabled } : runner)) };
        }
        return ok({ ok: true });
      };
      const answer = held('runners.setEnabled', null);
      return answer === null ? apply() : answer.then(apply);
    },
  });
  let prefs = { theme, layouts: {}, notifications: true, keepRunningInTray: false, settingsAdvancedOpen: options.advancedOpen ?? false, editorCommand: '' };
  const get = vi.fn(() => options.hang === 'prefs' ? never() : Promise.resolve(prefs));
  const set = vi.fn(async (key: string, value: unknown) => {
    prefs = { ...prefs, [key]: value };
    return prefs;
  });
  Object.assign(window.ordewell, { prefs: { get, set } });
  const hold = (route: Held): void => { holding.add(route); };
  const release = async (route: Held): Promise<void> => {
    holding.delete(route);
    const due = waiting.filter((call) => call.route === route);
    for (const call of due) waiting.splice(waiting.indexOf(call), 1);
    await act(async () => { for (const call of due) call.answer(); });
  };
  return { daemon, prefs: { get, set }, hold, release };
}

async function mount(theme: 'system' | 'light' | 'dark' = 'dark', options: WorldOptions = {}): Promise<{ store: FrameStore; w: World }> {
  const w = world(theme, options);
  const store = new FrameStore({ workspace: WORKSPACE, platform: options.platform ?? 'linux' });
  offs.push(registerFrameCommands(store), register(store.api));
  render(<FrameProvider value={store}><Frame daemon={{ state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } }} /></FrameProvider>);
  act(() => store.api.openTab({ kind: 'settings', id: 'settings', title: 'Settings' }));
  return { store, w };
}

describe('the Settings view', () => {
  it('hides trace export when an older daemon omits it', async () => {
    await mount();
    expect(await screen.findByRole('heading', { name: 'Run' })).toBeInTheDocument();
    expect(screen.queryByText(/Send .*traces to/)).toBeNull();
  });

  it('keeps the port and path when switched off and validates edits', async () => {
    const { w } = await mount('dark', { settings: {
      autonomousMode: DEFAULT_AUTONOMOUS_MODE, maxParallel: DEFAULT_MAX_PARALLEL,
      traces: { enabled: false, port: 14318, path: '/collector' },
    } });
    const toggle = await screen.findByRole('checkbox', { name: 'Send run traces to a local receiver' });
    expect(screen.queryByLabelText('Path')).toBeNull();
    fireEvent.click(toggle);
    const port = await screen.findByRole('textbox', { name: /^Port/ });
    expect(port).toHaveValue('14318');
    fireEvent.change(port, { target: { value: '0' } });
    fireEvent.blur(port);
    expect(port).toHaveAttribute('aria-invalid', 'true');
    expect(w.daemon.calls('settings.update')).toHaveLength(1);
    fireEvent.change(port, { target: { value: '' } });
    fireEvent.blur(port);
    await waitFor(() => expect(port).toHaveValue('4318'));
    const path = screen.getByLabelText('Path');
    fireEvent.change(path, { target: { value: '//host' } });
    fireEvent.blur(path);
    expect(screen.getByRole('alert')).toHaveTextContent('single slash');
    fireEvent.change(path, { target: { value: '/elsewhere' } });
    fireEvent.blur(path);
    await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ env: { ORDEWELL_TRACES_PATH: '/elsewhere' } }));
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByLabelText('Path')).toBeNull());
    fireEvent.click(toggle);
    expect(await screen.findByLabelText('Path')).toHaveValue('/elsewhere');
    fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({
      env: { ORDEWELL_TRACES: 'false', ORDEWELL_TRACES_PORT: '4318', ORDEWELL_TRACES_PATH: '/v1/traces' },
    });
  });

  it('shows settings while models are still loading and settles that region with Retry on failure', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mount('dark', { hang: 'models' });
    expect(await screen.findByRole('heading', { name: 'Run' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Parallel tasks/ })).toBeEnabled();
    expect(screen.getByRole('combobox', { name: 'Planner' })).toBeEnabled();
    expect(screen.getByText('Loading models…').closest('[role="status"]')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText(/No models/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(SETTINGS_TIMEOUT_MS + 1));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load models");
    expect(screen.getByRole('button', { name: 'Retry models' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Run' })).toBeInTheDocument();
  });

  // This window's own saves come back as a change too (ADR-0084 M8): a loading line would move the rows under the pointer.
  it('reads another client\'s change without a loading line', async () => {
    const { w } = await mount();
    await screen.findByRole('checkbox', { name: /Claude Code/ });
    await waitFor(() => expect(screen.queryByText(/(Loading|Refreshing) models…/)).toBeNull());
    const reads = w.daemon.calls('models.list').length;
    w.daemon.answers['models.list'] = () => new Promise(() => undefined);
    w.daemon.answers['settings.get'] = () => ok({ ...SETTINGS, maxParallel: 7 });
    const host = daemonHost(WORKSPACE);

    await act(async () => { w.daemon.push(host.sessionId, { type: 'settings_changed' }); });

    await waitFor(() => expect(screen.getByRole('textbox', { name: /Parallel tasks/ })).toHaveValue('7'));
    expect(w.daemon.calls('models.list').length).toBeGreaterThan(reads);
    expect(screen.queryByText(/(Loading|Refreshing) models…/)).toBeNull();
  });

  it('draws the planner, the runners and the run rules the daemon holds', async () => {
    await mount();
    expect(await screen.findByRole('heading', { name: 'Planner' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Planner' })).toHaveValue('claude-code');
    expect(screen.getByRole('combobox', { name: 'Planner model' })).toHaveValue('claude-sonnet');
    expect(screen.getByRole('checkbox', { name: /Claude Code/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Codex/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Guarded' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('textbox', { name: /Parallel tasks/ })).toHaveValue('3');
  });

  it('offers an OpenCode planner model\'s thinking efforts, and none for a model without variants', async () => {
    const opencodeModels = [
      {
        modelId: 'opencode-go/deepseek-v4.1-flash',
        modelLabel: 'DeepSeek V4.1 Flash 1017',
        variants: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }, { id: 'max', label: 'Max' }],
      },
      { modelId: 'opencode-go/mimo-v2.6-pro', modelLabel: 'MiMo-V2.6-Pro', variants: [] },
    ];
    await mount('dark', {
      settings: { aiProvider: 'opencode', orchestratorModel: 'opencode-go/deepseek-v4.1-flash' },
      runners: { runners: [...RUNNERS.runners, { id: 'opencode', name: 'OpenCode', enabled: true, usable: true }] },
      models: { modelsByRunner: { ...MODELS_BY_RUNNER, opencode: opencodeModels } },
    });

    const model = await screen.findByRole('combobox', { name: 'Planner model' });
    expect(model).toHaveValue('opencode-go/deepseek-v4.1-flash');
    const effort = await screen.findByRole('combobox', { name: 'Thinking effort' });
    expect(within(effort).getAllByRole('option').map((option) => option.getAttribute('value'))).toEqual(['', 'low', 'high', 'max']);

    // A model with no levels still gets no effort control: nothing is invented.
    fireEvent.change(model, { target: { value: 'opencode-go/mimo-v2.6-pro' } });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Planner model' })).toHaveValue('opencode-go/mimo-v2.6-pro'));
    expect(screen.queryByRole('combobox', { name: 'Thinking effort' })).not.toBeInTheDocument();
  });

  describe('a model id typed for the planner (#483)', () => {
    const modelWrites = (w: World) => w.daemon.calls('settings.update')
      .map(([, body]) => body as { env?: Record<string, string>; orchestratorModel?: string })
      .filter((body) => body.orchestratorModel !== undefined);

    it('is taken for a provider with no model list, under its prefix, and shown as the planner model once saved', async () => {
      const { w } = await mount('dark', {
        sessions: { s1: { aiProvider: 'doubao' as SettingsResponse['aiProvider'], orchestratorModel: '', plannerThinkingEffort: '' } },
        models: { orchestratorModels: [], providers: ['doubao'] },
      });
      await screen.findByRole('combobox', { name: 'Planner model' });
      await act(() => daemonHost(WORKSPACE).open('s1'));
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Planner' })).toHaveValue('doubao'));

      fireEvent.change(screen.getByRole('textbox', { name: 'Planner model id' }), { target: { value: ' ep-20260101-abcde ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Use model id' }));

      await waitFor(() => expect(modelWrites(w)).toMatchObject([{ sessionId: 's1', env: { AI_PROVIDER: 'doubao' }, orchestratorModel: 'doubao:ep-20260101-abcde' }]));
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Planner model' })).toHaveValue('doubao:ep-20260101-abcde'));
      expect(screen.getByRole('textbox', { name: 'Planner model id' })).toHaveValue('');
    });

    it('is taken for a coding agent too, as typed, with Enter in the box', async () => {
      const { w } = await mount('dark', { sessions: { s1: { aiProvider: 'claude-code', orchestratorModel: 'claude-sonnet', plannerThinkingEffort: '' } } });
      await screen.findByRole('combobox', { name: 'Planner model' });
      await act(() => daemonHost(WORKSPACE).open('s1'));

      // A planner with a list shows only its select until the user asks to type an id.
      expect(screen.queryByRole('textbox', { name: 'Planner model id' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Other model id…' }));
      const box = screen.getByRole('textbox', { name: 'Planner model id' });
      expect(box).toHaveFocus();
      fireEvent.change(box, { target: { value: 'claude-opus-9' } });
      fireEvent.keyDown(box, { key: 'Enter' });

      await waitFor(() => expect(modelWrites(w)).toMatchObject([{ sessionId: 's1', env: { AI_PROVIDER: 'claude-code' }, orchestratorModel: 'claude-opus-9' }]));
    });

    it('stays in the box when the computer did not take it', async () => {
      await mount('dark', { sessions: { s1: { aiProvider: 'claude-code', orchestratorModel: 'claude-sonnet', plannerThinkingEffort: '' } }, refuse: 'The settings file could not be written.' });
      await screen.findByRole('combobox', { name: 'Planner model' });
      await act(() => daemonHost(WORKSPACE).open('s1'));
      fireEvent.click(screen.getByRole('button', { name: 'Other model id…' }));
      const box = screen.getByRole('textbox', { name: 'Planner model id' });
      fireEvent.change(box, { target: { value: 'claude-opus-9' } });
      await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });

      expect(await screen.findByText('The settings file could not be written.')).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Planner model id' })).toHaveValue('claude-opus-9');
    });

    it('writes nothing for a blank box', async () => {
      const { w } = await mount();
      await screen.findByRole('combobox', { name: 'Planner model' });
      fireEvent.click(screen.getByRole('button', { name: 'Other model id…' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Planner model id' }), { target: { value: '   ' } });
      expect(screen.getByRole('button', { name: 'Use model id' })).toBeDisabled();
      expect(modelWrites(w)).toEqual([]);
    });
  });

  // An agent with no model picked plans with its own default (F6): the select names that choice, not a blank.
  it('names an agent planner\'s missing model as the agent\'s own default', async () => {
    await mount('dark', { settings: { orchestratorModel: '' } });
    const model = await screen.findByRole('combobox', { name: 'Planner model' });
    expect(model).toHaveValue('');
    expect(within(model).getByRole('option', { name: 'Agent default' })).toBeInTheDocument();
  });

  it('offers a planner only what it can start, shows a saved model it cannot as such, and says why', async () => {
    const refusal = 'Kimi Code plans in Ordewell only on a provider key Ordewell holds. Save one with /key-set.';
    const kimi = [
      { modelId: 'sign-in:kimi-code/k2', modelLabel: 'kimi k2', variants: [], plannerRefusal: refusal },
      { modelId: 'moonshotai/kimi-k3', modelLabel: 'Kimi K3', variants: [] },
    ];
    const { w } = await mount('dark', {
      settings: { aiProvider: 'kimi-code', orchestratorModel: 'sign-in:kimi-code/k2' },
      runners: { runners: [...RUNNERS.runners, { id: 'kimi-code', name: 'Kimi Code', enabled: true, usable: true }] },
      models: { modelsByRunner: { ...MODELS_BY_RUNNER, 'kimi-code': kimi } },
    });

    const model = await screen.findByRole('combobox', { name: 'Planner model' });
    await waitFor(() => expect(within(model).getAllByRole('option').map((option) => option.textContent)).toEqual(['kimi k2 (cannot plan)', 'Kimi K3']));
    expect(model).toHaveValue('sign-in:kimi-code/k2');
    expect(screen.getByText(`The saved planner model sign-in:kimi-code/k2 cannot plan. ${refusal}`)).toBeInTheDocument();
    expect(w.daemon.calls('settings.update')).toHaveLength(0);
  });

  // Bug: a vendor planner was offered every configured vendor's models, so a pick paired Anthropic with an OpenRouter slug.
  it('offers a vendor planner its own models alone, and saves a pick with the planner it was listed for (ADR-0009)', async () => {
    const { w } = await mount('dark', {
      settings: { aiProvider: 'anthropic', orchestratorModel: 'anthropic:claude-sonnet-4-5' },
      sessions: { s1: { aiProvider: 'anthropic', orchestratorModel: 'anthropic:claude-sonnet-4-5', plannerThinkingEffort: '' } },
      models: {
        orchestratorModels: [
          { id: 'openai/gpt-5', label: 'GPT-5', provider: 'openai', apiProvider: 'openrouter' },
          { id: 'anthropic:claude-sonnet-4-5', label: 'Claude Sonnet 4.5', provider: 'anthropic', apiProvider: 'anthropic' },
          { id: 'anthropic:claude-opus-4-1', label: 'Claude Opus 4.1', provider: 'anthropic', apiProvider: 'anthropic' },
        ],
      },
    });

    await screen.findByRole('combobox', { name: 'Planner model' });
    await act(() => daemonHost(WORKSPACE).open('s1'));
    const model = screen.getByRole('combobox', { name: 'Planner model' });
    await waitFor(() => expect(within(model).getAllByRole('option').map((option) => option.getAttribute('value')))
      .toEqual(['anthropic:claude-sonnet-4-5', 'anthropic:claude-opus-4-1']));

    fireEvent.change(model, { target: { value: 'anthropic:claude-opus-4-1' } });
    await waitFor(() => expect(w.daemon.calls('settings.update').map(([, body]) => body)).toEqual([
      expect.objectContaining({ sessionId: 's1', env: { AI_PROVIDER: 'anthropic' }, orchestratorModel: 'anthropic:claude-opus-4-1' }),
    ]));
  });

  it('marks a saved sign-in model its runner no longer lists', async () => {
    await mount('dark', {
      settings: { aiProvider: 'kimi-code', orchestratorModel: 'sign-in:kimi-code/gone' },
      runners: { runners: [...RUNNERS.runners, { id: 'kimi-code', name: 'Kimi Code', enabled: true, usable: true }] },
      models: { modelsByRunner: { ...MODELS_BY_RUNNER, 'kimi-code': [{ modelId: 'moonshotai/kimi-k3', modelLabel: 'Kimi K3', variants: [] }] } },
    });

    const model = await screen.findByRole('combobox', { name: 'Planner model' });
    await waitFor(() => expect(within(model).getAllByRole('option').map((option) => option.textContent)).toEqual(['sign-in:kimi-code/gone (cannot plan)', 'Kimi K3']));
    expect(screen.getByText('The saved planner model sign-in:kimi-code/gone cannot plan. Kimi Code plans only on an OpenAI-compatible provider key saved in Ordewell, not on its own sign-in. Pick a model on that key, or save one with /key-set.')).toBeInTheDocument();
  });

  it('says why a planner has no model to choose, though its runner still lists some for tasks', async () => {
    const refusal = 'Kimi Code plans in Ordewell only on a provider key Ordewell holds. Save one with /key-set.';
    await mount('dark', {
      settings: { aiProvider: 'kimi-code', orchestratorModel: '' },
      runners: { runners: [...RUNNERS.runners, { id: 'kimi-code', name: 'Kimi Code', enabled: true, usable: true }] },
      models: {
        modelsByRunner: { ...MODELS_BY_RUNNER, 'kimi-code': [{ modelId: 'sign-in:kimi-code/k2', modelLabel: 'kimi k2', variants: [], plannerRefusal: refusal }] },
        plannerErrors: { 'kimi-code': refusal },
      },
    });

    expect(await screen.findByText(refusal)).toBeInTheDocument();
    const model = screen.getByRole('combobox', { name: 'Planner model' });
    // No "Agent default" beside a reason that says to save a key: there is nothing for it to start.
    expect(within(model).getAllByRole('option').map((option) => option.textContent)).toEqual(['No model to choose']);
  });

  it('re-detects the catalog after the planner changes, so the chat follows it', async () => {
    const { w } = await mount();
    const planner = await screen.findByRole('combobox', { name: 'Planner' });
    const before = w.daemon.calls('runners.list').length;

    fireEvent.change(planner, { target: { value: 'codex' } });

    await waitFor(() => expect(w.daemon.calls('runners.list').length).toBeGreaterThan(before));
    await waitFor(() => expect(daemonHost(WORKSPACE).getSnapshot().state.planner.provider).toBe('codex'));
  });

  it('lists every planner core ships, keeping an unavailable agent with its reason', async () => {
    await mount();
    const planner = await screen.findByRole('combobox', { name: 'Planner' });
    const options = within(planner).getAllByRole('option');
    expect(options.map((option) => option.getAttribute('value'))).toEqual([
      'claude-code', 'codex', 'opencode', 'pi', 'copilot-cli', 'qwen-code', 'cline', 'gemini-cli', 'cursor-agent', 'goose', 'antigravity-cli', 'deepseek-harness', 'grok-build', 'kimi-code', 'openrouter',
    ]);
    const qwen = options.find((option) => option.getAttribute('value') === 'qwen-code') as HTMLOptionElement;
    expect(qwen).toBeDisabled();
    expect(qwen).toHaveTextContent('Qwen Code — not available');
    expect(screen.getByText(/Qwen Code — not available/)).toBeInTheDocument();
  });

  it('carries each runner\'s login state and why an unavailable one cannot be used', async () => {
    await mount();
    await screen.findByRole('heading', { name: 'Runners' });
    const codex = screen.getByRole('checkbox', { name: /Codex/ }).closest('li') as HTMLElement;
    expect(codex).toHaveTextContent('Signed out');
    const qwenCheckbox = screen.getByRole('checkbox', { name: /Qwen Code/ });
    expect(qwenCheckbox).toBeDisabled();
    expect(qwenCheckbox.closest('li')).toHaveTextContent('Not installed');
    // One line under the heading says what to do for every such row.
    expect(screen.getAllByText(/Not installed\? Install the agent, then Refresh\./)).toHaveLength(1);
  });

  it('shows a runner\'s own model error in its allowlist, not "lists no models"', async () => {
    const reason = 'Qwen Code is not signed in. Run qwen and sign in there.';
    const { w } = await mount('dark', {
      runners: {
        runners: [
          { id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-in' } },
          { id: 'qwen-code', name: 'Qwen Code', enabled: true, auth: { state: 'signed-out' } },
        ],
      },
      models: { runnerErrors: { 'qwen-code': reason } },
    });
    await screen.findByRole('heading', { name: 'Runners' });
    const row = screen.getByRole('checkbox', { name: /Qwen Code/ }).closest('li') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Edit Qwen Code models' }));
    expect(within(row).getByText(reason)).toBeInTheDocument();
    expect(within(row).queryByText('Qwen Code lists no models.')).toBeNull();
    expect(w.daemon.calls('models.list')).not.toHaveLength(0);
  });

  it('re-reads every runner and catalog from the header Refresh, and on window focus, throttled', async () => {
    const { w } = await mount();
    await screen.findByRole('checkbox', { name: /Codex/ });
    const before = w.daemon.calls('runners.list').length;

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(w.daemon.calls('runners.list')).toHaveLength(before + 1));
    const afterRefresh = w.daemon.calls('runners.list').length;

    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(w.daemon.calls('runners.list')).toHaveLength(afterRefresh + 1));

    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(w.daemon.calls('runners.list')).toHaveLength(afterRefresh + 1);
    expect(w.daemon.calls('models.list')).toHaveLength(afterRefresh + 1);
  });

  // Opening and a window's focus read what the daemon's probes hold; only the
  // user's Refresh asks every agent again, which takes seconds on a real host.
  it('asks the agents afresh only on Refresh', async () => {
    const { w } = await mount();
    await screen.findByRole('checkbox', { name: /Codex/ });
    // The open session named too, whose own list says which are on (ADR-0086).
    const { sessionId } = daemonHost(WORKSPACE);
    expect(w.daemon.calls('runners.list').at(-1)?.[0]).toEqual({ workspace: WORKSPACE, sessionId, cached: '1' });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(w.daemon.calls('runners.list').at(-1)?.[0]).toEqual({ workspace: WORKSPACE, sessionId }));

    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(w.daemon.calls('runners.list').at(-1)?.[0]).toEqual({ workspace: WORKSPACE, sessionId, cached: '1' }));
  });

  it('has every runner asked for its models again only on Refresh', async () => {
    const { w } = await mount();
    await screen.findByRole('checkbox', { name: /Codex/ });
    // The open session named too, whose planner model the catalog answers with (ADR-0085).
    const { sessionId } = daemonHost(WORKSPACE);
    expect(w.daemon.calls('models.list').at(-1)?.[0]).toEqual({ workspace: WORKSPACE, partial: '1', sessionId });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(w.daemon.calls('models.list').at(-1)?.[0]).toEqual({ workspace: WORKSPACE, partial: '1', refresh: '1', sessionId }));
  });

  it('shows the runners that answered while a slow one is still asked, then its models by itself', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { w } = await mount('dark', {
      models: { modelsByRunner: { 'claude-code': MODELS_BY_RUNNER['claude-code'], codex: [] }, pendingRunners: ['codex'] },
    });
    const codex = (await screen.findByRole('checkbox', { name: /Codex/ })).closest('li') as HTMLElement;
    const claude = screen.getByRole('checkbox', { name: /Claude Code/ }).closest('li') as HTMLElement;

    await waitFor(() => expect(within(claude).getByRole('button', { name: 'Edit Claude Code models' })).toBeInTheDocument());
    expect(within(codex).getByText('Loading Codex models…')).toBeInTheDocument();

    w.daemon.answers['models.list'] = ok(MODELS);
    await act(() => vi.advanceTimersByTimeAsync(CATALOG_POLL_MS));

    await waitFor(() => expect(within(codex).queryByText('Loading Codex models…')).toBeNull());
    expect(within(codex).getByRole('button', { name: 'Edit Codex models' })).toBeInTheDocument();
  });

  it('never stays on "Loading…": a settings read that does not answer times out into the error and Retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    await mount('dark', { hang: 'settings' });
    await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_TIMEOUT_MS + 1_000); });
    expect(screen.getByText('Settings could not be loaded')).toBeInTheDocument();
    expect(screen.getByText(`the daemon did not answer with its settings within ${SETTINGS_TIMEOUT_MS / 1000} seconds`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('opens on the settings and preferences alone, the runners checking in their own place', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mount('dark', { hang: 'runners' });
    expect(await screen.findByRole('heading', { name: 'Run' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Planner' })).toHaveValue('claude-code');
    expect(screen.getByText('Checking coding agents…')).toBeInTheDocument();
    // No row is drawn as not installed before the daemon has said.
    expect(screen.queryByRole('checkbox', { name: /Codex/ })).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(SETTINGS_TIMEOUT_MS + 1));
    const runners = screen.getByRole('heading', { name: 'Runners' }).closest('section') as HTMLElement;
    expect(within(runners).getByRole('alert')).toHaveTextContent(`Couldn't load coding agents: the daemon did not answer with its coding agents within ${SETTINGS_TIMEOUT_MS / 1000} seconds`);
    expect(within(runners).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Run' })).toBeInTheDocument();
  });

  // The accounts are drawn with the rows they sit under, so only the runners wait for them.
  it('opens the page without waiting for the accounts', async () => {
    await mount('dark', { hang: 'accounts' });
    expect(await screen.findByRole('heading', { name: 'Run' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Planner' })).toBeInTheDocument();
    expect(screen.getByText('Checking coding agents…')).toBeInTheDocument();
  });

  it('saves autonomy, a run rule, the parallel limit, and a runner through their routes', async () => {    const { w } = await mount();
    await screen.findByRole('heading', { name: 'Planner' });
    // A session the daemon holds: a new session's list is held until its first message (ADR-0086).
    await act(() => daemonHost(WORKSPACE).open('s1'));

    fireEvent.click(screen.getByRole('button', { name: 'Full' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Full' })).toHaveAttribute('aria-pressed', 'true'));
    expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ autonomousMode: true, workspace: WORKSPACE });

    fireEvent.click(screen.getByRole('checkbox', { name: /Merge at gates automatically/ }));
    await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { mergeAtGatesAutomatically: true } }));

    const parallel = screen.getByRole('textbox', { name: /Parallel tasks/ });
    fireEvent.change(parallel, { target: { value: '4' } });
    expect(screen.getByText(/^Up to 4 tasks at once in each run\. .*scripts that only wait outside the checkout don't\.$/)).toBeInTheDocument();
    fireEvent.blur(parallel);
    await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ env: { ORDEWELL_MAX_PARALLEL: '4' } }));

    fireEvent.click(screen.getByRole('checkbox', { name: /Codex/ }));
    await waitFor(() => expect(w.daemon.calls('runners.setEnabled')).toContainEqual([{ id: 'codex', workspace: WORKSPACE }, { enabled: true, sessionId: 's1' }]));
  });

  it('asks before the supervisor may act or autorun turns on, as the chat\'s Run block does, and Cancel saves nothing', async () => {
    const { w } = await mount();
    const supervisor = await screen.findByRole('combobox', { name: 'Supervisor' });

    fireEvent.change(supervisor, { target: { value: 'act' } });
    expect(await screen.findByText('Let the supervisor act?')).toBeInTheDocument();
    expect(w.daemon.calls('settings.update')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Let the supervisor act?')).toBeNull());
    expect(w.daemon.calls('settings.update')).toHaveLength(0);
    expect(supervisor).toHaveValue(RUN_SETTINGS_DEFAULTS.supervisorLevel);

    fireEvent.click(screen.getByRole('checkbox', { name: /Autorun/ }));
    expect(await screen.findByText('Start plans without review?')).toBeInTheDocument();
    expect(w.daemon.calls('settings.update')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Turn autorun on' }));
    await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { autorun: true }, workspace: WORKSPACE }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /Autorun/ })).toBeChecked());
  });

  it('tells every chat the run settings it saved, so the Run block and the approval note follow', async () => {
    await mount();
    await screen.findByRole('heading', { name: 'Run' });

    fireEvent.click(screen.getByRole('button', { name: 'Full' }));
    await waitFor(() => expect(daemonHost(WORKSPACE).getSnapshot().state.runSettings?.autonomous).toBe(true));

    fireEvent.click(screen.getByRole('checkbox', { name: /Merge at gates automatically/ }));
    await waitFor(() => expect(daemonHost(WORKSPACE).getSnapshot().state.runSettings?.run.mergeAtGatesAutomatically).toBe(true));

    const parallel = screen.getByRole('textbox', { name: /Parallel tasks/ });
    fireEvent.change(parallel, { target: { value: '5' } });
    fireEvent.blur(parallel);
    await waitFor(() => expect(daemonHost(WORKSPACE).getSnapshot().state.runSettings?.maxParallel).toBe(5));
  });

  it('switches a runner on for the window\'s workspace, so a runner signed out there is refused and goes back off', async () => {
    const error = 'Codex is signed out. Run codex login, then try again.';
    const { w } = await mount('dark', { signedOutIn: { runner: 'codex', workspace: WORKSPACE, error } });
    await screen.findByRole('checkbox', { name: /Codex/ });
    await act(() => daemonHost(WORKSPACE).open('s1'));
    const codex = await screen.findByRole('checkbox', { name: /Codex/ });
    w.hold('runners.setEnabled');

    fireEvent.click(codex);
    expect(codex).toBeChecked();
    await w.release('runners.setEnabled');

    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(w.daemon.calls('runners.setEnabled')).toEqual([[{ id: 'codex', workspace: WORKSPACE }, { enabled: true, sessionId: 's1' }]]);
    expect(codex).not.toBeChecked();
    expect(codex).toBeEnabled();
  });

  it('shows a toggle at once and saves it with one write, reading no runner list', async () => {
    const { w } = await mount();
    await screen.findByRole('checkbox', { name: /Codex/ });
    await act(() => daemonHost(WORKSPACE).open('s1'));
    await waitFor(() => expect(screen.queryByText('Checking coding agents…')).toBeNull());
    const codex = await screen.findByRole('checkbox', { name: /Codex/ });
    const lists = w.daemon.calls('runners.list').length;
    w.hold('runners.setEnabled');

    fireEvent.click(codex);
    expect(codex).toBeChecked();
    // Held still while its write is out, so a second click cannot race it.
    expect(codex).toBeDisabled();
    expect(screen.queryByText('Saving…')).toBeNull();
    await w.release('runners.setEnabled');

    expect(codex).toBeChecked();
    expect(codex).toBeEnabled();
    expect(w.daemon.calls('runners.setEnabled')).toEqual([[{ id: 'codex', workspace: WORKSPACE }, { enabled: true, sessionId: 's1' }]]);
    expect(w.daemon.calls('runners.list')).toHaveLength(lists);
  });

  // A host with no agent installed lists none: its not-installed rows are
  // still what the daemon said, and a re-read keeps them while it is out.
  it('keeps the rows of a host with no agent installed while a focus re-read is out', async () => {
    const { w } = await mount('dark', { runners: { runners: [] } });
    await screen.findByRole('checkbox', { name: /Codex/ });
    const lists = w.daemon.calls('runners.list').length;
    w.hold('runners.list');
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(w.daemon.calls('runners.list')).toHaveLength(lists + 1));

    expect(screen.getByRole('checkbox', { name: /Codex/ })).toBeInTheDocument();
    expect(screen.queryByText('Checking coding agents…')).toBeNull();
    await w.release('runners.list');
  });

  // A read asked for after the click can still carry the daemon's old value
  // while the write is out: the row the user set stays as set.
  it('keeps a toggle while its write is out when a re-read asked for after it answers first', async () => {
    const { w } = await mount();
    // A daemon write, as in a session the daemon holds: a new session's list is held until its first message (ADR-0086).
    await screen.findByRole('checkbox', { name: /Codex/ });
    await act(() => daemonHost(WORKSPACE).open('s1'));
    await waitFor(() => expect(screen.queryByText('Checking coding agents…')).toBeNull());
    const codex = await screen.findByRole('checkbox', { name: /Codex/ });
    const lists = w.daemon.calls('runners.list').length;
    w.hold('runners.setEnabled');
    fireEvent.click(codex);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(w.daemon.calls('runners.list')).toHaveLength(lists + 1));
    await waitFor(() => expect(screen.queryByText('Checking coding agents…')).toBeNull());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    expect(codex).toBeChecked();
    await w.release('runners.setEnabled');
    expect(codex).toBeChecked();
    expect(codex).toBeEnabled();
  });

  it('keeps a toggle when a runner list asked for before it answers after it', async () => {
    const { w } = await mount();
    // A daemon write, as in a session the daemon holds: a new session's list is held until its first message (ADR-0086).
    await screen.findByRole('checkbox', { name: /Codex/ });
    await act(() => daemonHost(WORKSPACE).open('s1'));
    await waitFor(() => expect(screen.queryByText('Checking coding agents…')).toBeNull());
    const codex = await screen.findByRole('checkbox', { name: /Codex/ });
    const lists = w.daemon.calls('runners.list').length;
    w.hold('runners.list');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(w.daemon.calls('runners.list')).toHaveLength(lists + 1));

    fireEvent.click(codex);
    await waitFor(() => expect(codex).toBeEnabled());
    await w.release('runners.list');

    expect(codex).toBeChecked();
    // The list's other news is still taken.
    expect(screen.getByRole('checkbox', { name: /Claude Code/ })).toBeChecked();
  });

  it('words each signed-out runner as core does, and its Log in asks the session host', async () => {
    await mount();
    await screen.findByRole('heading', { name: 'Planner' });
    const row = screen.getByRole('checkbox', { name: /Codex/ }).closest('li') as HTMLElement;
    expect(row).toHaveTextContent('Sign in with /login codex, or run codex login.');

    const handle = vi.spyOn(daemonHost(WORKSPACE), 'handle');
    fireEvent.click(within(row).getByRole('button', { name: 'Log in' }));
    await waitFor(() => expect(handle).toHaveBeenCalledWith({ type: 'loginPlanner', runner: 'codex' }));
  });

  it('says a Cline with no key Ordewell can hand it needs one, and its Set up runs the same login through the host (ADR-0060)', async () => {
    // The row the daemon really sends for a Cline whose hook found no key.
    const keyless = { runner: 'cline', label: 'Cline', login: ['cline', 'auth'], needsKey: true };
    await mount('dark', {
      runners: {
        runners: [...RUNNERS.runners, {
          id: 'cline', name: 'Cline', enabled: true,
          auth: { state: 'signed-out', detail: 'no provider key', loginCommand: ['cline', 'auth'], signIn: keyless },
          readiness: { kind: 'blocked', why: 'no-credential', signIn: keyless },
        }],
        orchestratorModel: 'claude-sonnet',
      },
    });
    await screen.findByRole('heading', { name: 'Planner' });
    const row = screen.getByRole('checkbox', { name: /Cline/ }).closest('li') as HTMLElement;
    expect(row).toHaveTextContent('API key needed · Set it up with /login cline, or run cline auth, and choose an API provider and enter its key; an account sign-in alone is not enough.');
    expect(row).not.toHaveTextContent('Signed out');
    expect(within(row).queryByRole('button', { name: 'Log in' })).toBeNull();

    const handle = vi.spyOn(daemonHost(WORKSPACE), 'handle');
    fireEvent.click(within(row).getByRole('button', { name: 'Set up Cline' }));
    await waitFor(() => expect(handle).toHaveBeenCalledWith({ type: 'loginPlanner', runner: 'cline' }));
  });

  it('offers Set API key on a key-based runner, through the same host', async () => {
    await mount();
    await screen.findByRole('heading', { name: 'Planner' });
    const row = screen.getByRole('checkbox', { name: /Gemini CLI/ }).closest('li') as HTMLElement;
    expect(row).toHaveTextContent('Run /key-set and choose Google Gemini to hand it a key.');

    const key = vi.spyOn(daemonHost(WORKSPACE), 'enterApiKey').mockResolvedValue(false);
    fireEvent.click(within(row).getByRole('button', { name: 'Set API key…' }));
    await waitFor(() => expect(key).toHaveBeenCalledWith('google', 'Gemini CLI'));
  });

  it('opens the key entry for any provider from the Runners header, since a provider with no key has no row', async () => {
    await mount();
    const heading = await screen.findByRole('heading', { name: 'Runners' });
    const key = vi.spyOn(daemonHost(WORKSPACE), 'enterApiKey').mockResolvedValue(false);
    const head = heading.closest('.settings-section-head') as HTMLElement;
    fireEvent.click(within(head).getByRole('button', { name: 'Set API key…' }));
    await waitFor(() => expect(key).toHaveBeenCalledWith());
  });

  describe('the open session\'s planner (ADR-0085)', () => {
    const SESSIONS = () => ({
      s1: { aiProvider: 'codex', orchestratorModel: 'o3', plannerThinkingEffort: '' } as Partial<SettingsResponse>,
      s2: { aiProvider: 'claude-code', orchestratorModel: 'claude-opus', plannerThinkingEffort: '' } as Partial<SettingsResponse>,
    });
    const plannerShown = () => [
      (screen.getByRole('combobox', { name: 'Planner' }) as HTMLSelectElement).value,
      (screen.getByRole('combobox', { name: 'Planner model' }) as HTMLSelectElement).value,
    ];
    const plannerWrites = (w: World) => w.daemon.calls('settings.update')
      .map(([, body]) => body as { sessionId?: string; env?: Record<string, string>; orchestratorModel?: string })
      .filter((body) => body.env?.AI_PROVIDER !== undefined || body.orchestratorModel !== undefined);

    it('shows the open session\'s planner, and again after a switch', async () => {
      await mount('dark', { sessions: SESSIONS() });
      const host = daemonHost(WORKSPACE);
      await screen.findByRole('combobox', { name: 'Planner' });

      await act(() => host.open('s1'));
      await waitFor(() => expect(plannerShown()).toEqual(['codex', 'o3']));
      await act(() => host.open('s2'));
      await waitFor(() => expect(plannerShown()).toEqual(['claude-code', 'claude-opus']));
      await act(() => host.open('s1'));
      await waitFor(() => expect(plannerShown()).toEqual(['codex', 'o3']));
    });

    it('saves a pick to the open session alone', async () => {
      const sessions = SESSIONS();
      const { w } = await mount('dark', { sessions });
      const host = daemonHost(WORKSPACE);
      await screen.findByRole('combobox', { name: 'Planner' });
      await act(() => host.open('s1'));
      await waitFor(() => expect(plannerShown()).toEqual(['codex', 'o3']));

      fireEvent.change(screen.getByRole('combobox', { name: 'Planner model' }), { target: { value: 'o4-mini' } });

      await waitFor(() => expect(plannerShown()).toEqual(['codex', 'o4-mini']));
      expect(plannerWrites(w).map((body) => body.sessionId)).toEqual(['s1']);
      expect(sessions.s2).toEqual({ aiProvider: 'claude-code', orchestratorModel: 'claude-opus', plannerThinkingEffort: '' });
    });

    it('never paints a pick\'s answer on a session the window switched to while it was out', async () => {
      const { w } = await mount('dark', { sessions: SESSIONS() });
      const host = daemonHost(WORKSPACE);
      await screen.findByRole('combobox', { name: 'Planner' });
      await act(() => host.open('s1'));
      await waitFor(() => expect(plannerShown()).toEqual(['codex', 'o3']));
      w.hold('settings.update');

      fireEvent.change(screen.getByRole('combobox', { name: 'Planner model' }), { target: { value: 'o4-mini' } });
      await waitFor(() => expect(plannerWrites(w).map((body) => body.sessionId)).toEqual(['s1']));
      await act(() => host.open('s2'));
      await waitFor(() => expect(plannerShown()).toEqual(['claude-code', 'claude-opus']));
      await w.release('settings.update');

      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(plannerShown()).toEqual(['claude-code', 'claude-opus']);
    });

    it('holds a new session\'s pick, shows it in the chat too, and starts the session with it', async () => {
      const { w } = await mount();
      const host = daemonHost(WORKSPACE);
      const planner = await screen.findByRole('combobox', { name: 'Planner' });
      expect(planner).toHaveValue('claude-code');

      fireEvent.change(planner, { target: { value: 'codex' } });

      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Planner' })).toHaveValue('codex'));
      await waitFor(() => expect(host.getSnapshot().state.planner.provider).toBe('codex'));
      expect(plannerWrites(w)).toEqual([]);
      await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));
      expect(w.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ planner: { provider: 'codex' } });
    });

    it('shows a pick the chat holds for a new session', async () => {
      const { w } = await mount();
      const host = daemonHost(WORKSPACE);
      await screen.findByRole('combobox', { name: 'Planner' });

      await act(() => host.handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }));

      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Planner' })).toHaveValue('codex'));
      expect(plannerWrites(w)).toEqual([]);
    });
  });

  describe('the open session\'s runners (ADR-0086)', () => {
    const LISTS = () => ({ s1: ['claude-code'], s2: ['claude-code', 'gemini-cli'] });
    const gemini = () => screen.getByRole('checkbox', { name: /Gemini CLI/ }) as HTMLInputElement;
    const settled = () => waitFor(() => expect(screen.queryByText('Checking coding agents…')).toBeNull());

    it('says the runners are the open session\'s, and the models each may offer every session\'s', async () => {
      await mount();
      await screen.findByRole('checkbox', { name: /Gemini CLI/ });

      expect(screen.queryByText(/Every surface shares them/)).toBeNull();
      expect(screen.getByText(/The planner, runners and run rules apply to this session and new ones\./)).toHaveTextContent(/runner models apply to every session on this computer\./);
      expect(screen.getByText(/The planner assigns tasks only to the ones switched on\. A provider's runner needs its API key\./)).toBeInTheDocument();
    });

    it('shows the open session\'s list, and again after a switch', async () => {
      await mount('dark', { runnerLists: LISTS() });
      const host = daemonHost(WORKSPACE);
      await screen.findByRole('checkbox', { name: /Gemini CLI/ });

      await act(() => host.open('s1'));
      await waitFor(() => expect(gemini().checked).toBe(false));
      await act(() => host.open('s2'));
      await waitFor(() => expect(gemini().checked).toBe(true));
      await act(() => host.open('s1'));
      await waitFor(() => expect(gemini().checked).toBe(false));
    });

    it('saves a switch to the open session alone', async () => {
      const { w } = await mount('dark', { runnerLists: LISTS() });
      const host = daemonHost(WORKSPACE);
      await screen.findByRole('checkbox', { name: /Gemini CLI/ });
      await act(() => host.open('s1'));
      await waitFor(() => expect(gemini().checked).toBe(false));

      fireEvent.click(gemini());

      await waitFor(() => expect(w.daemon.calls('runners.setEnabled')).toEqual([[{ id: 'gemini-cli', workspace: WORKSPACE }, { enabled: true, sessionId: 's1' }]]));
      await waitFor(() => expect(gemini()).toBeEnabled());
      expect(gemini().checked).toBe(true);
      await act(() => host.open('s2'));
      await act(() => host.open('s1'));
      await waitFor(() => expect(gemini().checked).toBe(true));
    });

    it('never paints a switch\'s answer on a session the window switched to while it was out', async () => {
      const { w } = await mount('dark', { runnerLists: LISTS() });
      const host = daemonHost(WORKSPACE);
      const claude = () => screen.getByRole('checkbox', { name: /Claude Code/ }) as HTMLInputElement;
      await screen.findByRole('checkbox', { name: /Claude Code/ });
      await act(() => host.open('s1'));
      await waitFor(() => expect(gemini().checked).toBe(false));
      w.hold('runners.setEnabled');

      fireEvent.click(claude());
      expect(claude().checked).toBe(false);
      await waitFor(() => expect(w.daemon.calls('runners.setEnabled')).toHaveLength(1));
      await act(() => host.open('s2'));
      // s1's click, its write still out, is not s2's: s2's row is drawn as s2 holds it, and free to click.
      await waitFor(() => expect(gemini().checked).toBe(true));
      expect(claude().checked).toBe(true);
      expect(claude()).toBeEnabled();
      await w.release('runners.setEnabled');
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

      expect(claude().checked).toBe(true);
      expect(claude()).toBeEnabled();
    });

    it('holds a new session\'s switch, shows it in the chat too, and starts the session with it', async () => {
      const { w } = await mount();
      const host = daemonHost(WORKSPACE);
      // The chat beside the Settings tab, which is what reads the pills' list.
      await act(() => host.handle({ type: 'ready' }));
      await screen.findByRole('checkbox', { name: /Gemini CLI/ });
      await settled();
      expect(gemini().checked).toBe(true);

      fireEvent.click(gemini());

      await waitFor(() => expect(gemini().checked).toBe(false));
      await waitFor(() => expect(gemini()).toBeEnabled());
      await waitFor(() => expect(host.getSnapshot().state.enabledRunnerIds).toEqual(['claude-code']));
      expect(w.daemon.calls('runners.setEnabled')).toEqual([]);
      await act(() => host.handle({ type: 'sendMessage', text: 'Add a parser', typed: true }));
      expect(w.daemon.calls('plans.converseStart')[0]?.[1]).toMatchObject({ enabledRunners: ['claude-code'] });
    });

    it('shows a switch the chat\'s pills hold for a new session', async () => {
      const { w } = await mount();
      const host = daemonHost(WORKSPACE);
      await screen.findByRole('checkbox', { name: /Gemini CLI/ });
      await settled();

      await act(() => host.handle({ type: 'setRunnerEnabled', runnerId: 'gemini-cli', enabled: false, requestId: 'r1' }));

      await waitFor(() => expect(gemini().checked).toBe(false));
      expect(w.daemon.calls('runners.setEnabled')).toEqual([]);
    });
  });

  describe('a provider runner (ADR-0070)', () => {
    const OPENROUTER_MODELS = [{ modelId: 'openrouter:google/gemini-flash', modelLabel: 'Gemini Flash', variants: [] }];
    const withProviderRunner = {
      runners: [...RUNNERS.runners, { id: 'openrouter', name: 'OpenRouter', enabled: true, auth: { state: 'signed-in' }, plans: false, provider: 'openrouter' }],
      orchestratorModel: 'claude-sonnet',
    };

    it('has a row of its own as the built-in runner on its key, with its models and no Log in', async () => {
      await mount('dark', { runners: withProviderRunner, models: { modelsByRunner: { ...MODELS.modelsByRunner, openrouter: OPENROUTER_MODELS } } });
      await screen.findByRole('heading', { name: 'Runners' });
      const row = (await screen.findByRole('checkbox', { name: /OpenRouter/ })).closest('li') as HTMLElement;
      expect(row).toHaveTextContent('The built-in runner, on your OpenRouter key');
      expect(row).not.toHaveTextContent('Signed');
      expect(within(row).queryByRole('button', { name: 'Log in' })).toBeNull();
      expect(within(row).queryByRole('button', { name: 'Set API key…' })).toBeNull();
      expect(within(row).getByRole('button', { name: 'Edit OpenRouter models' })).toBeInTheDocument();
    });

    it('is never offered as a planner of its own: the one OpenRouter planner is the API planner', async () => {
      await mount('dark', { runners: withProviderRunner });
      const planner = await screen.findByRole('combobox', { name: 'Planner' });
      const values = within(planner).getAllByRole('option').map((option) => option.getAttribute('value'));
      expect(values.filter((value) => value === 'openrouter')).toHaveLength(1);
      // Every coding agent that plans, then the one OpenRouter API planner.
      expect(values).toHaveLength(RUNNER_CATALOG.filter((runner) => !runner.taskOnly).length + 1);
    });

    it('leaves the OpenRouter API planner its own catalog, not the runner\'s under the same id', async () => {
      await mount('dark', {
        runners: withProviderRunner,
        settings: { aiProvider: 'openrouter', orchestratorModel: 'openai/gpt-5' },
        models: { modelsByRunner: { ...MODELS.modelsByRunner, openrouter: OPENROUTER_MODELS } },
      });
      const model = await screen.findByRole('combobox', { name: 'Planner model' });
      await waitFor(() => expect(within(model).getAllByRole('option').map((option) => option.getAttribute('value'))).toEqual(['openai/gpt-5']));
    });
  });

  it('re-reads its runners and settings when a sign-in or a planner change says the catalog moved', async () => {
    const { w } = await mount();
    await screen.findByRole('heading', { name: 'Planner' });
    const reads = w.daemon.calls('runners.list').length;

    await act(async () => { await daemonHost(WORKSPACE).handle({ type: 'setPlanner', provider: 'codex', requestId: 'r1' }); });

    await waitFor(() => expect(w.daemon.calls('runners.list').length).toBeGreaterThan(reads));
    // The row still stands: the refresh is in place, not a blank "Loading settings…".
    expect(screen.getByRole('heading', { name: 'Planner' })).toBeInTheDocument();
  });

  // An account added, renamed or removed leaves its agent's row where it
  // stands (accounts.spec.ts measures it): the planner's loading line above
  // would push the row down and back while the catalog is read again.
  it('reads the catalog again after an account change without a loading line', async () => {
    const { w } = await mount();
    await screen.findByRole('checkbox', { name: /Codex/ });
    await waitFor(() => expect(screen.queryByText(/(Loading|Refreshing) models…/)).toBeNull());
    const reads = w.daemon.calls('accounts.list').length;
    const modelReads = w.daemon.calls('models.list').length;
    let answered = 0;
    // Slow enough that a loading line, were one drawn, would be committed before the answer.
    w.daemon.answers['models.list'] = () => new Promise((resolve) => {
      setTimeout(() => { answered += 1; resolve(ok({ ...MODELS })); }, 30);
    });
    const flashes: string[] = [];
    const observer = new MutationObserver(() => {
      const line = /(Loading|Refreshing) models…/.exec(document.body.textContent ?? '');
      if (line) flashes.push(line[0]);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    await act(async () => { daemonHost(WORKSPACE).accountsChanged(); });
    // The chat's detection reads the catalog first, then Settings its own copy, with the accounts.
    await waitFor(() => expect(w.daemon.calls('accounts.list').length).toBeGreaterThan(reads));
    // Every catalog read since the change has answered: the Settings read is over.
    await waitFor(() => expect(answered).toBe(w.daemon.calls('models.list').length - modelReads));
    expect(answered).toBeGreaterThan(1);
    observer.disconnect();
    expect(flashes).toEqual([]);
  });

  // A re-read nobody asked for (an account change, a sign-in, the window's
  // focus) must not move the page under the user's hand: an account added or
  // removed is measured to leave its agent's row in place.
  it('re-reads the catalog quietly, with no loading line above the runners, until the user asks', async () => {
    const { w } = await mount();
    await screen.findByRole('checkbox', { name: /Codex/ });
    await waitFor(() => expect(screen.queryByText(/^(Loading|Refreshing) models…$/)).toBeNull());
    const reads = w.daemon.calls('models.list').length;
    w.hold('models.list');

    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(w.daemon.calls('models.list')).toHaveLength(reads + 1));
    expect(screen.queryByText(/^(Loading|Refreshing) models…$/)).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Planner model' })).toHaveValue('claude-sonnet');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Refreshing models…')).toBeInTheDocument();
    await w.release('models.list');
    await waitFor(() => expect(screen.queryByText('Refreshing models…')).toBeNull());
  });

  it('offers the key entry in the command palette', async () => {
    const { store } = await mount();
    await screen.findByRole('heading', { name: 'Planner' });
    const key = vi.spyOn(daemonHost(WORKSPACE), 'enterApiKey').mockResolvedValue(false);
    const command = store.enabledCommands().find((candidate) => candidate.id === 'settings.apiKey');
    expect(command?.title).toBe('Set API key…');
    await act(async () => { command?.run(); });
    expect(key).toHaveBeenCalledWith();
  });

  it('summarises each runner\'s allowlist and picks models from the runner\'s full list', async () => {
    const { w } = await mount();
    await screen.findByRole('heading', { name: 'Planner' });
    expect(screen.getAllByText('All models').length).toBeGreaterThan(0);
    expect(screen.getByText('1 of 2 models: o4-mini')).toBeInTheDocument();
    // Codex is switched off: its picker is there but cannot be opened.
    expect(screen.getByRole('button', { name: 'Edit Codex models' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Claude Code models' }));
    const picker = within(screen.getByRole('listbox', { name: 'Claude Code models' }));
    expect(picker.getAllByRole('option')).toHaveLength(3);
    fireEvent.click(picker.getByRole('option', { name: /Claude Opus/ }));
    fireEvent.click(picker.getByRole('option', { name: /Claude Haiku/ }));
    expect(w.daemon.calls('settings.update')).toHaveLength(0);
    await waitFor(() => expect(w.daemon.calls('settings.update')).toHaveLength(1));
    expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ modelAllowlist: { 'claude-code': ['claude-opus', 'claude-haiku'] }, workspace: WORKSPACE });
    await waitFor(() => expect(screen.getByText('2 of 3 models: Claude Opus, Claude Haiku')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Allow all models' }));
    await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ modelAllowlist: { 'claude-code': null } }));
    await waitFor(() => expect(screen.queryByText(/2 of 3 models/)).not.toBeInTheDocument());
  });

  it('keeps the desktop preferences in this app: theme, notifications, the tray and reopening projects', async () => {
    const { w } = await mount();
    await screen.findByRole('heading', { name: 'This app' });

    fireEvent.change(screen.getByRole('combobox', { name: /^Theme/ }), { target: { value: 'light' } });
    await waitFor(() => expect(w.prefs.set).toHaveBeenCalledWith('theme', 'light'));

    fireEvent.click(screen.getByRole('checkbox', { name: /Desktop notifications/ }));
    await waitFor(() => expect(w.prefs.set).toHaveBeenCalledWith('notifications', false));

    fireEvent.click(screen.getByRole('checkbox', { name: /Keep running in the tray/ }));
    await waitFor(() => expect(w.prefs.set).toHaveBeenCalledWith('keepRunningInTray', true));

    const reopen = screen.getByRole('checkbox', { name: /Reopen projects on launch/ });
    expect(reopen).toBeChecked();
    fireEvent.click(reopen);
    await waitFor(() => expect(w.prefs.set).toHaveBeenCalledWith('reopenProjects', false));
  });

  it.each(['dark', 'light', 'system'] as const)('shows the theme the preference holds: %s', async (theme) => {
    await mount(theme);
    await screen.findByRole('heading', { name: 'Appearance' });
    await waitFor(() => expect(screen.getByRole('combobox', { name: /^Theme/ })).toHaveValue(theme));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(expect.arrayContaining(['Dark', 'Light', 'System']));
  });

  it.each([
    ['linux', 'Ctrl+K'],
    ['win32', 'Ctrl+K'],
    ['darwin', '⌘K'],
  ])('names the command palette\'s own shortcut in the Theme hint on %s', async (platform, keys) => {
    await mount('dark', { platform });
    await screen.findByRole('heading', { name: 'Appearance' });
    const hint = screen.getByText(/command palette/i);
    expect(hint).toHaveTextContent(`(${keys}, then "Theme")`);
    if (platform !== 'darwin') expect(hint).not.toHaveTextContent('⌘');
  });

  it('follows a theme chosen in the command palette', async () => {
    const { store, w } = await mount('dark');
    await screen.findByRole('heading', { name: 'Appearance' });
    await waitFor(() => expect(screen.getByRole('combobox', { name: /^Theme/ })).toHaveValue('dark'));

    await act(async () => { await store.enabledCommands().find((command) => command.id === 'theme.light')?.run(); });
    expect(w.prefs.set).toHaveBeenCalledWith('theme', 'light');
    await waitFor(() => expect(screen.getByRole('combobox', { name: /^Theme/ })).toHaveValue('light'));
  });

  describe('a whole-number field', () => {
    const lastRunWrite = (w: World): unknown => w.daemon.calls('settings.update').at(-1)?.[1];

    it('is a text input for digits, with no spinner', async () => {
      await mount();
      const parallel = await screen.findByRole('textbox', { name: /Parallel tasks/ });
      expect(parallel).toHaveAttribute('inputmode', 'numeric');
      expect(parallel).not.toHaveAttribute('type', 'number');
      expect(document.querySelector('input[type="number"]')).toBeNull();
    });

    it('keeps only digits as they are typed', async () => {
      await mount();
      const parallel = await screen.findByRole('textbox', { name: /Parallel tasks/ });
      fireEvent.change(parallel, { target: { value: '1a2.5-' } });
      expect(parallel).toHaveValue('125');
    });

    it('commits the minimum when left empty: 1 for parallel tasks, 0 for supervisor retries', async () => {
      const { w } = await mount();
      const parallel = await screen.findByRole('textbox', { name: /Parallel tasks/ });
      fireEvent.change(parallel, { target: { value: '' } });
      fireEvent.blur(parallel);
      await waitFor(() => expect(lastRunWrite(w)).toMatchObject({ env: { ORDEWELL_MAX_PARALLEL: '1' } }));
      await waitFor(() => expect(parallel).toHaveValue('1'));

      const retries = screen.getByRole('textbox', { name: /Supervisor retries/ });
      fireEvent.change(retries, { target: { value: '' } });
      fireEvent.keyDown(retries, { key: 'Enter' });
      await waitFor(() => expect(lastRunWrite(w)).toMatchObject({ run: { supervisorRetryLimit: 0 } }));
      await waitFor(() => expect(retries).toHaveValue('0'));
    });

    it('shows the committed minimum when the value typed is below it', async () => {
      const { w } = await mount();
      const parallel = await screen.findByRole('textbox', { name: /Parallel tasks/ });
      fireEvent.change(parallel, { target: { value: '0' } });
      fireEvent.blur(parallel);
      await waitFor(() => expect(lastRunWrite(w)).toMatchObject({ env: { ORDEWELL_MAX_PARALLEL: '1' } }));
      expect(parallel).toHaveValue('1');
    });

    it('shows the committed value even when it equals the one already held', async () => {
      const { w } = await mount();
      const retries = await screen.findByRole('textbox', { name: /Supervisor retries/ });
      const writes = w.daemon.calls('settings.update').length;
      fireEvent.change(retries, { target: { value: '' } });
      fireEvent.change(retries, { target: { value: '2' } });
      fireEvent.blur(retries);
      expect(retries).toHaveValue('2');
      expect(w.daemon.calls('settings.update')).toHaveLength(writes);
    });

    it('groups a value of ten thousand or more while unfocused, and accepts grouping when typed', async () => {
      const { w } = await mount();
      const parallel = await screen.findByRole('textbox', { name: /Parallel tasks/ });
      fireEvent.focus(parallel);
      fireEvent.change(parallel, { target: { value: '12,000' } });
      expect(parallel).toHaveValue('12000');
      fireEvent.blur(parallel);
      await waitFor(() => expect(lastRunWrite(w)).toMatchObject({ env: { ORDEWELL_MAX_PARALLEL: '12000' } }));
      await waitFor(() => expect(parallel).toHaveValue('12,000'));
      fireEvent.focus(parallel);
      expect(parallel).toHaveValue('12000');
    });

    it('leaves a number below ten thousand ungrouped', async () => {
      await mount();
      const parallel = await screen.findByRole('textbox', { name: /Parallel tasks/ });
      fireEvent.change(parallel, { target: { value: '9999' } });
      fireEvent.blur(parallel);
      expect(parallel).toHaveValue('9999');
    });

    it('clamps a value past the safe integer to it', async () => {
      const { w } = await mount();
      const parallel = await screen.findByRole('textbox', { name: /Parallel tasks/ });
      fireEvent.change(parallel, { target: { value: '99999999999999999999' } });
      fireEvent.blur(parallel);
      await waitFor(() => expect(lastRunWrite(w)).toMatchObject({ env: { ORDEWELL_MAX_PARALLEL: String(Number.MAX_SAFE_INTEGER) } }));
    });
  });

  describe('Restore defaults', () => {
    const CHANGED: Partial<SettingsResponse> = {
      autonomousMode: true,
      maxParallel: 9,
      run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', supervisorRetryLimit: 7, mergeAtGatesAutomatically: true, autorun: true },
    };
    const runSection = (): HTMLElement => screen.getByRole('heading', { name: 'Run' }).closest('section') as HTMLElement;

    it('sits at the top right of the Run header, and is disabled while everything is at its default', async () => {
      await mount('dark', { settings: { maxParallel: DEFAULT_MAX_PARALLEL } });
      const restore = await screen.findByRole('button', { name: 'Restore defaults' });
      expect(restore).toBeDisabled();
      expect(restore.closest('.settings-section-head')).toContainElement(screen.getByRole('heading', { name: 'Run' }));
      expect(runSection()).toContainElement(restore);
    });

    it('is enabled once any Run setting differs', async () => {
      await mount('dark', { settings: { maxParallel: DEFAULT_MAX_PARALLEL, run: { ...RUN_SETTINGS_DEFAULTS, autorun: true } } });
      expect(await screen.findByRole('button', { name: 'Restore defaults' })).toBeEnabled();
    });

    it('ignores the settings that live in Advanced when judging whether anything differs', async () => {
      await mount('dark', { settings: { maxParallel: DEFAULT_MAX_PARALLEL, run: { ...RUN_SETTINGS_DEFAULTS, plannedWithTrailer: false, wakeUpReadBudget: 3 } } });
      expect(await screen.findByRole('button', { name: 'Restore defaults' })).toBeDisabled();
    });

    it('leaves Subplanners alone: they are no longer Run\'s to show or restore', async () => {
      await mount('dark', { settings: { maxParallel: DEFAULT_MAX_PARALLEL, run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 5000, delegationBudget: 5000, delegationDepth: 3 } } });
      expect(await screen.findByRole('button', { name: 'Restore defaults' })).toBeDisabled();
      expect(within(runSection()).queryByText(/^subplanners|limit for each subplanner/i)).toBeNull();
    });

    it('asks first, and Cancel leaves everything as it was', async () => {
      const { w } = await mount('dark', { settings: CHANGED });
      fireEvent.click(await screen.findByRole('button', { name: 'Restore defaults' }));
      expect(screen.getByText('Restore Run settings to their defaults?')).toBeInTheDocument();
      expect(w.daemon.calls('settings.update')).toHaveLength(0);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByText('Restore Run settings to their defaults?')).toBeNull();
      expect(screen.getByRole('button', { name: 'Restore defaults' })).toBeEnabled();
      expect(w.daemon.calls('settings.update')).toHaveLength(0);
    });

    it('writes core\'s own defaults for every setting Run shows, in one write', async () => {
      const { w } = await mount('dark', { settings: CHANGED });
      fireEvent.click(await screen.findByRole('button', { name: 'Restore defaults' }));
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
      await waitFor(() => expect(w.daemon.calls('settings.update')).toHaveLength(1));
      const { supervisorLevel, supervisorRetryLimit, mergeAtGatesAutomatically, autorun } = RUN_SETTINGS_DEFAULTS;
      const written = w.daemon.calls('settings.update')[0]?.[1] as { run: Record<string, unknown> };
      expect(written).toMatchObject({
        autonomousMode: false,
        env: { ORDEWELL_MAX_PARALLEL: String(DEFAULT_MAX_PARALLEL) },
        run: { supervisorLevel, supervisorRetryLimit, mergeAtGatesAutomatically, autorun },
        workspace: WORKSPACE,
      });
      expect(Object.keys(written.run).sort()).toEqual(['autorun', 'mergeAtGatesAutomatically', 'supervisorLevel', 'supervisorRetryLimit']);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Guarded' })).toHaveAttribute('aria-pressed', 'true'));
      expect(screen.getByRole('textbox', { name: /Parallel tasks/ })).toHaveValue(String(DEFAULT_MAX_PARALLEL));
      expect(screen.queryByText('Restore Run settings to their defaults?')).toBeNull();
      expect(screen.getByRole('button', { name: 'Restore defaults' })).toBeDisabled();
    });

    it('shows one Saving state while it writes', async () => {
      await mount('dark', { settings: CHANGED });
      fireEvent.click(await screen.findByRole('button', { name: 'Restore defaults' }));
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
      expect(await screen.findAllByText('Saving…')).toHaveLength(1);
      await waitFor(() => expect(screen.queryByText('Saving…')).toBeNull());
    });

    it('reports an error when the write is refused, and keeps the values', async () => {
      await mount('dark', { settings: CHANGED, refuse: 'Parallel tasks must be a whole number' });
      fireEvent.click(await screen.findByRole('button', { name: 'Restore defaults' }));
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Parallel tasks must be a whole number');
      expect(screen.getByRole('button', { name: 'Full' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: 'Restore defaults' })).toBeEnabled();
    });
  });

  describe('Advanced', () => {
    const advancedHeading = (): HTMLElement => screen.getByRole('heading', { name: 'Advanced' });

    it('is closed by default, after every other section', async () => {
      await mount();
      await screen.findByRole('heading', { name: 'Planner' });
      const toggle = screen.getByRole('button', { name: 'Advanced' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByRole('checkbox', { name: /Planned-with line in commits/ })).toBeNull();
      expect(screen.queryByRole('textbox', { name: /Wake-up reads/ })).toBeNull();
      const headings = screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
      expect(headings.at(-1)).toBe('Advanced');
      expect(headings).toEqual(['Appearance', 'Planner', 'Runners', 'Run', 'This app', 'Advanced']);
    });

    it('opens on click and remembers that in the desktop prefs', async () => {
      const { w } = await mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
      expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('checkbox', { name: /Planned-with line in commits/ })).toBeChecked();
      expect(screen.getByRole('textbox', { name: /Wake-up reads/ })).toHaveValue('12');
      await waitFor(() => expect(w.prefs.set).toHaveBeenCalledWith('settingsAdvancedOpen', true));

      fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
      expect(screen.queryByRole('checkbox', { name: /Planned-with line in commits/ })).toBeNull();
      await waitFor(() => expect(w.prefs.set).toHaveBeenLastCalledWith('settingsAdvancedOpen', false));
    });

    it('comes back open when it was left open', async () => {
      await mount('dark', { advancedOpen: true });
      expect(await screen.findByRole('checkbox', { name: /Planned-with line in commits/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'true');
      expect(advancedHeading()).toBeInTheDocument();
    });

    it('moves the planned-with line and wake-up reads out of Run, which keeps the rest', async () => {
      await mount('dark', { advancedOpen: true });
      await screen.findByRole('heading', { name: 'Run' });
      const run = screen.getByRole('heading', { name: 'Run' }).closest('section') as HTMLElement;
      const advanced = advancedHeading().closest('section') as HTMLElement;
      for (const name of [/Planned-with line in commits/, /Wake-up reads/]) {
        expect(within(run).queryByLabelText(name)).toBeNull();
        expect(within(advanced).getByLabelText(name)).toBeInTheDocument();
      }
      for (const name of [/Autonomy/, /Supervisor$/, /Supervisor retries/, /Merge at gates/, /Autorun/, /Parallel tasks/]) {
        expect(within(run).getAllByLabelText(name).length).toBeGreaterThan(0);
      }
    });

    it('offers wake-up reads only while the supervisor is on', async () => {
      await mount('dark', { advancedOpen: true, settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } } });
      await screen.findByRole('checkbox', { name: /Planned-with line in commits/ });
      expect(screen.queryByRole('textbox', { name: /Wake-up reads/ })).toBeNull();
    });

    it('saves what is changed there, through the same routes', async () => {
      const { w } = await mount('dark', { advancedOpen: true });
      fireEvent.click(await screen.findByRole('checkbox', { name: /Planned-with line in commits/ }));
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { plannedWithTrailer: false } }));
      const reads = screen.getByRole('textbox', { name: /Wake-up reads/ });
      fireEvent.change(reads, { target: { value: '20' } });
      fireEvent.blur(reads);
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { wakeUpReadBudget: 20 } }));
    });

    it('offers unused-session log cleanup in Advanced, off at 0 and back on at 60 days', async () => {
      const { w } = await mount('dark', { advancedOpen: true });
      const clean = await screen.findByRole('checkbox', { name: /Clean up logs of unused sessions/ });
      expect(clean).toBeChecked();
      expect(clean.closest('label')).toHaveTextContent("Removes a session's raw task logs, script output, research trace and attachments. Its conversation, reports and patches stay. Pinned sessions are never cleaned up.");
      expect(screen.getByRole('textbox', { name: /Clean up after/ })).toHaveValue('60');

      fireEvent.click(clean);
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { logCleanupDays: 0 } }));
      await waitFor(() => expect(screen.queryByRole('textbox', { name: /Clean up after/ })).toBeNull());

      fireEvent.click(screen.getByRole('checkbox', { name: /Clean up logs of unused sessions/ }));
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { logCleanupDays: 60 } }));
      expect(await screen.findByRole('textbox', { name: /Clean up after/ })).toHaveValue('60');
    });

    it('shows no log cleanup control for a daemon older than the setting, which cleans up whatever is chosen', async () => {
      const run = { ...RUN_SETTINGS_DEFAULTS, logCleanupDays: undefined as unknown as number };
      await mount('dark', { advancedOpen: true, settings: { run } });
      expect(await screen.findByRole('checkbox', { name: /Planned-with line/ })).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /Clean up logs/ })).toBeNull();
      expect(screen.queryByRole('textbox', { name: /Clean up after/ })).toBeNull();
    });

    it('offers the claude.ai connectors for tasks in Advanced, off until the user turns them on', async () => {
      const { w } = await mount('dark', { advancedOpen: true });
      const lets = await screen.findByRole('checkbox', { name: /Let tasks use my claude\.ai connectors/ });
      expect(lets).not.toBeChecked();
      expect(lets.closest('label')).toHaveTextContent('Your planner always does.');

      fireEvent.click(lets);
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { tasksUseClaudeAiConnectors: true } }));
      await waitFor(() => expect(screen.getByRole('checkbox', { name: /Let tasks use my claude\.ai connectors/ })).toBeChecked());
    });

    it('shows no connectors control for a daemon older than the setting, which loads them whatever is chosen', async () => {
      const run = { ...RUN_SETTINGS_DEFAULTS, tasksUseClaudeAiConnectors: undefined as unknown as boolean };
      await mount('dark', { advancedOpen: true, settings: { run } });
      expect(await screen.findByRole('checkbox', { name: /Planned-with line/ })).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /claude\.ai connectors/ })).toBeNull();
    });

    it('saves changed log cleanup days within 7 to 3650', async () => {
      const { w } = await mount('dark', { advancedOpen: true });
      const days = await screen.findByRole('textbox', { name: /Clean up after/ });
      fireEvent.change(days, { target: { value: '90' } });
      fireEvent.blur(days);
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { logCleanupDays: 90 } }));

      const low = await screen.findByRole('textbox', { name: /Clean up after/ });
      fireEvent.change(low, { target: { value: '3' } });
      fireEvent.blur(low);
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { logCleanupDays: 7 } }));
    });

    it('asks before it deletes unused sessions, right below the log cleanup, and Cancel changes nothing', async () => {
      const { w } = await mount('dark', { advancedOpen: true });
      const box = (): HTMLElement => screen.getByRole('checkbox', { name: /Delete unused sessions/ });
      await screen.findByRole('checkbox', { name: /Delete unused sessions/ });
      expect(box()).not.toBeChecked();
      expect(box().closest('label')).toHaveTextContent('Deletes the whole session: its conversation, reports and saved patches go too. This cannot be undone. Pinned sessions are never deleted.');
      expect(screen.getByRole('textbox', { name: /Clean up after/ }).compareDocumentPosition(box())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(screen.queryByRole('textbox', { name: /Delete after/ })).toBeNull();

      fireEvent.click(box());
      const asks = screen.getByRole('group', { name: 'Turn on deleting unused sessions' });
      expect(asks).toHaveTextContent('Delete sessions unused for 90 days?');
      expect(asks).toHaveTextContent('Their conversation, reports and saved patches are deleted too, and this cannot be undone. Pinned sessions are never deleted. The days count from today at the earliest, so nothing is deleted for the first 90 days.');
      fireEvent.click(within(asks).getByRole('button', { name: 'Cancel' }));
      expect(box()).not.toBeChecked();
      expect(screen.queryByRole('group', { name: 'Turn on deleting unused sessions' })).toBeNull();

      // Unticking the box while it asks is a Cancel too.
      fireEvent.click(box());
      fireEvent.click(box());
      expect(screen.queryByRole('group', { name: 'Turn on deleting unused sessions' })).toBeNull();
      expect(w.daemon.calls('settings.update')).toEqual([]);

      fireEvent.click(box());
      fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { sessionDeletionDays: 90 } }));
      expect(await screen.findByRole('textbox', { name: /Delete after/ })).toHaveValue('90');
      expect(screen.queryByRole('group', { name: 'Turn on deleting unused sessions' })).toBeNull();

      // Off again needs no question.
      await waitFor(() => expect(box()).toBeEnabled());
      fireEvent.click(box());
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { sessionDeletionDays: 0 } }));
      await waitFor(() => expect(screen.queryByRole('textbox', { name: /Delete after/ })).toBeNull());
    });

    it('saves changed session deletion days within 30 to 3650', async () => {
      const { w } = await mount('dark', { advancedOpen: true, settings: { run: { ...RUN_SETTINGS_DEFAULTS, sessionDeletionDays: 90 } } });
      const days = await screen.findByRole('textbox', { name: /Delete after/ });
      expect(screen.getByText('Sessions are deleted after 90 days without use. A new number starts the days again, from today.')).toBeInTheDocument();
      fireEvent.change(days, { target: { value: '9' } });
      fireEvent.blur(days);
      await waitFor(() => expect(w.daemon.calls('settings.update').at(-1)?.[1]).toMatchObject({ run: { sessionDeletionDays: 30 } }));
    });

    it('keeps the session deletion days when the field is left empty or at 0, never the fewest', async () => {
      const { w } = await mount('dark', { advancedOpen: true, settings: { run: { ...RUN_SETTINGS_DEFAULTS, sessionDeletionDays: 120 } } });
      const days = await screen.findByRole('textbox', { name: /Delete after/ });
      for (const text of ['', '0']) {
        fireEvent.change(days, { target: { value: text } });
        expect(screen.getByText(/^Sessions are deleted after 120 days/)).toBeInTheDocument();
        fireEvent.blur(days);
        expect(days).toHaveValue('120');
      }
      expect(w.daemon.calls('settings.update')).toEqual([]);
    });

    it('shows no session deletion control for a daemon older than the setting, which would delete nothing', async () => {
      const run = { ...RUN_SETTINGS_DEFAULTS, sessionDeletionDays: undefined as unknown as number };
      await mount('dark', { advancedOpen: true, settings: { run } });
      expect(await screen.findByRole('checkbox', { name: /Clean up logs/ })).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /Delete unused sessions/ })).toBeNull();
      expect(screen.queryByRole('textbox', { name: /Delete after/ })).toBeNull();
    });

    it('holds Subplanners, no containers setting, and no Restore defaults', async () => {
      await mount('dark', { advancedOpen: true, settings: { run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 5000, delegationBudget: 5000 } } });
      expect(await screen.findByRole('checkbox', { name: /Subplanners/ })).toBeChecked();
      expect(screen.queryByText('Experimental')).toBeNull();
      expect(document.body.textContent).not.toMatch(/container/i);
      expect(within(advancedHeading().closest('section') as HTMLElement).queryByRole('button', { name: 'Restore defaults' })).toBeNull();
    });

    it('checks for new versions unless the person turns it off in This app, where an unset preference reads as on (ADR-0048)', async () => {
      // The world's prefs hold no versionCheck at all, as a prefs.json from before the toggle does.
      const { w } = await mount('dark', { advancedOpen: true });
      const toggle = await screen.findByRole('checkbox', { name: /Check for new versions/ });
      expect(toggle).toBeChecked();
      expect(toggle.closest('section')).toContainElement(screen.getByRole('heading', { name: 'This app' }));
      expect(toggle.closest('label')).toHaveTextContent("Once a day, ask ordewell.ai whether a newer version is out, sending this app's version and a random install ID.");
      fireEvent.click(toggle);
      await waitFor(() => expect(w.prefs.set).toHaveBeenCalledWith('versionCheck', false));
      await waitFor(() => expect(toggle).not.toBeChecked());
    });
  });

  describe('Subplanners', () => {
    const toggle = (): HTMLElement => screen.getByRole('checkbox', { name: /Subplanners/ });
    const field = (name: RegExp): HTMLElement => screen.getByRole('textbox', { name });
    const limit = (): HTMLElement => screen.getByRole('group', { name: 'Limit for each subplanner' });
    const press = (name: string): void => { fireEvent.click(within(limit()).getByRole('button', { name })); };
    const expectNoRows = (): void => {
      expect(screen.queryByRole('group', { name: 'Limit for each subplanner' })).toBeNull();
      expect(screen.queryByRole('textbox', { name: /Maximum depth/ })).toBeNull();
    };
    const kept = (over: Partial<SettingsResponse['run']> = {}): Partial<SettingsResponse> => ({ run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 0, delegationBudget: 500000, ...over } });
    const lastRun = (w: World): unknown => (w.daemon.calls('settings.update').at(-1)?.[1] as { run?: unknown } | undefined)?.run;
    const type = (name: RegExp, value: string): void => {
      const input = field(name);
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    };

    it('is on by default at 200 million, says what it does, and nothing of billing on subscriptions only', async () => {
      await mount('dark', { advancedOpen: true });
      expect(await screen.findByRole('checkbox', { name: /Subplanners/ })).toBeChecked();
      const row = toggle().closest('label') as HTMLElement;
      expect(row).toHaveTextContent("A plan's task may be handed to a subplanner, which plans and runs a child plan of its own.");
      expect(row).not.toHaveTextContent(/Experimental|billed per token/);
      expect(limit()).toHaveTextContent('200M tokens');
    });

    describe('the note to who may pay per token (ADR-0055 D22)', () => {
      const listed = (on: string[]) => ({
        runners: [
          { id: 'claude-code', name: 'Claude Code', enabled: on.includes('claude-code'), auth: { state: 'signed-in' } },
          { id: 'openrouter', name: 'OpenRouter', enabled: on.includes('openrouter'), auth: { state: 'signed-in' }, provider: 'openrouter', perToken: true },
        ],
      });
      const owes = (w: World, show = true): void => { w.daemon.answers['settings.subplannerNote'] = () => ok({ show }); };
      const note = (): HTMLElement | null => screen.queryByRole('status', { name: 'Subplanners are on' });

      it('comes beside the switch as an agent billed per token is turned on, and turns subplanners off on its second choice', async () => {
        const { w } = await mount('dark', { runners: listed(['claude-code']) });
        owes(w);
        const row = await screen.findByRole('checkbox', { name: /^OpenRouter/ });
        expect(note()).toBeNull();
        fireEvent.click(row);
        await waitFor(() => expect(note()).toHaveTextContent('They can use many tokens, and OpenRouter may be billed per token. Each one stops and asks you at 200M tokens.'));
        expect(row.closest('li')).toContainElement(note());
        expect(w.daemon.calls('settings.subplannerNote')).toEqual([[undefined, { runners: ['openrouter'] }]]);
        fireEvent.click(within(note()!).getByRole('button', { name: 'Turn subplanners off' }));
        await waitFor(() => expect(lastRun(w)).toEqual({ delegationTokens: 0 }));
        expect(note()).toBeNull();
      });

      it('does not come where the computer has shown it, nor for a subscription, nor as Settings opens', async () => {
        const { w } = await mount('dark', { runners: listed(['openrouter']) });
        owes(w, false);
        fireEvent.click(await screen.findByRole('checkbox', { name: /^Claude Code/ }));
        await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Claude Code/ })).toBeEnabled());
        expect(screen.getByRole('checkbox', { name: /^Claude Code/ })).toBeChecked();
        expect(w.daemon.calls('settings.subplannerNote')).toHaveLength(0);
        fireEvent.click(screen.getByRole('checkbox', { name: /^OpenRouter/ }));
        await waitFor(() => expect(screen.getByRole('checkbox', { name: /^OpenRouter/ })).not.toBeChecked());
        await waitFor(() => expect(screen.getByRole('checkbox', { name: /^OpenRouter/ })).toBeEnabled());
        fireEvent.click(screen.getByRole('checkbox', { name: /^OpenRouter/ }));
        await waitFor(() => expect(w.daemon.calls('settings.subplannerNote')).toHaveLength(1));
        expect(note()).toBeNull();
      });

      it('leaves one sentence in the Subplanners row while such an agent is on', async () => {
        await mount('dark', { advancedOpen: true, runners: listed(['openrouter']) });
        await waitFor(() => expect(toggle().closest('label')).toHaveTextContent('OpenRouter may be billed per token.'));
      });
    });

    it('is off for who switched it off, with no rows under it', async () => {
      await mount('dark', { advancedOpen: true, settings: kept() });
      expect(await screen.findByRole('checkbox', { name: /Subplanners/ })).not.toBeChecked();
      expectNoRows();
    });

    it('is shown only where the daemon offers delegation', async () => {
      await mount('dark', { advancedOpen: true, settings: { delegationOffered: false, ...kept({ delegationTokens: 500000 }) } });
      await screen.findByRole('checkbox', { name: /Planned-with line in commits/ });
      expect(screen.queryByRole('checkbox', { name: /Subplanners/ })).toBeNull();
    });

    it('is hidden too from a daemon that does not say, as one older than the field', async () => {
      await mount('dark', { advancedOpen: true, settings: { delegationOffered: undefined } });
      await screen.findByRole('checkbox', { name: /Planned-with line in commits/ });
      expect(screen.queryByRole('checkbox', { name: /Subplanners/ })).toBeNull();
    });

    it('says that a change reaches this session with the next message, and no other open one', async () => {
      await mount('dark', { advancedOpen: true });
      await screen.findByRole('checkbox', { name: /Subplanners/ });
      expect(toggle().closest('label')).toHaveTextContent('Changes to Subplanners reach this session with your next message, and new sessions; other open ones keep theirs. Turned off: a subplanner already at work finishes what it is running, then ends.');
      expect(toggle().closest('label')).not.toHaveTextContent('Your change applies with your next message.');
    });

    it('says so again of a change that has not reached the planner yet', async () => {
      await mount('dark', { advancedOpen: true, settings: { ...kept({ delegationTokens: 500000 }), delegationPending: true } });
      await screen.findByRole('checkbox', { name: /Subplanners/ });
      expect(toggle().closest('label')).toHaveTextContent('Your change applies with your next message.');
    });

    it('shows the limit and the depth while it is on, each as the daemon holds it', async () => {
      await mount('dark', { advancedOpen: true, settings: kept({ delegationTokens: 500000, delegationDepth: 3 }) });
      expect(await screen.findByRole('checkbox', { name: /Subplanners/ })).toBeChecked();
      expect(limit()).toHaveTextContent('Limit for each subplanner: 0.5M tokens');
      expect(field(/Maximum depth/)).toHaveValue('3');
      expect(screen.queryByRole('textbox', { name: /tasks per/i })).toBeNull();
      expect(field(/Maximum depth/).closest('label')).toHaveTextContent('Child plans may open up to 3 levels below your plan, at most 4.');
    });

    it('turns off to flat plans, writing only that, and keeps every value for next time', async () => {
      const { w } = await mount('dark', { advancedOpen: true, settings: kept({ delegationTokens: 500000, delegationDepth: 3 }) });
      fireEvent.click(await screen.findByRole('checkbox', { name: /Subplanners/ }));
      await waitFor(() => expect(lastRun(w)).toEqual({ delegationTokens: 0 }));
      await waitFor(() => expect(toggle()).not.toBeChecked());
      expectNoRows();

      fireEvent.click(toggle());
      const ask = screen.getByRole('group', { name: 'Turn Subplanners on' });
      expect(ask).toHaveTextContent('Limit for each subplanner: 0.5M tokens. Covers it and everything it starts.');
      expect(within(ask).queryByRole('textbox')).toBeNull();
      fireEvent.click(within(ask).getByRole('button', { name: 'Turn on' }));
      await waitFor(() => expect(lastRun(w)).toEqual({ delegationTokens: 500000 }));
      await waitFor(() => expect(field(/Maximum depth/)).toHaveValue('3'));
      expect(limit()).toHaveTextContent('Limit for each subplanner: 0.5M tokens');
    });

    it('asks before it turns on, saying that no person reads a subplanner\'s plan, and Cancel saves nothing', async () => {
      const { w } = await mount('dark', { advancedOpen: true, settings: kept() });
      fireEvent.click(await screen.findByRole('checkbox', { name: /Subplanners/ }));
      const ask = screen.getByRole('group', { name: 'Turn Subplanners on' });
      expect(ask).toHaveTextContent('Turn Subplanners on?');
      expect(ask).toHaveTextContent(/no person reads it/);
      expect(ask).toHaveTextContent(/keep their usual network access/);
      expect(ask.textContent).not.toMatch(/container/i);
      fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('group', { name: 'Turn Subplanners on' })).toBeNull();
      expect(toggle()).not.toBeChecked();
      expect(w.daemon.calls('settings.update')).toHaveLength(0);
    });

    it('turns on in one click and its question, at 200 million where no other was chosen, with no number to type', async () => {
      const { w } = await mount('dark', { advancedOpen: true, settings: { run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 0 } } });
      fireEvent.click(await screen.findByRole('checkbox', { name: /Subplanners/ }));
      const ask = screen.getByRole('group', { name: 'Turn Subplanners on' });
      expect(within(ask).queryByRole('textbox')).toBeNull();
      expect(ask).toHaveTextContent("Limit for each subplanner: 200M tokens. Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you.");
      expect(w.daemon.calls('settings.update')).toHaveLength(0);
      fireEvent.click(within(ask).getByRole('button', { name: 'Turn on' }));
      await waitFor(() => expect(lastRun(w)).toEqual({ delegationTokens: 200_000_000 }));
      expect(await screen.findByRole('group', { name: 'Limit for each subplanner' })).toHaveTextContent('200M tokens');
    });

    it('turns on again with no limit where that was chosen last, and its question says so', async () => {
      const { w } = await mount('dark', { advancedOpen: true, settings: kept({ delegationUnlimited: true }) });
      fireEvent.click(await screen.findByRole('checkbox', { name: /Subplanners/ }));
      const ask = screen.getByRole('group', { name: 'Turn Subplanners on' });
      expect(ask).toHaveTextContent('Limit for each subplanner: none. With a paid API key, this can get expensive.');
      fireEvent.click(within(ask).getByRole('button', { name: 'Turn on' }));
      await waitFor(() => expect(lastRun(w)).toEqual({ delegationUnlimited: true }));
    });

    it('commits the depth within its bounds: empty or below the minimum is 1, past the cap is the cap', async () => {
      const { w } = await mount('dark', { advancedOpen: true, settings: kept({ delegationTokens: 500000 }) });
      await screen.findByRole('checkbox', { name: /Subplanners/ });
      type(/Maximum depth/, '');
      await waitFor(() => expect(lastRun(w)).toEqual({ delegationDepth: 1 }));
      expect(field(/Maximum depth/)).toHaveValue('1');
      type(/Maximum depth/, '9');
      await waitFor(() => expect(lastRun(w)).toEqual({ delegationDepth: 4 }));
      expect(field(/Maximum depth/)).toHaveValue('4');
      expect(toggle()).toBeChecked();
    });

    it('takes a new limit in millions after Change, and No limit in one click', async () => {
      const { w } = await mount('dark', { advancedOpen: true, settings: kept({ delegationTokens: 100_000_000 }) });
      await screen.findByRole('checkbox', { name: /Subplanners/ });
      press('Change');
      const box = field(/Limit for each subplanner/);
      expect(box).toHaveValue('100');
      expect(limit()).toHaveTextContent('million tokens');
      fireEvent.change(box, { target: { value: '7.5' } });
      expect(limit()).toHaveTextContent('Under 30M tokens, a subplanner may stop to ask you before it gets much done.');
      press('Save');
      await waitFor(() => expect(lastRun(w)).toEqual({ delegationTokens: 7_500_000 }));
      await waitFor(() => expect(within(limit()).getByRole('button', { name: 'No limit' })).toBeEnabled());
      press('No limit');
      await waitFor(() => expect(lastRun(w)).toEqual({ delegationUnlimited: true }));
    });
  });
});

describe('a supervisor stopped for the open run', () => {
  const stopped = {
    ...surfacePlan([surfaceTask({ id: 't1', order: 1, title: 'Parse the config' })], 'running'),
    runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'watch' as const, unsupervised: 'its wake-up turn failed twice' },
  };

  async function mountStopped(): Promise<World> {
    const { w } = await mount();
    let plan: typeof stopped | ReturnType<typeof surfacePlan> = stopped;
    w.daemon.answers['sessions.load'] = () => ok({ ok: true, plan, goal: 'Ship the parser' });
    const update = w.daemon.answers['settings.update'] as (params: undefined, body: unknown) => ReturnType<typeof ok>;
    // The daemon lifts the stop on the level set again, and announces the plan.
    w.daemon.answers['settings.update'] = (_params, body) => {
      plan = { ...stopped, runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'watch' as const } };
      w.daemon.push('s1', { type: 'plan_generated', plan });
      return update(undefined, body);
    };
    await act(() => daemonHost(WORKSPACE).open('s1'));
    return w;
  }

  it('says why under the Supervisor control, and turns it back on at the level already chosen', async () => {
    const w = await mountStopped();
    expect(await screen.findByText('Stopped for this run: its wake-up turn failed twice')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /^Supervisor/ })).toHaveValue('watch');

    fireEvent.click(screen.getByRole('button', { name: 'Turn back on' }));

    await waitFor(() => expect(w.daemon.calls('settings.update')).toContainEqual([undefined, { run: { supervisorLevel: 'watch' }, sessionId: 's1', workspace: WORKSPACE }]));
    await waitFor(() => expect(screen.queryByText(/Stopped for this run/)).toBeNull());
  });

  it('says nothing where the supervisor has not stopped', async () => {
    await mount();
    expect(await screen.findByRole('combobox', { name: /^Supervisor/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Turn back on' })).toBeNull();
  });
});

describe('a supervisor the wake-up rate guard paused in the open run', () => {
  const paused = {
    ...surfacePlan([surfaceTask({ id: 't1', order: 1, title: 'Parse the config' })], 'running'),
    runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'act' as const, pausedUntil: Date.UTC(2026, 11, 3, 21, 30) },
  };

  it('says it is paused and until when, and Resume now ends the pause at the level already chosen', async () => {
    const { w } = await mount('dark', { settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' } } });
    let plan: typeof paused | ReturnType<typeof surfacePlan> = paused;
    w.daemon.answers['sessions.load'] = () => ok({ ok: true, plan, goal: 'Ship the parser' });
    const update = w.daemon.answers['settings.update'] as (params: undefined, body: unknown) => ReturnType<typeof ok>;
    // The daemon ends the pause on the level set again, and announces the plan.
    w.daemon.answers['settings.update'] = (_params, body) => {
      plan = { ...paused, runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'act' as const } };
      w.daemon.push('s1', { type: 'plan_generated', plan });
      return update(undefined, body);
    };
    await act(() => daemonHost(WORKSPACE).open('s1'));
    expect(await screen.findByText(/^Paused by its wake-up rate guard until \d/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));
    // Act asks its risk first, as choosing it again after a stop does.
    fireEvent.click(await screen.findByRole('button', { name: 'Let it act' }));

    await waitFor(() => expect(w.daemon.calls('settings.update')).toContainEqual([undefined, { run: { supervisorLevel: 'act' }, sessionId: 's1', workspace: WORKSPACE }]));
    await waitFor(() => expect(screen.queryByText(/^Paused by its wake-up rate guard/)).toBeNull());
    expect(screen.queryByRole('button', { name: 'Resume now' })).toBeNull();
  });
});
