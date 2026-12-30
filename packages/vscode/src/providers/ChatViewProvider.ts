import * as vscode from 'vscode';
import { delegationOffered, type AccountLimitSnapshot, type GlobalRunSettings, type IsolationPreview, surfacePlan, type AiProvider, type LegacyPlanState, type DiscoveredModel, type PlanStatus, type RunnerId, type RunnerSignIn, type SurfacePlan, type RunActivity, type RunView } from '@ordewell/core';
import { SessionView, type SavedConversation } from '@ordewell/ui/host';
import { renderWebviewHtml } from './webviewHtml';
import type { ChatState, HostToWebview, ModelOption, PlannerBackend, RunnerMeta, RunnerModeMeta, WebviewToHost } from '@ordewell/ui/protocol';

export type { PlannerBackend, RunnerMeta } from '@ordewell/ui/protocol';

// The union core owns, not a copy of it: a hand-maintained duplicate silently
// diverged the moment ADR-0009 added the three harness planners.
type ApiProvider = AiProvider;

export class ChatViewProvider implements vscode.WebviewViewProvider {
  private _view?: vscode.WebviewView;
  private _viewDisposables: { dispose(): unknown }[] = [];
  private _onMessage = new vscode.EventEmitter<WebviewToHost>();
  readonly onMessage = this._onMessage.event;
  private _onShown = new vscode.EventEmitter<void>();
  /** The view is back in front of another one of the side bar, such as Source Control; the window's focus did not move. */
  readonly onShown = this._onShown.event;
  /**
   * The session as the webview draws it, assembled the way a daemon client
   * assembles it from frames: every session event goes through `view.receive`,
   * and what it cues back is the host's to do.
   */
  readonly view = new SessionView((msg) => this.postMessage(msg));
  /** The planner conversation; a local notice or a held prompt goes to it directly. */
  readonly conversation = this.view.conversation;
  /** The run (#S8c); an adopted snapshot goes to it directly. */
  readonly run = this.view.run;
  /**
   * What the dock shows as each plan's status, kept here rather than written
   * onto the plan: the plan object is the Session's own, and its status once
   * decided whether the user had approved it (ADR-0029).
   */
  private readonly dockStatus = new WeakMap<LegacyPlanState, PlanStatus>();
  /**
   * The plan this webview was last sent whole, and the status it was sent
   * with, so a status tick can be told without building and posting the whole
   * plan again. Dropped with the webview and with the chat it drew.
   */
  private shown?: { plan: LegacyPlanState; surface: SurfacePlan; status: PlanStatus };

  constructor(private readonly _extensionUri: vscode.Uri) {}

