import * as vscode from 'vscode';
import {
  AccountLimitMonitor, SettingsService, claimSubplannerNote, delegationOffered, listRunnerAccounts, runnerAccountsFile, assignedRunnerOf, createSession, createSkillsService, detectInstalledPlanner, installedPlannerAnswered, installedPlannerDetected, isPlannerBackend, createEmptyPlan, flattenTasks, parseMaxParallel, sessionRuntimeSettings, sessionTrimmedAt, taskRefOf,
  type IIsolationPreview, type PlannerBackendId, type GlobalRunSettings, type LastGoal, type LegacyPlanState, type RunnerId, type Session, type SessionDeps,
  walkPlan,
} from '@ordewell/core';
import { registerCommands, type CommandDeps } from './commands/CommandRegistry';
import { followsUnsavedDefault, keepUnsavedDefault, seedSavedRunners, setRunnerEnabled, windowRunners } from './commands/enabledRunners';
import { recordSessionOpen } from './commands/sessionPicker';
import { handleSlashCommand, type SlashDeps } from './commands/SlashParser';
import { handleNewSession, handleSessionMessage, handleStartPlanning, type PlanManagerDeps } from './plan/PlanManager';
import { AttachedFiles, ATTACHMENT_SCHEME } from './providers/AttachedFiles';
import { ChildViewHost } from './providers/ChildViewHost';
import { ChildTaskLogs } from './providers/ChildTaskLogs';
import { routeWebviewMessage, sendNextHeldPrompt, type WebviewRouterDeps } from './plan/webviewRouter';
import { loginPlanner } from './plan/PlannerLogin';
import { refuseBlockedRunner } from './runnerPick';
import { saveCurrentSession, restoreState, persistState, type PersistenceDeps } from './state/StatePersistence';
import { ModelDiscovery, sendModelConfig } from './ModelDiscovery';
import { PlannerSelection } from './PlannerSelection';
import { recallPlannerModel } from './plan/PlannerModelSwitch';
import type { ChatViewProvider } from './providers/ChatViewProvider';
import { questionForBox, type RunBlock } from '@ordewell/ui/host';
import type { SettingsChange } from '@ordewell/ui/protocol';
import { TaskLogRegistry } from './providers/TaskLogRegistry';
import { SecretStore } from './adapters/SecretStore';
import { vendorsChangedBy, type VsCodeConfig } from './adapters/VsCodeConfig';
import type { VsCodeFileSystem } from './adapters/VsCodeFileSystem';
import type { VsCodeNotification } from './adapters/VsCodeNotification';
import type { CodexSandboxAvailability, IRunner, RunnerInstallation, RunnerRegistry, ModelResolver, PlannerModelMemory } from '@ordewell/core';
import { plannerSettingProblem } from './plannerSetting';
import { workspaceFileTarget } from './workspaceFile';
import { offerResumeRun, resumeRunContext } from './commands/resumeRun';

// A VS Code layout preference, not a run setting: it lives in globalState rather
// than SettingsService, whose file the CLI and web surfaces also read.
const PLAN_DOCK_HEIGHT_KEY = 'ordewell.planDockHeight';

/**
 * What one extension window holds between webview messages. The host owns this
 * alone; the command, router and slash layers read it through the one
 * {@link PlanManagerDeps} the host builds, rather than each other's copies.
 */
export interface HostState {
  plan: LegacyPlanState;
  goal: string;
  /** The runner set the webview last planned with, for the next plan started from chat. */
  pendingRunners: RunnerId[] | undefined;
}

/**
 * Everything `activate` constructs for real: the adapters, the services and the
 * webview. The host wires them and owns the lifecycle; the optional session
 * factory is the seam the host tests build a fake Session through.
 */
export interface ExtensionServices {
  context: vscode.ExtensionContext;
  outputChannel: vscode.OutputChannel;
  secretStore: SecretStore;
  config: VsCodeConfig;
  runnerRegistry: RunnerRegistry;
  runnerInstallation: RunnerInstallation;
  /** Probes whether Codex's sandbox starts on this host; absent in tests that must not start `codex`. */
  codexSandbox?: Pick<CodexSandboxAvailability, 'refresh'>;
  fsAdapter: VsCodeFileSystem;
  notifications: VsCodeNotification;
  runner: IRunner;
  settingsService: SettingsService;
  plannerModelMemory: PlannerModelMemory;
  modelResolver: ModelResolver;
  chatProvider: ChatViewProvider;
  sessionFactory?: (deps: SessionDeps) => Session;
  /**
   * The one owner of every runner account's limits in this window, read by the
   * planner footer and each task log alike; absent, the host watches none.
   * The host starts, focuses and disposes it.
   */
  accountLimits?: AccountLimitMonitor;
  /** Reads the workspace's repositories and branches for the startup view (ADR-0013); absent, the view shows none. */
  isolationPreview?: IIsolationPreview;
  /** Reads the folder's last session for the empty screen; absent, the screen shows none. */
  lastGoal?: () => Promise<LastGoal | null>;
  /** The first-run feedback notice at a run's passed end (ADR-0075); absent, as in a test, it never shows. */
  firstRunFeedback?: () => void;
}

