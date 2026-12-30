import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { addRunnerAccount, renameRunnerAccount, runnerAccountsFile, openTaskLog, RUN_SETTINGS_DEFAULTS, SUBPLANNER_CHILD,
  createTask, defaultEnabledRunners, flattenTasks, saveSession, saveState, loadState, RunnerRegistry, recordedInstalledPlanner, resetInstalledPlanner,
  RunnerInstallation as RealRunnerInstallation, recordRunnerAuth, recordedRunnerAuth, resetRunnerAuth, verifyRunnerSignIn,
  type AiProvider, type DiscoveredModel, type GlobalRunSettings, type IRunner, type LegacyPlanState, type PlannerUsability,
  ModelResolver as RealModelResolver, type ModelResolver, type PlannerModelMemory, type RunnerInstallation,
  type RunView, type RunnerId, type Session, type SessionDeps, SettingsService, createSession, sessionRuntimeSettings,
  type ConversationRequest, type ConversationTurn,
  PendingApprovals, approvalScopes, type ApprovalRequestMessage,
  AccountLimitMonitor, type AccountLimitCollector, type AccountLimitReading,
  type IIsolationPreview, type IsolationPreview,
} from '@ordewell/core';
import { FakeRunnerSession, FakeWorktreeIsolation } from '@ordewell/core/testing';
// Delegation is offered unless the kill switch is set (ADR-0056 M9); the tests
// that follow flip it to cover both ways.
const delegation = vi.hoisted(() => ({ offered: true }));
vi.mock('@ordewell/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@ordewell/core')>(),
  delegationOffered: () => delegation.offered,
}));

import { SessionView } from '@ordewell/ui/host';
import { ChatViewProvider as RealChatViewProvider } from '../providers/ChatViewProvider';
import { createExtension, type ExtensionServices } from '../ExtensionHost';
import type { ChatViewProvider } from '../providers/ChatViewProvider';
import type { SecretStore, ApiProvider } from '../adapters/SecretStore';
import type { ConfigChange, VsCodeConfig } from '../adapters/VsCodeConfig';
import type { VsCodeFileSystem } from '../adapters/VsCodeFileSystem';
import type { VsCodeNotification } from '../adapters/VsCodeNotification';
import type { HostToWebview, WebviewToHost } from '@ordewell/ui/protocol';
import type { ChildPlanHandle } from '@ordewell/core';
import { __panels, __resetPanels, commands, createFakeWebviewPanel, window } from '../test/vscode.mock';

const models: DiscoveredModel[] = [
  { modelId: 'claude-sonnet-4-5', modelLabel: 'Claude Sonnet 4.5', variants: [], runnerProvider: 'anthropic' },
];

function planWithOneTask(goal: string): LegacyPlanState {
  const at = '2026-01-01T00:00:00Z';
  return {
    tasks: [createTask({ id: 't1', order: 1, title: goal, prompt: goal, assignedRunner: 'claude-code', taskMode: 'default', attempted: true })],
    generatedAt: at,
    status: 'draft',
    runners: ['claude-code'],
    lastUpdated: at,
  };
}

function fakeChat() {
  const messages = new vscode.EventEmitter<WebviewToHost>();
  const conversation = {
    receive: vi.fn(), note: vi.fn(), holdPrompt: vi.fn(), unsendPrompt: vi.fn(),
    nextPrompt: vi.fn(() => undefined), stop: vi.fn(), reset: vi.fn(), reload: vi.fn(), resync: vi.fn(), waiting: vi.fn(),
  };
  const run = { receive: vi.fn(), adopt: vi.fn(), reset: vi.fn(), clearIsolation: vi.fn() };
  // The real fold's cues over spied folds: what the host does with a message
  // is under test, and every message still reaches the two spies.
  const view = Object.assign(new SessionView(() => {}), { conversation, run });
  const provider = {
    onMessage: messages.event,
    onShown: () => ({ dispose() {} }),
    view,
    conversation,
    run,
    resendAllState: vi.fn(),
    restoreChat: vi.fn(),
    replaceConversation: vi.fn(),
    setState: vi.fn(),
    showError: vi.fn(),
    showPlan: vi.fn(),
    showPlanStatus: vi.fn(),
    showRunActivity: vi.fn(),
    adoptRun: vi.fn(),
    planApproved: vi.fn(),
    setPlanDockHeight: vi.fn(),
    setRunSettings: vi.fn(),
    setSkills: vi.fn(),
    setTaskSkills: vi.fn(),
    setModels: vi.fn(),
    setModelsByRunner: vi.fn(),
    setRunnerList: vi.fn(),
    setEnabledRunnerIds: vi.fn(),
    setModelAllowlist: vi.fn(),
    setModesByRunner: vi.fn(),
    sendConfiguredProviders: vi.fn(),
    setModelConfig: vi.fn(),
    setModelOptions: vi.fn(),
    setModelDiscoveryErrors: vi.fn(),
    setModelDiscovery: vi.fn(),
    setPlannerBackends: vi.fn(),
    clearIsolationHandoff: vi.fn(),
    reveal: vi.fn(),
    setAccountLimits: vi.fn(),
    postMessage: vi.fn(),
    setIsolationPreview: vi.fn(),
  };
  return { messages, provider };
}

function fakeVscodeApi() {
  const showWarningMessage = vi.fn();
  const showInformationMessage = vi.fn();
  const windowStateListeners: Array<(state: { focused: boolean }) => void> = [];
  const folderListeners: Array<() => void> = [];
  const api = {
    window: {
      state: { focused: true },
      onDidChangeWindowState: vi.fn((listener: (state: { focused: boolean }) => void) => {
        windowStateListeners.push(listener);
        return { dispose: vi.fn() };
      }),
      registerWebviewViewProvider: vi.fn(() => ({ dispose: vi.fn() })),
      registerWebviewPanelSerializer: vi.fn(() => ({ dispose: vi.fn() })),
      showWarningMessage,
      showInformationMessage,
      showErrorMessage: vi.fn(),
      showInputBox: vi.fn(),
      createQuickPick: vi.fn(),
    },
    commands: {
      registerCommand: vi.fn(() => ({ dispose: vi.fn() })),
      executeCommand: vi.fn(async (..._args: unknown[]) => undefined),
    },
    workspace: {
      registerFileSystemProvider: vi.fn(() => ({ dispose: vi.fn() })),
      onDidChangeWorkspaceFolders: vi.fn((listener: () => void) => { folderListeners.push(listener); return { dispose: vi.fn() }; }),
    },
    QuickInputButtons: { Back: {} },
    ProgressLocation: { Notification: 15 },
  };
  return {
    api: api as unknown as typeof vscode,
    showWarningMessage,
    showInformationMessage,
    /** The window gained or lost focus. */
    /** What the window last set a `when`-clause key to. */
    context: (key: string): unknown => vi.mocked(api.commands.executeCommand).mock.calls.filter(([id, name]) => id === 'setContext' && name === key).at(-1)?.[2],
    focus: (focused: boolean) => { for (const listener of windowStateListeners) listener({ focused }); },
    /** A folder was added to or removed from the window's workspace. */
    foldersChanged: () => { for (const listener of folderListeners) listener(); },
  };
}

/** A configuration change that touched exactly these `ordewell.*` settings, as VS Code's event says it. */
function settingsChanged(...settings: string[]): ConfigChange {
  return { affects: (setting) => settings.includes(setting) };
}

function fakeConfig() {
  const listeners: Array<(change: ConfigChange) => void> = [];
  const values: Record<string, unknown> = {
    aiProvider: 'openrouter',
    rawAiProvider: '',
    apiKey: 'sk-test',
    planningModel: 'vendor/model',
    orchestratorModel: 'vendor/model',
    rawOrchestratorModel: 'vendor/model',
    plannerThinkingEffort: '',
    enabledRunners: ['claude-code'],
    autonomousMode: true,
    openAiBaseUrl: '',
    openaiCompatibleBaseUrl: '',
    configuredProviders: ['openrouter'] as ApiProvider[],
    maxParallelSessions: 2,
    traces: { enabled: false, port: 4318, path: '/v1/traces' },
  };
  const config = {
    get aiProvider() { return values.aiProvider as AiProvider; },
    get rawAiProvider() { return values.rawAiProvider as string; },
    get apiKey() { return values.apiKey as string; },
    getProviderApiKey: () => values.apiKey as string,
    get planningModel() { return values.planningModel as string; },
    get orchestratorModel() { return values.orchestratorModel as string; },
    get rawOrchestratorModel() { return values.rawOrchestratorModel as string; },
    get plannerThinkingEffort() { return values.plannerThinkingEffort as string; },
    get enabledRunners() { return values.enabledRunners as string[]; },
    get unsavedEnabledRunners() { return values.enabledRunners as string[]; },
    get autonomousMode() { return values.autonomousMode as boolean; },
    get openAiBaseUrl() { return values.openAiBaseUrl as string; },
    get openaiCompatibleBaseUrl() { return values.openaiCompatibleBaseUrl as string; },
    get configuredProviders() { return values.configuredProviders as ApiProvider[]; },
    get maxParallelSessions() { return values.maxParallelSessions as number; },
    get traces() { return values.traces as VsCodeConfig['traces']; },
    unusedPlanningKey: () => null,
    reloadSavedCredentials: () => false,
    update: vi.fn(async (key: string, value: unknown) => { values[key] = value; }),
    updateTraces: vi.fn(async (change: object) => { Object.assign(config.traces, change); }),
    onDidChange: vi.fn((listener: (change: ConfigChange) => void) => { listeners.push(listener); return { dispose: vi.fn() }; }),
  };
  /** The settings named changed; none named is a change to a setting nothing here reads. */
  const fire = (...settings: string[]) => { for (const listener of listeners) listener(settingsChanged(...settings)); };
  return { config: config as unknown as VsCodeConfig, listeners, values, fire };
}

function fakeSession() {
  let runSettingsValue: GlobalRunSettings = { ...RUN_SETTINGS_DEFAULTS };
  let runnerList: RunnerId[] | undefined;
  const spies = {
    /** This window's own runner list (ADR-0086); none until it is chosen. */
    enabledRunnerList: vi.fn((): RunnerId[] | undefined => runnerList && [...runnerList]),
    chooseRunners: vi.fn((list: readonly RunnerId[] | undefined) => { runnerList = list && [...list]; }),
    sessionId: 's1',
    rootSessionId: 's1',
    children: { list: vi.fn(async () => []), find: vi.fn(async (_id: string): Promise<import('@ordewell/core').ChildPlanHandle | null> => null), onChange: vi.fn(() => () => {}) },
    plannerSettingsChanged: vi.fn(),
    reschedule: vi.fn(async () => {}),
    applyRunSettings: vi.fn((changes: Partial<GlobalRunSettings>) => {
      runSettingsValue = { ...runSettingsValue, ...changes };
    }),
    /** This window's session copy, which its panel shows (ADR-0030). */
    runSettings: vi.fn(() => ({ ...runSettingsValue })),
    delegationPending: false,
    isExecuting: false,
    isConversationActive: false,
    isPlannerBusy: false,
    status: 'draft',
    planState: null as LegacyPlanState | null,
    planTasks: [],
    runSnapshot: vi.fn((): RunView => ({ tasks: [], runMerge: null, handoff: null, mergeResult: null })),
    taskLogAttempts: vi.fn(() => []),
    taskLog: vi.fn(() => []),
    invokeTaskCommand: vi.fn(() => ''),
    outstandingApprovals: vi.fn(() => []),
    isolationView: vi.fn(() => null),
    removeQueuedMessage: vi.fn(),
    reset: vi.fn(),
    abortPlannerTurn: vi.fn(() => false),
    loadPlan: vi.fn(),
    leaveAsItStands: vi.fn(),
    destroy: vi.fn(),
    heldElsewhere: vi.fn(() => null),
    execute: vi.fn(async () => ({ ok: true, message: 'done' })),
    executePlan: vi.fn(async () => {}),
    stopExecution: vi.fn(),
    startPlanning: vi.fn(async (goal: string) => planWithOneTask(goal)),
    continueConversation: vi.fn(async () => planWithOneTask('continued')),
    compactConversation: vi.fn(async (): Promise<unknown> => ({ summary: 'the summary', keptMessages: 4 })),
    cancelTask: vi.fn(async () => {}),
    retryTask: vi.fn(async () => {}),
    markTaskComplete: vi.fn(async () => {}),
    markTaskIncomplete: vi.fn(async () => {}),
    forceStartTask: vi.fn(async () => {}),
    runTask: vi.fn(async () => {}),
    announcedApprovals: vi.fn((): ApprovalRequestMessage[] => []),
  };
  return {
    session: spies as unknown as Session,
    spies,
    /** The copy this window's session opened with, or took from a change (ADR-0030). */
    setRunSettings: (value: GlobalRunSettings) => { runSettingsValue = { ...value }; },
  };
}

function fakeResolver(modelsByRunner: Partial<Record<string, DiscoveredModel[]>> = { 'claude-code': models }) {
  return {
    dispose: vi.fn(),
    refreshRunnerModels: vi.fn(),
    onVendorRetry: vi.fn(() => () => {}),
    getStaleListings: vi.fn(() => ({})),
    forgetRunnerModels: vi.fn(),
    modelsForRunners: vi.fn(async (runners: string[]) => {
      const out: Partial<Record<string, DiscoveredModel[]>> = {};
      for (const r of runners) out[r] = modelsByRunner[r] ?? [];
      return out;
    }),
    pickerOptions: vi.fn(async () => []),
    refresh: vi.fn(async () => {}),
    invalidate: vi.fn(),
    getDiscoveryErrors: vi.fn(() => ({})),
    getRunnerDiscoveryErrors: vi.fn(() => ({})),
    getPlannerDiscoveryErrors: vi.fn(() => ({})),
    getRunnerUnlisted: vi.fn(() => ({})),
    rediscoverRunner: vi.fn(async (runner: string) => modelsByRunner[runner] ?? []),
    getCachedRunnerModels: vi.fn((runner: string) => modelsByRunner[runner] ?? []),
    getCachedPickerOptions: vi.fn(() => []),
    plannerCatalog: vi.fn(async () => []),
    cachedPlannerCatalog: vi.fn(() => []),
    contextWindowFor: vi.fn(() => undefined),
    maxOutputTokensFor: vi.fn(() => undefined),
    listPriceOf: vi.fn(() => undefined),
    warmPickerOptions: vi.fn(),
    withRunnerEnv: vi.fn(),
    holdRunnerEnv: vi.fn(),
  } satisfies Record<keyof ModelResolver, unknown>;
}

function fakeRunnerInstallation(installed: string[]) {
  return {
    dispose: vi.fn(),
    filterInstalled: vi.fn(async (runners: string[]) => runners.filter((r) => installed.includes(r))),
    plannerUsability: vi.fn(async (_runner?: string): Promise<PlannerUsability> => ({ usable: true, reason: undefined })),
    runnerUsability: vi.fn(async (_runner?: string): Promise<PlannerUsability> => ({ usable: true, reason: undefined })),
    // A discovery refresh asks again; the fake keeps no verdicts, so it is a no-op.
    refresh: vi.fn(),
  };
}

function fakeSettings() {
  let run = { ...RUN_SETTINGS_DEFAULTS };
  const watchers: Array<() => void> = [];
  return {
    watchers,
    /** Another surface saved the file. */
    saved: () => { for (const listener of watchers) listener(); },
    watch: vi.fn((listener: () => void) => { watchers.push(listener); return { dispose: vi.fn() }; }),
    getAll: vi.fn(() => ({})),
    getEnabledRunners: vi.fn((): string[] | undefined => undefined),
    getRunSettings: vi.fn(() => ({ ...run })),
    updateRunSettings: vi.fn((changes: Partial<typeof run>) => { run = { ...run, ...changes }; }),
    setAutonomousMode: vi.fn(),
  };
}

function harness(overrides: {
  modelResolver?: ReturnType<typeof fakeResolver>;
  runnerInstallation?: ReturnType<typeof fakeRunnerInstallation>;
  chatProvider?: ChatViewProvider;
  accountLimits?: AccountLimitMonitor;
  /** A settings file of the test's own, in place of the fake that holds nothing. */
  settingsService?: SettingsService;
  sessionFactory?: ExtensionServices['sessionFactory'];
  isolationPreview?: IIsolationPreview;
  lastGoal?: ExtensionServices['lastGoal'];
  /** A folder another window had open, in place of a fresh one. */
  workspace?: string;
} = {}) {
  const workspace = overrides.workspace ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-host-'));
  const vscodeApi = fakeVscodeApi();
  const chat = fakeChat();
  const config = fakeConfig();
  const session = fakeSession();
  const settings = fakeSettings();
  const sessionDeps: { current?: SessionDeps } = {};
  const resolver = overrides.modelResolver ?? fakeResolver();
  const installation = overrides.runnerInstallation ?? fakeRunnerInstallation(['claude-code']);
  const runnerRegistry = new RunnerRegistry();
  const stored = new Map<string, unknown>();
  const globalState = {
    get: (key: string) => stored.get(key),
    update: vi.fn(async (key: string, value: unknown) => { stored.set(key, value); }),
  };

  const notifications = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), confirm: vi.fn() };

  const services: ExtensionServices = {
    context: { subscriptions: [], extensionUri: { toString: () => 'file:///ext' }, globalState } as unknown as vscode.ExtensionContext,
    outputChannel: { appendLine: vi.fn() } as unknown as vscode.OutputChannel,
    secretStore: { set: vi.fn(), get: vi.fn() } as unknown as SecretStore,
    config: config.config,
    runnerRegistry,
    runnerInstallation: installation as unknown as RunnerInstallation,
    fsAdapter: { getWorkspaceRoot: () => workspace } as unknown as VsCodeFileSystem,
    notifications: notifications as unknown as VsCodeNotification,
    runner: { stopAll: vi.fn() } as unknown as IRunner,
    settingsService: overrides.settingsService ?? settings as unknown as SettingsService,
    plannerModelMemory: { remember: vi.fn(), getPlannerModel: vi.fn(() => undefined), recall: vi.fn(() => ({ model: '', effort: '', source: 'default' })) } as unknown as PlannerModelMemory,
    modelResolver: resolver as unknown as ModelResolver,
    chatProvider: overrides.chatProvider ?? chat.provider as unknown as ChatViewProvider,
    sessionFactory: (deps) => { sessionDeps.current = deps; return overrides.sessionFactory?.(deps) ?? session.session; },
    ...(overrides.accountLimits ? { accountLimits: overrides.accountLimits } : {}),
    ...(overrides.lastGoal ? { lastGoal: overrides.lastGoal } : {}),
    ...(overrides.isolationPreview ? { isolationPreview: overrides.isolationPreview } : {}),
  };

  const host = createExtension(services, vscodeApi.api);
  return {
    host,
    /** The window as it stands once every agent has answered, which start() does not wait for. */
    settled: async () => {
      await host.start();
      await vi.waitFor(() => expect(services.outputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining('Models discovered')));
    },
    workspace,
    vscodeApi,
    chat,
    config,
    session,
    settings,
    resolver,
    installation,
    notifications,
    services,
    sessionDeps,
  };
}

