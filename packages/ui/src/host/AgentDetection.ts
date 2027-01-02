import type { ModelsResponse, RunnersResponse, SettingsResponse } from '@ordewell/core';
import { RUNNER_LABELS, VENDORS, type DaemonRouteId, type RouteBody, type RouteResponse } from '@ordewell/core/plan-utils';
import type { HostToWebview, RunnerMeta } from '../protocol';
import { withinDaemonTime } from './daemonLimit';
import { daemonCall, messageOf, type DaemonRouteParams, type DaemonTransport } from './daemonTransport';
import { CATALOG_POLL_MS, followPendingModels, modelsQuery } from './modelCatalog';
import type { HeldPlannerChoice } from './plannerChoice';
import type { HeldRunnerList } from './runnerChoice';
import { plannerBackendsFor, plannerRunnerFor } from './plannerBackends';

/**
 * Long enough for a daemon to probe every agent's CLI and its login on a
 * loaded machine; past it the chat says detection failed and offers Retry
 * rather than drawing "Detecting coding agents…" for good.
 */
export const DETECTION_TIMEOUT_MS = 20_000;

/**
 * While the catalog names a vendor whose list failed, or could not be read at
 * all, it is read again on its own after this long, doubling each time up to
 * {@link VENDOR_REREAD_CAP_MS}: the daemon asks the vendor again on that read,
 * so a list that failed before the network was up fills without a click.
 */
export const VENDOR_REREAD_MS = 15_000;
export const VENDOR_REREAD_CAP_MS = 5 * 60_000;

/** Whether `id` is an API vendor, which a planner in effect can be. */
function isVendor(id: string | undefined): id is keyof typeof VENDORS {
  return id !== undefined && Object.hasOwn(VENDORS, id);
}

function isRunners(data: unknown): data is RunnersResponse {
  return typeof data === 'object' && data !== null && Array.isArray(Reflect.get(data, 'runners'));
}

function runnerMeta(data: RunnersResponse): RunnerMeta[] {
  return data.runners.map((entry) => ({
    id: entry.id,
    displayName: entry.name || RUNNER_LABELS[entry.id] || entry.id,
    enabled: entry.enabled !== false,
    ...(entry.readiness ? { readiness: entry.readiness } : {}),
    ...(entry.perToken ? { perToken: true } : {}),
  }));
}

/** Whether who is installed, startable or signed in differs from `drawn`; an agent still being asked is no change. */
function agentsChanged(drawn: RunnersResponse['runners'], found: RunnersResponse): boolean {
  const state = (row: RunnersResponse['runners'][number] | undefined) => row && `${row.usable !== false} ${row.auth?.state}`;
  const pending = new Set<string>(found.pendingRunners);
  const ids = new Set([...drawn, ...found.runners].map((row) => row.id));
  return [...ids].some((id) => !pending.has(id) && state(drawn.find((row) => row.id === id)) !== state(found.runners.find((row) => row.id === id)));
}

/** API planners whose credentials or endpoint a changed environment key can affect. */
function providersForChangedKeys(keys: readonly string[]): Set<string> {
  const changed = new Set(keys);
  return new Set(Object.values(VENDORS)
    .filter((vendor) => [vendor.apiKeyEnvVar, ...vendor.detectEnvVars, vendor.baseUrlEnvVar]
      .some((key) => key !== undefined && changed.has(key)))
    .map((vendor) => vendor.id));
}

/**
 * Which coding agents and planners this machine has, read from the app's own
 * daemon. It belongs to the workspace, not to a session: a held, joined or
 * reconnecting session changes nothing about which agents are installed, so
 * each detection resolves, within {@link DETECTION_TIMEOUT_MS}, to the list or
 * to a failure the chat shows with Retry.
 *
 * The three reads land independently, each answered by the daemon within its
 * bound: an agent whose probe is slower is named pending, and read again for
 * on its own, so a slow machine shows what has answered rather than a failed
 * detection. The runner list alone decides who can
 * plan without a key, so the planners are drawn the moment it names a usable
 * agent; the model catalog, which waits on every agent listing its models,
 * names the configured vendors, and until it has answered a list with no
 * agent is held back rather than drawn as "nothing can plan". The daemon
 * answers the catalog without waiting for a slow runner, whose models are
 * read for as they come.
 */