export interface ExtensionHost {
  start(): Promise<void>;
  dispose(): void;
}

/**
 * Build the testable extension host from real adapters. `vscodeApi` is the
 * module itself in production and a fake in tests, so the host never reaches
 * for a global it did not receive.
 */
export function createExtension(services: ExtensionServices, vscodeApi: typeof vscode): ExtensionHost {
  const log = (msg: string): void => {
    services.outputChannel.appendLine(`[${new Date().toISOString()}] ${msg}`);
    console.log(`[Ordewell] ${msg}`);
  };

  /**
   * A workspace-relative file Ordewell kept, such as a handoff's saved patch
   * (ADR-0050), opened in an editor tab. The path comes from a webview, so it
   * is refused unless it stays inside the workspace, followed through any
   * link; a saved patch is under `.ordewell/`, never outside it.
   */
  const openWorkspaceFile = async (file: string): Promise<void> => {
    const absolute = workspaceFileTarget(services.fsAdapter.getWorkspaceRoot(), file);
    if (!absolute) {
      void vscodeApi.window.showErrorMessage(`Ordewell: cannot open ${JSON.stringify(file)}: it is not a workspace path.`);
      return;
    }
    try {
      const doc = await vscodeApi.workspace.openTextDocument(vscodeApi.Uri.file(absolute));
      await vscodeApi.window.showTextDocument(doc, { preview: false });
    } catch (err) {
      void vscodeApi.window.showErrorMessage(`Ordewell: ${file} could not be opened: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const state: HostState = {
    plan: createEmptyPlan(),
    goal: '',
    pendingRunners: undefined,
  };

  // The session's contract is circular — the broadcast handler needs the deps,
  // and the deps need the session being built — so the deps read it through
  // this cell, filled before anything can broadcast.
  const sessionCell: { current?: Session } = {};
  const requireSession = (): Session => {
    if (!sessionCell.current) throw new Error('The extension session is not built yet');
    return sessionCell.current;
  };

  const attachedFiles = new AttachedFiles({ workspaceRoot: () => services.fsAdapter.getWorkspaceRoot(), session: requireSession }, vscodeApi);
  const rootId = (): string => requireSession().rootSessionId;
  const enabledHere = (): RunnerId[] => windowRunners({ session: requireSession(), config: services.config });

  // With nothing saved, who plans and which runners are on is read from the
  // agents detection finds, and is a guess until it has first answered: the
  // window is drawn before that, and a guess must be neither shown nor kept.
  let detecting = false;
  let detectedOnce = false;
  const choicesKnown = (): { runners: boolean; planner: boolean } => {
    detectedOnce ||= detecting && installedPlannerAnswered();
    return {
      runners: detectedOnce || requireSession().enabledRunnerList() !== undefined
        || (services.settingsService.getEnabledRunners() !== undefined && !followsUnsavedDefault({ session: requireSession(), settingsService: services.settingsService })),
      planner: detectedOnce || isPlannerBackend(services.config.rawAiProvider || process.env.AI_PROVIDER || ''),
    };
  };
  const childDirectory = (): Session['children'] => requireSession().children;
  const childTaskLogs = new ChildTaskLogs({
    extensionUri: services.context.extensionUri,
    directory: childDirectory,
    rootId,
    openFile: (path) => { void openWorkspaceFile(path); },
    log,
  });
  const childViews = new ChildViewHost(childDirectory, (message) => services.chatProvider.postMessage(message), rootId);

  // Set as the window closes: the run stopped by the close must not be written
  // over the restore snapshot of the run as it stood (ADR-0081).
  let closing = false;

  const showRunToResume = resumeRunContext(vscodeApi, requireSession);

  // Every way to another session ends by setting its plan, with the id already
  // moved, so what the old tree held is let go here rather than at each of them.
  const setCurrentPlan = (plan: LegacyPlanState): void => {
    state.plan = plan;
    if (!sessionCell.current) return;
    childViews.rootChanged();
    childTaskLogs.rootChanged();
    showRunToResume();
  };

  const persistenceDeps = (): PersistenceDeps => ({
    session: requireSession(),
    chatProvider: services.chatProvider,
    getCurrentPlan: () => state.plan,
    setCurrentPlan,
    getCurrentGoal: () => state.goal,
    setCurrentGoal: (goal) => { state.goal = goal; },
    seedRunners: (plan, sessionId) => seedSavedRunners(
      { session: requireSession(), config: services.config, settingsService: services.settingsService }, plan, sessionId,
    ),
    workspaceRoot: () => services.fsAdapter.getWorkspaceRoot(),
    log,
    warn: (msg) => { void vscodeApi.window.showWarningMessage(msg); },
  });
  const persist = (): void => { if (!closing) persistState(persistenceDeps()); };
  const saveSession = (): string | null => saveCurrentSession(persistenceDeps());

  /** A new pick of `runner` refused while its readiness blocks one, judged as the daemon judges it (ADR-0052). */
  const refuseRunner = (runner: string): Promise<void> => refuseBlockedRunner(
    runner,
    services.runnerRegistry.get(runner)?.manifest.displayName ?? runner,
    { runnerInstallation: services.runnerInstallation, modelResolver: services.modelResolver, workspaceRoot: () => services.fsAdapter.getWorkspaceRoot() },
  );

  const managerDeps: PlanManagerDeps = {
    get session(): Session { return requireSession(); },
    chatProvider: services.chatProvider,
    modelResolver: services.modelResolver,
    runnerRegistry: services.runnerRegistry,
    config: services.config,
    settingsService: services.settingsService,
    fsAdapter: services.fsAdapter,
    runner: services.runner,
    refuseBlockedRunner: refuseRunner,
    notifications: services.notifications,
    getCurrentPlan: () => state.plan,
    setCurrentPlan,
    getCurrentGoal: () => state.goal,
    setCurrentGoal: (goal) => { state.goal = goal; },
    isGeneratingPlan: () => requireSession().isPlannerBusy,
    persistState: persist,
    saveCurrentSession: saveSession,
    sendRunSettings,
    sendRunners,
    ...(services.firstRunFeedback ? { firstRunFeedback: services.firstRunFeedback } : {}),
    log,
  };

  const accountLimits = services.accountLimits ?? new AccountLimitMonitor({ collectors: [] });
  const findTask = (taskId: string) => flattenTasks(requireSession().planTasks).find((t) => t.id === taskId);

  // The open task-log tabs (ADR-0018, V1), keyed by task. Built before the
  // session so the broadcast handler below can hand it every event; the
  // session getter is filled before anything can broadcast. A task is read
  // from the Session — the plan's owner — not the host's cached copy.
  const taskLogs = new TaskLogRegistry({
    extensionUri: services.context.extensionUri,
    session: () => requireSession(),
    getTask: findTask,
    accountLimits: () => accountLimits.snapshots(),
    orderLabel: (taskId) => taskRefOf(requireSession().planTasks, taskId)?.replace(/^#/, ''),
    openFile: (path) => { void openWorkspaceFile(path); },
    idleSince: (taskId) => requireSession().runSnapshot().tasks.find((t) => t.id === taskId)?.idleSince ?? null,
    asks: (taskId) => questionForBox([...walkPlan(requireSession().runSnapshot().tasks)].find((placed) => placed.task.id === taskId)?.task),
    log,
  });

  sessionCell.current = (services.sessionFactory ?? createSession)({
    config: services.config,
    notifications: services.notifications,
    runner: services.runner,
    registry: services.runnerRegistry,
    workspaceRoot: () => services.fsAdapter.getWorkspaceRoot(),
    fsAdapter: services.fsAdapter,
    // A panel is a second surface on the same session: it sees the event first
    // and filters to its own task, the chat handler then draws it as before.
    broadcast: (msg) => {
      taskLogs.receive(msg);
      handleSessionMessage(msg, managerDeps);
      if (sessionCell.current && !closing) showRunToResume();
      // A model call spent from some account — the planner's, or the task's
      // runner's — so the monitor's next poll reads it, however many calls.
      // A task can fail because its agent signed out, which the run records;
      // the flags and their Log in redraw from it now (ADR-0052).
      if (msg.type === 'task_updated' && msg.changes.status === 'failed') {
        void planner.sendState().catch((err) => log(`Planner state refresh failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      if (msg.type === 'planner_usage') accountLimits.invalidate();
      else if (msg.type === 'task_log' && msg.events.some((event) => event.type === 'turn_end')) {
        const task = findTask(msg.taskId);
        const runner = task && assignedRunnerOf(task);
        if (runner) accountLimits.invalidate(runner);
      }
    },
    // The planner gate asks a signed-out planner again before a turn, and a
    // sign-in it finds redraws the pill and empty state, which would otherwise
    // offer a login already done (ADR-0052).
    signIn: {
      installation: services.runnerInstallation,
      signedIn: () => planner.sendState(),
    },
    // The user's own planner and runners need no detection: once that planner's
    // agent has answered, a goal does not wait for the others.
    choicesMade: () => {
      const known = choicesKnown();
      return known.planner && known.runners && planner.answered(services.config.aiProvider);
    },
    modelResolver: services.modelResolver,
    settings: () => sessionRuntimeSettings(services.settingsService.getAll()),
    onDelegationTold: () => sendRunSettings(),
    // The restore snapshot goes with it, or the next window would save the session back (ADR-0049 L9).
    onDeletedElsewhere: () => handleNewSession(managerDeps),
  });

  childViews.start();

  const planner = new PlannerSelection({
    config: services.config,
    modelResolver: services.modelResolver,
    plannerModelMemory: services.plannerModelMemory,
    runnerInstallation: services.runnerInstallation,
    chatProvider: services.chatProvider,
    sendModelConfig: () => sendModelConfig(services.config, services.chatProvider, services.modelResolver),
    refuseBlockedRunner: refuseRunner,
    plannerKnown: () => choicesKnown().planner,
    log,
  });
  const discovery = new ModelDiscovery({
    vscodeApi,
    config: services.config,
    runnerRegistry: services.runnerRegistry,
    runnerInstallation: services.runnerInstallation,
    codexSandbox: services.codexSandbox,
    modelResolver: services.modelResolver,
    chatProvider: services.chatProvider,
    enabledRunners: enabledHere,
    choicesKnown,
    modelAllowlist: () => services.settingsService.getAll().modelAllowlist ?? {},
    secretStore: services.secretStore,
    log,
    refreshPlannerState: () => planner.sendState(),
    onApiKeySaved: async (vendors) => {
      managerDeps.session.plannerSettingsChanged();
      services.modelResolver.invalidate(vendors ? { vendors } : undefined);
    },
  });
  // A vendor list that failed is asked again on its own by the resolver, and
  // read again when the window comes to the front; either way it is drawn
  // without a click (ADR-0040).
  const offVendorRetry = services.modelResolver.onVendorRetry(() => { void discovery.show(); });
  services.context.subscriptions.push(
    { dispose: offVendorRetry },
    vscodeApi.window.onDidChangeWindowState((state) => {
      if (state.focused && Object.keys(services.modelResolver.getDiscoveryErrors()).length > 0) void discovery.show();
    }),
  );

  /**
   * Detect the agents behind the planner list, telling the webview that it is
   * under way or why it failed. Without the first, a probe that never answers
   * leaves the chat on "Detecting coding agents…" for good; without the
   * second, it leaves it there after a rejection too (ADR-0052). A list that
   * arrives clears the state on the webview's own fold.
   */
  async function detectAgents(): Promise<void> {
    services.chatProvider.postMessage({ type: 'agentDetection', state: 'detecting' });
    try {
      // Asked afresh, PATH included: this is the first screen's Detect again,
      // and its first answer must not be a cached "not installed".
      services.runnerInstallation.refresh();
      const detected = detectInstalledPlanner(services.runnerInstallation);
      detecting = true;
      // Beside detection, not after it: an agent that hangs must not hold back the ones that have answered.
      const drawn = planner.sendState();
      drawn.catch(() => undefined);
      await detected;
      // A detection begun since speaks in place of this one.
      await installedPlannerDetected();
      sendModelConfig(services.config, services.chatProvider, services.modelResolver);
      await drawn;
    } catch (err) {
      services.chatProvider.postMessage({
        type: 'agentDetection',
        state: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /** The Retry, Refresh and Detect again the webview offers: ask the host, and every agent, again. */
  function refreshAgentsAndModels(): void {
    void detectAgents()
      .then(() => discovery.refresh())
      .catch((err) => log(`Agent detection refresh failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  let looking = false;
  /** The first screen waits for an agent: every one is asked quietly, and only a change is drawn. */
  async function lookForAgents(): Promise<void> {
    if (looking) return;
    looking = true;
    try {
      services.runnerInstallation.refresh();
      if (await planner.changed()) refreshAgentsAndModels();
    } catch (err) {
      log(`Looking for coding agents failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      looking = false;
    }
  }

  // What the runner and planner lists last named the accounts by, so a save of
  // the accounts file this window made itself is not drawn a second time.
  let shownAccounts = JSON.stringify(listRunnerAccounts());

  // Command, router and slash layers derive from the one managerDeps rather
  // than rebuilding their own bags over the same state.
  const commandDeps: CommandDeps = {
    ...managerDeps,
    runnerInstallation: services.runnerInstallation,
    settingsService: services.settingsService,
    secretStore: services.secretStore,
    handleStartPlanning: async (text) => { await handleStartPlanning(text, managerDeps, state.pendingRunners); },
    // A runner switched on or off changes which lists are drawn, not what any holds: no agent is asked again.
    sendRunnerAndModels: () => discovery.show(),
    // The palette's key entry goes on to the planner model as /key-set does.
    runApiKeyWizard: (provider) => handleSlashCommand(provider ? `/key-set ${provider}` : '/key-set', slashDeps()),
    sendNextHeldPrompt: () => sendNextHeldPrompt(routerDeps),
    loginRunner: (runner) => runPlannerLogin(runner),
    accountsChanged: () => {
      shownAccounts = JSON.stringify(listRunnerAccounts());
      // The planner list needs no catalog, so it goes ahead of the one a refresh reads.
      void planner.sendState().catch((err) => log(`Planner state refresh failed: ${err instanceof Error ? err.message : String(err)}`));
      void discovery.refreshAnew().catch((err) => log(`Model discovery refresh failed: ${err instanceof Error ? err.message : String(err)}`));
    },
  };

  /**
   * One login path for the webview's Log in buttons and the chat's `/login`:
   * the runner's own status command alone decides it worked, and an omitted
   * runner is the planner the config currently names.
   */
  function runPlannerLogin(runner?: string): Promise<void> {
    return loginPlanner({
      runnerInstallation: services.runnerInstallation,
      modelResolver: services.modelResolver,
      runnerRegistry: services.runnerRegistry,
      config: services.config,
      workspaceRoot: () => services.fsAdapter.getWorkspaceRoot(),
      // The fresh probe is what redraws the pill and the empty state; signing
      // in some other agent leaves who plans exactly where it was.
      sendState: () => planner.sendState(),
      post: (msg) => services.chatProvider.postMessage(msg),
      notifications: services.notifications,
      window: vscodeApi.window,
      log,
    }, runner);
  }

  const routerDeps: WebviewRouterDeps = {
    ...managerDeps,
    extension: {
      ready: onWebviewReady,
      // A dropdown opening draws what is held and asks only for what is not; only a Retry, Refresh or Detect again asks every agent.
      refreshModels: (rediscover) => {
        if (rediscover) refreshAgentsAndModels();
        else discovery.show().catch((err) => log(`Model discovery refresh failed: ${err instanceof Error ? err.message : String(err)}`));
      },
      lookForAgents,
      readLastGoal,
      openSession: async (sessionId) => {
        if (await vscodeApi.commands.executeCommand<boolean>('ordewell.loadSessionById', sessionId) === true) recordSessionOpen(services.fsAdapter.getWorkspaceRoot(), sessionId, log);
        else refreshLastGoal();
      },
      slashCommand: (text) => handleSlashCommand(text, slashDeps()),
      setPlanner: (provider) => planner.apply(provider),
      setPlannerModel: ({ model, effort, provider }) => planner.setModel(model ?? '', effort, provider),
      openTaskLog: (taskId) => taskLogs.open(taskId),
      children: {
        refresh: () => childViews.refresh(),
        open: (childId) => childViews.open(childId),
        close: () => childViews.close(),
        message: (childId, text) => childViews.message(childId, text),
        answer: (answer) => childViews.answer(answer),
        plans: () => childViews.plans(),
        tree: (query) => childViews.tree(query),
        stop: (childId, taskId) => childViews.stop(childId, taskId),
        show: (childId) => childViews.show(childId),
        openTaskLog: (childId, taskId) => childTaskLogs.open(childId, taskId).catch((error: unknown) => {
          services.chatProvider.postMessage({ type: 'childNotice', childId, message: error instanceof Error ? error.message : String(error) });
        }),
      },
      openFile: (path) => { void openWorkspaceFile(path); },
      lookAtAttachment: (sha256) => attachedFiles.look(sha256),
      openAttachment: (file) => { attachedFiles.open(file).catch((err: unknown) => { void vscodeApi.window.showErrorMessage(`Ordewell: ${file.name} could not be opened: ${err instanceof Error ? err.message : String(err)}`); }); },
      // Only a web page: the webview is not trusted to name a local file or a command URI.
      openLink: (url) => { if (url.startsWith('https://')) void vscodeApi.env.openExternal(vscodeApi.Uri.parse(url)); },
      setPlanDockHeight: (height) => { void services.context.globalState.update(PLAN_DOCK_HEIGHT_KEY, height); },
      runBlock: async () => shownRunBlock(),
      saveRunBlock,
      showRunBlock: () => sendRunSettings(),
      // Awaited by the router: the flow waits on the user's own terminal, and a poll that throws must still reach the user.
      loginPlanner: runPlannerLogin,
      setRunnerEnabled: async (runnerId, enabled) => {
        // Switching on is a new pick (ADR-0052); one already on stays on, and off is never refused.
        if (enabled && !enabledHere().includes(runnerId)) await refuseRunner(runnerId);
        const saved = await setRunnerEnabled(
          {
            runnerRegistry: services.runnerRegistry,
            session: requireSession(),
            settingsService: services.settingsService,
            config: services.config,
            // Not awaited: the pill waits on the answer, and a cold runner
            // CLI can hold discovery up for tens of seconds.
            sendRunnerAndModels: async () => {
              discovery.show().catch((err) => log(`Model discovery refresh failed: ${err instanceof Error ? err.message : String(err)}`));
            },
          },
          runnerId,
          enabled,
        );
        // An id nothing names is a stale click or a hand-made message: no
        // manifest owns it, so there is nothing to save.
        if (!saved) log(`Ignored a request to switch the unknown runner "${runnerId}" ${enabled ? 'on' : 'off'}.`);
        return enabledHere().includes(runnerId);
      },
      claimSubplannerNote: async (runners) => claimSubplannerNote(runners),
      runnerOn: (runnerId) => enabledHere().includes(runnerId),
      runnersSettled: () => services.chatProvider.setEnabledRunnerIds(enabledHere()),
    },
    runnersListed: () => discovery.runnersListed,
    getPendingRunners: () => state.pendingRunners,
    setPendingRunners: (runners) => { state.pendingRunners = runners; },
  };

  function slashDeps(): SlashDeps {
    return {
      // Read when used: /key-set asks who plans after the key is saved.
      config: {
        get orchestratorModel() { return services.config.orchestratorModel; },
        get aiProvider() { return services.config.aiProvider; },
        get plannerThinkingEffort() { return services.config.plannerThinkingEffort; },
      },
      modelResolver: {
        pickerOptions: () => services.modelResolver.pickerOptions(),
        refresh: () => services.modelResolver.refresh(),
        invalidate: () => services.modelResolver.invalidate(),
        refreshRunnerModels: () => services.modelResolver.refreshRunnerModels(),
        modelsForRunners: (runners: string[]) => services.modelResolver.modelsForRunners(runners),
        getPlannerDiscoveryErrors: () => services.modelResolver.getPlannerDiscoveryErrors(),
        getDiscoveryErrors: () => services.modelResolver.getDiscoveryErrors(),
        getStaleListings: () => services.modelResolver.getStaleListings(),
      },
      runnerRegistry: {
        list: () => services.runnerRegistry.list(),
      },
      runnerInstallation: services.runnerInstallation,
      chatProvider: services.chatProvider,
      settingsService: services.settingsService,
      plannerBackends: () => planner.backends(),
      refreshPlannerState: () => planner.sendState(),
      loginPlanner: runPlannerLogin,
      sendRunnerAndModels: () => discovery.refresh(),
      runApiKeyWizard: (provider) => discovery.runApiKeyWizard(provider),
      recallPlannerModel: (provider, harnessModels, vendorOptions) => recallPlannerModel(services.plannerModelMemory, provider, harnessModels, vendorOptions),
      applyPlannerChoice: (provider, modelId, effort) => planner.applyChoice(provider, modelId, effort),
      log,
    };
  }

  // The list discovery was last asked for: it spawns the runners' CLIs, so only a change asks again.
  let shownRunners = '';
  function sendRunners(): void {
    const enabled = enabledHere();
    services.chatProvider.setEnabledRunnerIds(enabled);
    const runners = JSON.stringify(enabled);
    if (runners === shownRunners) return;
    shownRunners = runners;
    discovery.show().catch((err) => log(`Model discovery refresh failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** What the Run block shows: the window's own session holds the copy, and the bare welcome shows the file (ADR-0030). */
  function shownRunSettings(): GlobalRunSettings {
    return managerDeps.session.planState ? managerDeps.session.runSettings() : services.settingsService.getRunSettings();
  }

  function sendRunSettings(): void {
    const run = shownRunSettings();
    // A session started next opens with the file, and with no plan open there is no run this can move.
    if (!managerDeps.session.planState) managerDeps.session.applyRunSettings(run);
    services.chatProvider.setRunSettings(services.config.autonomousMode, run, services.config.maxParallelSessions, managerDeps.session.delegationPending, services.config.traces);
  }

  function shownRunBlock(): RunBlock {
    return { autonomous: services.config.autonomousMode, run: shownRunSettings(), maxParallel: services.config.maxParallelSessions, traces: services.config.traces, delegationOffered: delegationOffered(), delegationPending: managerDeps.session.delegationPending };
  }

  /** A click in the Settings panel's Run block, its risks accepted. A limit that is no whole number from 1 up is not saved. */
  async function saveRunBlock({ autonomous, run, maxParallel, traces }: SettingsChange): Promise<RunBlock> {
    if (autonomous !== undefined) services.settingsService.setAutonomousMode(autonomous);
    if (run) {
      services.settingsService.updateRunSettings(run);
      managerDeps.session.applyRunSettings(run);
      const plan = managerDeps.session.planState;
      if (plan) services.chatProvider.showPlan(plan);
    }
    const limit = maxParallel === undefined ? null : parseMaxParallel(maxParallel);
    if (limit !== null) await services.config.update('maxParallelSessions', limit);
    if (traces !== undefined) await services.config.updateTraces(traces);
    return shownRunBlock();
  }

  // The startup view's repositories, read in the background: a newer read
  // supersedes an older one, and an answer for a workspace that is no longer
  // the window's is dropped, so a slow read never shows an old branch.
  let previewRead = 0;
  function refreshIsolationPreview(opts: { clear?: boolean } = {}): void {
    const reader = services.isolationPreview;
    if (!reader) return;
    const root = services.fsAdapter.getWorkspaceRoot();
    const read = ++previewRead;
    if (opts.clear) services.chatProvider.setIsolationPreview(null);
    const current = (): boolean => read === previewRead && root === services.fsAdapter.getWorkspaceRoot();
    reader.preview(root).then(
      (preview) => { if (current()) services.chatProvider.setIsolationPreview(preview); },
      (err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`Repository preview failed: ${error}`);
        if (current()) services.chatProvider.setIsolationPreview({ status: 'failed', repos: [], shared: [], error });
      },
    );
  }

  // Asked by the empty screen, so a start that restores a session reads none.
  let lastGoalReads = 0;
  function readLastGoal(): void {
    const read = ++lastGoalReads;
    const none = (err: unknown): null => { log(`Last session read failed: ${err instanceof Error ? err.message : String(err)}`); return null; };
    void (services.lastGoal?.() ?? Promise.resolve(null)).catch(none).then((last) => {
      if (read === lastGoalReads) services.chatProvider.postMessage({ type: 'lastGoal', last });
    });
  }
  /** Read again where the empty screen may still show the answer: another folder's, or one git has since made old. */
  function refreshLastGoal(): void {
    if (lastGoalReads > 0 && state.goal === '' && state.plan.tasks.length === 0) readLastGoal();
  }

  function onWebviewReady(): void {
    void childViews.refresh().catch((error: unknown) => log(`Could not read child plans: ${error}`));
    refreshIsolationPreview({ clear: true });
    services.chatProvider.resendAllState();
    childViews.resend();
    services.chatProvider.setPlanDockHeight(services.context.globalState.get<number>(PLAN_DOCK_HEIGHT_KEY));
    sendRunSettings();
    sendSkills();
    accountLimits.surfaceConnected();
    // Activation-time discovery can catch a runner CLI cold (server spawn,
    // catalog fetch, auth store still loading) and cache a degraded model
    // list. Re-discover in the background whenever a webview (re)connects
    // so the list self-heals without a manual /refresh.
    void discovery.refresh().catch((err) => log(`Background model refresh failed: ${err}`));
    // Replay the persisted dialogue so a reloaded webview shows the full
    // chat, not just the plan. restoreChat goes first: it clears any stale
    // stopped/busy state before the plan message arrives. A turn still
    // streaming has not been saved yet, so its live view is sent instead.
    if (managerDeps.isGeneratingPlan()) services.chatProvider.conversation.resync();
    else {
      // A reconnect redraws the conversation whole: a trimmed session says again where its logs went.
      const trimmedAt = sessionTrimmedAt(managerDeps.session.sessionId, services.fsAdapter.getWorkspaceRoot());
      services.chatProvider.restoreChat(trimmedAt ? { ...state.plan, trimmedAt } : state.plan);
    }
    services.chatProvider.conversation.waiting(managerDeps.session.announcedApprovals());
    if (state.plan.tasks.length > 0) {
      services.chatProvider.showPlan(state.plan);
      // The run view is the one thing the plan does not carry: task approvals,
      // idle marks, isolation and an open checkpoint would otherwise be missing
      // until the next update — which a task blocked on a runner approval never
      // sends. Seed it from the session, not from a replay of the stream.
      if (managerDeps.session.planState) services.chatProvider.adoptRun(managerDeps.session.runSnapshot());
    } else {
      services.chatProvider.setState('empty');
    }
  }

  /**
   * Push the merged skill list (global ~/.ordewell/skills/ shadows the
   * workspace's .ordewell/skills/ folders) to the webview for the /skill-name
   * suggestion dropdown and the task skill chips.
   * Re-read on every call rather than cached: SkillsService reads straight off
   * disk and a fresh instance per call picks up whichever workspace folder is
   * current after a folder add/remove.
   */
  function sendSkills(): void {
    try {
      const skills = createSkillsService(services.fsAdapter.getWorkspaceRoot(), services.config.workspaceRepos).listSkills();
      services.chatProvider.setSkills(skills.filter((s) => s.userInvocable).map((s) => ({ name: s.name, description: s.description, appliesTo: s.appliesTo })));
      // Attaching by hand is a user invocation, so user-only skills are offered too.
      services.chatProvider.setTaskSkills(
        skills.filter((s) => s.appliesTo === 'task').map((s) => ({ name: s.name, description: s.description })),
      );
    } catch (err) {
      log(`Failed to list skills: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Warned once per value: a config change fires for every setting, and the
  // same typo would otherwise re-raise the toast on each one.
  let warnedPlannerSetting: string | undefined;
  function checkPlannerSetting(): void {
    const value = services.config.rawAiProvider;
    if (value === warnedPlannerSetting) return;
    const problem = plannerSettingProblem(value);
    warnedPlannerSetting = problem ? value : undefined;
    if (problem) vscodeApi.window.showWarningMessage(problem);
  }

  async function start(): Promise<void> {
    // Read before the planner's first call, whichever runner plans: every
    // installed account, enabled for tasks or not. Polling follows the
    // window's focus; a focused start reads at once through it.
    services.context.subscriptions.push(
      { dispose: accountLimits.subscribe((limits) => {
        services.chatProvider.setAccountLimits(limits);
        taskLogs.accountLimitsChanged();
      }) },
      vscodeApi.window.onDidChangeWindowState((windowState) => {
        accountLimits.setForeground(windowState.focused);
        // A branch is switched outside the window as often as in it.
        if (windowState.focused) { refreshIsolationPreview(); refreshLastGoal(); }
      }),
    );
    if (vscodeApi.window.state.focused) accountLimits.setForeground(true);
    else accountLimits.refresh();

    // Who plans when no planner is chosen and no key is held (ADR-0009). Not
    // awaited: the preflight and every planner turn wait on it instead, and
    // the pills are drawn again once it answers. The chat says it is
    // detecting until a list arrives, or why detection failed.
    void detectAgents()
      .catch((err) => log(`Planner state refresh failed: ${err instanceof Error ? err.message : String(err)}`));

    services.context.subscriptions.push(
      vscodeApi.window.registerWebviewViewProvider('ordewellChatView', services.chatProvider, { webviewOptions: { retainContextWhenHidden: true } }),
      vscodeApi.workspace.registerFileSystemProvider(ATTACHMENT_SCHEME, attachedFiles, { isReadonly: true, isCaseSensitive: true }),
    );

    registerCommands(services.context, commandDeps);
    services.context.subscriptions.push(
      vscodeApi.commands.registerCommand('ordewell.setPlanner', (provider: PlannerBackendId) => planner.apply(provider)),
    );

    services.context.subscriptions.push(
      services.chatProvider.onMessage((msg) => routeWebviewMessage(msg, routerDeps)),
      // Committed or switched in Source Control beside it, with the window in front all along.
      services.chatProvider.onShown(() => { refreshIsolationPreview(); refreshLastGoal(); }),
    );

    restoreState(persistenceDeps());
    showRunToResume();
    // A restored plan is this window's session: its Run block shows that copy.
    sendRunSettings();
    // Not awaited: a notification stays up until the user answers it.
    void offerResumeRun(vscodeApi, commandDeps).catch((err) => log(`Resume run offer failed: ${err instanceof Error ? err.message : String(err)}`));
    // Open task-log tabs survive a window reload or an extension update. VS Code
    // asks the serializer during activation, so the plan must be restored first
    // or a restored tab would find no task and close itself.
    services.context.subscriptions.push(taskLogs.register(), childTaskLogs.register());
    checkPlannerSetting();

    refreshIsolationPreview();

    services.context.subscriptions.push(services.config.onDidChange((change) => {
      checkPlannerSetting();
      // worktreeIsolation and workspaceRepos decide what the view says.
      refreshIsolationPreview();
      sendRunSettings();
      // A raised parallel limit would otherwise wait for the next verdict to
      // be seen; a no-op while nothing runs.
      managerDeps.session.reschedule().catch((err) => log(`Reschedule failed: ${err instanceof Error ? err.message : String(err)}`));
      // A planner, model or effort picked writes these keys too: the session
      // lets the backend go only once the planner turn in flight has ended.
      managerDeps.session.plannerSettingsChanged();
      // The monitor drops what it read when the auth scope moved.
      accountLimits.refresh();
      // Only a key or endpoint setting changes what a catalog holds, and only its vendor's: a pick
      // writes settings too, and re-probing every agent for it would wipe every list.
      // A planner, model or effort edited in Settings or settings.json is drawn from what is held: no agent is asked.
      if (['aiProvider', 'orchestratorModel', 'plannerThinkingEffort'].some((setting) => change.affects(setting))) {
        sendModelConfig(services.config, services.chatProvider, services.modelResolver);
        void planner.sendState().catch((err) => log(`Planner state refresh failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      const vendors = vendorsChangedBy(change);
      if (vendors.length > 0) {
        services.modelResolver.invalidate({ vendors });
        discovery.show().catch((err) => log(`Model discovery refresh failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      log('Configuration changed, reset services');
    }));

    // The settings file is shared with the TUI and the daemon: what another
    // surface saves (the run settings, and the default runners while this
    // window's session holds no list of its own) is drawn here too. A default
    // saved first elsewhere leaves a started session on the list it showed.
    shownRunners = JSON.stringify(enabledHere());
    const watchingSettings = services.settingsService.watch(() => {
      keepUnsavedDefault({ session: requireSession(), config: services.config, settingsService: services.settingsService });
      sendRunSettings();
      // Discovery re-pushes it too, but only when the runners changed; an
      // allowlist saved alone would otherwise never reach the webview.
      services.chatProvider.setModelAllowlist(services.settingsService.getAll().modelAllowlist ?? {});
      sendRunners();
    });
    services.context.subscriptions.push({ dispose: () => watchingSettings.dispose() });

    // The accounts file is shared too: an account Desktop or the TUI adds,
    // renames or removes has to reach this window's pickers (ADR-0082).
    const watchingAccounts = new SettingsService(runnerAccountsFile()).watch(() => {
      if (JSON.stringify(listRunnerAccounts()) === shownAccounts) return;
      commandDeps.accountsChanged();
    });
    services.context.subscriptions.push({ dispose: () => watchingAccounts.dispose() });

    services.context.subscriptions.push(vscodeApi.workspace.onDidChangeWorkspaceFolders(() => {
      sendSkills();
      refreshIsolationPreview({ clear: true });
      refreshLastGoal();
      // The new folder can select another account (ADR-0016): ask again and
      // redraw the flags rather than keep the previous folder's verdict.
      services.runnerInstallation.refresh();
      void planner.sendState().catch((err) => log(`Planner state refresh failed: ${err instanceof Error ? err.message : String(err)}`));
    }));

    sendSkills();
    // Not awaited: VS Code draws the view only once activation has ended, and
    // an agent's CLI can take a minute to list its models, or never answer.
    void discovery.refresh()
      .then(() => log('Models discovered'))
      .catch((err) => log(`Model discovery refresh failed: ${err instanceof Error ? err.message : String(err)}`));
    log('Ordewell extension activated successfully');
  }

  function dispose(): void {
    log('Ordewell deactivating...');
    closing = true;
    services.modelResolver.dispose();
    services.runnerInstallation.dispose();
    // A goal still waiting for the activation probe must not start planner
    // turns once the host has stopped its runners.
    sessionCell.current?.abortPlannerTurn();
    taskLogs.dispose();
    childViews.dispose();
    childTaskLogs.dispose();
    accountLimits.dispose();
    persistState(persistenceDeps());
    // Before anything of the run is stopped: the user did not stop it, so what this cuts is resumed (ADR-0081).
    sessionCell.current?.leaveAsItStands();
    services.runner.stopAll();
    // The session closes with the window, and with it its lease (ADR-0049).
    sessionCell.current?.destroy();
    log('Ordewell deactivated');
  }

  return { start, dispose };
}