describe('the extension host wires one state, one deps bag and one lifecycle', () => {
  let h: ReturnType<typeof harness>;

  beforeEach(() => {
    h = harness();
  });
  afterEach(() => {
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  it('disposes discovery services with the host', () => {
    h.host.dispose();
    expect(h.resolver.dispose).toHaveBeenCalledOnce();
    expect(h.installation.dispose).toHaveBeenCalledOnce();
  });

  it('routes a child message through its directory handle, never through the root Session', async () => {
    const child = { sessionId: 'child', parent: 's1', node: '0/1', title: 'Delegate', depth: 1, state: 'parked' as const };
    const message = vi.fn(() => ({ ok: true as const, status: 'queued' as const }));
    h.session.spies.children.find.mockResolvedValue({ entry: () => child, view: () => ({ child, plan: null, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } }), watch: () => () => {}, message } as unknown as import('@ordewell/core').ChildPlanHandle);
    await h.host.start();
    h.chat.messages.fire({ type: 'openChild', childId: 'child' });
    await vi.waitFor(() => expect(h.chat.provider.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'childView' })));
    h.chat.messages.fire({ type: 'messageChild', childId: 'child', text: 'Check rounding' });
    await vi.waitFor(() => expect(message).toHaveBeenCalledWith('Check rounding'));
    expect(h.session.spies.execute).not.toHaveBeenCalled();
    h.host.dispose();
  });

  describe('child plans', () => {
    const child = { sessionId: 'nested', parent: 'child', node: '0/1/1', taskId: 'n', title: 'Nested', depth: 2, state: 'parked' as const };
    const control = vi.fn(async () => ({ ok: true as const, message: 'Sent.' }));

    function seatChild(): void {
      const location = { baseDir: h.workspace, sessionId: 'nested', rootSessionId: 's1' };
      openTaskLog(location, 'runner').append([{ type: 'turn_start', message: 'do it' }]);
      h.session.spies.children.find.mockImplementation(async (id: string) => id === 'nested' ? {
        entry: () => child,
        view: () => ({ child, plan: { tasks: [{ id: 'runner', order: 1, title: 'Runner', type: 'structured', status: 'in_progress', subtasks: [] }] }, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } }),
        watch: () => () => {},
        control,
        logLocation: () => location,
      } as unknown as ChildPlanHandle : null);
    }

    async function openedTab() {
      seatChild();
      await h.host.start();
      h.chat.messages.fire({ type: 'openChildTaskLog', childId: 'nested', taskId: 'runner' });
      await vi.waitFor(() => expect(__panels).toHaveLength(1));
      __panels[0].__receive({ type: 'ready' });
      return __panels[0];
    }

    beforeEach(() => {
      __resetPanels();
      control.mockClear();
    });

    it('answers a question on the child that holds it, never through the root Session', async () => {
      seatChild();
      await h.host.start();
      h.chat.messages.fire({ type: 'openChild', childId: 'nested' });
      await vi.waitFor(() => expect(h.chat.provider.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'childView' })));

      h.chat.messages.fire({ type: 'answerChildCheckpoint', answerId: 'a1', childId: 'nested', taskId: 'runner', question: 'Which rounding?', answer: 'approve' });

      await vi.waitFor(() => expect(control).toHaveBeenCalledWith('runner', { kind: 'checkpoint', answer: 'approve', question: 'Which rounding?' }));
      expect(h.session.spies.execute).not.toHaveBeenCalled();
      h.host.dispose();
    });

    it('sends a tab\'s message down the tree, never through the root Session', async () => {
      const panel = await openedTab();

      panel.__receive({ type: 'sendTaskMessage', text: 'Check rounding.' });

      await vi.waitFor(() => expect(control).toHaveBeenCalledWith('runner', { kind: 'message', text: 'Check rounding.' }));
      expect(h.session.spies.execute).not.toHaveBeenCalled();
      h.host.dispose();
    });

    it('says in the chat why a runner chat did not open', async () => {
      await h.host.start();

      h.chat.messages.fire({ type: 'openChildTaskLog', childId: 'gone', taskId: 'runner' });

      await vi.waitFor(() => expect(h.chat.provider.postMessage).toHaveBeenCalledWith({ type: 'childNotice', childId: 'gone', message: 'This child plan is no longer in this session.' }));
      expect(__panels).toHaveLength(0);
      h.host.dispose();
    });

    it('leaves open tabs alone when another child fails to open', async () => {
      const panel = await openedTab();

      h.chat.messages.fire({ type: 'openChild', childId: 'gone' });

      await vi.waitFor(() => expect(h.chat.provider.postMessage).toHaveBeenCalledWith({ type: 'childClosed' }));
      expect(panel.dispose).not.toHaveBeenCalled();
      h.host.dispose();
    });

    it('closes what belonged to the old tree when the session changes', async () => {
      const panel = await openedTab();
      h.chat.messages.fire({ type: 'openChild', childId: 'nested' });
      await vi.waitFor(() => expect(h.chat.provider.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'childView' })));
      (h.chat.provider.postMessage as unknown as ReturnType<typeof vi.fn>).mockClear();
      h.session.spies.reset.mockImplementation(() => { h.session.spies.rootSessionId = 's2'; });

      h.chat.messages.fire({ type: 'newSession' });

      await vi.waitFor(() => expect(h.chat.provider.postMessage).toHaveBeenCalledWith({ type: 'childClosed' }));
      expect(panel.dispose).toHaveBeenCalled();
      expect(h.chat.provider.postMessage).toHaveBeenCalledWith({ type: 'children', rootId: 's2', children: [] });
      h.host.dispose();
    });

    it('leaves tabs open when the plan changes under the same session', async () => {
      const panel = await openedTab();

      h.session.spies.reset.mockImplementation(() => {});
      h.chat.messages.fire({ type: 'newSession' });

      expect(panel.dispose).not.toHaveBeenCalled();
      h.host.dispose();
    });

    it('brings a reloaded child tab back through the tree', async () => {
      seatChild();
      await h.host.start();
      const registered = (window.registerWebviewPanelSerializer as unknown as ReturnType<typeof vi.fn>).mock.calls;
      const revive = registered.filter(([viewType]) => viewType === 'ordewellChildTaskLog').at(-1)?.[1] as vscode.WebviewPanelSerializer | undefined;
      const panel = createFakeWebviewPanel('ordewellChildTaskLog', 'Task 1 · Runner');

      await revive?.deserializeWebviewPanel(panel as unknown as vscode.WebviewPanel, { childId: 'nested', taskId: 'runner' });
      panel.__receive({ type: 'sendTaskMessage', text: 'Back again.' });

      await vi.waitFor(() => expect(control).toHaveBeenCalledWith('runner', { kind: 'message', text: 'Back again.' }));
      expect(panel.dispose).not.toHaveBeenCalled();
      h.host.dispose();
    });

    it('shows a reconnecting chat the child it had open', async () => {
      seatChild();
      await h.host.start();
      h.chat.messages.fire({ type: 'openChild', childId: 'nested' });
      await vi.waitFor(() => expect(h.chat.provider.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'childView' })));
      (h.chat.provider.postMessage as unknown as ReturnType<typeof vi.fn>).mockClear();

      h.chat.messages.fire({ type: 'ready' });

      await vi.waitFor(() => expect(h.chat.provider.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'childView' })));
      h.host.dispose();
    });
  });

  it('hands the session the shared settings as they are, enabled runners included, read at each call', () => {
    h.settings.getAll.mockReturnValue({ enabledRunners: ['opencode'] });
    expect(h.sessionDeps.current?.settings().enabledRunners).toEqual(['opencode']);

    h.settings.getAll.mockReturnValue({ enabledRunners: ['claude-code', 'codex'] });
    expect(h.sessionDeps.current?.settings().enabledRunners).toEqual(['claude-code', 'codex']);
  });

  it('leaves the session to the config\'s defaults while the user has chosen no runners', () => {
    h.settings.getAll.mockReturnValue({});

    expect(h.sessionDeps.current?.settings().enabledRunners).toBeUndefined();
  });

  it('draws the runner header again when another surface changes the settings file', async () => {
    await h.host.start();
    h.chat.provider.setEnabledRunnerIds.mockClear();
    h.config.values.enabledRunners = ['claude-code', 'codex'];
    h.installation.filterInstalled.mockImplementation(async (runners: string[]) => runners);

    h.settings.saved();

    await vi.waitFor(() => expect(h.chat.provider.setEnabledRunnerIds).toHaveBeenCalledWith(['claude-code', 'codex']));
  });

  it('does not rediscover models for a save that leaves the enabled runners as they were', async () => {
    await h.host.start();
    h.resolver.refreshRunnerModels.mockClear();

    h.settings.saved();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(h.resolver.refreshRunnerModels).not.toHaveBeenCalled();
  });

  it('draws the allowlist another surface saved, though the enabled runners are as they were', async () => {
    await h.host.start();
    h.resolver.refreshRunnerModels.mockClear();
    h.chat.provider.setModelAllowlist.mockClear();
    h.settings.getAll.mockReturnValue({ modelAllowlist: { codex: ['gpt-5'] } });

    h.settings.saved();

    expect(h.chat.provider.setModelAllowlist).toHaveBeenCalledWith({ codex: ['gpt-5'] });
    expect(h.resolver.refreshRunnerModels).not.toHaveBeenCalled();
  });

  it('shows the run settings another surface saved', async () => {
    await h.host.start();
    h.chat.provider.setRunSettings.mockClear();

    h.settings.saved();

    expect(h.chat.provider.setRunSettings).toHaveBeenCalled();
  });

  it('registers the webview, the host commands and the webview listener through the given vscode api', async () => {
    await h.host.start();

    expect(h.vscodeApi.api.window.registerWebviewViewProvider).toHaveBeenCalledWith('ordewellChatView', h.chat.provider, expect.anything());
    // Task-log panels are created through the `vscode` module itself, so their
    // serializer registers there rather than on this injected api.
    expect(window.registerWebviewPanelSerializer).toHaveBeenCalledWith('ordewellTaskLog', expect.anything());
    expect(h.vscodeApi.api.commands.registerCommand).toHaveBeenCalledWith('ordewell.setPlanner', expect.any(Function));
  });

  it('replays plan, planner state and models when the webview reconnects', async () => {
    await h.settled();

    h.chat.messages.fire({ type: 'sendMessage', text: 'build a parser', typed: true });
    await vi.waitFor(() => expect(h.session.spies.startPlanning).toHaveBeenCalled());

    h.chat.provider.resendAllState.mockClear();
    h.chat.provider.showPlan.mockClear();
    h.chat.provider.setModels.mockClear();

    h.chat.messages.fire({ type: 'ready' });

    await vi.waitFor(() => expect(h.chat.provider.resendAllState).toHaveBeenCalled());
    expect(h.session.spies.startPlanning).toHaveBeenCalledWith('build a parser', ['claude-code'], { surface: 'vscode' });
    expect(h.chat.provider.showPlan).toHaveBeenCalledWith(expect.objectContaining({
      tasks: [expect.objectContaining({ id: 't1' })],
    }));
    await vi.waitFor(() => expect(h.chat.provider.setModels).toHaveBeenCalledWith(models));
    expect(h.chat.provider.setRunSettings).toHaveBeenCalledWith(expect.any(Boolean), RUN_SETTINGS_DEFAULTS, 2, false, { enabled: false, port: 4318, path: '/v1/traces' });
    await vi.waitFor(() => expect(h.chat.provider.setPlannerBackends).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'claude-code', usable: true })]),
      'openrouter', undefined, '', undefined,
    ));
  });

  it('redraws the planner flags when a task fails, since the failure may be its agent signing out', async () => {
    await h.host.start();
    await vi.waitFor(() => expect(h.chat.provider.setPlannerBackends).toHaveBeenCalled());
    h.chat.provider.setPlannerBackends.mockClear();

    h.sessionDeps.current?.broadcast({ type: 'task_updated', taskId: 't1', changes: { status: 'in_progress' } });
    h.sessionDeps.current?.broadcast({ type: 'task_updated', taskId: 't1', changes: { status: 'failed' } });

    await vi.waitFor(() => expect(h.chat.provider.setPlannerBackends).toHaveBeenCalledTimes(1));
  });

  it('says detection is under way, and the planner list that arrives ends it', async () => {
    const installation = fakeRunnerInstallation(['claude-code']);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    installation.plannerUsability.mockImplementation(async () => {
      await gate;
      return { usable: true };
    });
    const local = harness({ runnerInstallation: installation });
    try {
      const started = local.host.start();
      await vi.waitFor(() => expect(local.chat.provider.postMessage)
        .toHaveBeenCalledWith({ type: 'agentDetection', state: 'detecting' }));
      release();
      await vi.waitFor(() => expect(local.chat.provider.setPlannerBackends).toHaveBeenCalled());
      await started;
    } finally {
      release();
      fs.rmSync(local.workspace, { recursive: true, force: true });
    }
  });

  it('reports a failed detection with why, and Retry asks the host again', async () => {
    const installation = fakeRunnerInstallation(['claude-code']);
    let fail = true;
    installation.plannerUsability.mockImplementation(async () => {
      if (fail) throw new Error('the install probe failed');
      return { usable: true };
    });
    const local = harness({ runnerInstallation: installation });
    try {
      await local.host.start();
      await vi.waitFor(() => expect(local.chat.provider.postMessage).toHaveBeenCalledWith({
        type: 'agentDetection', state: 'failed', error: 'the install probe failed',
      }));

      fail = false;
      local.chat.provider.postMessage.mockClear();
      local.chat.provider.setPlannerBackends.mockClear();
      local.chat.messages.fire({ type: 'refreshModels', rediscover: true });

      await vi.waitFor(() => expect(local.chat.provider.postMessage)
        .toHaveBeenCalledWith({ type: 'agentDetection', state: 'detecting' }));
      await vi.waitFor(() => expect(local.chat.provider.setPlannerBackends).toHaveBeenCalled());
    } finally {
      fs.rmSync(local.workspace, { recursive: true, force: true });
    }
  });

  // First-run audit F2: Detect again's first answer must not be a "not installed" cached before the install.
  it('asks the install probe afresh, PATH included, before judging who plans on Detect again', async () => {
    const installation = fakeRunnerInstallation(['claude-code']);
    const local = harness({ runnerInstallation: installation });
    try {
      await local.host.start();
      installation.refresh.mockClear();
      installation.plannerUsability.mockClear();

      local.chat.messages.fire({ type: 'refreshModels', rediscover: true });

      await vi.waitFor(() => expect(installation.plannerUsability).toHaveBeenCalled());
      expect(installation.refresh).toHaveBeenCalled();
      expect(installation.refresh.mock.invocationCallOrder[0]).toBeLessThan(installation.plannerUsability.mock.invocationCallOrder[0]);
    } finally {
      fs.rmSync(local.workspace, { recursive: true, force: true });
    }
  });

  it('looks for an agent installed or signed in outside VS Code, and draws the planners only when one changed', async () => {
    const installation = fakeRunnerInstallation(['claude-code']);
    let auth: { state: 'signed-in' | 'signed-out' } = { state: 'signed-out' };
    installation.plannerUsability.mockImplementation(async (runner?: string) => (runner === 'claude-code' ? { usable: true, auth } : { usable: false, reason: 'not installed' }));
    const local = harness({ runnerInstallation: installation });
    try {
      await local.host.start();
      await vi.waitFor(() => expect(local.chat.provider.setPlannerBackends).toHaveBeenCalled());
      installation.refresh.mockClear();
      installation.plannerUsability.mockClear();
      local.chat.provider.setPlannerBackends.mockClear();

      local.chat.messages.fire({ type: 'lookForAgents' });
      await vi.waitFor(() => expect(installation.plannerUsability).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(installation.refresh).toHaveBeenCalled();
      expect(local.chat.provider.setPlannerBackends).not.toHaveBeenCalled();

      auth = { state: 'signed-in' };
      local.chat.messages.fire({ type: 'lookForAgents' });
      await vi.waitFor(() => expect(local.chat.provider.setPlannerBackends).toHaveBeenCalled());
    } finally {
      fs.rmSync(local.workspace, { recursive: true, force: true });
    }
  });

  it('opening a task\'s model dropdown asks no agent again, and a Retry or Refresh asks every one', async () => {
    await h.host.start();
    h.resolver.refreshRunnerModels.mockClear();

    h.chat.messages.fire({ type: 'refreshModels' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.resolver.refreshRunnerModels).not.toHaveBeenCalled();

    h.chat.messages.fire({ type: 'refreshModels', rediscover: true });
    await vi.waitFor(() => expect(h.resolver.refreshRunnerModels).toHaveBeenCalledTimes(1));
  });

  it('seeds the run view when the webview reconnects, so a task waiting on a runner approval keeps its badge', async () => {
    await h.host.start();
    h.chat.messages.fire({ type: 'sendMessage', text: 'build a parser', typed: true });
    await vi.waitFor(() => expect(h.session.spies.startPlanning).toHaveBeenCalled());

    // A run is going and a task is blocked on a runner approval: nothing on the
    // wire will say so again until the user answers, so a recreated webview has
    // to be told now.
    (h.session.spies as unknown as { planState: unknown }).planState = {};
    const view: RunView = {
      tasks: [{
        id: 't1', order: 1, title: 'Parse JSON', type: 'ai', status: 'in_progress', description: '', dependencies: [],
        assignedRunner: 'claude-code', assignedModel: null, taskMode: 'build', prompt: 'do it', subtasks: [],
        userSteps: undefined, autonomy: undefined, sliceType: undefined, userStoriesCovered: undefined,
        verdict: null, awaitingApproval: 2,
      }],
      runMerge: null, handoff: null, mergeResult: null,
    };
    h.session.spies.runSnapshot = vi.fn(() => view);

    h.chat.messages.fire({ type: 'ready' });

    await vi.waitFor(() => expect(h.chat.provider.adoptRun).toHaveBeenCalledWith(view));
  });

  it('signs a planner in through the router, and tells the chat when there is no login to run', async () => {
    await h.host.start();
    // This fake installation reports no auth verdict, so the module has no
    // login command: the one path that answers without a terminal or a poll.
    h.chat.messages.fire({ type: 'loginPlanner', runner: 'codex' });

    await vi.waitFor(() => expect(h.notifications.info).toHaveBeenCalledWith('Ordewell has no login for Codex.'));
    expect(h.chat.provider.postMessage).toHaveBeenCalledWith({
      type: 'plannerLoginEnded', runner: 'codex', ok: false, message: 'Ordewell has no login for Codex.',
    });
    expect(h.installation.runnerUsability).toHaveBeenCalledWith('codex');
  });

  it('remembers the dragged plan dock height for the next webview to open', async () => {
    await h.host.start();
    h.chat.messages.fire({ type: 'ready' });
    await vi.waitFor(() => expect(h.chat.provider.setPlanDockHeight).toHaveBeenCalledWith(undefined));

    h.chat.messages.fire({ type: 'setPlanDockHeight', height: 340 });
    h.chat.provider.setPlanDockHeight.mockClear();
    h.chat.messages.fire({ type: 'ready' });

    await vi.waitFor(() => expect(h.chat.provider.setPlanDockHeight).toHaveBeenCalledWith(340));
  });

  it('tells the session its planner settings changed and reschedules on a config change, and clears no catalog', async () => {
    await h.host.start();
    h.resolver.invalidate.mockClear();
    h.resolver.refreshRunnerModels.mockClear();

    h.config.fire('aiProvider', 'orchestratorModel', 'plannerThinkingEffort');

    expect(h.session.spies.reschedule).toHaveBeenCalled();
    expect(h.session.spies.plannerSettingsChanged).toHaveBeenCalled();
    expect(h.resolver.invalidate).not.toHaveBeenCalled();
    expect(h.resolver.refreshRunnerModels).not.toHaveBeenCalled();
  });

  it('draws a planner, model or effort changed in VS Code Settings, which no pick in the webview published', async () => {
    await h.host.start();
    h.chat.provider.setModelConfig.mockClear();
    h.chat.provider.setPlannerBackends.mockClear();
    h.resolver.invalidate.mockClear();
    h.resolver.refreshRunnerModels.mockClear();

    h.config.values.orchestratorModel = 'vendor/picked-in-settings-ui';
    h.config.values.aiProvider = 'anthropic';
    h.config.fire('orchestratorModel', 'aiProvider');

    await vi.waitFor(() => expect(h.chat.provider.setModelConfig).toHaveBeenCalledWith(expect.objectContaining({ orchestrator: 'vendor/picked-in-settings-ui' })));
    await vi.waitFor(() => expect(h.chat.provider.setPlannerBackends).toHaveBeenCalled());
    // Drawn from what is held: no agent is asked and no catalog is cleared.
    expect(h.resolver.invalidate).not.toHaveBeenCalled();
    expect(h.resolver.refreshRunnerModels).not.toHaveBeenCalled();
  });

  it('draws nothing of the planner for a setting that is not the planner\'s', async () => {
    await h.settled();
    h.chat.provider.setModelConfig.mockClear();

    h.config.fire('autonomousMode');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(h.chat.provider.setModelConfig).not.toHaveBeenCalled();
  });

  it('invalidates only the vendor whose key or endpoint setting changed', async () => {
    await h.host.start();
    h.resolver.invalidate.mockClear();

    h.config.fire('apiKey');
    expect(h.resolver.invalidate).toHaveBeenLastCalledWith({ vendors: ['google'] });

    h.config.fire('openAiBaseUrl', 'anthropicApiKey');
    expect(h.resolver.invalidate).toHaveBeenLastCalledWith({ vendors: ['openrouter', 'anthropic'] });
    expect(h.resolver.invalidate).toHaveBeenCalledTimes(2);
  });

  it('logs a failed reschedule on a config change instead of leaving the rejection unhandled', async () => {
    await h.host.start();
    h.session.spies.reschedule.mockRejectedValueOnce(new Error('tick exploded'));

    h.config.fire();

    const appendLine = h.services.outputChannel.appendLine as unknown as ReturnType<typeof vi.fn>;
    await vi.waitFor(() => expect(appendLine).toHaveBeenCalledWith(expect.stringContaining('Reschedule failed: tick exploded')));
  });

  describe('the planner setting has no static enum, so the host checks it', () => {
    it('names an unknown value and the choices, once, at start and again only when the value changes', async () => {
      await h.config.config.update('rawAiProvider', 'nonesuch');
      await h.host.start();

      expect(h.vscodeApi.showWarningMessage).toHaveBeenCalledTimes(1);
      const message = h.vscodeApi.showWarningMessage.mock.calls[0][0] as string;
      expect(message).toContain('"nonesuch"');
      expect(message).toContain('ordewell.aiProvider');
      for (const id of ['claude-code', 'codex', 'opencode', 'openrouter']) expect(message).toContain(id);

      h.config.fire();
      expect(h.vscodeApi.showWarningMessage).toHaveBeenCalledTimes(1);

      await h.config.config.update('rawAiProvider', 'other');
      h.config.fire();
      expect(h.vscodeApi.showWarningMessage).toHaveBeenCalledTimes(2);
      expect(h.vscodeApi.showWarningMessage.mock.calls[1][0]).toContain('"other"');
    });

    it('says nothing for a blank value, a vendor or a runner that can plan', async () => {
      for (const value of ['', 'google', 'codex']) {
        await h.config.config.update('rawAiProvider', value);
        await h.host.start();
      }
      expect(h.vscodeApi.showWarningMessage).not.toHaveBeenCalled();
    });
  });

  it('warns once when an installed runner discovers no models, and throttles repeats', async () => {
    const resolver = fakeResolver({});
    const local = harness({ modelResolver: resolver });
    try {
      await local.settled();

      expect(local.vscodeApi.showWarningMessage).toHaveBeenCalledTimes(1);
      expect(local.vscodeApi.showWarningMessage.mock.calls[0][0]).toContain('claude-code');

      local.chat.messages.fire({ type: 'refreshModels', rediscover: true });
      await vi.waitFor(() => expect(local.chat.provider.setModels).toHaveBeenCalledTimes(2));

      expect(local.vscodeApi.showWarningMessage).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(local.workspace, { recursive: true, force: true });
    }
  });

  it('routes approve-plan, send-message and system commands to the Session', async () => {
    await h.host.start();

    h.chat.messages.fire({ type: 'sendMessage', text: 'build a parser', typed: true });
    await vi.waitFor(() => expect(h.session.spies.startPlanning).toHaveBeenCalled());

    h.chat.messages.fire({ type: 'sendSystemCommand', command: 'executePlan' });
    await vi.waitFor(() => expect(h.session.spies.execute).toHaveBeenCalledWith({ command: 'run_plan' }, { kind: 'user' }));
    // The plan's own status is not the host's to set: the run_plan above is the approval, and the Session keeps it.
    expect(h.session.spies.loadPlan).toHaveBeenCalledWith(
      expect.objectContaining({ tasks: [expect.not.objectContaining({ status: 'approved' })] }),
      'build a parser',
      h.services.fsAdapter.getWorkspaceRoot(),
    );

    h.chat.messages.fire({ type: 'sendSystemCommand', command: 'cancel', taskId: 't1' });
    await vi.waitFor(() => expect(h.session.spies.execute).toHaveBeenCalledWith({ command: 'stop_task', task: 't1' }, { kind: 'user' }));
  });

  describe('a prompt held during a compaction from the Command Palette', () => {
    const registered = (id: string) => (commands.registerCommand as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([name]) => name === id).at(-1)![1] as () => Promise<void>;
    const nextPrompt = () => h.chat.provider.conversation.nextPrompt as unknown as ReturnType<typeof vi.fn>;
    /** The planner takes the turn a released prompt opens, and is busy with it from then on. */
    const plannerTakesTheTurn = () => h.session.spies.startPlanning.mockImplementation(() => {
      h.session.spies.isPlannerBusy = true;
      return new Promise(() => {});
    });

    it.each([
      ['it lands', () => Promise.resolve({ summary: 'the summary', keptMessages: 4 })],
      ['it fails', () => Promise.reject(new Error('rate limited'))],
    ])('is sent once when %s', async (_case, compact) => {
      h.session.spies.compactConversation.mockImplementation(compact);
      await h.settled();
      nextPrompt().mockReturnValueOnce({ text: 'typed during the compaction' });

      await registered('ordewell.compactConversation')();

      expect(h.session.spies.startPlanning).toHaveBeenCalledTimes(1);
      expect(h.session.spies.startPlanning).toHaveBeenCalledWith('typed during the compaction', ['claude-code'], { surface: 'vscode' });
    });

    it('stays held while the planner is still busy', async () => {
      await h.host.start();
      h.session.spies.isPlannerBusy = true;
      nextPrompt().mockReturnValueOnce({ text: 'typed during the compaction' });

      await registered('ordewell.compactConversation')();

      expect(nextPrompt()).not.toHaveBeenCalled();
      expect(h.session.spies.startPlanning).not.toHaveBeenCalled();
    });

    // `/compact` runs the same command, then the chat's own drain runs after it:
    // the second finds the planner busy with the first prompt and sends nothing.
    it('sends one prompt, not two, when /compact releases it from both the command and the chat', async () => {
      await h.settled();
      (commands.executeCommand as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce((id: string) => registered(id)());
      plannerTakesTheTurn();
      nextPrompt().mockReturnValueOnce({ text: 'first' }).mockReturnValueOnce({ text: 'second' });

      h.chat.messages.fire({ type: 'sendMessage', text: '/compact', typed: true });

      await vi.waitFor(() => expect(h.session.spies.compactConversation).toHaveBeenCalled());
      await vi.waitFor(() => expect(h.session.spies.startPlanning).toHaveBeenCalledWith('first', ['claude-code'], { surface: 'vscode' }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.session.spies.startPlanning).toHaveBeenCalledTimes(1);
      expect(nextPrompt()).toHaveBeenCalledTimes(1);
    });
  });

  it('persists and stops runners on dispose', async () => {
    const stopAll = h.services.runner.stopAll as unknown as ReturnType<typeof vi.fn>;
    await h.host.start();
    h.chat.messages.fire({ type: 'sendMessage', text: 'build a parser', typed: true });
    await vi.waitFor(() => expect(h.session.spies.startPlanning).toHaveBeenCalled());

    h.host.dispose();

    expect(stopAll).toHaveBeenCalled();
    // A goal still waiting for the probe is stopped with the host's runners.
    expect(h.session.spies.abortPlannerTurn).toHaveBeenCalled();
    // Closed with the window, so another host may open it (ADR-0049).
    expect(h.session.spies.destroy).toHaveBeenCalled();
    // Left as it stands before a runner is stopped, or what the close cut reads as stopped by the user (ADR-0081).
    expect(h.session.spies.leaveAsItStands.mock.invocationCallOrder[0]).toBeLessThan(stopAll.mock.invocationCallOrder[0]!);
  });

  it('opens a task log tab on request, through the one registry', async () => {
    await h.host.start();
    __resetPanels();
    (h.session.spies as unknown as { planTasks: unknown[] }).planTasks = [
      createTask({ id: 't1', order: 1, title: 'Parse JSON', assignedRunner: 'claude-code', attempted: true }),
    ];

    h.chat.messages.fire({ type: 'openTaskLog', taskId: 't1' });

    await vi.waitFor(() => expect(__panels).toHaveLength(1));
    expect(__panels[0].viewType).toBe('ordewellTaskLog');
    expect(__panels[0].title).toBe('Task 1 · Parse JSON');
  });

  it('drops a session another host deleted, its restore snapshot with it, so no later window saves it back (ADR-0049 L9)', async () => {
    saveState(planWithOneTask('build a parser'), h.workspace, 'deleted-elsewhere');
    await h.host.start();
    h.chat.provider.setState.mockClear();

    h.sessionDeps.current!.onDeletedElsewhere!();

    expect(h.chat.provider.setState).toHaveBeenCalledWith('empty');
    expect(loadState(h.workspace)).toBeNull();
    h.host.dispose();
    expect(loadState(h.workspace)).toBeNull();
  });

  it('has the plan loaded before VS Code asks it to restore a task-log tab', async () => {
    saveState(planWithOneTask('build a parser'), h.workspace);
    h.session.spies.loadPlan.mockImplementation((plan: LegacyPlanState) => {
      (h.session.spies as unknown as { planTasks: LegacyPlanState['tasks'] }).planTasks = plan.tasks;
    });
    const register = window.registerWebviewPanelSerializer as unknown as ReturnType<typeof vi.fn>;
    const panel = createFakeWebviewPanel('ordewellTaskLog', 'Task log');
    // VS Code revives the tab while activation is still running, so the
    // serializer must already see the task the reloaded plan holds.
    register.mockImplementation((viewType: string, serializer: { deserializeWebviewPanel: (p: unknown, state: unknown) => Promise<void> }) => {
      if (viewType === 'ordewellTaskLog') void serializer.deserializeWebviewPanel(panel, { taskId: 't1' });
      return { dispose: vi.fn() };
    });

    try {
      await h.host.start();
    } finally {
      register.mockImplementation(() => ({ dispose: vi.fn() }));
    }

    expect(panel.dispose).not.toHaveBeenCalled();
  });
});

describe('the planner with no planner chosen and no API key (ADR-0009)', () => {
  afterEach(() => { resetInstalledPlanner(); delegation.offered = true; });

  // The wait itself is the session's planner gate, so a prompt typed during it
  // is held as one typed during the turn (plannerStartWait.test.ts).
  it('a goal typed before the activation probe answers goes to the session at once, unrefused, and plans with the agent found', async () => {
    let answer!: (value: PlannerUsability) => void;
    const gate = new Promise<PlannerUsability>((resolve) => { answer = resolve; });
    const installation = fakeRunnerInstallation(['claude-code']);
    installation.plannerUsability.mockImplementation(() => gate);
    const h = harness({ runnerInstallation: installation });
    try {
      // Not awaited: activation's own model discovery asks the same gated
      // installation. The webview listener is registered before that.
      const starting = h.host.start();

      h.chat.messages.fire({ type: 'sendMessage', text: 'build a parser', typed: true });
      // No runners yet: which are enabled by default is the probe's answer, so
      // the session reads them once its gate opens.
      await vi.waitFor(() => expect(h.session.spies.startPlanning).toHaveBeenCalledWith('build a parser', undefined, { surface: 'vscode' }));
      expect(h.chat.provider.showError.mock.calls).toEqual([]);

      answer({ usable: true });
      await vi.waitFor(() => expect(recordedInstalledPlanner()).toBe('claude-code'));
      expect(h.chat.provider.showError.mock.calls).toEqual([]);
      await starting;
    } finally {
      fs.rmSync(h.workspace, { recursive: true, force: true });
    }
  });
});

describe('the runner header with no saved runner choice', () => {
  afterEach(() => resetInstalledPlanner());

  it('waits for the activation probe, then shows the installed agent enabled', async () => {
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    const installation = fakeRunnerInstallation(['codex']);
    installation.plannerUsability.mockImplementation(async (runner?: string) => { await gate; return { usable: runner === 'codex' }; });
    const h = harness({ runnerInstallation: installation });
    // As VsCodeConfig answers when nothing is saved.
    Object.defineProperty(h.config.config, 'enabledRunners', { get: () => defaultEnabledRunners() });
    try {
      const starting = h.host.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.chat.provider.setEnabledRunnerIds).not.toHaveBeenCalled();

      answer();
      await starting;
      await vi.waitFor(() => expect(h.chat.provider.setEnabledRunnerIds).toHaveBeenCalled());
      expect(h.chat.provider.setEnabledRunnerIds.mock.calls).toEqual([[['codex']]]);
    } finally {
      fs.rmSync(h.workspace, { recursive: true, force: true });
    }
  });
});

// The first thing someone who just installed the extension sees: VS Code draws the view only once `start()` has answered.
describe('the first screen while the agents are still being asked', () => {
  const never = new Promise<never>(() => {});
  const hosts: Array<ReturnType<typeof harness>> = [];
  const files: string[] = [];

  afterEach(() => {
    for (const h of hosts.splice(0)) { h.host.dispose(); fs.rmSync(h.workspace, { recursive: true, force: true }); }
    for (const dir of files.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    resetInstalledPlanner();
  });

  /** A window whose `hung` agents never answer anything; every other one of `installed` answers at once. */
  function window_(options: { hung: string[]; installed?: string[]; saved?: string[]; planner?: AiProvider | RunnerId; workspace?: string; settingsPath?: string; sessionFactory?: ExtensionServices['sessionFactory']; lastGoal?: ExtensionServices['lastGoal'] }) {
    const { hung, installed = ['claude-code', 'codex'] } = options;
    const installation = fakeRunnerInstallation(installed);
    const judge = async (runner?: string): Promise<PlannerUsability> => (hung.includes(runner!) ? never : { usable: installed.includes(runner!) });
    installation.plannerUsability.mockImplementation(judge);
    installation.runnerUsability.mockImplementation(judge);
    installation.filterInstalled.mockImplementation(async (runners: string[]) => (runners.some((r) => hung.includes(r)) ? never : runners.filter((r) => installed.includes(r))));
    const catalog: Record<string, DiscoveredModel[]> = { 'claude-code': models, codex: [{ modelId: 'gpt-5', modelLabel: 'GPT-5', variants: [] }] };
    const resolver = fakeResolver(catalog);
    resolver.getCachedRunnerModels.mockImplementation(() => []);
    resolver.modelsForRunners.mockImplementation(async (runners: string[]) => (runners.some((r) => hung.includes(r)) ? never : Object.fromEntries(runners.map((r) => [r, catalog[r] ?? []]))));
    let settingsPath = options.settingsPath;
    if (!settingsPath) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-first-'));
      files.push(dir);
      settingsPath = path.join(dir, 'settings.json');
    }
    const file = new SettingsService(settingsPath);
    if (options.saved) file.setEnabledRunners(options.saved);
    const chat = liveChat();
    const h = harness({ runnerInstallation: installation, modelResolver: resolver, settingsService: file, chatProvider: chat.provider, workspace: options.workspace, sessionFactory: options.sessionFactory, lastGoal: options.lastGoal });
    Object.defineProperty(h.config.config, 'enabledRunners', { get: () => file.getEnabledRunners() ?? defaultEnabledRunners() });
    Object.defineProperty(h.config.config, 'unsavedEnabledRunners', { get: () => defaultEnabledRunners() });
    if (options.planner) Object.assign(h.config.values, { rawAiProvider: options.planner, aiProvider: options.planner });
    hosts.push(h);
    const last = <T extends HostToWebview['type']>(type: T) => chat.posted.filter((m): m is Extract<HostToWebview, { type: T }> => m.type === type).at(-1);
    return { h, chat, file, settingsPath, last };
  }

  it('starts the window without waiting for an agent that never answers, saying the models are being looked for', async () => {
    const w = window_({ hung: ['claude-code', 'codex'] });

    await w.h.host.start();
    w.chat.reload();

    await vi.waitFor(() => expect(w.last('modelDiscovery')).toEqual({ type: 'modelDiscovery', state: 'loading' }));
    expect(w.last('setState')).toEqual({ type: 'setState', state: 'empty' });
  });

  it('says the last session while every agent is still being asked', async () => {
    const last = { sessionId: 'session-old', goal: 'Add rate limiting', done: 1, total: 1, merge: 'unmerged' as const };
    const w = window_({ hung: ['claude-code', 'codex'], saved: ['codex'], planner: 'codex', lastGoal: async () => last });

    await w.h.host.start();
    w.chat.reload();
    w.chat.send({ type: 'readLastGoal' });

    await vi.waitFor(() => expect(w.last('lastGoal')).toEqual({ type: 'lastGoal', last }));
    expect(w.last('modelDiscovery')?.state).toBe('loading');
  });

  const pills = (w: ReturnType<typeof window_>) => w.last('setRunners')?.runners.map((r) => [r.id, r.enabled]);
  /** What the user has asked of every window: the shared default, as another process reads it. */
  const savedRunners = (w: ReturnType<typeof window_>) => new SettingsService(w.settingsPath).getEnabledRunners();

  it('shows the agents that answered, their models among them, while another never does', async () => {
    const w = window_({ hung: ['claude-code'], saved: ['claude-code', 'codex'], planner: 'codex' });

    await w.h.host.start();

    await vi.waitFor(() => expect(w.last('setModelsByRunner')?.modelsByRunner).toMatchObject({ codex: [{ modelId: 'gpt-5' }] }));
    await vi.waitFor(() => expect(pills(w)).toEqual([['claude-code', true], ['codex', true]]));
    await vi.waitFor(() => expect(w.last('setPlannerBackends')).toMatchObject({ provider: 'codex', runner: 'codex' }));
    expect(w.last('setPlannerBackends')?.backends.map((b) => b.id)).not.toContain('claude-code');
    expect(w.last('modelDiscovery')?.state).toBe('loading');
  });

  it('never says no agent was found while they are still being asked', async () => {
    const w = window_({ hung: ['claude-code', 'codex'], saved: ['codex'], planner: 'codex' });

    await w.h.host.start();
    w.chat.reload();
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(w.last('setRunners')).toBeUndefined();
    const planners = w.last('setPlannerBackends')?.backends ?? [];
    expect(planners.map((b) => b.id)).not.toContain('claude-code');
    expect(planners.find((b) => b.id === 'codex')).toMatchObject({ usable: true, readiness: { kind: 'pending' } });
  });

  it('names no planner, model or runner of its own while nothing is saved and an agent is still out', async () => {
    const w = window_({ hung: ['claude-code'] });

    await w.h.host.start();

    await vi.waitFor(() => expect(w.last('setPlannerBackends')?.backends.map((b) => b.id)).toContain('codex'));
    expect(w.chat.posted.flatMap((m) => (m.type === 'setPlannerBackends' ? [m.provider] : [])).every((p) => p === '')).toBe(true);
    expect(w.last('setModelConfig')).toBeUndefined();
    expect(w.last('setRunners')).toBeUndefined();
  });

  it('plans with every runner the user has on, not only those that have answered', async () => {
    const w = window_({ hung: ['claude-code'], saved: ['claude-code', 'codex'], planner: 'codex' });
    await w.h.host.start();
    await vi.waitFor(() => expect(pills(w)).toEqual([['claude-code', true], ['codex', true]]));

    // The webview sends the pills it has drawn.
    w.chat.send({ type: 'sendMessage', text: 'build a parser', typed: true, runners: ['codex'] });

    await vi.waitFor(() => expect(w.h.session.spies.startPlanning).toHaveBeenCalled());
    expect((w.h.session.spies.startPlanning.mock.calls[0] as unknown[])[1] ?? ['claude-code', 'codex']).toEqual(['claude-code', 'codex']);
    expect(w.h.session.spies.enabledRunnerList()).toEqual(['claude-code', 'codex']);
    expect(savedRunners(w)).toEqual(['claude-code', 'codex']);
  });

  it.each([
    ['the planner and runners are saved', { saved: ['codex'], planner: 'codex' as const }, true],
    ['the saved planner is the agent that hangs', { saved: ['codex'], planner: 'claude-code' as const }, false],
    ['no planner is saved', { saved: ['codex'] }, false],
    ['no runners are saved', { planner: 'codex' as const }, false],
  ])('lets a goal go ahead of an agent that hangs only where nothing it uses is a guess: %s', async (_case, choices, goes) => {
    const w = window_({ hung: ['claude-code'], ...choices });
    await w.h.host.start();
    await vi.waitFor(() => expect(w.last('setPlannerBackends')?.backends.map((b) => b.id)).toContain('codex'));

    expect(w.h.sessionDeps.current!.choicesMade!()).toBe(goes);
  });

  it('keeps a started session off a guess when another window saves the first default before the agents answered', async () => {
    const w = window_({ hung: ['claude-code'] });
    w.h.session.spies.planState = planWithOneTask('restored');
    await w.h.host.start();
    new SettingsService(w.settingsPath).setEnabledRunners(['codex']);

    w.chat.send({ type: 'sendMessage', text: 'go on', typed: true });

    await vi.waitFor(() => expect(w.h.session.spies.startPlanning).toHaveBeenCalled());
    expect(w.h.session.spies.chooseRunners).not.toHaveBeenCalled();
    expect(savedRunners(w)).toEqual(['codex']);
  });

  it('never draws a saved runner or planner as off or gone while its agent is still being asked', async () => {
    const w = window_({ hung: ['claude-code'], saved: ['claude-code', 'codex'], planner: 'claude-code' });

    await w.h.host.start();

    await vi.waitFor(() => expect(w.last('setPlannerBackends')?.backends.map((b) => b.id)).toContain('codex'));
    await vi.waitFor(() => expect(pills(w)?.map(([id]) => id)).toContain('codex'));
    const lists = w.chat.posted.flatMap((m) => (m.type === 'setRunners' ? [m.runners.map((r) => [r.id, r.enabled])] : []));
    for (const list of lists) expect(list).toContainEqual(['claude-code', true]);
    expect(w.last('setPlannerBackends')?.backends.find((b) => b.id === 'claude-code')).toMatchObject({ usable: true, readiness: { kind: 'pending' } });
  });

  it('drops a runner that is on but not installed from the list as soon as that is known, though another never answers', async () => {
    const w = window_({ hung: ['claude-code'], installed: ['codex'], saved: ['claude-code', 'codex', 'opencode'], planner: 'codex' });

    await w.h.host.start();

    await vi.waitFor(() => expect(pills(w)).toEqual([['claude-code', true], ['codex', true]]));
  });

  it('writes no default from a session the user has since left, once detection answers', async () => {
    const w = window_({ hung: [] });
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const judge = async (): Promise<PlannerUsability> => { await held; return { usable: true }; };
    w.h.installation.plannerUsability.mockImplementation(judge);
    w.h.session.spies.planState = planWithOneTask('restored');
    await w.h.host.start();
    new SettingsService(w.settingsPath).setEnabledRunners(['codex']);

    w.chat.send({ type: 'sendMessage', text: 'go on', typed: true });
    await vi.waitFor(() => expect(w.h.session.spies.startPlanning).toHaveBeenCalled());
    // Another saved session, with a list of its own, is opened before the agents answer.
    w.h.session.spies.sessionId = 's2';
    w.h.session.spies.enabledRunnerList.mockImplementation(() => ['claude-code']);
    answer();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(savedRunners(w)).toEqual(['codex']);
  });

  describe('a session restored at start', () => {
    const restored = (runners: string[], folder?: string): string => {
      const workspace = folder ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-restored-'));
      const plan = planWithOneTask('build it');
      plan.tasks[0].assignedModel = { modelId: 'gpt-5', modelLabel: 'GPT-5', provider: 'openai' } as never;
      saveState({ ...plan, enabledRunners: runners } as LegacyPlanState, workspace, 'restored');
      return workspace;
    };
    /** The real Session, over a runner that records what it was asked to start. */
    const realSession = () => {
      const spawns: Parameters<IRunner['spawn']>[0][] = [];
      const runner = { spawn: vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => { spawns.push(opts); return new FakeRunnerSession('s1', opts.taskId, 'native'); }), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 } as unknown as IRunner;
      let session: Session | undefined;
      const factory = (deps: SessionDeps) => (session = createSession({
        ...deps, runner, scriptRunner: runner,
        config: Object.assign(Object.create(deps.config) as SessionDeps['config'], { workspaceRepos: [], worktreeIsolation: false, approvalDefaults: true, approvalPreApproved: [], effectAllowlist: [] }),
        settings: () => sessionRuntimeSettings({}),
        aiService: { hasActiveConversation: () => false, plannerToolsAttached: () => false, reset: vi.fn(), restart: vi.fn() } as never,
      }));
      return { factory, spawns, session: () => session! };
    };

    it('keeps its runners and models through a window reload, in each of two folders, though no agent ever answers', async () => {
      const shared = window_({ hung: ['claude-code', 'codex'], saved: ['claude-code'] });
      const folders = [['codex'], ['codex', 'claude-code']].map((runners) => ({ runners, workspace: restored(runners) }));
      files.push(...folders.map((f) => f.workspace));

      for (let reload = 0; reload < 2; reload++) {
        const open = [];
        for (const { runners, workspace } of folders) {
          const real = realSession();
          const w = window_({ hung: ['claude-code', 'codex'], settingsPath: shared.settingsPath, workspace, sessionFactory: real.factory });
          await w.h.host.start();
          w.chat.reload();
          open.push({ w, real, runners });
        }
        for (const { real, runners } of open) {
          expect(real.session().enabledRunnerList()).toEqual(runners);
          expect(real.session().planTasks[0]).toMatchObject({ assignedRunner: 'claude-code', assignedModel: { modelId: 'gpt-5' } });
        }
        for (const { w } of open) w.h.host.dispose();
      }

      for (const { runners, workspace } of folders) expect(loadState(workspace)?.plan).toMatchObject({ enabledRunners: runners, tasks: [{ assignedModel: { modelId: 'gpt-5' } }] });
      expect(savedRunners(shared)).toEqual(['claude-code']);
    });

    it('runs its tasks on the model they were saved with, though that agent\'s models are not listed yet', async () => {
      const workspace = restored(['claude-code']);
      const real = realSession();
      const w = window_({ hung: ['claude-code', 'codex'], saved: ['codex'], workspace, sessionFactory: real.factory });
      await w.h.host.start();

      w.chat.send({ type: 'sendSystemCommand', command: 'executePlan' });

      await vi.waitFor(() => expect(real.spawns).toHaveLength(1));
      expect(JSON.stringify(real.spawns[0])).toContain('gpt-5');
      expect(real.session().planTasks[0]).toMatchObject({ assignedRunner: 'claude-code', assignedModel: { modelId: 'gpt-5' } });
    });
  });
});

