import type * as vscode from 'vscode';
import {
  codexSandboxNotice, detectInstalledPlanner, installedPlannerDetected, endpointUrlProblem, getProviderMeta, inProcessProvider, isProviderRunner, ModelResolver, PROVIDER_PRIORITY, PROVIDER_SHORT_LABEL, runnerForProvider, runnerReadiness,
  type AiProvider, type PlannerBackendId, type CodexSandboxAvailability, type DiscoveredModel, type RunnerId, type RunnerInstallation, type RunnerReadiness, type RunnerRegistry,
} from '@ordewell/core';
import type { ChatViewProvider } from './providers/ChatViewProvider';
import type { VsCodeConfig } from './adapters/VsCodeConfig';
import { SecretStore, type ApiProvider, type SecretKey } from './adapters/SecretStore';

export interface ModelDiscoveryDeps {
  vscodeApi: typeof vscode;
  config: VsCodeConfig;
  runnerRegistry: RunnerRegistry;
  runnerInstallation: RunnerInstallation;
  /** Asked again on each refresh; absent in a host that does not probe. */
  codexSandbox?: Pick<CodexSandboxAvailability, 'refresh'>;
  modelResolver: ModelResolver;
  chatProvider: ChatViewProvider;
  /** The runners on in this window as of now. */
  enabledRunners: () => RunnerId[];
  /** Whether that list and who plans are the user's own or detected, not a guess made before detection answered; absent, they always are. */
  choicesKnown?: () => { runners: boolean; planner: boolean };
  /** The user's model allowlist as of now, sent with the runner list so task cards flag a model that is off it. */
  modelAllowlist: () => Record<string, string[]>;
  secretStore: SecretStore;
  log: (msg: string) => void;
  /** Re-push who-plans state after discovery, so the planner pills match the fresh catalog. */
  refreshPlannerState: () => Promise<void>;
  /** Reset the AI service and the resolver's catalogs once a key is saved, before re-discovery: `vendors`' alone, or every one where the vendor is not known. */
  onApiKeySaved: (vendors?: AiProvider[]) => Promise<void>;
}

export type PickerOption = { id: string; label: string; provider: string; apiProvider?: AiProvider; description?: string; pricing?: string };

// Throttle the degraded-discovery toast so a repeated refresh (each ready
// message, each runner toggle) can't spam it. One warning per ~2 minutes.
const DEGRADED_WARN_COOLDOWN_MS = 2 * 60 * 1000;

/**
 * Keeps the webview's runner and model state current: one shared discovery run
 * for concurrent refreshes, the two throttled degradation warnings, the model
 * options the pickers read, and the API-key wizard that feeds discovery.
 */
export class ModelDiscovery {
  /** The discovery under way, and whether it asks every agent afresh: one that does not cannot answer a Refresh. */
  private inFlight: { reprobe: boolean; done: Promise<void> } | null = null;
  /** Set once a discovery has drawn the lists: only the first, or a Refresh, shows them loading. */
  private drawn = false;
  /** Each installed runner's readiness as last judged; one being judged again keeps its own until it has answered. */
  private readonly readiness = new Map<RunnerId, RunnerReadiness>();
  /** The runners that may be billed per token (ADR-0055 D22). */
  private readonly perToken = new Set<RunnerId>();
  /** Whether every runner has been judged once: until then the webview's list is short, and says nothing of what the user has on. */
  private judged = false;
  get runnersListed(): boolean { return this.judged; }
  private lastDegradedWarnAt = 0;
  // Keyed separately from the runner-discovery warning so neither throttles
  // the other.
  private lastProviderErrorWarnAt = 0;

  constructor(private readonly deps: ModelDiscoveryDeps) {}

  /** The user's Refresh, a retry or an account change: every agent is asked afresh. Concurrent calls share one discovery run. */
  refresh(): Promise<void> {
    return this.discover(true);
  }

  /**
   * Draw the lists as they stand, asking only what is not held: after a pick
   * or a key change, which leave every other agent's catalog true, so no
   * agent is spawned again for them.
   */
  show(): Promise<void> {
    return this.discover(false);
  }

