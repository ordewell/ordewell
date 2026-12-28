import { listPriceOf, type PricedCall } from './ListPrice';
import { ModelDiscovery, type AcpClientImpl, type ExecImpl, type UnlistedReason, type WorkspaceLayer } from './ModelDiscovery';
import { ModelCatalog, type CatalogModel, type ListingPolicy } from './ModelCatalog';
import type { RunnerRegistry } from '../plugins/RunnerRegistry';
import { inProcessProvider, type RunnerEnv, type RunnerKeyCatalogFailure, type RunnerManifest } from '../plugins/types';
import type { AiProvider, IConfig, PlannerBackendId } from '../interfaces/IConfig';
import type { DiscoveredModel, RunnerId } from '../models/Task';
import type { PlannerModelCandidate } from './PlannerModelMemory';
import { fetchAllProviderModels, collectProviderCredentials, toOrchestratorOptions, type AllProviderModels, type OrchestratorOption, type ProviderModelLists } from './ProviderRouting';
import { VENDORS, keyVariablesOf } from './apiProviders';
import { ORCHESTRATOR_SHORTCUTS } from './ModelShortcuts';
import { PROVIDER_PRIORITY, isApiProvider, prefixModelId, runnerForProvider, stripModelPrefix } from './ProviderRegistry';
import { plannerCatalogOf } from './plannerModels';
import { runnerSignIn } from './runnerAuth';
import { describeSignIn, TERMINAL_UI_SIGN_IN } from './signInHint';
import { keyCatalogFailedMessage, noModelListMessage, unlistedRunnerMessage } from './runnerChoice';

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
  /** How hard each vendor listing tries (`LISTING_POLICY` where absent); tests shorten its waits. */
  listingPolicy?: Partial<ListingPolicy>;
  /** Where a vendor listing that failed is said, with its cause: the daemon's log. None where absent. */
  warn?: (message: string) => void;
}

/**
 * A vendor whose list failed is asked again by the next read once this long
 * has passed since it failed (a picker opened, a window focused), so reads in
 * a burst do not each wait on a network that is down.
 */
export const LISTING_READ_RETRY_MS = 10_000;
/** The first wait before a failed vendor is asked again on its own, doubled after each failure in a row… */
export const LISTING_RETRY_BASE_MS = 30_000;
/** …up to this. */
export const LISTING_RETRY_CAP_MS = 5 * 60_000;

/**
 * A vendor whose last listing failed. It is owed again: by a read once
 * {@link LISTING_READ_RETRY_MS} has passed, by the user's Retry at once, and
 * by a timer on its own, until a listing succeeds and the entry goes.
 */
interface FailedListing {
  /** Why, in the words every surface shows after the vendor's name. */
  error: string;
  /** When it last failed, in ms since the epoch; 0 once a Retry makes it due now. */
  at: number;
  /** Listings failed in a row: the timer waits longer after each. */
  tries: number;
  /** The last list this key was served, offered meanwhile, and when it was fetched. */
  stale?: { models: CatalogModel[]; loadedAt: number };
}

/** The vendor catalogs, which no runner environment changes. */
interface VendorCatalog {
  /** Each vendor's list as it last answered, kept apart so one vendor's change asks for that vendor alone. A vendor whose listing failed is never here: it is in `failed`, owed again. */
  lists: AllProviderModels;
  failed: Record<string, FailedListing>;
  /** The timer that asks a failed vendor again with no one reading. */
  retry: ReturnType<typeof setTimeout> | null;
  /** What `lists` offer; held while a vendor's own list is being asked again, so a picker never blanks. */
  options: OrchestratorOption[] | null;
  /** Whether every configured vendor has answered since the last invalidate: false owes a load. */
  settled: boolean;
  /** A catalog load under way: a second ask, or a warm-up, shares it rather than fetching again. */
  load: Promise<OrchestratorOption[]> | null;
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
  /** Told when a load the timer began changed what the vendor catalogs hold, so an in-process surface draws it. */
  listeners: Set<() => void>;
}