describe("the Settings panel's Run block", () => {
  let h: ReturnType<typeof harness>;
  const warning = window.showWarningMessage as unknown as ReturnType<typeof vi.fn>;
  const lastPush = () => h.chat.provider.setRunSettings.mock.calls.at(-1)?.slice(0, 4);

  beforeEach(async () => {
    h = harness();
    await h.host.start();
    warning.mockReset();
    h.chat.provider.setRunSettings.mockClear();
  });
  afterEach(() => {
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  it('saves Full or Guarded and pushes the settings back', async () => {
    h.chat.messages.fire({ type: 'changeSettings', change: { autonomous: false } });

    await vi.waitFor(() => expect(h.settings.setAutonomousMode).toHaveBeenCalledWith(false));
    expect(h.chat.provider.setRunSettings).toHaveBeenCalled();
  });

  it('saves a run setting, applies it to this window\'s run and pushes it back', async () => {
    h.chat.messages.fire({ type: 'changeSettings', change: { run: { wakeUpReadBudget: 20 } } });

    await vi.waitFor(() => expect(h.settings.updateRunSettings).toHaveBeenCalledWith({ wakeUpReadBudget: 20 }));
    expect(h.session.spies.applyRunSettings).toHaveBeenCalledWith({ wakeUpReadBudget: 20 });
    expect(lastPush()).toEqual([true, { ...RUN_SETTINGS_DEFAULTS, wakeUpReadBudget: 20 }, 2, false]);
  });

  it('keeps a manually configured read budget when another run setting is saved', async () => {
    h.settings.updateRunSettings({ wakeUpReadBudget: 30 });

    h.chat.messages.fire({ type: 'changeSettings', change: { run: { supervisorLevel: 'off' } } });

    await vi.waitFor(() => expect(h.settings.updateRunSettings).toHaveBeenCalledWith({ supervisorLevel: 'off' }));
    expect(h.settings.getRunSettings().wakeUpReadBudget).toBe(30);
    expect(lastPush()).toEqual([true, { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', wakeUpReadBudget: 30 }, 2, false]);
  });

  it.each([
    [{ supervisorLevel: 'act' as const }, /ops tasks included/],
    [{ autorun: true }, /without review/],
  ])('%j asks first; declined, it saves nothing and pushes the unchanged value', async (run, risk) => {
    warning.mockResolvedValue(undefined);
    h.chat.messages.fire({ type: 'changeSettings', change: { run } });

    await vi.waitFor(() => expect(h.chat.provider.setRunSettings).toHaveBeenCalled());
    expect(JSON.stringify(warning.mock.calls[0])).toMatch(risk);
    expect(h.settings.updateRunSettings).not.toHaveBeenCalled();
    expect(lastPush()).toEqual([true, RUN_SETTINGS_DEFAULTS, 2, false]);

    warning.mockReset().mockImplementation(async (...args: unknown[]) => args.at(-1));
    h.chat.messages.fire({ type: 'changeSettings', change: { run } });
    await vi.waitFor(() => expect(h.settings.updateRunSettings).toHaveBeenCalledWith(run));
  });

  it('asks before turning delegation on, once it is offered', async () => {
    h.settings.updateRunSettings({ delegationTokens: 0 });
    h.settings.updateRunSettings.mockClear();
    delegation.offered = true;
    const run = { delegationTokens: 5000000 };
    warning.mockResolvedValue(undefined);
    h.chat.messages.fire({ type: 'changeSettings', change: { run } });

    await vi.waitFor(() => expect(h.chat.provider.setRunSettings).toHaveBeenCalled());
    expect(JSON.stringify(warning.mock.calls[0])).toMatch(/no person reads it/);
    expect(h.settings.updateRunSettings).not.toHaveBeenCalled();

    warning.mockReset().mockImplementation(async (...args: unknown[]) => args.at(-1));
    h.chat.messages.fire({ type: 'changeSettings', change: { run } });
    await vi.waitFor(() => expect(h.settings.updateRunSettings).toHaveBeenCalledWith(run));
  });

  it('words the confirmation as Subplanners: the limit, and what runs unread', async () => {
    h.settings.updateRunSettings({ delegationTokens: 0 });
    h.settings.updateRunSettings.mockClear();
    delegation.offered = true;
    warning.mockResolvedValue(undefined);
    h.chat.messages.fire({ type: 'changeSettings', change: { run: { delegationTokens: 5000000 } } });

    await vi.waitFor(() => expect(warning).toHaveBeenCalled());
    const [title, options, confirm] = warning.mock.calls[0] as [string, { detail: string }, string];
    expect(title).toBe('Turn Subplanners on?');
    expect(confirm).toBe('Turn Subplanners on');
    expect(options.detail).toContain('Limit for each subplanner: 5M tokens');
    expect(options.detail).toContain(SUBPLANNER_CHILD);
    expect(h.settings.updateRunSettings).not.toHaveBeenCalled();
  });

  it('keeps the budget the panel cannot set: a kept budget is never a change of its own', async () => {
    delegation.offered = true;
    warning.mockImplementation(async (...args: unknown[]) => args.at(-1));
    h.chat.messages.fire({ type: 'changeSettings', change: { run: { delegationTokens: 5000000, delegationBudget: 1, supervisorLevel: 'off' } } });

    await vi.waitFor(() => expect(h.settings.updateRunSettings).toHaveBeenCalledWith({ delegationTokens: 5000000, supervisorLevel: 'off' }));
  });

  it('saves a change of the depth as it is, with no question: only turning Subplanners on asks', async () => {
    h.chat.messages.fire({ type: 'changeSettings', change: { run: { delegationDepth: 3, autorun: false } } });

    await vi.waitFor(() => expect(h.settings.updateRunSettings).toHaveBeenCalledWith({ delegationDepth: 3, autorun: false }));
    expect(warning).not.toHaveBeenCalled();
  });

  it('does not accept a delegation budget while delegation is not offered, and saves the rest of the change', async () => {
    delegation.offered = false;
    h.chat.messages.fire({ type: 'changeSettings', change: { run: { delegationTokens: 5000000, supervisorLevel: 'off' } } });

    await vi.waitFor(() => expect(h.settings.updateRunSettings).toHaveBeenCalledWith({ supervisorLevel: 'off' }));
    expect(warning).not.toHaveBeenCalled();
    expect(h.settings.getRunSettings().delegationTokens).toBe(200_000_000);
  });

  it('saves the parallel limit, and refuses one below 1', async () => {
    h.chat.messages.fire({ type: 'changeSettings', change: { maxParallel: 0 } });
    await vi.waitFor(() => expect(h.chat.provider.setRunSettings).toHaveBeenCalled());
    expect(h.config.config.update).not.toHaveBeenCalledWith('maxParallelSessions', expect.anything());

    h.chat.messages.fire({ type: 'changeSettings', change: { maxParallel: 17 } });
    await vi.waitFor(() => expect(h.config.config.update).toHaveBeenCalledWith('maxParallelSessions', 17));
  });

  it('saves and returns the trace destination from the Run block', async () => {
    h.chat.messages.fire({ type: 'changeSettings', change: { traces: { enabled: true } } });
    await vi.waitFor(() => expect(h.config.config.updateTraces).toHaveBeenCalledWith({ enabled: true }));
    expect(h.chat.provider.setRunSettings.mock.calls.at(-1)?.[4]).toEqual({ enabled: true, port: 4318, path: '/v1/traces' });
  });

  it('pushes the parallel limit whenever the configuration changes (the Settings panel, settings.json)', async () => {
    await h.config.config.update('maxParallelSessions', 9);
    h.config.fire();

    expect(lastPush()).toEqual([true, RUN_SETTINGS_DEFAULTS, 9, false]);
  });
});

/**
 * The Run block speaks for the window's own session (ADR-0030), not for the
 * settings file another window may have just saved.
 */
describe("the Run block speaks for this window's session", () => {
  let h: ReturnType<typeof harness>;
  const lastPush = () => h.chat.provider.setRunSettings.mock.calls.at(-1)?.slice(0, 4);

  afterEach(() => {
    h.host.dispose();
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  it("shows the session's own run settings, not a later save another window made to the file", async () => {
    h = harness();
    h.session.setRunSettings({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', autorun: false });
    h.session.spies.planState = planWithOneTask('build it');
    await h.host.start();
    // Another window turned the supervisor to Act; this one keeps what it opened with.
    h.settings.getRunSettings.mockReturnValue({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', autorun: true });
    h.chat.provider.setRunSettings.mockClear();

    h.chat.messages.fire({ type: 'ready' });

    expect(lastPush()).toEqual([true, { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', autorun: false }, 2, false]);
  });

  it('says a change of Subplanners waits for the next message, for as long as the session says so', async () => {
    h = harness();
    h.session.spies.planState = planWithOneTask('build it');
    await h.host.start();
    h.session.spies.delegationPending = true;
    h.chat.messages.fire({ type: 'ready' });
    expect(lastPush()?.[3]).toBe(true);

    h.session.spies.delegationPending = false;
    h.sessionDeps.current!.onDelegationTold?.();
    expect(lastPush()?.[3]).toBe(false);
  });

  it("pushes the restored session's values as soon as the window starts", async () => {
    h = harness();
    h.session.setRunSettings({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' });
    h.session.spies.planState = planWithOneTask('restore me');

    await h.host.start();

    expect(lastPush()).toEqual([true, { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' }, 2, false]);
  });

  it('shows the file while no session is open, which is what the next one opens with', async () => {
    h = harness();
    // The session this window would open keeps the values it was seeded with,
    // but no plan has been adopted yet.
    h.session.setRunSettings({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', autorun: true });
    await h.host.start();
    h.settings.getRunSettings.mockReturnValue({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', mergeAtGatesAutomatically: true });
    h.chat.provider.setRunSettings.mockClear();

    h.chat.messages.fire({ type: 'ready' });

    expect(lastPush()).toEqual([true, { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', mergeAtGatesAutomatically: true }, 2, false]);
  });

  it("starts the next session from the file values the bare welcome showed", async () => {
    h = harness();
    await h.host.start();
    // Another window saved these while this one had no session open.
    h.settings.getRunSettings.mockReturnValue({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', autorun: true });
    h.chat.messages.fire({ type: 'ready' });

    // The same window starts its first plan: the Run block and the session agree.
    h.session.spies.planState = planWithOneTask('build it');
    h.chat.provider.setRunSettings.mockClear();
    h.chat.messages.fire({ type: 'ready' });

    expect(lastPush()).toEqual([true, { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', autorun: true }, 2, false]);
  });

  it("keeps another window's session on its own values when this one saves a change", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-run-settings-'));
    const file = new SettingsService(path.join(dir, 'settings.json'));
    const other = harness({ settingsService: file });
    h = harness({ settingsService: file });
    try {
      h.session.setRunSettings({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', autorun: false });
      h.session.spies.planState = planWithOneTask('build a parser');
      other.session.setRunSettings({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', autorun: true });
      other.session.spies.planState = planWithOneTask('build a ledger');
      await h.host.start();
      await other.host.start();
      h.chat.provider.setRunSettings.mockClear();
      other.chat.provider.setRunSettings.mockClear();

      h.chat.messages.fire({ type: 'changeSettings', change: { run: { supervisorLevel: 'off' } } });
      await vi.waitFor(() => expect(h.chat.provider.setRunSettings).toHaveBeenCalled());

      expect(lastPush()).toEqual([true, { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' }, 2, false]);
      // The change is the file's too, so the next session opened anywhere starts from it.
      expect(new SettingsService(path.join(dir, 'settings.json')).getRunSettings().supervisorLevel).toBe('off');

      // The other window did not change: it shows its own session, and its own
      // copy is unchanged even though the file moved under it.
      other.chat.messages.fire({ type: 'ready' });
      expect(other.chat.provider.setRunSettings.mock.calls.at(-1)).toEqual([
        true, { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', autorun: true }, 2, false, { enabled: false, port: 4318, path: '/v1/traces' }]);
      expect(other.session.spies.applyRunSettings).not.toHaveBeenCalled();
    } finally {
      other.host.dispose();
      fs.rmSync(other.workspace, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the task skill chips in a repo group', () => {
  let h: ReturnType<typeof harness>;
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-host-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    h = harness();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(h.workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('offers a task skill committed inside a repo of the group, as a spawn there reads it', async () => {
    const skill = path.join(h.workspace, 'api', '.ordewell', 'skills', 'api-check');
    fs.mkdirSync(path.join(h.workspace, 'api', '.git'), { recursive: true });
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: api-check\ndescription: Checks the API\napplies-to: task\n---\n\nbody');

    await h.host.start();

    expect(h.chat.provider.setTaskSkills).toHaveBeenLastCalledWith(
      expect.arrayContaining([{ name: 'api-check', description: 'Checks the API' }]),
    );
  });
});

/** The chat as VS Code hosts it, on a webview that can be reloaded: what it was sent, and a way to talk back. */
function liveChat() {
  const provider = new RealChatViewProvider({ toString: () => 'file:///ext' } as unknown as vscode.Uri);
  const posted: HostToWebview[] = [];
  let receive: (msg: WebviewToHost) => void = () => {};
  let visibility: () => void = () => {};
  const view = { visible: true };
  const open = (): void => {
    provider.resolveWebviewView({
      get visible() { return view.visible; },
      show: vi.fn(),
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: (fn: () => void) => { visibility = fn; return { dispose() {} }; },
      webview: {
        options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u: unknown) => u,
        onDidReceiveMessage: (fn: (msg: WebviewToHost) => void) => { receive = fn; return { dispose() {} }; },
        postMessage: (msg: HostToWebview) => { posted.push(msg); return Promise.resolve(true); },
      },
    } as unknown as vscode.WebviewView, {} as never, {} as never);
  };
  open();
  return {
    provider,
    /** Everything the host has posted to the webview, in order. */
    posted,
    /** The webview is torn down and comes back, as on a window reload: it says `ready`. */
    reload: () => { open(); receive({ type: 'ready' }); },
    send: (msg: WebviewToHost) => receive(msg),
    /** Another view of the side bar takes its place, or it comes back. */
    visible: (visible: boolean) => { view.visible = visible; visibility(); },
    cards: () => provider.conversation.blocks.flatMap((b) => (b.type === 'approval' ? [[b.approvalId, b.status]] : [])),
  };
}

describe('a chat webview reloaded while the planner waits for an answer', () => {
  let h: ReturnType<typeof harness>;
  let chat: ReturnType<typeof liveChat>;
  let approvals: PendingApprovals;
  let announced: Map<string, ApprovalRequestMessage>;
  let resolveApproval: ReturnType<typeof vi.fn<(id: string, granted: boolean) => boolean>>;

  beforeEach(async () => {
    chat = liveChat();
    h = harness({ chatProvider: chat.provider });
    await h.host.start();
    // The Session's own approval record, announcing on the broadcast seam the host listens to.
    announced = new Map();
    approvals = new PendingApprovals({
      onRequest: ({ id, request }) => {
        const message: ApprovalRequestMessage = { type: 'approval_request', id, kind: request.kind, subject: request.subject, scope: approvalScopes(request).join(', ') };
        announced.set(id, message);
        h.sessionDeps.current!.broadcast(message);
      },
      onSettled: (id, granted) => {
        announced.delete(id);
        h.sessionDeps.current!.broadcast({ type: 'approval_settled', id, granted });
      },
    });
    resolveApproval = vi.fn((id: string, granted: boolean) => approvals.resolve(id, granted));
    Object.assign(h.session.spies, {
      outstandingApprovals: () => approvals.outstanding(),
      resolveApproval,
      announcedApprovals: () => [...announced.values()],
    });
  });
  afterEach(() => {
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  const startAsked = () => approvals.ask({ kind: 'task_start', subject: 'Start #3 "Add a cache"', scope: 'task_start', detail: 'Approves #3' } as never, { noTimeout: true });

  it('keeps the card of a request still waiting, answerable from the new webview', async () => {
    const answer = startAsked();
    const [{ id }] = approvals.outstanding();
    expect(chat.cards()).toEqual([[id, 'pending']]);

    chat.reload();

    expect(chat.cards()).toEqual([[id, 'pending']]);
    chat.send({ type: 'resolveApproval', id, granted: true });
    await expect(answer).resolves.toBe(true);
  });

  it('drops the card of a request answered elsewhere while the webview was away, and does not answer it again', async () => {
    const answer = startAsked();
    const [{ id }] = approvals.outstanding();
    approvals.resolve(id, false);

    chat.reload();
    expect(chat.cards()).toEqual([]);
    // A click the old webview still sent arrives late: the request is already settled.
    chat.send({ type: 'resolveApproval', id, granted: true });

    await expect(answer).resolves.toBe(false);
    expect(resolveApproval).toHaveReturnedWith(false);
    expect(chat.cards()).toEqual([]);
  });
});

describe('the host\'s one account-limit monitor', () => {
  let h: ReturnType<typeof harness>;
  let reads: number;
  let monitor: AccountLimitMonitor;
  const reading: AccountLimitReading = {
    kind: 'limits', owner: 'alice', plan: 'plus',
    buckets: [{ id: 'codex', windows: [{ slot: 'primary', usedPercent: 24, durationMinutes: 300, resetsAt: null }] }],
  };

  beforeEach(() => {
    reads = 0;
    const codex: AccountLimitCollector = {
      harness: 'codex', label: 'Codex', scope: () => 'home',
      acquire: async () => { reads++; return reading; },
    };
    monitor = new AccountLimitMonitor({ collectors: [codex] });
    h = harness({ accountLimits: monitor });
  });
  afterEach(() => {
    h.host.dispose();
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  it('reads the account at start, before any planner call, and draws it in the planner footer', async () => {
    await h.host.start();

    await vi.waitFor(() => expect(h.chat.provider.setAccountLimits).toHaveBeenCalledWith([
      expect.objectContaining({ harness: 'codex', status: 'fresh', plan: 'plus' }),
    ]));
    expect(reads).toBe(1);
    expect(h.session.spies.startPlanning).not.toHaveBeenCalled();
  });

  it('asks again when the webview connects, the configuration changes and the window regains focus, and folds model calls into the next poll', async () => {
    const refresh = vi.spyOn(monitor, 'refresh');
    const connected = vi.spyOn(monitor, 'surfaceConnected');
    const invalidate = vi.spyOn(monitor, 'invalidate');
    const foreground = vi.spyOn(monitor, 'setForeground');
    await h.host.start();
    refresh.mockClear();

    h.chat.messages.fire({ type: 'ready' });
    expect(connected).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    h.config.fire();
    expect(refresh).toHaveBeenCalledTimes(1);
    h.sessionDeps.current?.broadcast({ type: 'planner_usage', turnId: 't', totals: { inputTokens: 1 } });
    expect(invalidate).toHaveBeenLastCalledWith();
    Object.assign(h.session.spies, { planTasks: [createTask({ id: 't1', order: 1, title: 'Parse JSON', assignedRunner: 'codex' })] });
    h.sessionDeps.current?.broadcast({ type: 'task_log', taskId: 't1', attempt: 1, events: [{ type: 'turn_end', reason: 'completed' }] });
    expect(invalidate).toHaveBeenLastCalledWith('codex');
    expect(refresh).toHaveBeenCalledTimes(1);

    h.vscodeApi.focus(false);
    expect(foreground).toHaveBeenLastCalledWith(false);
    h.vscodeApi.focus(true);
    expect(foreground).toHaveBeenLastCalledWith(true);
  });

  it('gives an open task log only its runner\'s limits, from the same monitor', async () => {
    await h.host.start();
    await vi.waitFor(() => expect(monitor.snapshots()[0].status).toBe('fresh'));
    __resetPanels();
    const task = createTask({ id: 't1', order: 1, title: 'Parse JSON', assignedRunner: 'codex', attempted: true });
    Object.assign(h.session.spies, { planTasks: [task], taskLogAttempts: () => [], taskLog: () => [], outstandingApprovals: () => [] });

    h.chat.messages.fire({ type: 'openTaskLog', taskId: 't1' });
    await vi.waitFor(() => expect(__panels).toHaveLength(1));
    __panels[0].__receive({ type: 'ready' });

    const sent = __panels[0].webview.postMessage.mock.calls.map((call) => call[0] as { type: string; limits?: unknown });
    expect(sent.filter((m) => m.type === 'accountLimits')).toEqual([
      { type: 'accountLimits', limits: [expect.objectContaining({ harness: 'codex', status: 'fresh' })] },
    ]);
  });

  it('closes the monitor with the host, so nothing reads or draws after', async () => {
    await h.host.start();
    await vi.waitFor(() => expect(h.chat.provider.setAccountLimits).toHaveBeenCalled());
    const dispose = vi.spyOn(monitor, 'dispose');

    h.host.dispose();
    monitor.refresh();

    expect(dispose).toHaveBeenCalled();
    expect(reads).toBe(1);
  });
});


/**
 * A pill click in the chat header is the user's choice of runners, so it has to
 * reach the one saved list every surface and every planner turn reads
 * (ADR-0043). Driven from the webview's message through the real router, host,
 * settings file and Session; only the planner's model is a fake.
 */
describe("a runner pill click changes this window's list and the default", () => {
  const ALL = ['claude-code', 'codex', 'opencode'];
  const ALLOWED = ['claude-code', 'opencode'];
  const ctx = { signal: new AbortController().signal };
  const dirs: string[] = [];
  const hosts: Array<ReturnType<typeof harness>> = [];

  afterEach(() => {
    for (const h of hosts.splice(0)) { h.host.dispose(); fs.rmSync(h.workspace, { recursive: true, force: true }); }
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A planner whose turns answer at once, keeping the tools its latest turn was handed. */
  function plannerModel() {
    let live = false;
    let handler: NonNullable<ConversationRequest['plannerTools']>['handler'] | undefined;
    const reply: ConversationTurn = { kind: 'message', text: 'ok', researchLog: [] };
    const service = {
      startConversation: vi.fn(async (req: ConversationRequest) => { live = true; handler = req.plannerTools?.handler; return reply; }),
      continueConversation: vi.fn(async () => reply),
      hasActiveConversation: () => live,
      plannerToolsAttached: () => true,
      reset: vi.fn(() => { live = false; }),
      restart: vi.fn(),
    };
    const tools = () => handler!;
    return {
      service,
      listRunners: async () => (JSON.parse((await tools().listRunners!({}, ctx)).text) as { runners: Array<{ id: string }> }).runners.map((r) => r.id),
      listModels: (runner: string) => tools().listModels!({ runner }, ctx),
    };
  }

  /** A Session over `deps` that reads `settings` as a window of the host would, with `planner` as its model. */
  const sessionOver = (deps: SessionDeps, settings: SettingsService, planner: ReturnType<typeof plannerModel>) => createSession({
    ...deps,
    // The host's fake config knows no repositories, which the Session lists to lay out skills, nor the allowlists its mandate reads at every turn.
    config: Object.assign(Object.create(deps.config) as SessionDeps['config'], { workspaceRepos: [], worktreeIsolation: false, approvalDefaults: true, approvalPreApproved: [], effectAllowlist: [] }),
    settings: () => sessionRuntimeSettings(settings.getAll()),
    aiService: planner.service as never,
    saveSession: vi.fn(),
  });

  /**
   * The host with three runners installed and all three saved on, over a temporary settings file.
   * `sharing` another host's file makes this a second window of the same machine.
   */
  function pillHost(options: { discovery?: Promise<void>; sharing?: { settingsPath: string }; nothingSaved?: boolean } = {}) {
    let settingsPath = options.sharing?.settingsPath;
    if (!settingsPath) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pills-'));
      dirs.push(dir);
      settingsPath = path.join(dir, 'settings.json');
      if (!options.nothingSaved) new SettingsService(settingsPath).setEnabledRunners(ALL);
    }
    const file = new SettingsService(settingsPath);
    let session: Session | undefined;
    const planner = plannerModel();
    const installation = fakeRunnerInstallation(ALL);
    if (options.discovery) {
      installation.filterInstalled.mockImplementation(async (runners: string[]) => { await options.discovery; return runners; });
    }
    const chat = liveChat();
    const h = harness({
      settingsService: file,
      chatProvider: chat.provider,
      runnerInstallation: installation,
      modelResolver: fakeResolver({ 'claude-code': models, codex: models, opencode: models }),
      sessionFactory: (deps) => (session = sessionOver(deps, file, planner)),
    });
    hosts.push(h);
    // A failed request is reported to the user through the host's notifications.
    Object.assign(h.services.notifications, { error: vi.fn() });
    Object.defineProperty(h.config.config, 'enabledRunners', { get: () => file.getEnabledRunners() ?? defaultEnabledRunners() });
    Object.defineProperty(h.config.config, 'unsavedEnabledRunners', { get: () => defaultEnabledRunners() });
    const posted = vi.spyOn(chat.provider, 'postMessage');
    let requestCount = 0;
    /** What the webview was last told about the runners: the ids it draws on. */
    const shown = (): string[] | undefined => {
      const lists = posted.mock.calls.flatMap(([msg]) => (msg.type === 'setRunners' ? [msg.runners] : []));
      return lists.at(-1)?.filter((r) => r.enabled).map((r) => r.id);
    };
    const registerCommand = vscode.commands.registerCommand as unknown as ReturnType<typeof vi.fn>;
    let registeredFrom = 0;
    return {
      h, chat, file, planner, posted, shown,
      session: () => session!,
      /** Start this window, keeping which commands are its own. */
      start: async () => { registeredFrom = registerCommand.mock.calls.length; await h.host.start(); },
      /** Run a command this window registered. */
      command: <T>(id: string, ...args: unknown[]): T =>
        (registerCommand.mock.calls.slice(registeredFrom).find(([name]) => name === id)![1] as (...a: unknown[]) => T)(...args),
      /** What another process reading the same file would find. */
      saved: () => new SettingsService(settingsPath).getEnabledRunners(),
      settingsPath,
      /** The webview asks for `runnerId` on or off, under a request id of its own; returns the id. */
      setRunnerEnabled: (runnerId: string, enabled: boolean, requestId = `req-${++requestCount}`): string => {
        chat.send({ type: 'setRunnerEnabled', runnerId, enabled, requestId });
        return requestId;
      },
      /** Every save acknowledgement the webview was sent, in order: the one message that settles a pill click. */
      acks: (): unknown[] => posted.mock.calls.flatMap(([msg]) => ((msg as { type: string }).type === 'runnerChoiceSaved' ? [msg] : [])),
      send: (text: string, runners: string[]) => chat.send({ type: 'sendMessage', text, runners, typed: true }),
    };
  }

  it('saves Codex off as exactly the two allowed runners, and tells the webview the list it now holds', async () => {
    const p = pillHost();
    await p.h.settled();
    expect(p.shown()).toEqual(ALL);

    p.setRunnerEnabled('codex', false);

    await vi.waitFor(() => expect(p.saved()).toEqual(ALLOWED));
    await vi.waitFor(() => expect(p.shown()).toEqual(ALLOWED));
  });

  it('keeps Codex out of the first planning turn: list_runners drops it and list_models refuses it', async () => {
    const p = pillHost();
    await p.h.host.start();

    p.setRunnerEnabled('codex', false);
    await vi.waitFor(() => expect(p.saved()).toEqual(ALLOWED));
    p.send('build it', ALLOWED);
    await vi.waitFor(() => expect(p.planner.service.startConversation).toHaveBeenCalled());

    expect(await p.planner.listRunners()).toEqual(ALLOWED);
    expect(await p.planner.listModels('codex')).toMatchObject({ isError: true, text: expect.stringContaining('"codex" is not enabled') });
    expect(await p.planner.listModels('opencode')).not.toMatchObject({ isError: true });
  });

  it('keeps Codex out of a follow-up turn of a conversation that began with all three', async () => {
    const p = pillHost();
    await p.h.host.start();
    p.send('build it', ALL);
    await vi.waitFor(() => expect(p.planner.service.startConversation).toHaveBeenCalled());
    expect(await p.planner.listRunners()).toEqual(ALL);

    p.setRunnerEnabled('codex', false);
    await vi.waitFor(() => expect(p.saved()).toEqual(ALLOWED));
    p.send('add a follow-up task', ALLOWED);
    await vi.waitFor(() => expect(p.planner.service.continueConversation).toHaveBeenCalled());

    expect(await p.planner.listRunners()).toEqual(ALLOWED);
    expect(await p.planner.listModels('codex')).toMatchObject({ isError: true });
  });

  it('reaches a Session over the same settings file that holds no list of its own', async () => {
    const p = pillHost();
    await p.h.host.start();
    const second = plannerModel();
    const secondSession = sessionOver(p.h.sessionDeps.current!, new SettingsService(p.settingsPath), second);
    await secondSession.startPlanning('goal', ALL);
    expect(await second.listRunners()).toEqual(ALL);

    p.setRunnerEnabled('codex', false);

    await vi.waitFor(async () => expect(await second.listRunners()).toEqual(ALLOWED));
    expect(await second.listModels('codex')).toMatchObject({ isError: true });
  });

  it('says the same thing twice with the same result: the request names a state, it does not flip one', async () => {
    const p = pillHost();
    await p.h.host.start();

    p.setRunnerEnabled('codex', false);
    p.setRunnerEnabled('codex', false);

    await vi.waitFor(() => expect(p.saved()).toEqual(ALLOWED));
    p.setRunnerEnabled('codex', false);
    p.setRunnerEnabled('opencode', true);
    await vi.waitFor(() => expect(p.shown()).toEqual(ALLOWED));
    expect(p.saved()).toEqual(ALLOWED);
  });

  it('does not bring back a runner another surface switched off since the webview last drew', async () => {
    const p = pillHost();
    await p.h.host.start();
    // The terminal UI switched Codex off; this webview has not heard yet and asks for the same.
    p.file.updateEnabledRunners((saved) => (saved ?? ALL).filter((r) => r !== 'codex'));

    p.setRunnerEnabled('codex', false);
    p.setRunnerEnabled('opencode', false);

    await vi.waitFor(() => expect(p.saved()).toEqual(['claude-code']));
  });

  it('refuses to switch off the last saved runner, whatever the webview thought it held', async () => {
    const p = pillHost();
    await p.h.host.start();
    p.file.setEnabledRunners(['claude-code']);
    p.posted.mockClear();

    p.setRunnerEnabled('claude-code', false);

    await vi.waitFor(() => expect(p.shown()).toEqual(['claude-code']));
    expect(p.saved()).toEqual(['claude-code']);
  });

  it('writes no id that is not a runner into the shared file', async () => {
    const p = pillHost();
    await p.h.host.start();

    p.setRunnerEnabled('no-such-agent', true);
    p.setRunnerEnabled('no-such-agent', false);
    p.setRunnerEnabled('codex', false);

    await vi.waitFor(() => expect(p.saved()).toEqual(ALLOWED));
    expect(p.saved()).not.toContain('no-such-agent');
  });

  it('survives discovery that finishes after the click: the saved choice stands and the late list shows it', async () => {
    let finishDiscovery!: () => void;
    const p = pillHost({ discovery: new Promise<void>((resolve) => { finishDiscovery = resolve; }) });
    const starting = p.h.host.start();

    p.setRunnerEnabled('codex', false);
    finishDiscovery();
    await starting;

    await vi.waitFor(() => expect(p.saved()).toEqual(ALLOWED));
    await vi.waitFor(() => expect(p.shown()).toEqual(ALLOWED));
  });

  it('puts the webview back on the saved list when the save is rejected, leaving the file as it was', async () => {
    const p = pillHost();
    await p.h.host.start();
    vi.spyOn(p.file, 'updateEnabledRunners').mockImplementation(() => { throw new Error('EACCES: settings file is read-only'); });
    p.posted.mockClear();

    p.setRunnerEnabled('codex', false);

    await vi.waitFor(() => expect(p.shown()).toEqual(ALL));
    expect(p.saved()).toEqual(ALL);
  });

  // The webview keeps a pill click until the host answers that request by id,
  // so a runner list alone, however late, can neither settle it nor undo it.
  describe('acknowledges each request by its id with the saved state of that runner', () => {
    it('answers a saved click with the request id, the runner, and the state the file now holds', async () => {
      const p = pillHost();
      await p.h.host.start();

      const id = p.setRunnerEnabled('codex', false);

      await vi.waitFor(() => expect(p.acks()).toEqual([{ type: 'runnerChoiceSaved', requestId: id, runnerId: 'codex', enabled: false }]));
      expect(p.saved()).toEqual(ALLOWED);
    });

    it('answers a rejected save with the state the file still holds, so the pill can go back', async () => {
      const p = pillHost();
      await p.h.host.start();
      vi.spyOn(p.file, 'updateEnabledRunners').mockImplementation(() => { throw new Error('EACCES: settings file is read-only'); });

      const id = p.setRunnerEnabled('codex', false);

      await vi.waitFor(() => expect(p.acks()).toEqual([{ type: 'runnerChoiceSaved', requestId: id, runnerId: 'codex', enabled: true }]));
      expect(p.saved()).toEqual(ALL);
    });

    it('answers a refused switch-off of the last saved runner with that runner still on', async () => {
      const p = pillHost();
      await p.h.host.start();
      p.file.setEnabledRunners(['claude-code']);

      const id = p.setRunnerEnabled('claude-code', false);

      await vi.waitFor(() => expect(p.acks()).toEqual([{ type: 'runnerChoiceSaved', requestId: id, runnerId: 'claude-code', enabled: true }]));
    });

    it('answers an id that names no runner with it off, and writes nothing', async () => {
      const p = pillHost();
      await p.h.host.start();

      const id = p.setRunnerEnabled('no-such-agent', true);

      await vi.waitFor(() => expect(p.acks()).toEqual([{ type: 'runnerChoiceSaved', requestId: id, runnerId: 'no-such-agent', enabled: false }]));
      expect(p.saved()).toEqual(ALL);
    });

    it('answers a repeated request with an acknowledgement of its own, not the first one\'s', async () => {
      const p = pillHost();
      await p.h.host.start();

      const first = p.setRunnerEnabled('codex', false);
      const again = p.setRunnerEnabled('codex', false);

      await vi.waitFor(() => expect(p.acks()).toHaveLength(2));
      expect(p.acks()).toEqual([
        { type: 'runnerChoiceSaved', requestId: first, runnerId: 'codex', enabled: false },
        { type: 'runnerChoiceSaved', requestId: again, runnerId: 'codex', enabled: false },
      ]);
    });

    it('answers two runners\' requests each under its own id', async () => {
      const p = pillHost();
      await p.h.host.start();

      const codex = p.setRunnerEnabled('codex', false);
      const opencode = p.setRunnerEnabled('opencode', false);

      await vi.waitFor(() => expect(p.acks()).toHaveLength(2));
      expect(p.acks()).toEqual([
        { type: 'runnerChoiceSaved', requestId: codex, runnerId: 'codex', enabled: false },
        { type: 'runnerChoiceSaved', requestId: opencode, runnerId: 'opencode', enabled: false },
      ]);
      expect(p.saved()).toEqual(['claude-code']);
    });
  });

  // ADR-0086: a window's session holds its own list; the file keeps only the default.
  describe('two windows over one settings file', () => {
    /** Waits until this window's watcher has read the file as it stands after a save made since the call. */
    function watched(p: ReturnType<typeof pillHost>): () => Promise<void> {
      const read = vi.spyOn(p.chat.provider, 'setModelAllowlist');
      let saves = 0;
      // Saved again until heard: a watch just opened can miss a save (macOS).
      return () => vi.waitFor(() => {
        if (read.mock.calls.length === 0) new SettingsService(p.settingsPath).setModelAllowlist('codex', [`m${++saves}`]);
        expect(read).toHaveBeenCalled();
      }, { interval: 200 });
    }

    it('keeps a toggle in one window out of another, once each holds its own list', async () => {
      const a = pillHost();
      const b = pillHost({ sharing: a });
      await a.start();
      await b.start();

      a.setRunnerEnabled('codex', false);
      await vi.waitFor(() => expect(a.shown()).toEqual(ALLOWED));
      // The second window holds no list yet, so it follows the file.
      await watched(b)();
      await vi.waitFor(() => expect(b.shown()).toEqual(ALLOWED));

      const aRead = watched(a);
      b.setRunnerEnabled('opencode', false);
      await vi.waitFor(() => expect(b.shown()).toEqual(['claude-code']));
      await aRead();

      expect(a.shown()).toEqual(ALLOWED);
      expect(a.session().enabledRunnerList()).toEqual(ALLOWED);
      // The window used last is what the next one starts from.
      expect(a.saved()).toEqual(['claude-code']);
    });

    it('starts a new session from the default at that moment, and holds it', async () => {
      const a = pillHost();
      const b = pillHost({ sharing: a });
      await a.start();
      await b.start();
      a.setRunnerEnabled('codex', false);
      await vi.waitFor(() => expect(a.shown()).toEqual(ALLOWED));
      b.setRunnerEnabled('opencode', false);
      await vi.waitFor(() => expect(b.saved()).toEqual(['claude-code']));

      a.chat.send({ type: 'newSession' });

      await vi.waitFor(() => expect(a.shown()).toEqual(['claude-code']));
      const aRead = watched(a);
      b.setRunnerEnabled('codex', true);
      await aRead();
      expect(a.shown()).toEqual(['claude-code']);
      expect(a.session().enabledRunnerList()).toEqual(['claude-code']);
    });

    it('gives a new goal the default at that moment, which later saves leave alone', async () => {
      const a = pillHost();
      const b = pillHost({ sharing: a });
      await a.start();
      await b.start();

      a.send('build it', ALL);
      await vi.waitFor(() => expect(a.planner.service.startConversation).toHaveBeenCalled());
      const aRead = watched(a);
      b.setRunnerEnabled('codex', false);
      await aRead();

      expect(a.shown()).toEqual(ALL);
      expect(await a.planner.listRunners()).toEqual(ALL);
    });

    it('moves the default to the window the user last sent a message in', async () => {
      const a = pillHost();
      const b = pillHost({ sharing: a });
      await a.start();
      await b.start();
      a.setRunnerEnabled('codex', false);
      await vi.waitFor(() => expect(a.saved()).toEqual(ALLOWED));
      b.setRunnerEnabled('opencode', false);
      await vi.waitFor(() => expect(b.saved()).toEqual(['claude-code']));

      a.send('build it', ALLOWED);

      await vi.waitFor(() => expect(a.saved()).toEqual(ALLOWED));
      expect(b.session().enabledRunnerList()).toEqual(['claude-code']);

      // A follow-up counts as well as a goal.
      b.send('and this', ['claude-code']);
      await vi.waitFor(() => expect(b.saved()).toEqual(['claude-code']));
      await vi.waitFor(() => expect(a.planner.service.startConversation).toHaveBeenCalled());
      a.send('one more', ALLOWED);
      await vi.waitFor(() => expect(a.saved()).toEqual(ALLOWED));
    });

    it('keeps a session the user spoke in on what it showed when another window saves the first default', async () => {
      const a = pillHost({ nothingSaved: true });
      const b = pillHost({ sharing: a });
      await a.start();
      await b.start();
      expect(a.saved()).toBeUndefined();
      const found = defaultEnabledRunners();
      b.send('build it', ALL);
      await vi.waitFor(() => expect(b.planner.service.startConversation).toHaveBeenCalled());
      expect(b.session().enabledRunnerList()).toBeUndefined();
      const shown = b.shown();
      const planned = await b.planner.listRunners();
      expect(shown).toContain('codex');

      const bRead = watched(b);
      a.setRunnerEnabled('codex', false);
      await vi.waitFor(() => expect(a.saved()).toEqual(found.filter((r) => r !== 'codex')));
      await bRead();

      expect(b.session().enabledRunnerList()).toEqual(found);
      expect(b.shown()).toEqual(shown);
      expect(await b.planner.listRunners()).toEqual(planned);
    });

    const savedPlan = (enabledRunners?: string[]): LegacyPlanState => ({ ...planWithOneTask('old work'), ...(enabledRunners ? { enabledRunners } : {}) });

    it('shows and keeps the list of a session loaded from the picker', async () => {
      const a = pillHost();
      const b = pillHost({ sharing: a });
      await a.start();
      await b.start();
      saveSession(savedPlan(['claude-code', 'opencode']), 'old work', a.h.workspace, 'old-session');

      expect(await a.command<Promise<boolean>>('ordewell.loadSessionById', 'old-session')).toBe(true);

      await vi.waitFor(() => expect(a.shown()).toEqual(ALLOWED));
      expect(a.saved()).toEqual(ALL);
      const aRead = watched(a);
      b.setRunnerEnabled('claude-code', false);
      await aRead();
      expect(a.shown()).toEqual(ALLOWED);
    });

    it('gives a session saved without a list the default, not the list of the session it replaces', async () => {
      const a = pillHost();
      const b = pillHost({ sharing: a });
      await a.start();
      await b.start();
      a.setRunnerEnabled('codex', false);
      a.setRunnerEnabled('opencode', false);
      await vi.waitFor(() => expect(a.saved()).toEqual(['claude-code']));
      b.setRunnerEnabled('codex', true);
      await vi.waitFor(() => expect(b.saved()).toEqual(['claude-code', 'codex']));
      saveSession(savedPlan(), 'old work', a.h.workspace, 'old-session');

      expect(await a.command<Promise<boolean>>('ordewell.loadSessionById', 'old-session')).toBe(true);

      await vi.waitFor(() => expect(a.shown()).toEqual(['claude-code', 'codex']));
      const aRead = watched(a);
      b.setRunnerEnabled('opencode', true);
      await aRead();
      expect(a.shown()).toEqual(['claude-code', 'codex']);
    });

    it.each([
      ['its own list', ['claude-code', 'opencode'], ['claude-code', 'opencode']],
      ['the default, having none', undefined, ['claude-code', 'codex', 'opencode']],
    ])('restores a window\'s session on %s, which a later save leaves alone', async (_, held, shown) => {
      const a = pillHost();
      const b = pillHost({ sharing: a });
      saveState(savedPlan(held), a.h.workspace, 'old-session');

      await a.start();
      await b.start();

      await vi.waitFor(() => expect(a.shown()).toEqual(shown));
      const aRead = watched(a);
      b.setRunnerEnabled('claude-code', false);
      await aRead();
      expect(a.shown()).toEqual(shown);
    });
  });
});


describe('the repositories and branches the startup view shows', () => {
  let h: ReturnType<typeof harness>;
  let reads: Array<{ root: string; answer: (preview: IsolationPreview) => void }>;
  const ready = (branch: string): IsolationPreview => ({
    status: 'ready', shared: [], repos: [{ path: '.', head: { kind: 'branch', branch, commit: 'a1b2c3d' }, dirty: false }],
  });
  const sent = () => h.chat.provider.setIsolationPreview.mock.calls.map(([preview]) => preview);

  beforeEach(() => {
    reads = [];
    h = harness({
      isolationPreview: { preview: (root) => new Promise((resolve) => { reads.push({ root, answer: resolve }); }) },
    });
  });
  afterEach(() => {
    h.host.dispose();
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  it('is read for the workspace at start without holding the start up, and sent once git has answered', async () => {
    await h.host.start();

    expect(reads.map((r) => r.root)).toEqual([h.workspace]);
    expect(sent()).toEqual([]);

    reads[0].answer(ready('main'));
    await vi.waitFor(() => expect(sent()).toEqual([ready('main')]));
  });

  it('does not hold the model discovery or the composer behind git either', async () => {
    await h.settled();

    // Discovery has finished and the first screen's other state is out, with git still unanswered.
    expect(h.chat.provider.setModelsByRunner).toHaveBeenCalled();
    expect(reads).toHaveLength(1);
  });

  it('starts over when the webview connects: the old answer is cleared, then the current one sent', async () => {
    await h.host.start();
    reads[0].answer(ready('main'));
    await vi.waitFor(() => expect(sent()).toHaveLength(1));

    h.chat.messages.fire({ type: 'ready' });

    expect(sent()).toEqual([ready('main'), null]);
    expect(reads).toHaveLength(2);
    reads[1].answer(ready('feature'));
    await vi.waitFor(() => expect(sent()).toEqual([ready('main'), null, ready('feature')]));
  });

  it.each([
    ['the configuration changes', (hh: typeof h) => { hh.config.fire(); }],
    ['the window regains focus', (hh: typeof h) => { hh.vscodeApi.focus(false); hh.vscodeApi.focus(true); }],
  ])('is read again when %s, replacing the branch shown without blanking it first', async (_when, trigger) => {
    await h.host.start();
    reads[0].answer(ready('main'));
    await vi.waitFor(() => expect(sent()).toHaveLength(1));

    trigger(h);

    expect(reads).toHaveLength(2);
    reads[1].answer(ready('feature'));
    await vi.waitFor(() => expect(sent()).toEqual([ready('main'), ready('feature')]));
  });

  it('does not read when the window loses focus', async () => {
    await h.host.start();

    h.vscodeApi.focus(false);

    expect(reads).toHaveLength(1);
  });

  it('drops the previous workspace\'s answer when the folders change, and a late reply from it never shows', async () => {
    await h.host.start();
    reads[0].answer(ready('main'));
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-host-other-'));
    try {
      // The first read is still out when the folders change.
      h.vscodeApi.foldersChanged();
      expect(sent()).toEqual([ready('main'), null]);
      vi.spyOn(h.services.fsAdapter, 'getWorkspaceRoot').mockReturnValue(other);
      h.vscodeApi.foldersChanged();
      expect(reads.map((r) => r.root)).toEqual([h.workspace, h.workspace, other]);

      reads[1].answer(ready('old-workspace-branch'));
      await Promise.resolve();
      expect(sent()).toEqual([ready('main'), null, null]);
      reads[2].answer(ready('other-branch'));
      await vi.waitFor(() => expect(sent()).toEqual([ready('main'), null, null, ready('other-branch')]));
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('shows the newest read when an older one answers last', async () => {
    await h.host.start();
    h.vscodeApi.focus(true);
    expect(reads).toHaveLength(2);

    reads[1].answer(ready('newer'));
    await vi.waitFor(() => expect(sent()).toEqual([ready('newer')]));
    reads[0].answer(ready('older'));
    await Promise.resolve();

    expect(sent()).toEqual([ready('newer')]);
  });

  it('is sent as a failed read, never as no repository, when the look itself rejects', async () => {
    h.host.dispose();
    h = harness({ isolationPreview: { preview: () => Promise.reject(new Error('git exploded')) } });

    await h.host.start();

    await vi.waitFor(() => expect(sent()).toEqual([{ status: 'failed', repos: [], shared: [], error: 'git exploded' }]));
  });

  it('is not asked for when the host has no isolation look to give', async () => {
    const plain = harness();

    await plain.host.start();

    expect(plain.chat.provider.setIsolationPreview).not.toHaveBeenCalled();
    plain.host.dispose();
    fs.rmSync(plain.workspace, { recursive: true, force: true });
  });
});

describe('the last session on the empty screen', () => {
  const last = { sessionId: 'session-old', goal: 'Add rate limiting', done: 1, total: 1, merge: 'unmerged' as const };

  async function started(lastGoal: ExtensionServices['lastGoal']) {
    const chat = liveChat();
    const h = harness({ chatProvider: chat.provider, lastGoal });
    await h.host.start();
    const told = () => chat.posted.filter((m) => m.type === 'lastGoal');
    return { h, chat, told, end: () => { h.host.dispose(); fs.rmSync(h.workspace, { recursive: true, force: true }); } };
  }

  it('is read only when the screen asks, never at start', async () => {
    const lastGoal = vi.fn(async () => last);
    const { chat, told, end } = await started(lastGoal);
    try {
      expect(lastGoal).not.toHaveBeenCalled();
      chat.send({ type: 'readLastGoal' });
      await vi.waitFor(() => expect(told()).toEqual([{ type: 'lastGoal', last }]));
    } finally { end(); }
  });

  it('is none when it cannot be read', async () => {
    const { chat, told, end } = await started(async () => { throw new Error('EACCES'); });
    try {
      chat.send({ type: 'readLastGoal' });
      await vi.waitFor(() => expect(told()).toEqual([{ type: 'lastGoal', last: null }]));
    } finally { end(); }
  });

  it('says the newest answer when an older read comes in late', async () => {
    const answers: Array<(value: typeof last | null) => void> = [];
    const { chat, told, end } = await started(() => new Promise((resolve) => { answers.push(resolve); }));
    try {
      chat.send({ type: 'readLastGoal' });
      chat.send({ type: 'readLastGoal' });
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]!(last);
      answers[0]!(null);
      await vi.waitFor(() => expect(told()).toEqual([{ type: 'lastGoal', last }]));
    } finally { end(); }
  });

  it('opens as a pick from the sessions list does', async () => {
    const { h, chat, end } = await started(async () => last);
    const run = h.vscodeApi.api.commands.executeCommand;
    try {
      chat.send({ type: 'openSession', sessionId: 'session-old' });
      await vi.waitFor(() => expect(run).toHaveBeenCalledWith('ordewell.loadSessionById', 'session-old'));
    } finally { end(); }
  });
});

describe('the repositories notice once the view is back from behind Source Control', () => {
  it('is read again though the window kept the focus, with the last answer left on screen', async () => {
    const chat = liveChat();
    const at = (commit: string, dirty: boolean): IsolationPreview => ({ status: dirty ? 'dirty' : 'ready', shared: [], repos: [{ path: '.', head: { kind: 'branch', branch: 'main', commit }, dirty }] });
    let checkout = at('ae063b1', true);
    const preview = vi.fn(async () => checkout);
    const h = harness({ chatProvider: chat.provider, isolationPreview: { preview } });
    const sent = () => chat.posted.flatMap((m) => (m.type === 'isolationPreview' ? [m.preview] : []));
    try {
      await h.host.start();
      await vi.waitFor(() => expect(sent()).toEqual([at('ae063b1', true)]));

      chat.visible(false);
      checkout = at('8039f1a', false);
      expect(preview).toHaveBeenCalledTimes(1);
      chat.visible(true);

      await vi.waitFor(() => expect(sent()).toEqual([at('ae063b1', true), at('8039f1a', false)]));
    } finally {
      h.host.dispose();
      fs.rmSync(h.workspace, { recursive: true, force: true });
    }
  });
});

describe('the repositories notice on a webview that is reloaded', () => {
  it('reaches the reloaded webview as null, then the current answer', async () => {
    const chat = liveChat();
    const answers: Array<(p: IsolationPreview) => void> = [];
    const h = harness({ chatProvider: chat.provider, isolationPreview: { preview: () => new Promise((resolve) => { answers.push(resolve); }) } });
    try {
      await h.host.start();
      const preview: IsolationPreview = { status: 'no-repo', repos: [], shared: [] };
      answers[0](preview);
      await vi.waitFor(() => expect(chat.posted).toContainEqual({ type: 'isolationPreview', preview }));
      chat.posted.length = 0;

      chat.reload();
      answers[1]({ status: 'disabled', repos: [], shared: [] });

      await vi.waitFor(() => expect(chat.posted.filter((m) => m.type === 'isolationPreview')).toEqual([
        { type: 'isolationPreview', preview: null },
        { type: 'isolationPreview', preview: { status: 'disabled', repos: [], shared: [] } },
      ]));
    } finally {
      h.host.dispose();
      fs.rmSync(h.workspace, { recursive: true, force: true });
    }
  });
});

/**
 * VS Code judges a new pick by the same readiness rule the daemon does
 * (ADR-0052), and hands the webview each agent's readiness for its pickers.
 * Driven through the real router, PlannerSelection, ModelDiscovery and chat
 * provider; only the agents' probes are fakes.
 */
describe("VS Code's pickers, by each agent's readiness", () => {
  const CURSOR_LOGIN = ['cursor-agent', 'login'];
  const hosts: Array<ReturnType<typeof harness>> = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const h of hosts.splice(0)) { h.host.dispose(); fs.rmSync(h.workspace, { recursive: true, force: true }); }
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Claude Code signed in and Cursor signed out, both installed, Claude Code the only runner on. */
  function readinessHost() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-readiness-'));
    dirs.push(dir);
    const file = new SettingsService(path.join(dir, 'settings.json'));
    file.setEnabledRunners(['claude-code']);
    const installation = fakeRunnerInstallation(['claude-code', 'cursor-agent']);
    const usability = async (runner?: string): Promise<PlannerUsability> => (runner === 'cursor-agent'
      ? { usable: true, auth: { state: 'signed-out', loginCommand: CURSOR_LOGIN } }
      : { usable: true, auth: { state: 'signed-in' } });
    installation.plannerUsability.mockImplementation(usability);
    installation.runnerUsability.mockImplementation(usability);
    const chat = liveChat();
    const h = harness({ settingsService: file, chatProvider: chat.provider, runnerInstallation: installation, modelResolver: fakeResolver({ 'claude-code': models, 'cursor-agent': models }) });
    hosts.push(h);
    h.config.values.aiProvider = 'claude-code';
    Object.defineProperty(h.config.config, 'enabledRunners', { get: () => file.getEnabledRunners() ?? defaultEnabledRunners() });
    const last = <T extends HostToWebview['type']>(type: T) =>
      chat.posted.filter((m): m is Extract<HostToWebview, { type: T }> => m.type === type).at(-1);
    return { h, chat, file, last };
  }
  const CURSOR_SIGN_IN = { runner: 'cursor-agent', label: 'Cursor', login: CURSOR_LOGIN };

  it("sends each agent's readiness with the planner and runner lists", async () => {
    const r = readinessHost();
    await r.h.host.start();

    await vi.waitFor(() => expect(r.last('setPlannerBackends')?.backends.find((b) => b.id === 'cursor-agent')?.readiness)
      .toEqual({ kind: 'blocked', why: 'signed-out' }));
    expect(r.last('setPlannerBackends')?.backends.find((b) => b.id === 'claude-code')?.readiness).toEqual({ kind: 'ready' });
    await vi.waitFor(() => expect(r.last('setRunners')?.runners.find((x) => x.id === 'cursor-agent')?.readiness)
      .toEqual({ kind: 'blocked', why: 'signed-out' }));
  });

  it('refuses a new planner pick of a blocked agent, offers its Sign in, and keeps the planner', async () => {
    const r = readinessHost();
    await r.h.host.start();

    r.chat.send({ type: 'setPlanner', provider: 'cursor-agent', requestId: 'pick-1' });

    await vi.waitFor(() => expect(r.chat.posted).toContainEqual({ type: 'plannerChoiceSaved', requestId: 'pick-1' }));
    expect(r.last('showError')).toEqual(expect.objectContaining({ signIn: CURSOR_SIGN_IN }));
    expect(r.last('showError')?.error).toMatch(/Cursor is not signed in.*Then pick it again\./);
    expect(r.h.config.config.update).not.toHaveBeenCalledWith('aiProvider', 'cursor-agent');
    expect(r.last('setPlannerBackends')?.provider).toBe('claude-code');
  });

  it('refuses switching a blocked agent on, and answers the pill with it still off', async () => {
    const r = readinessHost();
    await r.h.host.start();

    r.chat.send({ type: 'setRunnerEnabled', runnerId: 'cursor-agent', enabled: true, requestId: 'on-1' });

    await vi.waitFor(() => expect(r.chat.posted).toContainEqual({ type: 'runnerChoiceSaved', requestId: 'on-1', runnerId: 'cursor-agent', enabled: false }));
    expect(r.last('showError')).toEqual(expect.objectContaining({ signIn: CURSOR_SIGN_IN }));
    expect(r.file.getEnabledRunners()).toEqual(['claude-code']);
  });

  it('refuses moving a task onto a blocked agent, and leaves a task already on it alone', async () => {
    const r = readinessHost();
    const cardEdit = vi.fn(async () => {});
    Object.assign(r.h.session.spies, {
      cardEdit,
      planTasks: [
        createTask({ id: 't1', order: 1, title: 'On Claude', assignedRunner: 'claude-code' }),
        createTask({ id: 't2', order: 2, title: 'On Cursor', assignedRunner: 'cursor-agent' }),
      ],
    });
    await r.h.host.start();

    r.chat.send({ type: 'editTask', taskId: 't1', edit: { kind: 'runner', runner: 'cursor-agent' } });
    await vi.waitFor(() => expect(r.last('showError')).toEqual(expect.objectContaining({ signIn: CURSOR_SIGN_IN })));
    expect(cardEdit).not.toHaveBeenCalled();

    r.chat.send({ type: 'editTask', taskId: 't2', edit: { kind: 'runner', runner: 'cursor-agent' } });
    await vi.waitFor(() => expect(cardEdit).toHaveBeenCalledWith('t2', { kind: 'runner', runner: 'cursor-agent' }));
  });
});

// #289 F1: the host hands its sessions its installation and no `at`, so a
// delegated child had no probe and its stale signed-out record refused it.
describe('the sign-in probe a delegated child of this window asks (#289 F1)', () => {
  afterEach(() => resetRunnerAuth());

  it('judges the child\'s worktree on its own account, Claude\'s status answering signed in there', async () => {
    let root = '';
    const env = vi.fn(async (_workspace?: string) => ({}));
    // As the extension builds it: one installation for the window's folder.
    const installation = new RealRunnerInstallation(new RunnerRegistry(), async () => ({ stdout: '2.0.0' }), Date.now, {
      env,
      workspace: () => root,
      authExec: async () => ({ code: 0, stdout: '{}', stderr: '' }),
      launch: { platform: 'linux' },
    });
    const h = harness({ runnerInstallation: installation as unknown as ReturnType<typeof fakeRunnerInstallation> });
    root = h.workspace;
    const child = path.join(root, '.ordewell', 'worktrees', 'delegated');
    const signedOut = { state: 'signed-out' as const, loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' };
    recordRunnerAuth('claude-code', signedOut, root);
    recordRunnerAuth('claude-code', signedOut, child);

    // What core scopes for a child when the host gives no `at` of its own.
    const scoped = h.sessionDeps.current!.signIn!.installation.at!(child);
    await verifyRunnerSignIn('claude-code', { installation: scoped });

    expect(recordedRunnerAuth('claude-code', child)?.state).toBe('signed-in');
    expect(recordedRunnerAuth('claude-code', root)?.state).toBe('signed-out');
    expect(env).toHaveBeenCalledWith(child);
    h.host.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('Ordewell: Manage accounts… in a running window (ADR-0082)', () => {
  type Item = { label: string };
  const fn = (mock: unknown) => mock as ReturnType<typeof vi.fn>;
  const pick = (text: string): void => {
    fn(window.showQuickPick).mockImplementationOnce(async (items: Item[] | Promise<Item[]>) => (await items).find((item) => item.label.includes(text)));
  };
  const manage = (): Promise<void> => (fn(commands.registerCommand).mock.calls
    .filter(([id]) => id === 'ordewell.manageAccounts').at(-1)![1] as () => Promise<void>)();
  let host: ReturnType<typeof harness> | undefined;

  afterEach(() => {
    host?.host.dispose();
    if (host) fs.rmSync(host.workspace, { recursive: true, force: true });
    fs.rmSync(runnerAccountsFile(), { force: true });
    vi.mocked(window.showQuickPick as () => void).mockReset();
    vi.mocked(window.showInputBox as () => void).mockReset();
  });

  async function started() {
    host = harness({
      settingsService: new SettingsService(),
      runnerInstallation: fakeRunnerInstallation(['claude-code', 'claude-code:work']),
    });
    await host.host.start();
    return host;
  }

  it('puts the account just added among the runners and planners', async () => {
    const h = await started();
    pick('Add account');
    pick('Claude Code');
    fn(window.showInputBox).mockImplementationOnce(async () => 'Work').mockImplementationOnce(async () => '');

    await manage();

    await vi.waitFor(() => expect(h.chat.provider.setRunnerList).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'claude-code:work', displayName: 'Claude Code · Work' })]),
    ));
    await vi.waitFor(() => expect(h.chat.provider.setPlannerBackends.mock.calls.at(-1)![0]).toContainEqual(
      expect.objectContaining({ id: 'claude-code:work', label: 'Claude Code · Work' }),
    ));
  });

  it('names an account by the name another surface renamed it to', async () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    const h = await started();
    await vi.waitFor(() => expect(h.chat.provider.setPlannerBackends).toHaveBeenCalled());

    // Desktop or the TUI saves the shared accounts file; this window ran no command.
    renameRunnerAccount('claude-code:work', 'Office');

    await vi.waitFor(() => expect(h.chat.provider.setRunnerList).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'claude-code:work', displayName: 'Claude Code · Office' })]),
    ));
    await vi.waitFor(() => expect(h.chat.provider.setPlannerBackends.mock.calls.at(-1)![0]).toContainEqual(
      expect.objectContaining({ id: 'claude-code:work', label: 'Claude Code · Office' }),
    ));
  });

  it("signs an account in through the chat's own login flow", async () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    const h = await started();
    pick('Claude Code · Work');
    pick('Sign in');

    await manage();

    // The fake installation names no login command, which the flow itself says.
    expect(h.chat.provider.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'plannerLoginEnded', runner: 'claude-code:work', ok: false,
    }));
  });
});

describe('choosing a planner, model or runner re-probes nothing, and a key change lists only its own vendor', () => {
  let h: ReturnType<typeof harness>;
  let exec: ReturnType<typeof vi.fn>;
  let listed: string[];
  let resolver: ModelResolver;

  beforeEach(async () => {
    exec = vi.fn(async () => ({ stdout: "  --model <model>   Model for the session (e.g. 'sonnet' or 'opus').\n  --verbose   More output\n" }));
    listed = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('generativelanguage')) {
        listed.push('google');
        return new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini', supportedGenerationMethods: ['generateContent'] }] }), { status: 200 });
      }
      if (url.includes('openrouter.ai')) {
        listed.push('openrouter');
        return new Response(JSON.stringify({ data: [{ id: 'vendor/model', name: 'Model' }] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const keys: Record<string, string> = { openrouter: 'sk-or', google: 'gem-key' };
    const config = { getProviderApiKey: (provider: string) => keys[provider] ?? '', getProviderBaseUrl: () => '', openaiCompatibleBaseUrl: '', setProviderModelLists: () => {} };
    resolver = new RealModelResolver(new RunnerRegistry(), config as never, { execImpl: exec as never, fetchImpl });
    h = harness({ modelResolver: resolver as never });
    await h.host.start();
    await vi.waitFor(() => expect(resolver.getCachedPickerOptions().map((o) => o.apiProvider).sort()).toEqual(['google', 'openrouter']));
    exec.mockClear();
    listed.length = 0;
  });
  afterEach(() => {
    h.host.dispose();
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  /** Long enough for a refresh the change started to have spawned what it would. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it('spawns no agent and lists no vendor again for a planner, model or effort pick, and keeps every catalog', async () => {
    const held = resolver.getCachedRunnerModels('claude-code');
    const options = resolver.getCachedPickerOptions();
    expect(held.length).toBeGreaterThan(0);

    h.config.fire('aiProvider', 'orchestratorModel', 'plannerThinkingEffort');
    await settle();

    expect(exec).not.toHaveBeenCalled();
    expect(listed).toEqual([]);
    expect(resolver.getCachedRunnerModels('claude-code')).toEqual(held);
    expect(resolver.getCachedPickerOptions()).toEqual(options);
  });

  it('lists only the vendor whose key changed, leaving the other vendor and every agent as they were', async () => {
    const held = resolver.getCachedRunnerModels('claude-code');

    h.config.fire('apiKey');
    expect(resolver.getCachedPickerOptions().map((o) => o.apiProvider)).toEqual(['openrouter']);
    await settle();

    expect(listed).toEqual(['google']);
    expect(exec).not.toHaveBeenCalled();
    expect(resolver.getCachedRunnerModels('claude-code')).toEqual(held);
    expect(resolver.getCachedPickerOptions().map((o) => o.apiProvider).sort()).toEqual(['google', 'openrouter']);
  });
});

describe('Resume run after a window reload (ADR-0081)', () => {
  const SESSION = 'run-1';
  const windows: Array<ReturnType<typeof harness>> = [];
  const folders: string[] = [];

  afterEach(() => {
    for (const h of windows.splice(0)) h.host.dispose();
    for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
  });

  const task = (id: string, order: number, over: Partial<Parameters<typeof createTask>[0]> = {}) =>
    createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', taskMode: 'acceptEdits', ...over });

  /** A folder holding what a window left: the restore snapshot of a plan nothing has run yet. */
  function folderWith(tasks: LegacyPlanState['tasks']): string {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-resume-'));
    folders.push(folder);
    const at = new Date().toISOString();
    saveState({ tasks, generatedAt: at, status: 'draft', runners: ['claude-code'], lastUpdated: at }, folder, SESSION);
    return folder;
  }

  /**
   * A window on `folder`: the host over a real Session that saves to disk, and a fake runner.
   * `clicks` is the button the user presses on the notification the window puts up, if any.
   */
  async function window_(folder: string, clicks?: string | Promise<string>, isolation?: FakeWorktreeIsolation) {
    const spawns: Parameters<IRunner['spawn']>[0][] = [];
    const runners: FakeRunnerSession[] = [];
    const runner: IRunner = {
      spawn: vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
        spawns.push(opts);
        const session = new FakeRunnerSession(`s${runners.length + 1}`, opts.taskId, `native-${opts.taskId}`);
        // As a real runner ends: its exit arrives after the stop was asked.
        session.stop = async () => { setImmediate(() => session.emitExit(1)); };
        runners.push(session);
        return session;
      }),
      stop: vi.fn(),
      stopAll: vi.fn(() => { for (const session of runners) void session.stop(); }),
      activeCount: 0,
    };
    let session: Session | undefined;
    const chat = liveChat();
    const registered = vi.mocked(commands.registerCommand as unknown as (id: string, run: () => Promise<void>) => unknown);
    const registeredFrom = registered.mock.calls.length;
    const h = harness({
      workspace: folder,
      chatProvider: chat.provider,
      sessionFactory: (deps) => (session = createSession({
        ...deps,
        runner,
        ...(isolation ? { isolation } : {}),
        // A script would otherwise run for real.
        scriptRunner: runner,
        config: Object.assign(Object.create(deps.config) as SessionDeps['config'], { workspaceRepos: [], worktreeIsolation: isolation !== undefined, approvalDefaults: true, approvalPreApproved: [], effectAllowlist: [] }),
        settings: () => sessionRuntimeSettings({}),
        aiService: { hasActiveConversation: () => false, plannerToolsAttached: () => false, reset: vi.fn(), restart: vi.fn() } as never,
      })),
    });
    h.services.runner = runner;
    windows.push(h);
    h.vscodeApi.showInformationMessage.mockImplementation(async (_message: string, ...buttons: string[]) => (buttons.length > 0 ? await clicks : undefined));
    await h.host.start();
    const tasks = () => session!.planTasks;
    return {
      h, chat, spawns, runners, tasks,
      /** Run a command as this window registered it. */
      command: (name: string, ...args: unknown[]) => (registered.mock.calls.slice(registeredFrom).find(([id]) => id === name)![1] as (...a: unknown[]) => Promise<unknown>)(...args),
      /** Whether the palette offers Resume run. */
      inPalette: () => h.vscodeApi.context('ordewell.runToResume'),
      session: () => session!,
      /** What the window offered with a `button`, if it did. */
      offered: (button: string) => h.vscodeApi.showInformationMessage.mock.calls.filter((call) => call.includes(button)).map((call) => call[0] as string),
      /** The user's Execute, run until these tasks have their runners. */
      execute: async (count: number) => {
        chat.send({ type: 'sendSystemCommand', command: 'executePlan' });
        await vi.waitFor(() => expect(spawns).toHaveLength(count));
        // The runner says something, and with it the session it can be continued in.
        for (const running of runners) running.emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Reading' });
        await vi.waitFor(() => expect(flattenTasks(tasks()).filter((t) => t.status === 'in_progress').every((t) => t.runnerSessionId)).toBe(true));
      },
      /** The user reloads the window. */
      reload: () => { windows.splice(windows.indexOf(h), 1); h.host.dispose(); },
    };
  }

  it('offers Resume run when the reload cut a running task, and starts nothing by itself', async () => {
    const folder = folderWith([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]);
    const before = await window_(folder);
    await before.execute(1);
    before.reload();

    const after = await window_(folder);

    expect(after.offered('Resume run')).toEqual(['Work was left when the run stopped. Resume run lands or continues it, and lists what is left for you.']);
    expect(after.tasks()[0]).toMatchObject({ status: 'failed', runnerSessionId: 'native-t1' });
    expect(after.spawns).toHaveLength(0);
    // Left unanswered, it is offered again after the next reload.
    after.reload();
    expect((await window_(folder)).offered('Resume run')).toHaveLength(1);
  });

  it('continues the cut task in its saved session when the user takes the offer, and what waited on it after it', async () => {
    const folder = folderWith([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]);
    const before = await window_(folder);
    await before.execute(1);
    before.reload();

    const after = await window_(folder, 'Resume run');

    await vi.waitFor(() => expect(after.spawns).toHaveLength(1));
    expect(after.spawns[0]).toMatchObject({ taskId: 't1', resumeSessionId: 'native-t1' });
    after.runners[0].reportComplete({ status: 'done', summary: 'done' });
    await vi.waitFor(() => expect(after.spawns.map((s) => s.taskId)).toEqual(['t1', 't2']));
    expect(after.h.vscodeApi.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('Continuing task #1 "Task t1" in its saved session.'));
  });

  it('never runs a script the reload cut again: it is listed for the user with why', async () => {
    const folder = folderWith([task('s1', 1, { type: 'script', prompt: undefined, taskMode: undefined, commands: [['make', 'release']] })]);
    const before = await window_(folder);
    before.chat.send({ type: 'sendSystemCommand', command: 'executePlan' });
    await vi.waitFor(() => expect(before.spawns).toHaveLength(1));
    before.reload();

    const after = await window_(folder, 'Resume run');

    await vi.waitFor(() => expect(after.h.vscodeApi.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('a script is never run again by itself')));
    expect(after.spawns).toHaveLength(0);
  });

  it('offers nothing for a run the user stopped before reloading', async () => {
    const folder = folderWith([task('t1', 1)]);
    const before = await window_(folder);
    await before.execute(1);
    before.chat.send({ type: 'sendSystemCommand', command: 'stopExecution' });
    await vi.waitFor(() => expect(before.tasks()[0].status).toBe('pending'));
    before.reload();

    const after = await window_(folder);

    expect(after.offered('Resume run')).toEqual([]);
    expect(after.tasks()[0].status).toBe('pending');
  });

  it('keeps Resume run in the palette only while there is a run to resume, and runs it from there', async () => {
    const folder = folderWith([task('t1', 1)]);
    const before = await window_(folder);
    expect(before.inPalette()).toBe(false);
    await before.execute(1);
    before.reload();
    const after = await window_(folder);
    expect(after.inPalette()).toBe(true);

    await after.command('ordewell.resumeRun');

    expect(after.spawns).toMatchObject([{ taskId: 't1', resumeSessionId: 'native-t1' }]);
    await vi.waitFor(() => expect(after.inPalette()).toBe(false));
  });

  it('starts nothing from a plan that was never run', async () => {
    const after = await window_(folderWith([task('t1', 1)]));

    await after.command('ordewell.resumeRun');

    // A palette command speaks through the `vscode` module, as the registry's others do.
    expect(window.showInformationMessage).toHaveBeenCalledWith('Nothing was left to resume.');
    expect(after.spawns).toHaveLength(0);
  });

  it('hides the palette command behind that key', () => {
    const { contributes } = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf-8')) as {
      contributes: { commands: { command: string; title: string }[]; menus: { commandPalette: { command: string; when: string }[] } };
    };

    expect(contributes.commands).toContainEqual({ command: 'ordewell.resumeRun', title: 'Ordewell: Resume Run' });
    expect(contributes.menus.commandPalette).toContainEqual({ command: 'ordewell.resumeRun', when: 'ordewell.runToResume' });
  });

  it('resumes nothing when the offer is answered after another session was loaded', async () => {
    const folder = folderWith([task('t1', 1)]);
    const before = await window_(folder);
    await before.execute(1);
    before.reload();
    const at = new Date().toISOString();
    const cut = { ...task('o1', 1), status: 'in_progress' as const, runnerSessionId: 'native-o1' };
    saveSession({ tasks: [cut], generatedAt: at, status: 'approved', runners: ['claude-code'], lastUpdated: at }, 'another goal', folder, 'other');
    let click!: (button: string) => void;
    const after = await window_(folder, new Promise<string>((resolve) => { click = resolve; }));
    await after.command('ordewell.loadSessionById', 'other');

    click('Resume run');
    await new Promise((resolve) => setImmediate(resolve));

    expect(after.session().sessionId).toBe('other');
    expect(after.inPalette()).toBe(true);
    expect(after.spawns).toHaveLength(0);
  });

  it('lands passed work whose landing the reload cut, without running the task again', async () => {
    const folder = folderWith([task('t1', 1)]);
    const never = new FakeWorktreeIsolation();
    const landing = vi.fn(() => new Promise<never>(() => {}));
    never.integrate = landing;
    const before = await window_(folder, undefined, never);
    await before.execute(1);
    before.runners[0].reportComplete({ status: 'done', summary: 'done' });
    await vi.waitFor(() => expect(landing).toHaveBeenCalled());
    before.reload();

    const git = new FakeWorktreeIsolation();
    const after = await window_(folder, 'Resume run', git);

    await vi.waitFor(() => expect(after.tasks()[0].status).toBe('completed'));
    expect(after.spawns).toHaveLength(0);
  });

  it('tells the user when Resume run fails', async () => {
    const folder = folderWith([task('t1', 1)]);
    const before = await window_(folder);
    await before.execute(1);
    before.reload();
    let click!: (button: string) => void;
    const after = await window_(folder, new Promise<string>((resolve) => { click = resolve; }));
    vi.spyOn(after.session(), 'execute').mockRejectedValueOnce(new Error('the disk is full'));

    click('Resume run');

    await vi.waitFor(() => expect(after.h.vscodeApi.api.window.showErrorMessage).toHaveBeenCalledWith('Resume run failed: the disk is full'));
  });
});
