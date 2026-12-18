import { ModelDiscovery, clearGeminiCache, type AcpClientImpl, type ExecImpl, type UnlistedReason, type WorkspaceLayer } from './ModelDiscovery';
import { ModelCatalog } from './ModelCatalog';
import type { RunnerRegistry } from '../plugins/RunnerRegistry';
import type { RunnerEnv } from '../plugins/types';
import type { IConfig, PlannerBackendId } from '../interfaces/IConfig';
import type { DiscoveredModel, RunnerId } from '../models/Task';
import type { PlannerModelCandidate } from './PlannerModelMemory';
import { fetchAllProviderModels, collectProviderCredentials, toOrchestratorOptions, type OrchestratorOption, type ProviderModelLists } from './ProviderRouting';
import { ORCHESTRATOR_SHORTCUTS } from './ModelShortcuts';
import { PROVIDER_PRIORITY, isApiProvider, prefixModelId, runnerForProvider, stripModelPrefix } from './ProviderRegistry';
import { runnerSignIn } from './runnerAuth';
import { describeSignIn, TERMINAL_UI_SIGN_IN } from './signInHint';
import { keyCatalogFailedMessage, unlistedRunnerMessage } from './runnerChoice';

export interface ModelResolverDeps {
  fetchImpl?: typeof fetch;
  execImpl?: ExecImpl;
  /** The environment runners are launched with, which can move a runner's own files (`CLAUDE_CONFIG_DIR`). Defaults to this process's. */
  env?: () => Promise<RunnerEnv>;
  /** The workspace's own variables, over `env`: a probe inherits them as a task's start does, so a key the workspace sets on purpose is kept (ADR-0016). */
  workspaceEnv?: () => Promise<WorkspaceLayer>;
  acpClient?: AcpClientImpl;
  /** The workspace whose account `env` is: an ACP answer discovery hears is recorded under it as the sign-in verdict (ADR-0052). */
  workspace?: () => string | undefined;
}

/** The vendor catalogs, which no runner environment changes. */
interface VendorCatalog {
  options: OrchestratorOption[] | null;
  /** A catalog load under way: a second ask, or a warm-up, shares it rather than fetching again. */
  load: Promise<OrchestratorOption[]> | null;
  errors: Record<string, string>;
  /** Bumped by every invalidate: a load begun before one answers its own askers but fills no cache. */
  generation: number;
}

/**
 * What a resolver and its {@link ModelResolver.withRunnerEnv} views hold in
 * common: one copy of the vendor catalogs, and the views themselves, so a
 * refresh of any of them reaches the runner catalogs of every environment.
 */
interface SharedCatalogs {
  vendor: VendorCatalog;
  root: ModelResolver;
  views: Map<string, ModelResolver>;
  /** How many asks hold each view {@link ModelResolver.holdRunnerEnv} made, which goes when the last lets go. */
  holds: Map<string, number>;
  disposed: boolean;
}

export class ModelResolver {
  private discovery: ModelDiscovery;
  private fetchImpl?: typeof fetch;
  private execImpl?: ExecImpl;
  private acpClient?: AcpClientImpl;
  private shared: SharedCatalogs;

  constructor(
    private registry: RunnerRegistry,
    private config: IConfig,
    deps: ModelResolverDeps = {}
  ) {
    this.discovery = new ModelDiscovery(registry, deps.execImpl, deps.fetchImpl, undefined, undefined, undefined, deps.env, deps.acpClient, deps.workspace, deps.workspaceEnv);
    this.fetchImpl = deps.fetchImpl;
    this.execImpl = deps.execImpl;
    this.acpClient = deps.acpClient;
    this.shared = { vendor: { options: null, load: null, errors: {}, generation: 0 }, root: this, views: new Map(), holds: new Map(), disposed: false };
  }

  dispose(): void {
    this.shared.disposed = true;
    for (const catalog of this.runnerCatalogs()) catalog.dispose();
  }

  private get vendor(): VendorCatalog {
    return this.shared.vendor;
  }