export class AgentDetection {
  private run = 0;
  /** Set while a failed detection waits for the daemon to be back, to try once more on its own. */
  private offStatus: (() => void) | null = null;
  /** The newest detection, settled once its reads are. */
  private detecting: Promise<unknown> = Promise.resolve();
  /** Current-runner/settings reads, without waiting for models.list. */
  private plannerDrawing: Promise<unknown> = Promise.resolve();
  /** The run of a detection that shows its loading and failure, while it is out: one that overtakes it must show them too. */
  private shownRun = 0;
  /** The open session's settings as last answered, the base a planner model held for a new session is read against. */
  private settings: SettingsResponse | null = null;
  /** The runner list last drawn, with the read it came from, so a list held for a new session can be drawn over it again. */
  private runnersDrawn: { run: number; sessionId: string | undefined; data: RunnersResponse } | null = null;
  /**
   * The vendors the catalog last named, drawn again over every later read until
   * its answer replaces them: a planner pick or a settings change asks the
   * runner list first, and a planner list built before the catalog answers
   * would leave the API-key planners out of the pill bar for that while.
   */
  private knownProviders: ModelsResponse['providers'] | null = null;
  /** Each runner's models as the catalog last drawn them, so a task moved to one with none drawn says it is loading. */
  private drawnModels: ModelsResponse['modelsByRunner'] = {};
  /** The session `settings` was read for, so a read of the same session may wait for its own answer rather than draw the planner without it. */
  private settingsFor: string | undefined | null = null;
  /** The planner the pickers last drew, which a pick that moved it also moves the model for. */
  private drawnProvider: string | null = null;
  /**
   * Set by a read after a change that may have moved a key, until a catalog
   * answers: a read that overtakes it, a pick's among them, inherits the
   * change rather than draw the vendors last known as usable again.
   */
  /** Providers affected by a key change stay drawn only as unavailable until a current catalog answers. */
  private blockedProviders = new Set<string>();
  /** A key-change hold also publishes its filtered provider list when no runner is usable. */
  private keysMoved = false;
  /** The read again a vendor list that failed is owed, and how long the next one waits. */
  private vendorReread: { timer: ReturnType<typeof setTimeout> | null; delay: number } = { timer: null, delay: VENDOR_REREAD_MS };
  /** Whether the catalog last drawn named a vendor whose list failed, or could not be read: focus reads it again then. */
  private vendorListingFailed = false;

  /** A {@link look} is out. */
  private looking = false;

  /** The open session's settings as the last read answered, null before one has. */
  get lastSettings(): SettingsResponse | null {
    return this.settings;
  }

  constructor(
    private readonly transport: DaemonTransport,
    private readonly workspace: string,
    private readonly emit: (msg: HostToWebview) => void,
    private readonly timeoutMs = DETECTION_TIMEOUT_MS,
    /** The session whose settings answer, so the Run block and the planner pickers show that session's values (ADR-0085). */
    private readonly sessionId?: () => string,
    private readonly pollMs = CATALOG_POLL_MS,
    /** The pick a new session holds before its first message, shown over the daemon's default; null once the session is the daemon's. */
    private readonly held?: () => HeldPlannerChoice | null,
    /** The runner list a new session holds before its first message, shown over the daemon's default (ADR-0086). */
    private readonly heldRunners?: () => HeldRunnerList | null,
  ) {}

  private call<Id extends DaemonRouteId>(route: Id, params?: DaemonRouteParams, body?: RouteBody<Id>): Promise<RouteResponse<Id>> {
    return daemonCall(this.transport, route, params, body);
  }