export class ModelResolver {
  private discovery: ModelDiscovery;
  private fetchImpl?: typeof fetch;
  private execImpl?: ExecImpl;
  private acpClient?: AcpClientImpl;
  private listingPolicy?: Partial<ListingPolicy>;
  private warn?: (message: string) => void;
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
    this.listingPolicy = deps.listingPolicy;
    this.warn = deps.warn;
    this.shared = { vendor: { lists: {}, failed: {}, retry: null, options: null, settled: false, load: null, generation: 0 }, root: this, views: new Map(), holds: new Map(), disposed: false, listeners: new Set() };
  }

  dispose(): void {
    this.shared.disposed = true;
    this.stopRetry();
    this.shared.listeners.clear();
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
      view = new ModelResolver(this.registry, this.config, { fetchImpl: this.fetchImpl, execImpl: this.execImpl, acpClient: this.acpClient, env, workspace, ...(workspaceEnv ? { workspaceEnv } : {}), ...(this.listingPolicy ? { listingPolicy: this.listingPolicy } : {}), ...(this.warn ? { warn: this.warn } : {}) });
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
    if (this.vendor.settled && this.vendor.options && !this.failedDue()) return this.vendor.options;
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
    if (this.vendor.settled || this.vendor.load) return;
    this.pickerOptions().catch(() => {});
  }

  private async loadPickerOptions(): Promise<OrchestratorOption[]> {
    const vendor = this.vendor;
    const generation = vendor.generation;
    // Which endpoints to probe is one policy shared with every other surface —
    // see collectProviderCredentials (only key-configured providers, plus an
    // explicitly-pointed openai_compatible endpoint).
    const { apiKeys, baseUrls } = collectProviderCredentials(this.config);

    // A vendor that answered and was not invalidated since is not asked again.
    const held = vendor.lists;
    const owed = <T>(byVendor: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(byVendor).filter(([provider]) => !(provider in held)));
    // A vendor whose listing failed is not held, so it is asked again here.
    const { models, errors, stale, misconfigured } = await fetchAllProviderModels({
      apiKeys: owed(apiKeys),
      baseUrls: owed(baseUrls),
      fetchImpl: this.fetchImpl,
      ...(this.listingPolicy ? { policy: this.listingPolicy } : {}),
    });
    // Begun before an invalidate, so asked with what may be old credentials:
    // its askers get it, and the cache waits for the load asked after.
    if (vendor.generation !== generation) return toOrchestratorOptions({ ...held, ...models }, ORCHESTRATOR_SHORTCUTS);
    const now = Date.now();
    for (const provider of new Set([...Object.keys(models), ...Object.keys(errors)])) {
      const error = errors[provider];
      if (error === undefined) {
        // A success replaces the warning, never merges with it (#304 F1).
        vendor.lists[provider] = models[provider] ?? [];
        delete vendor.failed[provider];
        continue;
      }
      const before = vendor.failed[provider];
      // A refused key or a wrong endpoint ends the list an earlier failure kept, as it ends the one on disk (#310 F1).
      const held = stale[provider] !== undefined ? { models: models[provider] ?? [], loadedAt: stale[provider] } : misconfigured?.[provider] ? undefined : before?.stale;
      vendor.failed[provider] = { error, at: now, tries: (before?.tries ?? 0) + 1, ...(held ? { stale: held } : {}) };
      this.warn?.(`[models] ${VENDORS[provider as AiProvider]?.label ?? provider}'s model list did not load: ${error}${held ? ` (offering its list from ${new Date(held.loadedAt).toISOString()})` : ''}`);
    }
    vendor.options = this.vendorOptions();
    vendor.settled = true;
    this.scheduleRetry();
    return vendor.options;
  }

  /** What the vendor lists offer: each one held, and for a vendor whose listing failed, the last list it was served. */
  private vendorOptions(): OrchestratorOption[] {
    const vendor = this.vendor;
    const stale = Object.fromEntries(Object.entries(vendor.failed).flatMap(([provider, failed]) => (failed.stale ? [[provider, failed.stale.models]] : [])));
    return toOrchestratorOptions({ ...stale, ...vendor.lists }, ORCHESTRATOR_SHORTCUTS);
  }

  /** Whether a vendor whose listing failed is owed by a read now. */
  private failedDue(): boolean {
    const now = Date.now();
    return Object.values(this.vendor.failed).some((failed) => now - failed.at >= LISTING_READ_RETRY_MS);
  }

  /**
   * Ask the failed vendors again on a timer while any is failing, with no one
   * reading: 30 s after the first failure, doubling to 5 min. A load it
   * begins tells the listeners, so a surface draws the list without a click.
   */
  private scheduleRetry(): void {
    this.stopRetry();
    const vendor = this.vendor;
    const failed = Object.values(vendor.failed);
    if (failed.length === 0 || this.shared.disposed) return;
    const tries = Math.min(...failed.map((entry) => entry.tries));
    const delay = Math.min(LISTING_RETRY_BASE_MS * 2 ** Math.max(0, tries - 1), LISTING_RETRY_CAP_MS);
    const timer = setTimeout(() => {
      if (vendor.retry !== timer) return;
      vendor.retry = null;
      if (this.shared.disposed) return;
      this.retryFailedListings();
      const root = this.shared.root;
      root.pickerOptions().then(() => {
        for (const listener of this.shared.listeners) listener();
      }, () => {});
    }, delay);
    (timer as { unref?: () => void }).unref?.();
    vendor.retry = timer;
  }

  private stopRetry(): void {
    if (this.vendor.retry) clearTimeout(this.vendor.retry);
    this.vendor.retry = null;
  }

  /** Make every vendor whose listing failed owed by the next read, at once. */
  private retryFailedListings(): void {
    for (const failed of Object.values(this.vendor.failed)) failed.at = 0;
  }

  /**
   * Be told when the timer asked a failed vendor again and the catalogs
   * changed, so a surface that runs this resolver in its own process draws it
   * without a click; a daemon's clients read again on their own. Returns the
   * unsubscribe.
   */
  onVendorRetry(listener: () => void): () => void {
    this.shared.listeners.add(listener);
    return () => { this.shared.listeners.delete(listener); };
  }

  /**
   * Per-provider failures from the most recent `pickerOptions()` fetch, keyed
   * by provider id. Empty when every configured provider's catalog loaded (or
   * before the first fetch). Surfaces consume this to flag a provider whose
   * key/endpoint is set but whose catalog could not be reached.
   */
  getDiscoveryErrors(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.vendor.failed).map(([provider, failed]) => [provider, failed.error]));
  }

  /**
   * For each vendor in {@link getDiscoveryErrors} whose last list is offered
   * meanwhile, when that list was fetched (ms since the epoch), so a surface
   * says the list is stale and since when.
   */
  getStaleListings(): Record<string, number> {
    return Object.fromEntries(Object.entries(this.vendor.failed).flatMap(([provider, failed]) => (failed.stale ? [[provider, failed.stale.loadedAt]] : [])));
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
    return Object.fromEntries(Object.entries(this.discovery.whyPlannerUnlisted()).map(([runner, { why, refused, catalog, vendor }]) => (
      [runner, why === 'no-list' && vendor ? noModelListMessage(vendor) : this.wordUnlisted(runner, why, refused, catalog)]
    )));
  }

  private wordUnlisted(runner: string, why: UnlistedReason, refused?: string, catalog?: RunnerKeyCatalogFailure): string {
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

  /**
   * The user's Retry or Refresh: forget every runner catalog, each
   * workspace's included, and make every vendor whose listing failed owed at
   * once, so the next read asks it again (#304 F1). A vendor list that loaded
   * stays.
   */
  refreshRunnerModels(): void {
    for (const discovery of this.runnerCatalogs()) discovery.clear();
    this.retryFailedListings();
  }

  /**
   * The models a pick for `provider` is judged against: a harness planner's
   * own runner catalog, or its vendor's own picker options (ADR-0009). Discovered
   * if not held. Never throws: a catalog that cannot be had is empty.
   */
  async plannerCatalog(provider: PlannerBackendId): Promise<PlannerModelCandidate[]> {
    const runner = runnerForProvider(provider);
    if (runner) return plannerCatalogOf(provider, { modelsByRunner: await this.modelsForRunners([runner]) });
    return plannerCatalogOf(provider, { vendorOptions: await this.pickerOptions().catch(() => []) });
  }

  /** {@link plannerCatalog} from what is already held, so a cold catalog is empty; never discovers. */
  cachedPlannerCatalog(provider: PlannerBackendId): PlannerModelCandidate[] {
    const runner = runnerForProvider(provider);
    if (runner) return plannerCatalogOf(provider, { modelsByRunner: { [runner]: this.getCachedRunnerModels(runner) } });
    return plannerCatalogOf(provider, { vendorOptions: this.getCachedPickerOptions() });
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
   * What a call comes to at its model's list price, for a usage record whose
   * reporter stated no cost. Reads what is already held, like
   * {@link contextWindowFor}.
   */
  listPriceOf(call: PricedCall): number | undefined {
    return listPriceOf(call, { baseUrlOf: (provider) => this.config.getProviderBaseUrl(provider) });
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

  /**
   * Forget what a change has made untrue: every catalog, the vendor ones and
   * each runner environment's, or with `vendors` only those vendors' lists,
   * their built-in runners, and the agents whose key route can be handed one of
   * their keys. A planner, model or runner choice changes no catalog, so it
   * never calls this; a key or endpoint change names its vendor.
   */
  invalidate(changed?: { vendors: readonly AiProvider[] }): void {
    // Nothing changed, so nothing is owed and a load under way stays good.
    if (changed?.vendors.length === 0) return;
    const vendor = this.vendor;
    vendor.generation++;
    vendor.load = null;
    vendor.settled = false;
    if (!changed) {
      this.refreshRunnerModels();
      vendor.lists = {};
      vendor.failed = {};
      vendor.options = null;
      this.stopRetry();
      // Owed again, not deleted: a refresh while offline still offers the last list (#310 F3).
      if (!this.fetchImpl) ModelCatalog.expire();
      return;
    }
    const { vendors } = changed;
    for (const provider of vendors) {
      delete vendor.lists[provider];
      delete vendor.failed[provider];
      if (!this.fetchImpl) ModelCatalog.clearCache(provider);
    }
    if (Object.keys(vendor.failed).length === 0) this.stopRetry();
    vendor.options = Object.keys(vendor.lists).length + Object.keys(vendor.failed).length > 0 ? this.vendorOptions() : null;
    const reached = this.registry.list().map((entry) => entry.manifest).filter((manifest) => vendors.some((provider) => listsFromVendor(manifest, provider)));
    for (const discovery of this.runnerCatalogs()) for (const manifest of reached) discovery.forget(manifest.name);
  }
}

/** Whether a change to `provider`'s key or endpoint can change what `manifest`'s runner lists: its own built-in runner, an agent whose key route or credential hook is handed the key, or one that lists with the key itself. */
function listsFromVendor(manifest: RunnerManifest, provider: AiProvider): boolean {
  if (inProcessProvider(manifest) === provider) return true;
  const discovery = manifest.modelDiscovery;
  if (discovery.acp?.keyRoute?.reachesVendor?.(provider)) return true;
  if (discovery.acp?.credentials?.reachesVendor?.(provider)) return true;
  const keyVariables = keyVariablesOf(VENDORS[provider]);
  return discovery.apiDiscovery?.auth.some((method) => method.type === 'env' && keyVariables.includes(method.varName)) ?? false;
}