  /**
   * This resolver for runners launched with another environment, a
   * workspace's own: their catalogs are discovered and cached under `env`, as
   * `CLAUDE_CONFIG_DIR` there can name another account, while the vendor
   * catalogs stay this resolver's, fetched once. One view per `key`, made on
   * its first ask: a later ask with the same key gets that view, whatever
   * `env` it passes.
   */
  withRunnerEnv(key: string, env: () => Promise<RunnerEnv>, workspace: () => string | undefined = () => key, workspaceEnv?: () => Promise<WorkspaceLayer>): ModelResolver {
    let view = this.shared.views.get(key);
    if (!view) {
      view = new ModelResolver(this.registry, this.config, { fetchImpl: this.fetchImpl, execImpl: this.execImpl, acpClient: this.acpClient, env, workspace, ...(workspaceEnv ? { workspaceEnv } : {}) });
      view.shared = this.shared;
      if (this.shared.disposed) view.discovery.dispose();
      this.shared.views.set(key, view);
    }
    return view;
  }

  /**
   * {@link withRunnerEnv} for an ask that ends, a child Session's: the view
   * is let go, its discovery stopped, once every ask that holds it has let go.
   * A view made before, by a plain ask, is the host's and stays.
   */
  holdRunnerEnv(key: string, env: () => Promise<RunnerEnv>, workspaceEnv?: () => Promise<WorkspaceLayer>): { resolver: ModelResolver; release: () => void } {
    const held = this.shared.holds.get(key);
    if (held === undefined && this.shared.views.has(key)) return { resolver: this.withRunnerEnv(key, env, undefined, workspaceEnv), release: () => {} };
    const resolver = this.withRunnerEnv(key, env, undefined, workspaceEnv);
    this.shared.holds.set(key, (held ?? 0) + 1);
    let released = false;
    return {
      resolver,
      release: () => {
        if (released) return;
        released = true;
        const left = (this.shared.holds.get(key) ?? 1) - 1;
        if (left > 0) {
          this.shared.holds.set(key, left);
          return;
        }
        this.shared.holds.delete(key);
        if (this.shared.views.get(key) !== resolver) return;
        this.shared.views.delete(key);
        resolver.discovery.dispose();
      },
    };
  }

  /** Every runner-environment catalog this resolver's family holds: its root's and each view's. */
  private runnerCatalogs(): ModelDiscovery[] {
    return [this.shared.root, ...this.shared.views.values()].map((resolver) => resolver.discovery);
  }

  static builtinOptions(): OrchestratorOption[] {
    return toOrchestratorOptions({}, ORCHESTRATOR_SHORTCUTS);
  }

  async modelsForRunners(runners: RunnerId[]): Promise<Partial<Record<RunnerId, DiscoveredModel[]>>> {
    // Each runner's discovery can spawn a slow CLI, so they run together rather
    // than in series: one cold backend must not hold up the others' catalogs.
    // Deduped, because two concurrent discoveries of one runner would spawn it
    // twice with no shared in-flight guard.
    const unique = [...new Set(runners)];
    const discovered = await Promise.all(unique.map(async (runner) => {
      try {
        return [runner, await this.discovery.discover(runner)] as const;
      } catch {
        return [runner, [] as DiscoveredModel[]] as const;
      }
    }));
    return Object.fromEntries(discovered) as Partial<Record<RunnerId, DiscoveredModel[]>>;
  }

  async pickerOptions(): Promise<OrchestratorOption[]> {
    if (this.vendor.options) return this.vendor.options;
    if (!this.vendor.load) {
      const load = this.loadPickerOptions();
      this.vendor.load = load;
      void load.finally(() => { if (this.vendor.load === load) this.vendor.load = null; }).catch(() => {});
    }
    return this.vendor.load;
  }

  /**
   * Start loading the vendor catalogs without waiting for them, unless they
   * are held or loading already: an API planner whose model's window is not
   * known yet reads it from them on a later call, never waiting on the fetch.
   */
  warmPickerOptions(): void {
    if (this.vendor.options || this.vendor.load) return;
    this.pickerOptions().catch(() => {});
  }