  private within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    return withinDaemonTime(this.transport, promise, ms, `the daemon did not list ${what} within ${Math.round(ms / 1000)} s`);
  }

  /** The pills as the daemon listed them, with a new session's held list in place of the default. */
  private runnerRows(data: RunnersResponse): RunnerMeta[] {
    const rows = runnerMeta(data);
    return this.heldRunners?.()?.shownOn(rows) ?? rows;
  }

  private emitRunners(data: RunnersResponse): void {
    this.emit({ type: 'setRunners', runners: this.runnerRows(data), ...(data.platform ? { platform: data.platform } : {}) });
  }

  /**
   * Draw the last list again, after a toggle held for a new session: no
   * daemon frame says it changed. A list read for a session left since is
   * not drawn; that session's own read does it.
   */
  showRunners(): void {
    const drawn = this.runnersDrawn;
    if (drawn && drawn.run === this.run) this.emitRunners(drawn.data);
  }

  /**
   * Whether the pills show `sessionId`'s whole list as it stands: not before
   * its first answer, not while a session left's or one from before a change
   * is still drawn, and not while an agent still being probed is missing.
   */
  showsRunnersOf(sessionId: string): boolean {
    const drawn = this.runnersDrawn;
    return drawn?.run === this.run && drawn.sessionId === sessionId && !drawn.data.pendingRunners?.length;
  }

  /** The planner model the pickers show: a held pick's over the catalog's, which answers for the daemon's default. */
  private plannerModel(catalogModel: string): string {
    const held = this.held?.();
    if (!held?.current) return catalogModel;
    return this.settings ? held.shownOn(this.settings).orchestratorModel : held.current.model ?? catalogModel;
  }

  /**
   * Read the catalog again on its own while it names a vendor whose list
   * failed (or could not be read), backing off to {@link VENDOR_REREAD_CAP_MS};
   * a catalog with every list loaded ends it and resets the wait.
   */
  private vendorListing(failed: boolean): void {
    this.vendorListingFailed = failed;
    const reread = this.vendorReread;
    if (reread.timer) clearTimeout(reread.timer);
    reread.timer = null;
    if (!failed) {
      reread.delay = VENDOR_REREAD_MS;
      return;
    }
    const delay = reread.delay;
    reread.delay = Math.min(delay * 2, VENDOR_REREAD_CAP_MS);
    reread.timer = setTimeout(() => {
      reread.timer = null;
      void this.reread().catch(() => undefined);
    }, delay);
  }

  /** The window came to the front: a vendor list that failed is read again at once, as a picker opening would. */
  windowFocused(): void {
    if (!this.vendorListingFailed) return;
    void this.reread().catch(() => undefined);
  }

  /** Stop reading on its own: the window is closing. */
  dispose(): void {
    if (this.vendorReread.timer) clearTimeout(this.vendorReread.timer);
    this.vendorReread.timer = null;
  }

  /** Draw a catalog the daemon answered, here or to another reader of this window's. */
  showCatalog(models: ModelsResponse): void {
    // A daemon that answers without the field names no vendor, rather than breaking every later draw.
    this.knownProviders = models.providers ?? [];
    this.drawnModels = models.modelsByRunner;
    this.emit({ type: 'setModels', models: models.models });
    this.emit({ type: 'setModelsByRunner', modelsByRunner: models.modelsByRunner });
    this.emit({ type: 'setModesByRunner', modesByRunner: models.modesByRunner });
    this.emit({ type: 'setModelOptions', modelOptions: models.orchestratorModels ?? [] });
    this.emit({ type: 'setModelConfig', modelConfig: { orchestrator: this.plannerModel(models.orchestratorModel) } });
    this.vendorListing(Object.keys(models.providerErrors ?? {}).length > 0);
    this.emit({
      type: 'setModelDiscoveryErrors',
      errors: models.providerErrors ?? {},
      stale: models.providerStale ?? {},
      runnerErrors: models.runnerErrors ?? {},
      plannerErrors: models.plannerErrors ?? {},
    });
    this.emit({ type: 'modelDiscovery', state: models.pendingRunners?.length ? 'loading' : 'ready' });
  }

  /**
   * A task moved to `runner`: its models are read again, so the task's picker
   * shows that runner's list as soon as the daemon has it — what the daemon
   * holds first, then, while the runner lists nothing, a read that asks it,
   * followed while it is still being asked. The picker says it is loading
   * meanwhile. A read for a session the window has left is dropped, and one
   * that fails leaves what is drawn.
   */
  async runnerChosen(runner: string): Promise<void> {
    const sessionId = this.sessionId?.();
    const current = () => sessionId === this.sessionId?.();
    const lists = (byRunner: ModelsResponse['modelsByRunner']) => (byRunner[runner]?.length ?? 0) > 0;
    const read = (cached: boolean) => this.within(this.call('models.list', { ...modelsQuery(this.workspace, false, sessionId), ...(cached ? { cached: '1' } : {}) }), this.timeoutMs, 'its models');
    const loading = () => this.emit({ type: 'modelDiscovery', state: 'loading' });
    try {
      if (!lists(this.drawnModels)) loading();
      const held = await read(true);
      if (!current()) return;
      this.showCatalog(held);
      if (lists(held.modelsByRunner)) return;
      loading();
      const asked = await read(false);
      if (!current()) return;
      this.showCatalog(asked);
      await followPendingModels(asked, { read: () => read(false), current, apply: (models) => this.showCatalog(models), pollMs: this.pollMs });
    } catch {
      if (current()) this.emit({ type: 'modelDiscovery', state: 'ready' });
    }
  }

  /**
   * Read again what is already drawn, as a settings change asks (ADR-0084 M8),
   * this window's own save among them: nothing goes back to loading, so a
   * picker that is open stays so, and a read that fails leaves what is shown.
   * A detection under way is waited out rather than overtaken, since its
   * caller answers once what it read is drawn; `overtake` is a pick, which
   * must not wait out a sweep it has no part in: it draws from what the daemon
   * holds, and a sweep it overtakes still shows its loading and failure.
   * `keys` is a read after a credential or endpoint change: it supersedes an
   * in-flight read, while only affected providers are withheld until its catalog answers.
   */
  async reread({ overtake = false, keys = false, changedKeys, plannerDrawn }: { plannerDrawn?: () => void; overtake?: boolean; keys?: boolean; changedKeys?: readonly string[] } = {}): Promise<void> {
    if (keys) {
      this.keysMoved = true;
      const affected = changedKeys === undefined ? this.knownProviders ?? [] : [...providersForChangedKeys(changedKeys)];
      for (const provider of affected) this.blockedProviders.add(provider);
      overtake = true;
    }
    if (overtake) {
      await this.detect({ quiet: this.shownRun === 0, cached: true, ...(plannerDrawn ? { plannerDrawn } : {}) });
      return;
    }
    for (let waited: Promise<unknown> | null = null; waited !== this.detecting;) {
      waited = this.detecting;
      await waited;
    }
    await this.detect({ quiet: true, ...(plannerDrawn ? { plannerDrawn } : {}) });
  }

  /**
   * Detect again; a detection still under way is overtaken, its late answers
   * dropped. `refresh` is the user asking: the daemon then asks every runner
   * for its models again rather than answering from what it holds.
   */
  detect(options: { refresh?: boolean; quiet?: boolean; cached?: boolean; session?: boolean; plannerDrawn?: () => void } = {}): Promise<void> {
    const detection = this.read(options);
    this.detecting = detection.catch(() => undefined);
    return detection;
  }

  /**
   * Whether an agent was installed, removed, signed in or out since the list
   * last drawn, asked of the daemon afresh and drawn only if so: the first
   * screen asks every few seconds, and nothing on it should move until then. A
   * look that fails says nothing, since the next one asks again.
   */
  async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      await this.settled();
      const found = await this.within(this.call('runners.list', { workspace: this.workspace, partial: '1' }), this.timeoutMs, 'its coding agents');
      if (!isRunners(found) || !agentsChanged(this.runnersDrawn?.data.runners ?? [], found)) return;
      await this.detect({ quiet: true });
    } catch {
      // Asked again soon.
    } finally {
      this.looking = false;
    }
  }

  /**
   * The window moved to another session: its planner, model and effort are
   * read for it, overtaking a read made for the last one, which must not
   * paint this session with that one's choice. A first detection still out
   * is overtaken by one that shows its loading and failure as it would have.
   */
  sessionChanged(): Promise<void> {
    return this.detect({ quiet: this.shownRun === 0, session: true });
  }

  /**
   * The runners `sessionId`'s list has on, read whole: unlike the pills'
   * partial read, a runner whose probe is still out is in it with its state.
   * Null when the daemon does not answer in time.
   */
  async enabledRunners(sessionId: string): Promise<string[] | null> {
    try {
      const answer = await this.within(this.call('runners.list', { workspace: this.workspace, sessionId, cached: '1' }), this.timeoutMs, 'its coding agents');
      return isRunners(answer) ? answer.runners.filter((row) => row.enabled !== false).map((row) => row.id) : null;
    } catch {
      return null;
    }
  }

  /**
   * Settles once the detection under way has read what it went for: after a
   * switch, the new session's planner. A pick built on what the pickers show
   * waits for it, so it never takes the session left's planner as its own.
   */
  async settled(): Promise<void> {
    for (let waited: Promise<unknown> | null = null; waited !== this.detecting;) {
      waited = this.detecting;
      await waited;
    }
  }

  /** Wait for the planner choice inputs, not a potentially slow model catalog. */
  async plannerSettled(): Promise<void> {
    for (let waited: Promise<unknown> | null = null; waited !== this.plannerDrawing;) {
      waited = this.plannerDrawing;
      await waited;
    }
  }

  private async read({ refresh = false, quiet = false, cached = quiet, session = false, plannerDrawn }: { refresh?: boolean; quiet?: boolean; cached?: boolean; session?: boolean; plannerDrawn?: () => void }): Promise<void> {
    const run = ++this.run;
    const keyChangePending = this.keysMoved;
    const sessionId = this.sessionId?.();
    // The settings and the catalog's planner model are the session's own: an answer read for one the window left is dropped.
    const current = () => run === this.run && sessionId === this.sessionId?.();
    if (!quiet) this.shownRun = run;
    this.offStatus?.();
    this.offStatus = null;
    if (!quiet) {
      this.emit({ type: 'agentDetection', state: 'detecting' });
      this.emit({ type: 'modelDiscovery', state: 'loading' });
    }
    const settingsQuery = { workspace: this.workspace, ...(sessionId ? { sessionId } : {}) };
    let runners: RunnersResponse | null = null;
    // Keep unaffected vendors drawn. A changed provider is withheld until the
    // current generation answers, so a removed key can never look usable.
    let providers: ModelsResponse['providers'] = (this.knownProviders ?? []).filter((provider) => !this.blockedProviders.has(provider));
    let settings: SettingsResponse | null = null;
    let catalogSettled = false;

    // A session whose planner was read before keeps it drawn until this read's own answer, rather than draw the list with no planner chosen.
    const awaitingSettings = this.settings !== null && this.settingsFor === sessionId;
    let settingsSettled = false;
    let plannerDrawnNotified = false;
    const markPlannerDrawn = () => {
      if (plannerDrawnNotified) return;
      plannerDrawnNotified = true;
      plannerDrawn?.();
    };
    const publish = () => {
      if (!runners || !current()) return;
      if (!settings && awaitingSettings && !settingsSettled) return;
      // Until a catalog has named the vendors, the planner in effect stays
      // drawn when it is one: the daemon plans with it on its saved key, and a
      // catalog still loading or failed must not take its pill away (#304 F5).
      const inEffect = this.knownProviders === null && isVendor(settings?.aiProvider) && !this.blockedProviders.has(settings.aiProvider) ? [settings.aiProvider] : [];
      const shownProviders = [...new Set([...providers, ...inEffect])];
      const backends = plannerBackendsFor(runners.runners, shownProviders);
      if (!catalogSettled && !keyChangePending && !backends.some((b) => b.usable)) {
        // A quiet settings reread must not clear its known vendors before the catalog answers.
        if (quiet) this.emit({ type: 'setConfiguredProviders', providers: shownProviders });
        return;
      }
      const held = this.held?.();
      const shown = settings && held ? held.shownOn(settings) : settings;
      const provider = shown?.aiProvider ?? held?.current?.provider ?? '';
      // A harness planner's models come from its own runner's catalog, so the
      // chat needs the runner, not only the provider id (ADR-0009).
      const runner = plannerRunnerFor(provider, backends);
      this.emit({ type: 'setConfiguredProviders', providers: shownProviders });
      this.emit({
        type: 'setPlannerBackends',
        backends,
        provider,
        ...(runner ? { runner } : {}),
        ...(shown?.plannerThinkingEffort ? { effort: shown.plannerThinkingEffort } : {}),
        // The daemon's word on a found key it does not plan with (ADR-0076), for the first screen.
        ...(shown?.unusedPlanningKey ? { unusedPlanningKey: shown.unusedPlanningKey } : {}),
      });
      // The catalog answered with the default's model, which a held pick replaces; so does a pick that moved the planner, until the catalog says it.
      if (shown && (held?.current || (this.drawnProvider !== null && this.drawnProvider !== provider))) {
        this.emit({ type: 'setModelConfig', modelConfig: { orchestrator: shown.orchestratorModel } });
      }
      this.drawnProvider = provider;
      if (settings || settingsSettled) markPlannerDrawn();
    };

    // `partial` so one slow agent's probe cannot hold the list past this window's bound.
    // The enabled flags are the session's own list (ADR-0086), so the read names it as the settings read does.
    const readRunners = (cached: boolean) => this.within(this.call('runners.list', { ...settingsQuery, ...(cached ? { cached: '1' } : {}), partial: '1' }), this.timeoutMs, 'its coding agents')
      .then((answer) => {
        if (!isRunners(answer)) throw new Error('the daemon answered without a runner list');
        return answer;
      });
    const applyRunners = (data: RunnersResponse, last = false) => {
      if (!current()) return;
      // An empty list while every agent is still probed would read as none
      // installed: the chat keeps detecting until one answers, or the last read.
      if (!last && data.runners.length === 0 && data.pendingRunners?.length) return;
      runners = data;
      this.runnersDrawn = { run, sessionId, data };
      this.emitRunners(data);
      publish();
    };
    // Detached from the detection, which has its answer: the slow agents land on their own.
    const followRunners = async (first: RunnersResponse) => {
      let last = first;
      await followPendingModels(first, {
        read: () => readRunners(true),
        current,
        apply: (data) => { last = data; applyRunners(data); },
        pollMs: this.pollMs,
      });
      if (!runners) applyRunners(last, true);
    };
    const runnersFailed = (error: unknown) => {
      // A list already drawn stays: only a detection with nothing to show has failed.
      if (!current() || runners || quiet) return;
      this.emit({ type: 'agentDetection', state: 'failed', error: messageOf(error) });
    };
    // A settings change probes no agent anew: the daemon's list as it stands says which are switched on.
    const listed = readRunners(cached).then((data) => {
      applyRunners(data);
      if (data.pendingRunners?.length) void followRunners(data).catch(runnersFailed);
    });
    const readCatalog = (again: boolean) => this.within(this.call('models.list', modelsQuery(this.workspace, again, sessionId)), this.timeoutMs, 'its models');
    const applyCatalog = (models: ModelsResponse) => {
      this.keysMoved = false;
      this.blockedProviders.clear();
      this.showCatalog(models);
      providers = this.knownProviders ?? [];
    };
    const catalogFailed = (error: unknown) => {
      if (!current()) return;
      // Read again on its own, as a vendor list that failed is: a daemon still starting answers later.
      this.vendorListing(true);
      if (!quiet) this.emit({ type: 'modelDiscovery', state: 'failed', error: messageOf(error) });
      // On a failed key-change read, keep unaffected providers and keep affected
      // ones withheld; a later current catalog is the only thing that clears the hold.
    };
    // Detached from the detection, which has its answer: the slow runners land on their own.
    const followCatalog = async (first: ModelsResponse) => {
      await followPendingModels(first, {
        read: () => readCatalog(false),
        current,
        apply: (models) => { applyCatalog(models); publish(); },
        pollMs: this.pollMs,
      });
      // A runner's readiness was read while it was still being asked; the first
      // read lands before this one, so it cannot overwrite it.
      await listed.catch(() => {});
      if (!current()) return;
      const answer = await readRunners(true);
      applyRunners(answer);
      if (answer.pendingRunners?.length) await followRunners(answer);
    };
    const catalog = readCatalog(refresh)
      .then((models) => {
        if (!current()) return;
        applyCatalog(models);
        // A Detect again has every runner asked anew while the runner list is read.
        if (refresh || models.pendingRunners?.length) void followCatalog(models).catch(catalogFailed);
      })
      .catch(catalogFailed)
      .finally(() => { catalogSettled = true; publish(); });
    const chosen = this.within(this.call('settings.get', settingsQuery), this.timeoutMs, 'its settings')
      .then((data) => {
        if (!current()) return;
        settings = data;
        this.settings = data;
        this.settingsFor = sessionId;
        this.emit({ type: 'setModelAllowlist', allowlist: data.modelAllowlist ?? {} });
        // The chat's Settings panel draws its Run block from this: the open
        // session answers with its own values, and a daemon that answers
        // without a run (an old fake) leaves the block closed.
        if (data.run && typeof data.run === 'object') {
          this.emit({
            type: 'setRunSettings',
            autonomous: data.autonomousMode,
            run: data.run,
            maxParallel: data.maxParallel,
            delegationOffered: data.delegationOffered === true,
            delegationPending: data.delegationPending === true,
          });
        }
        publish();
      })
      .catch((error: unknown) => {
        // The planner it held back is drawn without it, as a first read draws it.
        settingsSettled = true;
        publish();
        throw error;
      });

    this.plannerDrawing = Promise.allSettled([listed, chosen]).then(markPlannerDrawn);
    const [found, , read] = await Promise.allSettled([listed, catalog, chosen]);
    if (this.shownRun === run) this.shownRun = 0;
    // A failed runners/settings read still answers the planner wait, without the catalog.
    markPlannerDrawn();
    if (!current()) return;
    // After a switch the pickers still show the session left's planner, so a
    // read that failed is said, however quiet, rather than left to pass for this one's.
    if (session && read.status === 'rejected') {
      this.emit({ type: 'showError', error: `Could not read this session's planner, so the planner shown may be another session's: ${messageOf(read.reason)}` });
    }
    if (found.status === 'rejected' && !quiet) {
      // The chat leaves "Loading…" on this, to show the failure.
      this.emit({ type: 'setConfiguredProviders', providers });
      this.emit({ type: 'agentDetection', state: 'failed', error: messageOf(found.reason) });
      // A daemon that was away or restarting is the common cause: once the
      // transport says it is connected again the answer is likely there, so
      // the person need not find Retry for it.
      this.offStatus = this.transport.onStatus((status) => {
        if (status.state === 'connected' && run === this.run) void this.detect();
      });
    }
  }
}