  resolveWebviewView(webviewView: vscode.WebviewView, _context: vscode.WebviewViewResolveContext, _token: vscode.CancellationToken): void {
    this.releaseView();
    this._view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'dist', 'webviews')],
    };
    this._viewDisposables.push(
      webviewView.webview.onDidReceiveMessage((msg: WebviewToHost) => this._onMessage.fire(msg)),
      webviewView.onDidChangeVisibility(() => { if (webviewView.visible) this._onShown.fire(); }),
      // Posting to a disposed webview throws; a later resolve replaces the view
      // before this fires, so only the current one may clear the slot.
      webviewView.onDidDispose(() => { if (this._view === webviewView) this.releaseView(); }),
    );
    this.renderHtml(webviewView);
  }

  private releaseView(): void {
    for (const d of this._viewDisposables) d.dispose();
    this._viewDisposables = [];
    this._view = undefined;
    this.shown = undefined;
  }

  postMessage(msg: HostToWebview): void { this._view?.webview.postMessage(msg); }
  /**
   * Bring the chat to the front. A question that arrives behind a hidden view
   * is one nobody answers, so an approval request calls this before it lands.
   */
  reveal(): void {
    if (this._view) this._view.show(true);
    else void vscode.commands.executeCommand('ordewellChatView.focus');
  }
  setState(state: ChatState): void { this.postMessage({ type: 'setState', state }); }
  /**
   * `code` marks an error whose Try Again detects coding agents again; `signIn`
   * the agent the failure names as signed out, whose Sign in the error offers.
   */
  showError(error: string, code?: 'planner_not_ready', signIn?: RunnerSignIn): void {
    this.postMessage({ type: 'showError', error, ...(code ? { code } : {}), ...(signIn ? { signIn } : {}) });
  }
  /**
   * The session's own plan stays with the extension host (it persists and
   * resumes from there); the webview is sent it without skill bodies. The plan
   * is plan-level state only — every task's status lives on the run view.
   * A status given is the dock's from now on for this plan, until another.
   */
  showPlan(plan: LegacyPlanState, status?: PlanStatus): void {
    if (status) this.dockStatus.set(plan, status);
    const surface = surfacePlan(plan);
    const shown = this.dockStatus.get(plan) ?? plan.status;
    this.shown = { plan, surface, status: shown };
    this.postMessage({ type: 'planUpdated', plan: { ...surface, status: shown } });
  }
  /**
   * A status tick: every task's status is on the run view, which the webview
   * already folds, so the plan goes again only when what the dock shows of the
   * plan itself moved (a run started or ended), or when the webview was never
   * sent this plan. The plan is megabytes in a long session.
   */
  showPlanStatus(plan: LegacyPlanState, status: PlanStatus): void {
    const sent = this.shown;
    if (!sent || sent.plan !== plan) { this.showPlan(plan, status); return; }
    this.dockStatus.set(plan, status);
    if (sent.status === status) return;
    sent.status = status;
    this.postMessage({ type: 'planUpdated', plan: { ...sent.surface, status } });
  }
  /** What a webview that joined mid-run is owed: the run as folding every message would show it. */
  adoptRun(view: RunView): void { this.run.adopt(view); }
  setModels(models: DiscoveredModel[]): void {
    this.postMessage({ type: 'setModels', models });
  }
  setRunners(runners: RunnerMeta[]): void { this.postMessage({ type: 'setRunners', runners, platform: process.platform }); }
  setPlanDockHeight(height: number | undefined): void {
    this.postMessage({ type: 'planDockHeight', height });
  }
  setRunSettings(autonomous: boolean, run: GlobalRunSettings, maxParallel: number, delegationPending: boolean, traces: import('@ordewell/core').TraceSettings): void {
    this.postMessage({ type: 'setRunSettings', autonomous, run, maxParallel, traces, delegationOffered: delegationOffered(), delegationPending });
  }
  openSettings(): void { this.postMessage({ type: 'openSettings' }); }
  setTaskSkills(skills: { name: string; description: string }[]): void {
    this.postMessage({ type: 'setTaskSkills', skills });
  }
  setSkills(skills: { name: string; description: string; appliesTo?: 'planner' | 'task' }[]): void {
    this.postMessage({ type: 'setSkills', skills });
  }
  /**
   * A session was loaded, or the webview reconnected: its plan, task output and
   * isolation state are dropped along with any stuck busy state, and the
   * conversation is rebuilt from what the session saved.
   */
  restoreChat(saved: SavedConversation): void {
    this.shown = undefined;
    this.postMessage({ type: 'restoreChat' });
    this.conversation.reload(saved);
  }


  planApproved(): void { this.setState('approved'); }

  /** The run's own state after an Execute settled; `requestId` drops a reply for a session the webview has left. */
  showRunActivity(activity: RunActivity, requestId?: number): void {
    this.postMessage({ type: 'runActivity', activity, ...(requestId !== undefined ? { requestId } : {}) });
  }

  /** Drop the handoff and merge cards while keeping per-task isolation marks. */
  clearIsolationHandoff(): void {
    this.run.clearIsolation();
  }

  // Config pass-throughs — store locally and emit on request
  setModelsByRunner(modelsByRunner: Partial<Record<RunnerId, DiscoveredModel[]>>): void {
    this._modelsByRunner = modelsByRunner;
    this.postMessage({ type: 'setModelsByRunner', modelsByRunner });
  }
  setModelAllowlist(allowlist: Record<string, string[]>): void {
    this._modelAllowlist = allowlist;
    this.postMessage({ type: 'setModelAllowlist', allowlist });
  }
  setModesByRunner(modesByRunner: Record<string, RunnerModeMeta[]>, notice: { line: string; docs: string } | null = null): void {
    this._modesByRunner = modesByRunner;
    this._runnerNotice = notice;
    this.postMessage({ type: 'setModesByRunner', modesByRunner, notice });
  }
  setRunnerList(runners: Omit<RunnerMeta, 'enabled'>[]): void {
    this._runnerList = runners;
    this._emitConsolidatedRunners();
  }
  setEnabledRunnerIds(ids: string[]): void {
    this._enabledRunnerIds = ids;
    this._emitConsolidatedRunners();
  }
  setModelConfig(cfg: { orchestrator: string; orchestratorProvider?: string }): void {
    this._modelConfig = cfg;
    this.postMessage({ type: 'setModelConfig', modelConfig: cfg });
  }
  setModelOptions(options: ModelOption[]): void {
    this._modelOptions = options;
    this.postMessage({ type: 'setModelOptions', modelOptions: options });
  }
  sendConfiguredProviders(providers: ApiProvider[]): void {
    this._configuredProviders = providers;
    this.postMessage({ type: 'setConfiguredProviders', providers });
  }
  /** Whether the catalog is still being listed, so the picker says it is loading rather than short. */
  setModelDiscovery(state: 'loading' | 'ready'): void {
    this._modelDiscovery = state;
    this.postMessage({ type: 'modelDiscovery', state });
  }
  setModelDiscoveryErrors(errors: Record<string, string>, runnerErrors: Record<string, string> = {}, plannerErrors: Record<string, string> = {}, stale: Record<string, number> = {}): void {
    this._modelDiscoveryErrors = errors;
    this._runnerDiscoveryErrors = runnerErrors;
    this._plannerDiscoveryErrors = plannerErrors;
    this._modelDiscoveryStale = stale;
    this.postMessage({ type: 'setModelDiscoveryErrors', errors, stale, runnerErrors, plannerErrors });
  }
  /** Every runner account's limits as the host's monitor last published them; kept to replay to a webview that loads later. */
  setAccountLimits(limits: readonly AccountLimitSnapshot[]): void {
    this._accountLimits = limits;
    this.postMessage({ type: 'accountLimits', limits });
  }
  /** The repositories and branches the startup view shows; `null` says the read is out. Not kept: a webview that connects asks the host for a current one. */
  setIsolationPreview(preview: IsolationPreview | null): void { this.postMessage({ type: 'isolationPreview', preview }); }
  /**
   * Who can plan, who does plan, and that planner's effort — one message, so
   * the webview never renders a half-switched planner. `unusedPlanningKey` is
   * a found key the detected agent plans past (ADR-0076), for the first screen.
   */
  setPlannerBackends(backends: PlannerBackend[], provider: string, runner?: string, effort?: string, unusedPlanningKey?: AiProvider): void {
    this._plannerState = { backends, provider, runner, effort, unusedPlanningKey };
    this.postMessage({ type: 'setPlannerBackends', backends, provider, runner, effort, unusedPlanningKey });
  }

  private _modelsByRunner: Partial<Record<RunnerId, DiscoveredModel[]>> = {};
  private _modelAllowlist: Record<string, string[]> | null = null;
  private _modesByRunner: Record<string, RunnerModeMeta[]> = {};
  private _runnerNotice: { line: string; docs: string } | null = null;
  /** The installed runners as discovery last listed them; null until it has, which the webview shows as detecting. */
  private _runnerList: Omit<RunnerMeta, 'enabled'>[] | null = null;
  private _enabledRunnerIds: string[] = [];
  private _modelConfig: { orchestrator: string; orchestratorProvider?: string } | null = null;
  private _modelOptions: ModelOption[] = [];
  private _configuredProviders: ApiProvider[] = [];
  private _modelDiscoveryErrors: Record<string, string> = {};
  private _modelDiscoveryStale: Record<string, number> = {};
  private _modelDiscovery: 'loading' | 'ready' | null = null;
  private _runnerDiscoveryErrors: Record<string, string> = {};
  private _plannerDiscoveryErrors: Record<string, string> = {};
  private _plannerState: { backends: PlannerBackend[]; provider: string; runner?: string; effort?: string; unusedPlanningKey?: AiProvider } | null = null;
  private _accountLimits: readonly AccountLimitSnapshot[] | null = null;

  /**
   * Re-send every cached piece of state to the webview. Safe to call once the
   * webview is resolved (_view is set); no-ops are silently dropped otherwise.
   * Used from the `ready` message handler so the webview gets the full discovery
   * state without re-running expensive commands.
   */
  resendAllState(): void {
    // Rebuild flat model list from per-runner discovery data, preserving
    // variants and the runner provider so the UI can group and select thinking
    // variants correctly after a webview reload.
    const flatModels: DiscoveredModel[] = [];
    for (const models of Object.values(this._modelsByRunner)) {
      for (const m of models ?? []) {
        if (!flatModels.find((x) => x.modelId === m.modelId)) {
          flatModels.push(m);
        }
      }
    }
    if (flatModels.length > 0) {
      this.postMessage({ type: 'setModels', models: flatModels });
    }
    if (Object.keys(this._modelsByRunner).length > 0) {
      this.postMessage({ type: 'setModelsByRunner', modelsByRunner: this._modelsByRunner });
    }
    if (this._modelOptions.length > 0) {
      this.postMessage({ type: 'setModelOptions', modelOptions: this._modelOptions });
    }
    if (this._configuredProviders.length > 0) {
      this.postMessage({ type: 'setConfiguredProviders', providers: this._configuredProviders });
    }
    if ([this._modelDiscoveryErrors, this._runnerDiscoveryErrors, this._plannerDiscoveryErrors].some((e) => Object.keys(e).length > 0)) {
      this.postMessage({ type: 'setModelDiscoveryErrors', errors: this._modelDiscoveryErrors, stale: this._modelDiscoveryStale, runnerErrors: this._runnerDiscoveryErrors, plannerErrors: this._plannerDiscoveryErrors });
    }
    if (this._modelDiscovery) this.postMessage({ type: 'modelDiscovery', state: this._modelDiscovery });
    if (this._modesByRunner && Object.keys(this._modesByRunner).length > 0) {
      this.postMessage({ type: 'setModesByRunner', modesByRunner: this._modesByRunner, notice: this._runnerNotice });
    }
    if (this._modelAllowlist) {
      this.postMessage({ type: 'setModelAllowlist', allowlist: this._modelAllowlist });
    }
    if (this._modelConfig) {
      this.postMessage({ type: 'setModelConfig', modelConfig: this._modelConfig });
    }
    if (this._plannerState) {
      this.postMessage({ type: 'setPlannerBackends', ...this._plannerState });
    }
    if (this._accountLimits) {
      this.postMessage({ type: 'accountLimits', limits: this._accountLimits });
    }
    this._emitConsolidatedRunners();
  }

  private _emitConsolidatedRunners(): void {
    if (!this._runnerList) return;
    const enabledSet = new Set(this._enabledRunnerIds);
    const runners: RunnerMeta[] = this._runnerList.map((r) => ({
      id: r.id,
      displayName: r.displayName,
      enabled: enabledSet.has(r.id),
      ...(r.readiness ? { readiness: r.readiness } : {}),
      ...(r.perToken ? { perToken: true } : {}),
    }));
    this.setRunners(runners);
  }


  private renderHtml(webviewView: vscode.WebviewView): void {
    webviewView.webview.html = renderWebviewHtml({
      webview: webviewView.webview,
      extensionUri: this._extensionUri,
      script: 'chat.js',
      title: 'Ordewell Chat',
    });
  }
}