  private discover(reprobe: boolean): Promise<void> {
    const running = this.inFlight;
    // A run that asks only for what is missing is no answer to a Refresh: that waits it out, then asks every agent.
    if (running && (!reprobe || running.reprobe)) return running.done;
    const flight: { reprobe: boolean; done: Promise<void> } = {
      reprobe,
      done: (running ? running.done.catch(() => undefined) : Promise.resolve()).then(() => this.push(reprobe)).finally(() => { if (this.inFlight === flight) this.inFlight = null; }),
    };
    this.inFlight = flight;
    return flight.done;
  }

  /** A refresh that sees a change made just now: one already running may have listed the runners before it. */
  async refreshAnew(): Promise<void> {
    await this.inFlight?.done.catch(() => undefined);
    await this.refresh();
  }

  private async push(reprobe: boolean): Promise<void> {
    const d = this.deps;
    // A key saved, replaced or removed from Desktop or the TUI since the last
    // look is read here, and handled as a key saved in this window would be.
    if (d.config.reloadSavedCredentials()) await d.onApiKeySaved();
    // What the lists held before they are asked again: they stay drawn until each answers, never blank.
    const held: Record<RunnerId, DiscoveredModel[]> = Object.fromEntries(d.runnerRegistry.list().map((p) => [p.manifest.name, d.modelResolver.getCachedRunnerModels(p.manifest.name)]));
    if (reprobe) d.modelResolver.refreshRunnerModels();
    // A Refresh, or the first read, shows the pickers loading; a settled list drawn again does not.
    if (reprobe || !this.drawn) d.chatProvider.setModelDiscovery('loading');
    // Only a Refresh asks the host and every CLI again; drawing the lists after
    // a pick, a dropdown opening or a key change reads the verdicts held, so no
    // agent's --version or sign-in probe is spawned for it. A runner never probed
    // is still asked below, and an in-process runner's check is never held.
    // A CLI installed since the last look is otherwise left out by the cached
    // "not installed" verdict.
    if (reprobe) d.runnerInstallation.refresh();
    // The runner list is being refreshed, so the host is asked again: a user
    // who fixed it while the window was open sees the modes come back. It
    // starts Codex, so only Codex's own modes wait for it.
    const sandbox = reprobe ? d.codexSandbox?.refresh() : undefined;
    let sandboxAnswered = sandbox === undefined;
    // With no saved choice the enabled runners and the planner are the installed
    // agents, so the host is asked again here and not only at activation: an
    // agent installed while the window was open otherwise never becomes the
    // default until the window is reloaded.
    const detected = detectInstalledPlanner(d.runnerInstallation).then(() => installedPlannerDetected());
    // The planner pills read the config and the install probe alone, so push
    // them before model discovery: a cold runner CLI can take tens of seconds,
    // and the picker must not sit empty behind a catalog it does not need.
    void d.refreshPlannerState().catch((err) => d.log(`Planner state refresh failed: ${err}`));

    const allRunners = d.runnerRegistry.list();
    // Every runner is judged and asked for its models on its own, and what it
    // answers is shown as it lands: a cold CLI can take tens of seconds, or
    // never answer, and nothing of another agent's may wait for it. The picker
    // says the catalog is still loading until the last one has.
    const installedIds = new Set<RunnerId>();
    const { readiness } = this;
    // One the user has on whose CLI has not answered yet is listed as being
    // checked: left out, its pill and its tasks would read as switched off.
    const unanswered = new Set(allRunners.map((p) => p.manifest.name));
    const listedRunners = () => {
      const on = known().runners ? d.enabledRunners() : [];
      return allRunners.filter(({ manifest: { name } }) => readiness.has(name) || (unanswered.has(name) && on.includes(name)));
    };
    const known = () => d.choicesKnown?.() ?? { runners: true, planner: true };
    // Discovery must cover every runner the UI lets the user pick for a task or
    // as planner — the per-task runner dropdown and the planner backend pills
    // both offer every *installed* runner, not just the "enabled" (auto-assign)
    // subset. Scoping discovery to `enabled` alone left an installed-but-not-
    // enabled runner's catalog empty, and the model picker's degraded-runner
    // fallback then silently substituted another runner's models —
    // indistinguishable from that runner's own catalog to the user.
    const discoverable = () => [...new Set([...(known().runners ? d.enabledRunners() : []), ...allRunners.map((p) => p.manifest.name).filter((r) => installedIds.has(r))])];
    const byRunner: Partial<Record<RunnerId, DiscoveredModel[]>> = Object.fromEntries(Object.entries(held).filter(([, models]) => models.length > 0));
    const showCatalog = (): void => {
      const allModels: DiscoveredModel[] = [];
      for (const r of discoverable()) {
        for (const m of byRunner[r] ?? []) {
          if (!allModels.find((x) => x.modelId === m.modelId)) allModels.push(m);
        }
      }
      d.chatProvider.setModels(allModels);
      d.chatProvider.setModelsByRunner({ ...byRunner });
    };
    // Each reason is read afresh: a runner's (and its planner's) is only known
    // once that runner has answered, so the pair read when the provider
    // catalogs came back may still say it is being asked.
    const sendDiscoveryErrors = (): Record<string, string> => {
      const errors = d.modelResolver.getDiscoveryErrors();
      d.chatProvider.setModelDiscoveryErrors(errors, d.modelResolver.getRunnerDiscoveryErrors(), d.modelResolver.getPlannerDiscoveryErrors(), d.modelResolver.getStaleListings());
      return errors;
    };
    const asked = new Map<RunnerId, Promise<void>>();
    const list = (r: RunnerId): Promise<void> => {
      const running = asked.get(r) ?? (async () => {
        const found = await d.modelResolver.modelsForRunners([r]);
        byRunner[r] = found[r] ?? [];
        showCatalog();
        sendDiscoveryErrors();
        if (!installedIds.has(r)) return;
        // Its readiness reads what it just answered, for its runner pill and its planner's.
        void d.refreshPlannerState().catch((err) => d.log(`Planner state refresh failed: ${err}`));
        await judge(r);
      })();
      asked.set(r, running);
      return running;
    };

    const sendModes = (): void => {
      const modesByRunner: Record<string, { id: string; label: string; description: string; cliValue?: string; autonomous?: boolean; unavailable?: string }[]> = {};
      for (const { manifest } of listedRunners()) {
        if (!sandboxAnswered && (manifest.account?.runner ?? manifest.name) === 'codex') continue;
        modesByRunner[manifest.name] = (manifest.modes ?? []).map((m) => ({
          id: m.id, label: m.label, description: m.description, cliValue: m.cliValue, autonomous: m.autonomous, unavailable: m.unavailable,
        }));
      }
      d.chatProvider.setModesByRunner(modesByRunner, codexSandboxNotice(modesByRunner));
    };
    const sendRunnerList = (): void => {
      // With nothing saved, what is on is detection's to say: until it has, the pills would show a guess.
      if (!known().runners) return;
      // Nor is an empty list sent early: it reads as no agent installed.
      if (!this.judged && readiness.size === 0) return;
      const shown = listedRunners();
      // Read at each draw: a runner switched on or off while the CLIs answered
      // is saved already, and a list from before it would undo the pill the
      // user just clicked. Set ahead of the list, so no list is drawn with every runner off.
      d.chatProvider.setEnabledRunnerIds(d.enabledRunners().filter((r) => shown.some((p) => p.manifest.name === r)));
      d.chatProvider.setRunnerList(shown.map((p) => ({
        id: p.manifest.name,
        displayName: p.manifest.displayName,
        readiness: readiness.get(p.manifest.name) ?? { kind: 'pending' as const },
        ...(this.perToken.has(p.manifest.name) ? { perToken: true } : {}),
      })));
      sendModes();
    };
    // Each runner's readiness rides along (ADR-0052), read from what discovery
    // has said so far, and again once it has answered.
    const judge = async (r: RunnerId): Promise<void> => {
      try {
        const usability = await d.runnerInstallation.runnerUsability(r);
        readiness.set(r, runnerReadiness(usability, d.modelResolver.getRunnerUnlisted()[r]));
        if (usability.perToken) this.perToken.add(r);
        else this.perToken.delete(r);
      } catch (err) {
        // One runner's failed check leaves it out, and not the others with it.
        d.log(`Could not check ${r}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      sendRunnerList();
    };
    const judging = Promise.all(allRunners.map(async ({ manifest: { name } }) => {
      if (!(await d.runnerInstallation.filterInstalled([name])).includes(name)) {
        readiness.delete(name);
        unanswered.delete(name);
        sendRunnerList();
        return;
      }
      installedIds.add(name);
      void list(name).catch(() => undefined);
      await judge(name);
      unanswered.delete(name);
    }));
    const sandboxed = Promise.resolve(sandbox).finally(() => {
      sandboxAnswered = true;
      sendRunnerList();
    });
    const listing = (async () => {
      await Promise.all([judging, detected]);
      this.judged = true;
      sendRunnerList();
      // A runner that is on though not installed is listed too: its models are what its tasks are shown with.
      await Promise.all(discoverable().map(list));
    })();
    // Awaited below, after what needs no catalog is shown: a failure meanwhile is not unhandled.
    listing.catch(() => undefined);
    sandboxed.catch(() => undefined);

    d.chatProvider.setModelAllowlist(d.modelAllowlist());
    d.chatProvider.sendConfiguredProviders(d.config.configuredProviders);
    // The planner's model follows from who plans, which with nothing saved is detection's to say.
    const showModelConfig = (): void => { if (known().planner) this.sendModelConfig(); };
    showModelConfig();
    void detected.then(showModelConfig);
    // What the vendors hold stays drawn while a changed one is asked again; the built-ins are the cold start's.
    const heldOptions = d.modelResolver.getCachedPickerOptions();
    d.chatProvider.setModelOptions(heldOptions.length > 0 ? heldOptions : ModelResolver.builtinOptions());

    this.options().then((opts) => {
      d.chatProvider.setModelOptions(opts);
      // The vendor label reads the catalog, which only now has the options.
      showModelConfig();
      // Flag any configured provider whose catalog fetch failed — both in the
      // webview (persistent banner) and as a one-shot toast.
      this.warnProviderDiscoveryErrors(sendDiscoveryErrors());
    }).catch((err) => d.log(`Model options discovery error: ${err}`));

    try {
      await listing;
      await sandboxed;
      // The whole catalog once more, so one with no runner to ask is sent too.
      showCatalog();
    } finally {
      // Said even when a listing threw: the picker must not stay loading for good.
      d.chatProvider.setModelDiscovery('ready');
      this.drawn = true;
      sendDiscoveryErrors();
    }
    // Read once discovery answered, so a list that came back empty is told from one still asked.
    const unlisted = d.modelResolver.getRunnerUnlisted();
    const degraded: string[] = [];
    for (const r of discoverable()) {
      const models = byRunner[r] ?? [];
      // Provider breakdown in the output channel — a shrunken list here (e.g.
      // only the runner's free tier) means the runner CLI couldn't see its own
      // auth/config from this process, not a Ordewell-side filter.
      const byProvider: Record<string, number> = {};
      for (const m of models) {
        const p = m.runnerProvider ?? m.modelId.split('/')[0];
        byProvider[p] = (byProvider[p] ?? 0) + 1;
      }
      d.log(`Model discovery [${r}]: ${models.length} models (${Object.entries(byProvider).map(([p, n]) => `${p}: ${n}`).join(', ') || 'none'})`);
      // An installed runner that discovers zero models means discovery degraded
      // (cold CLI timeout, or a stale `@ordewell/core` build the extension
      // requires at runtime) — NOT an empty catalog. Left silent, the model
      // picker just looks short. Surface it so the user knows to retry/rebuild.
      // An agent that offers no choice runs on its own default: nothing degraded.
      // Nor is a provider whose API has no model list: its list is empty by design.
      if (models.length === 0 && installedIds.has(r) && unlisted[r] !== 'no-choice' && unlisted[r] !== 'no-list') degraded.push(r);
    }
    // A provider runner has no CLI to be cold: what failed is its catalog, read with its key.
    const inProcess = new Map(allRunners.flatMap((p) => (inProcessProvider(p.manifest) ? [[p.manifest.name, p.manifest.displayName] as const] : [])));
    this.warnDegradedDiscovery(degraded.filter((r) => !inProcess.has(r)), degraded.flatMap((r) => inProcess.get(r) ?? []), d.modelResolver.getRunnerDiscoveryErrors());
  }

  /** `cliRunners` by id; `providerRunners` by name, the built-in runner on each provider whose catalog came back empty; `reasons` as core words them. */
  private warnDegradedDiscovery(cliRunners: string[], providerRunners: string[], reasons: Record<string, string>): void {
    const { vscodeApi } = this.deps;
    if (cliRunners.length === 0 && providerRunners.length === 0) return;
    if (Date.now() - this.lastDegradedWarnAt < DEGRADED_WARN_COOLDOWN_MS) return;
    this.lastDegradedWarnAt = Date.now();
    const said: string[] = [];
    if (cliRunners.length > 0) {
      const why = cliRunners.flatMap((r) => reasons[r] ?? []);
      if (why.length < cliRunners.length) {
        why.push('The CLI may be cold (try again in a moment).');
        // A stale core build gives the same empty list; only a repo checkout can rebuild it, so the notice leaves that to the log.
        this.deps.log('Model discovery: no models listed; a stale core build can do the same (npm run build:core in a repo checkout).');
      }
      said.push(`Ordewell discovered no models for installed runner${cliRunners.length > 1 ? 's' : ''}: ${cliRunners.join(', ')}. ${why.join(' ')}`);
    }
    if (providerRunners.length > 0) {
      // Why is the provider's own warning's to say: the key is checked only where it was refused.
      said.push(`Ordewell could not list the models of the built-in runner on ${providerRunners.join(', ')}.`);
    }
    vscodeApi.window.showWarningMessage(`${said.join(' ')} The model picker will be incomplete until discovery succeeds.`);
  }

  private warnProviderDiscoveryErrors(errors: Record<string, string>): void {
    const { vscodeApi } = this.deps;
    const failed = Object.keys(errors);
    if (failed.length === 0) return;
    if (Date.now() - this.lastProviderErrorWarnAt < DEGRADED_WARN_COOLDOWN_MS) return;
    this.lastProviderErrorWarnAt = Date.now();
    // Each cause in core's words, which carry the advice to check the key or
    // base URL only where those are the likely cause (a refusal, a 404, a
    // malformed URL), never for a network that was down.
    const detail = failed
      .map((p) => `${PROVIDER_SHORT_LABEL[p as ApiProvider] ?? p}: ${errors[p]}`)
      .join('; ');
    vscodeApi.window.showWarningMessage(
      `Ordewell could not load the model catalog for ${failed.length > 1 ? 'these providers' : 'this provider'}. ${detail}. ` +
      `It is asked again on its own; Refresh asks now.`,
    );
  }

  sendModelConfig(): void {
    sendModelConfig(this.deps.config, this.deps.chatProvider, this.deps.modelResolver);
  }

  async options(): Promise<PickerOption[]> {
    const options = await this.deps.modelResolver.pickerOptions();
    await this.deps.modelResolver.refresh();
    return options;
  }

  /** The provider whose key or endpoint was saved; undefined when the user dismissed a step. */
  async runApiKeyWizard(preselected?: ApiProvider): Promise<ApiProvider | undefined> {
    const { vscodeApi } = this.deps;
    const { validateApiKey } = await import('./adapters/ApiKeyValidator');
    let provider = preselected;
    if (!provider) {
      // Marked where a key adds no built-in runner: that provider has no model that takes tools to run tasks on.
      const items = PROVIDER_PRIORITY.map((p) => {
        const meta = getProviderMeta(p);
        return { label: meta?.shortLabel ?? p, value: p as ApiProvider, detail: meta?.label ?? p, ...(isProviderRunner(p) ? {} : { description: 'planner only' }) };
      });
      const picked = await vscodeApi.window.showQuickPick(items, { placeHolder: 'Which AI provider are you configuring?' });
      if (!picked) return;
      provider = picked.value;
    }

    const { config } = this.deps;
    const meta = getProviderMeta(provider);
    const providerLabel = meta?.shortLabel ?? 'OpenRouter';
    const secretKey: SecretKey = (meta?.secretStoreKey as SecretKey) || 'openrouterKey';
    const placeHolder = provider === 'google' ? 'AIza…' : 'sk-…';

    // Custom is set up by its endpoint, so that comes first, and its key is
    // optional: a local server takes none (ADR-0070). The setting is a
    // declared one: VS Code refuses to write any other.
    const endpointSetting = provider === 'openai_compatible' ? meta?.vscodeBaseUrlKey : undefined;
    let endpoint: string | undefined;

    for (;;) {
      if (endpointSetting) {
        // Asked again after a refusal, from what was typed: the endpoint may be what was wrong.
        endpoint = (await vscodeApi.window.showInputBox({
          prompt: `Enter the ${providerLabel} endpoint URL`,
          placeHolder: meta?.defaultBaseUrl,
          value: endpoint ?? config.openaiCompatibleBaseUrl,
          ignoreFocusOut: true,
          validateInput: (value) => endpointUrlProblem(value),
        }))?.trim();
        if (!endpoint) return;
      }

      const key = await vscodeApi.window.showInputBox({
        password: true, placeHolder,
        prompt: endpoint === undefined
          ? `Enter your ${providerLabel} API key`
          : `Enter your ${providerLabel} API key, or leave it empty for an endpoint that takes none (the key saved here before is removed)`,
        ignoreFocusOut: true,
      });
      if (key === undefined || (!key && endpoint === undefined)) return;

      // Checked where it will be used: a gateway's key is refused at the provider's public host.
      const validation = await vscodeApi.window.withProgress(
        { location: vscodeApi.ProgressLocation.Notification, title: endpoint !== undefined && !key ? `Checking the ${providerLabel} endpoint…` : `Validating ${providerLabel} key…` },
        () => validateApiKey(provider!, key, { baseUrl: endpoint ?? config.getProviderBaseUrl(provider!) }),
      );

      if (validation.status === 'invalid') {
        // Custom's refusal may be its endpoint's, and with no key given it is.
        await vscodeApi.window.showErrorMessage(endpoint === undefined
          ? `Invalid API key: ${validation.message}`
          : key
            ? `The ${providerLabel} endpoint or its key was refused: ${validation.message}`
            : `The ${providerLabel} endpoint did not list its models: ${validation.message}`);
        continue;
      }
      if (validation.status === 'network') {
        const saved = endpoint === undefined ? 'the key' : key ? 'the endpoint and key' : 'the endpoint';
        vscodeApi.window.showWarningMessage(`Could not reach the API: saved ${saved} anyway.`);
      }
      if (validation.status === 'unchecked') {
        vscodeApi.window.showWarningMessage(`${providerLabel} lists no models to check a key against: saved the key without checking it.`);
      }

      if (endpointSetting && endpoint !== undefined) await config.update(endpointSetting, endpoint);
      if (key) await this.deps.secretStore.set(secretKey, key);
      // No key for an endpoint: the one saved before must not be sent to it.
      else if (endpoint !== undefined) await this.deps.secretStore.delete(secretKey);
      await this.deps.onApiKeySaved([provider]);
      await this.show();
      vscodeApi.window.showInformationMessage(endpoint === undefined
        ? `API key configured for ${providerLabel}.`
        : `${key ? 'Endpoint and API key' : 'Endpoint'} configured for ${providerLabel}.`);
      return provider;
    }
  }
}

export function sendModelConfig(config: VsCodeConfig, chatProvider: ChatViewProvider, modelResolver: ModelResolver): void {
  chatProvider.setModelConfig({
    orchestrator: config.orchestratorModel,
    orchestratorProvider: plannerProviderLabel(
      config.aiProvider, config.rawOrchestratorModel, modelResolver.getCachedPickerOptions(),
    ),
  });
}

/**
 * Names who serves the planner model, or '' when that can't be known. A harness
 * planner is its own backend; a vendor planner's provider is whatever the
 * discovered option says, never a guess from the id string.
 */
export function plannerProviderLabel(
  provider: PlannerBackendId,
  modelId: string,
  options: readonly { id: string; apiProvider?: AiProvider }[],
): string {
  if (runnerForProvider(provider)) return getProviderMeta(provider)?.shortLabel ?? '';
  if (!modelId) return '';
  const apiProvider = options.find((o) => o.id === modelId)?.apiProvider;
  return apiProvider ? PROVIDER_SHORT_LABEL[apiProvider] ?? '' : '';
}