  private async loadPickerOptions(): Promise<OrchestratorOption[]> {
    const vendor = this.vendor;
    const generation = vendor.generation;
    // Which endpoints to probe is one policy shared with every other surface —
    // see collectProviderCredentials (only key-configured providers, plus an
    // explicitly-pointed openai_compatible endpoint).
    const { apiKeys, baseUrls } = collectProviderCredentials(this.config);

    const { models, errors } = await fetchAllProviderModels({
      apiKeys,
      baseUrls,
      fetchImpl: this.fetchImpl,
    });
    const options = toOrchestratorOptions(models, ORCHESTRATOR_SHORTCUTS);
    // Begun before an invalidate, so asked with what may be old credentials:
    // its askers get it, and the cache waits for the load asked after.
    if (vendor.generation === generation) {
      vendor.errors = errors;
      vendor.options = options;
    }
    return options;
  }

  /**
   * Per-provider failures from the most recent `pickerOptions()` fetch, keyed
   * by provider id. Empty when every configured provider's catalog loaded (or
   * before the first fetch). Surfaces consume this to flag a provider whose
   * key/endpoint is set but whose catalog could not be reached.
   */
  getDiscoveryErrors(): Record<string, string> {
    return this.vendor.errors;
  }

  /**
   * Why each runner whose catalog the last `modelsForRunners` found empty
   * offers nothing, keyed by runner id, in this resolver's environment, in the
   * words every surface shows: a signed-out runner is told with the ways to
   * sign it in, since a refresh alone cannot fill its list. A runner still
   * being asked is `pending`. Empty when no runner said why.
   */
  getRunnerDiscoveryErrors(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.discovery.whyUnlisted()).map(([runner, why]) => (
      [runner, this.wordUnlisted(runner, why, why === 'no-credential' ? this.discovery.credentialRefusal(runner) : undefined, why === 'no-answer' ? this.discovery.failedCatalog(runner) : undefined)]
    )));
  }

  /**
   * Why a runner's planner has no model to choose, where that differs from
   * what {@link getRunnerDiscoveryErrors} says of the runner: its tasks may
   * run on a sign-in its planner cannot use. A planner picker reads this
   * first, then the runner's own.
   */
  getPlannerDiscoveryErrors(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.discovery.whyPlannerUnlisted()).map(([runner, { why, refused, catalog }]) => (
      [runner, this.wordUnlisted(runner, why, refused, catalog)]
    )));
  }

  private wordUnlisted(runner: string, why: UnlistedReason, refused?: string, catalog?: string): string {
    const manifest = this.registry.getManifest(runner);
    const label = manifest?.displayName || runner;
    if (why === 'no-answer' && catalog) return keyCatalogFailedMessage(label, catalog);
    if (why !== 'signed-out' && why !== 'no-credential') return unlistedRunnerMessage(label, why);
    if (refused) return refused;
    // Worded as a refused start is, from the one RunnerSignIn every surface
    // reads, so an empty list offers the same ways in (ADR-0052).
    return manifest ? describeSignIn(runnerSignIn(manifest), TERMINAL_UI_SIGN_IN) : `${runner} is not signed in.`;
  }

  /**
   * Why each runner lists nothing in this resolver's environment, every kind
   * told apart (#46 F6): the blockers among them,
   * `pending` while discovery runs, `no-answer`, and `no-choice`, an agent
   * that runs on its own default model. Never triggers discovery.
   */
  getRunnerUnlisted(): Record<string, UnlistedReason> {
    return this.discovery.whyUnlisted();
  }

  async refresh(): Promise<ProviderModelLists> {
    const options = await this.pickerOptions();
    const lists: ProviderModelLists = {};
    for (const provider of PROVIDER_PRIORITY) {
      lists[provider] = options.filter((o) => o.apiProvider === provider).map((o) => o.id);
    }
    this.config.setProviderModelLists(lists);
    return lists;
  }

  /**
   * Ask one runner for its catalog afresh in this resolver's environment, as
   * a user's recheck of its sign-in does: its ACP handshake is the cheap
   * check a status-less agent has, and discovery records what it answers
   * (ADR-0052). Never called by a periodic refresh.
   */
  async rediscoverRunner(runner: RunnerId): Promise<DiscoveredModel[]> {
    this.discovery.forget(runner);
    return (await this.modelsForRunners([runner]))[runner] ?? [];
  }

  /**
   * Forget one runner's catalog in every environment, each workspace's
   * included: an account's runner whose folder changed under the same id
   * (ADR-0082) must not list what the old sign-in offered.
   */
  forgetRunnerModels(runner: RunnerId): void {
    for (const discovery of this.runnerCatalogs()) discovery.forget(runner);
  }

  /** Forget every runner catalog, each workspace's included; the vendor catalogs stay. */
  refreshRunnerModels(): void {
    for (const discovery of this.runnerCatalogs()) discovery.clear();
  }

  /**
   * The models a pick for `provider` is judged against: a harness planner's
   * own runner catalog, or the vendor picker catalog (ADR-0009). Discovered
   * if not held. Never throws: a catalog that cannot be had is empty.
   */
  async plannerCatalog(provider: PlannerBackendId): Promise<PlannerModelCandidate[]> {
    const runner = runnerForProvider(provider);
    if (runner) return candidatesOf((await this.modelsForRunners([runner]))[runner] ?? []);
    return (await this.pickerOptions().catch(() => [])).map((o) => ({ id: o.id }));
  }

  /** {@link plannerCatalog} from what is already held, so a cold catalog is empty; never discovers. */
  cachedPlannerCatalog(provider: PlannerBackendId): PlannerModelCandidate[] {
    const runner = runnerForProvider(provider);
    if (runner) return candidatesOf(this.getCachedRunnerModels(runner));
    return this.getCachedPickerOptions().map((o) => ({ id: o.id }));
  }

  /**
   * Synchronous reads of whatever the last `modelsForRunners`/`pickerOptions`
   * call already cached — never trigger discovery or a fetch. For callers
   * (e.g. a settings write) that need a catalog without going async.
   */
  getCachedRunnerModels(runner: string): DiscoveredModel[] {
    return this.discovery.getCached(runner) ?? [];
  }

  getCachedPickerOptions(): OrchestratorOption[] {
    return this.vendor.options ?? [];
  }

  /**
   * A model's context window from whatever catalog is already cached (#49),
   * for a usage record whose reporter stated none: a vendor's model from the
   * picker catalog (its own `/models` endpoint), a runner's model from that
   * runner's own discovered listing. `source` is the record's reporter, and
   * `model` the id it named. Reads only — never triggers a fetch or discovery
   * of its own, so an unknown window stays unknown and context fill is
   * omitted rather than guessed.
   */
  contextWindowFor(source: string, model: string): number | undefined {
    if (!model) return undefined;
    const window = isApiProvider(source)
      ? this.vendor.options?.find((o) => o.apiProvider === source && o.id === prefixModelId(source, stripModelPrefix(model, source)))?.contextWindow
      : this.discovery.getCached(source)?.find((m) => m.modelId === model)?.contextWindow;
    return window && window > 0 ? window : undefined;
  }

  /**
   * The longest reply a vendor's model is served with, from the picker
   * catalog already held, when that catalog states one. Reads only, like
   * {@link contextWindowFor}.
   */
  maxOutputTokensFor(source: string, model: string): number | undefined {
    if (!model || !isApiProvider(source)) return undefined;
    const cap = this.vendor.options?.find((o) => o.apiProvider === source && o.id === prefixModelId(source, stripModelPrefix(model, source)))?.maxOutputTokens;
    return cap && cap > 0 ? cap : undefined;
  }

  /** Forget every catalog: the vendor ones, and each runner environment's. */
  invalidate(): void {
    this.refreshRunnerModels();
    this.vendor.generation++;
    this.vendor.options = null;
    this.vendor.load = null;
    this.vendor.errors = {};
    if (!this.fetchImpl) {
      for (const provider of PROVIDER_PRIORITY) {
        const baseUrl = this.config.getProviderBaseUrl(provider);
        if (baseUrl) ModelCatalog.clearCache(baseUrl, provider);
      }
      clearGeminiCache(this.config.geminiKey);
    }
  }
}

function candidatesOf(models: DiscoveredModel[]): PlannerModelCandidate[] {
  return models.map((m) => ({ id: m.modelId, variants: m.variants, ...(m.plannerRefusal ? { refused: m.plannerRefusal } : {}) }));
}
