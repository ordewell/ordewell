import { spawn as nodeSpawn } from 'child_process';
import { randomUUID } from 'crypto';
import { homedir } from 'os';
import { resolve, sep } from 'path';
import { WebSocket } from 'ws';
import {
  AccountLimitMonitor,
  traceSettings,
  accountEnv,
  accountSignIn,
  accountRunnerLabel,
  addRunnerAccount,
  findRunnerAccount,
  listRunnerAccounts,
  removeRunnerAccount,
  renameRunnerAccount,
  RunnerAccountError,
  runnerAccountSupport,
  RUNNER_LABELS,
  accountRunners,
  type AccountChangeResponse,
  type AccountLoginResponse,
  type AccountsChangedFrame,
  type CancelPlanningResponse,
  type PlannerQueueFrame,
  type PlanSender,
  DISCONNECTED_CLOSE_CODE,
  thisMachine,
  type ConnectedMachine,
  type MachineIdentity,
  type PresenceFrame,
  type SettingsChangedFrame,
  type SessionsChangedFrame,
  type LeftoversSweptFrame,
  type LeftoverSweepResult,
  type IWorktreeIsolation,
  LeftoverSweep,
  findLastGoal,
  type LastGoal,
  type AccountsResponse,
  type AddAccountRequest,
  type RunnerAccount,
  type RunnerAccountEntry,
  runnerAccountLimitCollectors,
  assignedRunnerOf,
  flattenTasks,
  type AccountLimitCollector,
  type AccountLimitsFrame,
  Session,
  createSession,
  type ConversationCompaction,
  type ChildTreeFrame,
  type ConversationFork,
  type ConversationRewind,
  type RunView,
  type SessionMessage,
  type SessionNotice,
  type SessionRuntimeSettings,
  type SessionFrame,
  type ApprovalRequestMessage,
  type StreamStamp,
  ModelResolver,
  RunnerRegistry,
  removedPluginNotice,
  RunnerInstallation,
  listSessions,
  hasSavedSession,
  type KnownProject,
  loadSession,
  appendUserAction,
  processLeaseHost,
  type SessionLease,
  SessionHeldError,
  leaseFile,
  readLeaseRecord,
  processAlive,
  keepDeletionClock,
  describeHolder,
  type SessionLeaseRecord,
  savedRunLooksLive,
  needsYou,
  planProgressCount,
  type SessionListEntry,
  deleteSession,
  reclaimContainers,
  changeContainers,
  containerStatus,
  type ContainerChange,
  type ContainerChangeResponse,
  type ContainerStatus,
  type DockerCli,
  SettingsService,
  sessionRuntimeSettings,
  type GlobalRunSettings,
  type PlanState,
  type LegacyPlanState,
  type IsolationRemoval,
  type IsolationRun,
  migratePlanState,
  type RunnerId,
  type RunnerUsability,
  type DiscoveredModel,
  type OrchestratorOption,
  type ModelsResponse,
  type RunnersResponse,
  type SettingsResponse,
  delegationOffered,
  type SettingsUpdateResponse,
  SessionNotFoundError,
  runnerModesFrom,
  configuredProviders,
  assertWorkspaceExists,
  PlannerModelMemory,
  PlannerChangeApplier,
  admitSettingsEnv,
  PROVIDER_CREDENTIAL_ENV,
  vendorsOfEnvKeys,
  removesCredential,
  forgetSignedOutRunnerAuth,
  recheckRunnerSignIn,
  refuseBlockedPick,
  RunnerNotReadyError,
  runnerReadiness,
  unlistedRunnerMessage,
  type RunnerRecheck,
  type PlannerBackendId,
  type PlannerModelCandidate,
  type PlannerChangeHost,
  type PlannerChoiceStore,
  type PlannerSelectionChange,
  type PlannerSelectionResult,
  StructuredRunner,
  CodexSandboxAvailability,
  detectInstalledPlanner,
  installedPlannerAnswered,
  installedPlannerDetected,
  PlannerNotReadyError,
  PlannerTurnDiscardedError,
  PlannerTurnStoppedError,
  type LeaseHost,
  workspaceEnvOf,
  createIsolationPreview,
  createWorktreeIsolation,
  discardChildRuns,
  unmergedChildPlans,
  type UnmergedChildPlan,
  refusedRunLine,
  savedRunFault,
  type IIsolationPreview,
  type IsolationPreview,
  inProcessProvider,
  runnerPlans,
  watchSessionList,
  samePlannerChoice,
  sameRunnerList,
  setOrdewellEnv,
  isVendorModelFor,
  runnerForProvider,
  type SessionPlannerChoice,
} from '@ordewell/core';
import { ChildStreams } from './childStreams';
import { StreamSequence } from './streamSequence';
import { HeldStreams, SLOW_SOCKET_BYTES } from './heldStream';
import { frameForPhone } from '../phone/lightCopy';
import { WebConfig, type PlannerPick } from '../adapters/WebConfig';
import { daemonPlannerChoice, PLANNER_CHOICE_ENV } from '../adapters/daemonPlannerChoice';
import { sessionPlannerChoice } from '../adapters/sessionPlannerChoice';
import { PlannerFallback } from '../adapters/plannerFallback';
import { hasSessions, knownProjects } from '../utils/projects';
import { scanWorkspaces as scanWorkspacesImpl } from '../utils/workspaceScanner';
import { isSavedCredential, SAVED_CHOICE_ENV, saveChoices, saveCredentials } from '../utils/savedCredentials';
import { PoolFileSystem } from '../adapters/PoolFileSystem';
import { PoolAwareRunner } from '../adapters/PoolAwareRunner';
import type { ClientSurface, GeneratePlanOptions, RunnerRegistry as CoreRunnerRegistry, IRunner, SessionSignIn } from '@ordewell/core';

/** A fork the pool has adopted: addressable at once, its plan read back from the file it was written to. */
export interface AdoptedFork {
  sessionId: string;
  goal: string;
  plan: LegacyPlanState;
}

/**
 * A load for a session id this daemon already holds open for another
 * workspace. The pool keeps one session per id, so adopting this one would
 * stop the other's run or planner turn and take its place.
 */
export class SessionOpenElsewhereError extends Error {
  constructor(sessionId: string, workspace: string) {
    super(`Session "${sessionId}" is open in this daemon for ${workspace}. Close it there before opening this workspace's copy.`);
    this.name = 'SessionOpenElsewhereError';
  }
}

/**
 * A new planning conversation asked for under the id of a session saved in its
 * workspace that this daemon does not hold, as a window does whose first turn
 * died with the daemon. Planned anew, the saved goal and plan would be
 * replaced, and the message still waiting in it would never reach the planner:
 * the session is loaded and continued instead.
 */
export class SessionExistsError extends Error {
  constructor(sessionId: string) {
    super(`Session "${sessionId}" is saved already. Open it to continue it.`);
    this.name = 'SessionExistsError';
  }
}

/**
 * The installation checks a host supplies the pool. `refresh` is optional so a
 * test may hand in only the two probes; the real `RunnerInstallation` always
 * has it, and a refresh then re-probes a CLI installed since the last look.
 */
type RunnerInstall = Pick<RunnerInstallation, 'filterInstalled' | 'plannerUsability' | 'runnerUsability'> & Partial<Pick<RunnerInstallation, 'refresh' | 'recheck'>>;

/** `work`'s answer, or none once `ms` have passed; the work runs on either way. */
async function withinTime<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); });
  // A failure after the answer has gone is nobody's to await.
  work.catch(() => undefined);
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export interface OrchestratorPoolDeps {
  /** Inject acquisition boundaries without reading real accounts in host lifecycle tests. */
  accountLimitCollectors?: (workspace: string) => readonly AccountLimitCollector[];
  /**
   * Where every plan's tasks run (ADR-0018), shared across sessions behind
   * each plan's `PoolAwareRunner`. Defaulted to a real one; tests inject a fake.
   */
  runner?: IRunner;
  /**
   * Overrides the pool's own `ModelResolver`. Left undefined, behavior is
   * unchanged; tests inject one built with fake exec/fetch impls so a
   * planner-switch catalog lookup can be seeded without spawning real CLIs.
   */
  modelResolver?: ModelResolver;
  /** Overrides the docker CLI a containers status or change asks; tests inject one so no engine is needed. */
  dockerCli?: DockerCli;
  /** Overrides the pool's Codex sandbox probe; tests inject one so no real `codex` is started. */
  codexSandbox?: Pick<CodexSandboxAvailability, 'ensure' | 'refresh'>;
  /** Overrides the pool's installation checks; tests inject one so no real agent binary is asked. */
  runnerInstallation?: RunnerInstall;
  /**
   * The host whose leases the pool's sessions hold (ADR-0049); this process's
   * unless a test runs two pools as two hosts.
   */
  leaseHost?: LeaseHost;
  /** The machine doing the work (ADR-0084 M9); this one unless a test names another. */
  machine?: MachineIdentity;
  /**
   * The read-only repository look a surface shows before any run. Defaulted to
   * one built from the daemon's config; tests inject a fake so no real git runs.
   */
  isolationPreview?: IIsolationPreview;
  /**
   * The git the leftovers sweep asks, and how long after a workspace's first
   * socket it starts; the daemon's own config and {@link LEFTOVER_SWEEP_MS}
   * unless a test injects a fake and no wait.
   */
  leftovers?: { isolation?: IWorktreeIsolation; delayMs?: number; forgetMs?: number };
}

/** Who hears what every session held here says, beside its sockets. Called from the middle of a run: it must neither throw nor wait. */
export interface SessionFollower {
  opened(sessionId: string, workspace: string, session: Session): void;
  said(sessionId: string, message: SessionMessage): void;
  /** A phone opened it. */
  phoneOpened(sessionId: string): void;
  closed(sessionId: string): void;
}

/** Long enough for a write and the file watch's report of it to be told once. */
const SETTINGS_TELL_MS = 100;

/** After a workspace opens, long enough for its first reads (the session, its list, the runners) to have been answered. */
const LEFTOVER_SWEEP_MS = 5_000;
/** How long a look for the computer's projects stands for a phone's next request: a screen asks many at once. */
const PROJECTS_STAND_MS = 1_000;

/** What the request that starts a session's first turn may carry for the new session (ADR-0085, ADR-0086). */
export interface SessionStart {
  planner?: SessionPlannerChoice;
  /**
   * The planner the client's environment names, with the model and effort
   * named beside it, no pick: the session plans with them, the default does
   * not follow them, and nothing in them is remembered.
   */
  inheritedPlanner?: SessionPlannerChoice;
  /** Its runner list, as toggled before its first message. */
  enabledRunners?: RunnerId[];
}

/**
 * How long a workspace no socket names stays swept: long enough that a window
 * moving to another session, its old socket closed before the new one opens,
 * is no new open of the workspace.
 */
const LEFTOVER_FORGET_MS = 30_000;

/** Often enough that a daemon left running never leaves a stretch the deletion clock would not count. */
const DELETION_TICK_MS = 12 * 60 * 60 * 1000;

export class OrchestratorPool {
  // A daemon serves several workspaces; login selection must never follow
  // whichever session was opened most recently (ADR-0051).
  private readonly sessionWorkspaces = new Map<string, string>();
  private readonly accountLimits = new Map<string, AccountLimitMonitor>();
  private readonly accountLimitCollectors: (workspace: string) => readonly AccountLimitCollector[];
  private limitsRevision = 0;
  private sessions = new Map<string, Session>();
  private follower: SessionFollower | undefined;
  private clients = new Map<string, Set<WebSocket>>();
  /** The workspace each socket named when it subscribed, judged again whenever a session takes its id. */
  private readonly socketWorkspaces = new WeakMap<WebSocket, string>();
  /** The machine each open socket says it is on, root or child, and when it joined; one that named none is not here. */
  private readonly socketMachines = new Map<WebSocket, ConnectedMachine>();
  /** The sessions other machines are connected to, as last told. */
  private readonly presenceTold = new Map<string, string>();
  /** The machine doing the work: its sockets alone hear who else is connected. */
  readonly machine: MachineIdentity;
  /**
   * This process's broadcast numbering, per session id rather than per
   * Session object: a session replaced under the same id keeps counting up,
   * so a client never mistakes its first broadcast for one of the old
   * session's it already showed. Child plans count on the same sequence,
   * each under its own key.
   */
  private readonly stream = randomUUID();
  private readonly sequence = new StreamSequence(this.stream);
  private readonly held = new HeldStreams((sessionId, workspace, msg) => this.emit(sessionId, workspace, msg));
  /** The sockets behind a relay that counts each frame. */
  private readonly metered = new WeakSet<WebSocket>();
  private readonly childStreams = new ChildStreams(this.sequence, (ws, workspace) => this.hears(ws, workspace), (ws) => this.metered.has(ws));
  private registry: CoreRunnerRegistry = new RunnerRegistry();
  private modelResolver: ModelResolver;
  /** A host that supplied its own resolver answers for every workspace, as a supplied probe does. */
  private suppliedModelResolver: boolean;
  private runnerInstallation: RunnerInstall;
  /**
   * A host that supplied its own probe (a test, or a surface that owns one).
   * Everything else asks {@link installationFor}, which keys a real probe by
   * the workspace whose account it is judging (ADR-0016).
   */
  private suppliedRunnerInstallation: RunnerInstall | undefined;
  private workspaceInstallations = new Map<string, RunnerInstall>();
  private cachedProviderLists: Record<string, string[]> | undefined;
  private settingsService = new SettingsService();
  private settingsWatch: { dispose(): void } | null = null;
  /** The timer behind {@link keepDeletionTime}: a window left open for weeks starts no sweep that would note the time. */
  private deletionTicks: ReturnType<typeof setInterval> | null = null;
  /** Each workspace a socket names, its pins and opens heard from disk: VS Code writes them in its own process. */
  private readonly sessionListWatches = new Map<string, { dispose(): void }>();
  /**
   * The workspaces whose leftovers this daemon has swept, or set out to, since
   * they were opened: once each per open. One no socket has named for
   * {@link LEFTOVER_FORGET_MS} is forgotten, so its next first socket sweeps again.
   */
  private readonly sweptWorkspaces = new Set<string>();
  /** A sweep's wait for the workspace's first reads, by workspace. */
  private readonly leftoverTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** A workspace no socket names any more, by its wait before it is forgotten. */
  private readonly leftoverForgets = new Map<string, ReturnType<typeof setTimeout>>();
  /** A sweep under way, by workspace: the next one waits for it to end. */
  private readonly leftoverSweeps = new Map<string, Promise<void>>();
  private readonly leftoverDeps: { isolation?: IWorktreeIsolation; delayMs?: number; forgetMs?: number };
  private settingsTelling: ReturnType<typeof setTimeout> | null = null;
  /** Keys coalesced into settings_changed; null means a caller could not name them. */
  private settingsChangedKeys: Set<string> | null = new Set();
  private plannerModelMemory = new PlannerModelMemory(this.settingsService);
  /**
   * The model a settings write picked for the default planner choice in this
   * daemon (ADR-0085), and the workspace it was picked in. The environment's model is otherwise inherited, and an agent
   * planning only because detection found it does not plan with an inherited
   * model it cannot be shown to run. The pick is that workspace's: another
   * may name another account, whose catalog judges the model afresh.
   */
  private pickedModel: (PlannerPick & { workspace: string }) | undefined;
  /** Each open session's stand-in while its own planner choice cannot plan (ADR-0085). */
  private readonly plannerFallbacks = new WeakMap<Session, PlannerFallback>();
  /** Sessions planning with the planner their client's environment named, no pick, until one is made in them: the default does not follow them. */
  private readonly inheritedPlanners = new WeakSet<Session>();
  /**
   * The default's move to the session the user last acted in, while it
   * waits for the installed-planner probe (ADR-0085); null when none waits.
   */
  private defaultMove: Promise<void> | null = null;
  /**
   * The default planner choice and Parallel tasks keys whose last save to
   * `~/.ordewell/.env` failed, named on every settings read until a save of
   * that key succeeds: a move by a message, or one made after its write
   * answered, has no answer of its own to name it in.
   */
  private readonly unsavedChoices = new Set<string>();
  /**
   * Every planner change, in every workspace and session, lands after the
   * ones made before it: a session's change writes the default too, and a switch
   * still waiting for its catalog must not write over a pick made while it
   * waited (ADR-0040).
   */
  private readonly plannerChanges = new PlannerChangeApplier();
  /** The first messages of {@link startPlanning} that arrived and whose turns have not ended, from before their sessions are registered. */
  private readonly opening = new Set<{ sessionId: string; workspace: string }>();
  /** The sessions a phone is starting now ({@link startOnce}). */
  private readonly startingOnce = new Set<string>();
  private projectsSeen: { at: number; folders: ReadonlySet<string> } = { at: 0, folders: new Set() };
  private runner: IRunner;
  /** One probe per daemon, asked again whenever the runner list is refreshed (ADR-0033). */
  private codexSandbox: Pick<CodexSandboxAvailability, 'ensure' | 'refresh'>;
  private readonly leaseHost: LeaseHost | undefined;
  private readonly isolationPreview: IIsolationPreview;
  private readonly suppliedDockerCli: DockerCli | undefined;

  constructor(deps: OrchestratorPoolDeps = {}) {
    const pluginNotice = removedPluginNotice();
    if (pluginNotice) console.warn(pluginNotice);
    this.suppliedDockerCli = deps.dockerCli;
    this.runner = deps.runner ?? new StructuredRunner();
    // The login probe must ask the account the planner will use (ADR-0016).
    // This installation is the daemon's own cwd for detection; a runner list
    // request naming a workspace is judged by that workspace's own probe.
    this.suppliedRunnerInstallation = deps.runnerInstallation;
    this.runnerInstallation = deps.runnerInstallation
      ?? new RunnerInstallation(this.registry, undefined, undefined, {
        // A workspace's view (installationFor) asks this for its own env.
        env: (workspace) => workspaceEnvOf(workspace ?? process.cwd(), { root: workspace ?? process.cwd() }),
        workspace: () => process.cwd(),
      });
    // Read from the account the runners use, as the login probe above is.
    this.suppliedModelResolver = deps.modelResolver !== undefined;
    this.modelResolver = deps.modelResolver ?? new ModelResolver(this.registry, new WebConfig(), {
      workspaceEnv: () => workspaceEnvOf(process.cwd(), { root: process.cwd() }),
      // What its ACP handshake hears is recorded for the account it asked (ADR-0052).
      workspace: () => process.cwd(),
      // A vendor list that failed is logged with its cause, which the picker alone would not keep (#304 F3).
      warn: (message) => console.warn(message),
    });
    this.codexSandbox = deps.codexSandbox
      ?? new CodexSandboxAvailability(this.registry, { spawn: nodeSpawn, fetch: globalThis.fetch }, { cwd: process.cwd(), env: process.env });
    this.leaseHost = deps.leaseHost;
    this.leftoverDeps = deps.leftovers ?? {};
    this.machine = deps.machine ?? thisMachine();
    // What worktreeIsolation and workspaceRepos mean here, which is the config
    // the sessions plan with: the daemon's own environment, not a guess from
    // the workspace a request happens to name.
    this.isolationPreview = deps.isolationPreview ?? createIsolationPreview({ config: new WebConfig() });
    this.accountLimitCollectors = deps.accountLimitCollectors ?? ((workspace) => runnerAccountLimitCollectors({
      workspaceRoot: () => workspace,
      isInstalled: async (runner) => (await this.runnerInstallation.filterInstalled([runner])).includes(runner),
      accounts: listRunnerAccounts(),
    }));
  }

  /**
   * Not awaited: planning must start at once, and the daemon already warms the
   * probe at startup through the catalog. This only covers a daemon that was
   * asked to plan before that finished.
   */
  private warmCodexSandbox(): void {
    this.codexSandbox.ensure().catch((err) => console.error(`[web] codex sandbox probe failed: ${err instanceof Error ? err.message : err}`));
  }

  /**
   * Find the coding agent that plans when the user has chosen no planner and
   * set no vendor key (ADR-0009), for the daemon to start as it starts. Every
   * planner turn waits on it, so a goal typed the instant the TUI opens
   * does not plan with an openrouter key nobody set.
   */
  detectInstalledPlanner(): Promise<PlannerBackendId | null> {
    return detectInstalledPlanner(this.runnerInstallation);
  }

  /**
   * A read-only look at the repositories and branches a run would isolate in
   * `workspace`. Free of side effects on purpose: a first screen may ask before
   * any plan or run exists, and asking must not create one.
   */
  previewIsolation(workspace: string): Promise<IsolationPreview> {
    assertWorkspaceExists(workspace);
    return this.isolationPreview.preview(workspace);
  }

  /**
   * A new session's first planner turn. It waits for that probe at the
   * session's own planner gate, where a reply sent meanwhile queues behind
   * it, and a Stop or the session closing or being replaced ends the wait.
   */
  private async firstTurn<T>(sessionId: string, session: Session, turn: () => Promise<T>): Promise<T> {
    try {
      return await turn();
    } catch (err) {
      // Judged once the probe answered: a refused session is never left
      // addressable, as when it is judged before it is registered.
      if (err instanceof PlannerNotReadyError && this.sessions.get(sessionId) === session) this.destroy(sessionId);
      // Stopped before it opened, the session holds no conversation for a
      // reply to continue: for the client its goal was discarded.
      if (err instanceof PlannerTurnStoppedError && !session.planState) throw new PlannerTurnDiscardedError();
      throw err;
    }
  }

  /** Tells what `ws` follows from now on in fewer frames, to every socket on the same stream: they share its numbers. */
  meter(ws: WebSocket): void {
    this.metered.add(ws);
  }

  /** A socket naming a workspace keeps hearing the id only while no other workspace holds it; one naming none hears whoever does. */
  subscribe(sessionId: string, ws: WebSocket, workspace?: string, machine?: MachineIdentity): void {
    if (workspace !== undefined) this.socketWorkspaces.set(ws, workspace);
    if (machine) {
      // A machine's later sockets keep the time its first one joined this session.
      const joined = this.connectedTo(sessionId).find((other) => other.id === machine.id)?.since;
      this.socketMachines.set(ws, { ...machine, since: joined ?? new Date().toISOString() });
    }
    if (!this.clients.has(sessionId)) this.clients.set(sessionId, new Set());
    this.clients.get(sessionId)!.add(ws);
    if (this.metered.has(ws)) this.follower?.phoneOpened(sessionId);
    this.greetWithPresence(ws);
    this.tellPresence(sessionId);
    this.connectAccountLimits(sessionId, ws);
    const session = this.sessions.get(sessionId);
    if (session) void this.tellTree(sessionId, session, [ws]);
    // A new socket starts from an empty queue, so only a waiting one is news.
    if (session?.queuedPrompts().length) this.tellQueue(sessionId, session, [ws]);
    this.watchSettings();
    if (workspace !== undefined) this.watchSessionList(workspace);
    if (workspace !== undefined) this.sweepLeftoversOnce(workspace);
  }

  unsubscribe(sessionId: string, ws: WebSocket): void {
    this.clients.get(sessionId)?.delete(ws);
    if (this.clients.get(sessionId)?.size === 0) this.clients.delete(sessionId);
    this.tellPresence(sessionId);
    this.socketMachines.delete(ws);
    this.releaseUnusedAccountLimits();
    this.releaseUnusedSessionListWatches();
    this.forgetUnnamedSweeps();
    if (this.clients.size === 0) this.stopWatchingSettings();
  }

  /** The machines other than this one with a socket on the session, the one that joined first first. */
  connectedTo(sessionId: string, workspace?: string): ConnectedMachine[] {
    const machines = new Map<string, ConnectedMachine>();
    for (const ws of this.clients.get(sessionId) ?? []) {
      const on = this.socketMachines.get(ws);
      if (!on || on.id === this.machine.id || !this.hears(ws, workspace) || machines.has(on.id)) continue;
      machines.set(on.id, on);
    }
    return [...machines.values()].sort((a, b) => a.since.localeCompare(b.since));
  }

  /**
   * Close every socket a machine holds here, with the code that tells its
   * client not to come back on its own. It locks nothing out: whoever can SSH
   * in can connect again. This machine's own windows are never closed.
   */
  disconnect(machineId: string): number {
    if (machineId === this.machine.id) return 0;
    const full = `Disconnected on ${this.machine.name}`;
    // A close frame's reason holds 123 bytes.
    const reason = Buffer.byteLength(full) <= 123 ? full : 'Disconnected';
    const theirs = [...this.socketMachines].filter(([, on]) => on.id === machineId).map(([ws]) => ws);
    for (const ws of theirs) {
      ws.close(DISCONNECTED_CLOSE_CODE, reason);
      // Left now, not when the close is acknowledged: a machine that stopped answering would stay listed.
      for (const [sessionId, sockets] of this.clients) if (sockets.has(ws)) this.unsubscribe(sessionId, ws);
      this.socketMachines.delete(ws);
    }
    return theirs.length;
  }

  private isHere(ws: WebSocket): boolean {
    return this.socketMachines.get(ws)?.id === this.machine.id;
  }

  private presenceWorkspace(sessionId: string): string | undefined {
    const [first] = this.clients.get(sessionId) ?? [];
    return this.sessionWorkspaces.get(sessionId) ?? (first && this.socketWorkspaces.get(first));
  }

  private presenceFrame(sessionId: string, machines: ConnectedMachine[]): string {
    return JSON.stringify({ type: 'presence', sessionId, machines } satisfies PresenceFrame);
  }

  /** Every session others are connected to, for a window here that just joined. */
  private greetWithPresence(ws: WebSocket): void {
    if (!this.isHere(ws)) return;
    for (const sessionId of this.presenceTold.keys()) {
      this.send(sessionId, this.presenceWorkspace(sessionId), this.presenceFrame(sessionId, this.connectedTo(sessionId)), [ws]);
    }
  }

  /** Told only when who is connected changes, to every socket of this machine: a sessions list shows more than the open one. */
  private tellPresence(sessionId: string): void {
    const machines = this.connectedTo(sessionId);
    const now = machines.length > 0 ? JSON.stringify(machines) : undefined;
    if (now === this.presenceTold.get(sessionId)) return;
    const workspace = this.presenceWorkspace(sessionId);
    if (now) this.presenceTold.set(sessionId, now);
    else this.presenceTold.delete(sessionId);
    const here = [...this.clients.values()].flatMap((sockets) => [...sockets]).filter((ws) => this.isHere(ws));
    this.send(sessionId, workspace, this.presenceFrame(sessionId, machines), here);
  }

  /** The planner queue as it stands, to the session's sockets (ADR-0084 M8). */
  private tellQueue(sessionId: string, session: Session, sockets?: WebSocket[]): void {
    if (this.sessions.get(sessionId) !== session) return;
    const payload = JSON.stringify({ type: 'planner_queue', sessionId, queue: session.queuedPrompts() } satisfies PlannerQueueFrame);
    this.send(sessionId, this.sessionWorkspaces.get(sessionId), payload, sockets);
  }

  /**
   * Every connected client reads its settings again (ADR-0084 M8). Told once
   * for the writes that land together, with the changed key names but no values.
   */
  private settingsChanged(keys?: readonly string[]): void {
    if (keys === undefined) this.settingsChangedKeys = null;
    else if (this.settingsChangedKeys !== null) for (const key of keys) this.settingsChangedKeys.add(key);
    if (this.settingsTelling) return;
    this.settingsTelling = setTimeout(() => {
      this.settingsTelling = null;
      const changedKeys = this.settingsChangedKeys === null ? undefined : [...this.settingsChangedKeys];
      this.settingsChangedKeys = new Set();
      const payload = JSON.stringify({ type: 'settings_changed', ...(changedKeys !== undefined ? { changedKeys } : {}) } satisfies SettingsChangedFrame);
      for (const sessionId of this.clients.keys()) this.send(sessionId, undefined, payload);
    }, SETTINGS_TELL_MS);
    this.settingsTelling.unref?.();
  }

  /** A session's planner has taken its change of Subplanners: a client that shows it waiting reads that it no longer does. */
  private delegationTold(): void {
    this.settingsChanged(['delegationTokens']);
  }

  /**
   * Every socket that hears `workspace`, whatever session it follows, reads
   * the workspace's session list or pins again: a sessions list shows more
   * than the session it is open on, and a pin has no session's frame to say it.
   */
  sessionsChanged(workspace: string, change: SessionsChangedFrame['change']): void {
    const payload = JSON.stringify({ type: 'sessions_changed', workspace, change } satisfies SessionsChangedFrame);
    const sockets = new Set([...this.clients.values()].flatMap((set) => [...set]));
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN && this.hears(ws, workspace)) ws.send(payload);
    }
  }

  /**
   * What earlier runs left in `workspace`, as the user sees it: a run is
   * never the sweep's while a session holds it, open here or leased by a
   * live host elsewhere (ADR-0062 G7).
   */
  leftovers(workspace: string): LeftoverSweep {
    const ws = workspaceKey(workspace);
    return new LeftoverSweep({
      workspace: ws,
      isolation: this.leftoverDeps.isolation ?? createWorktreeIsolation({ config: new WebConfig() }),
      held: (sessionId) => this.holds(sessionId, ws) || (this.leaseHost ?? processLeaseHost()).peek(sessionId, ws) !== null,
      hold: (sessionId) => {
        const lease = this.leaseUnheld(sessionId, ws);
        return () => lease.release();
      },
      // As a session reads them, so a check on a runner whose read-only mode is not `plan` still holds a Merge (ADR-0055 D9).
      runnerModes: (runner) => this.registry.getManifest(runner)?.modes,
      trimAfterDays: () => this.settingsService.getRunSettings().logCleanupDays,
      deletion: () => this.settingsService.sessionDeletion(),
      remove: (sessionId, assertUnused) => this.removeUnused(sessionId, ws, assertUnused),
    });
  }

  /** The session the user changed last in `workspace`, for a start screen; null where there is none. */
  lastGoal(workspace: string): Promise<LastGoal | null> {
    const ws = workspaceKey(workspace);
    return findLastGoal(ws, {
      isolation: this.leftoverDeps.isolation ?? createWorktreeIsolation({ config: new WebConfig() }),
      running: (sessionId) => this.listedActivity(sessionId, ws).run !== undefined,
      needsYou: (sessionId) => this.listedActivity(sessionId, ws).needsYou?.count ?? 0,
    });
  }

  /** This daemon's lease of a session nobody has open, so that no other host opens it until it is let go. Throws who may have it. */
  private leaseUnheld(sessionId: string, workspace: string): SessionLease {
    // A program that was asleep, or a computer that just woke, has not refreshed its lease yet and still has the session open.
    const holder = readLeaseRecord(leaseFile(sessionId, workspace));
    if (holder && holder.pid !== process.pid && processAlive(holder.pid)) throw new SessionHeldError({ holder });
    const lease = (this.leaseHost ?? processLeaseHost()).lease(() => undefined);
    lease.claim(sessionId, workspace);
    return lease;
  }

  /**
   * Delete a session the sweep found unused, as a delete by hand does but
   * never past anything: work the user's branch lacks refuses it, and so does
   * a session in anyone's hands. It is never stopped or closed: this daemon
   * takes its lease first, so no other host can open it meanwhile, and asks
   * again at each step whether a window here did. Throws to keep the session.
   */
  private async removeUnused(sessionId: string, workspace: string, assertUnused: () => void): Promise<void> {
    const lease = this.leaseUnheld(sessionId, workspace);
    try {
      const check = (): void => {
        const taken = lease.hold(sessionId, workspace);
        if (taken) throw new SessionHeldError(taken);
        // Whatever workspace they name: a symlink gives the same project another path. A window can follow a saved session this daemon has not opened.
        if (this.sessions.has(sessionId) || this.clients.has(sessionId)) throw new Error('A window has the session open.');
        assertUnused();
      };
      const step = async (): Promise<void> => check();
      const { removed } = await removeSession(sessionId, workspace, step, step, () => this.reclaim(sessionId, workspace), {
        // The last word before the files go: no host is told to close it, as a delete by hand does.
        markDeleted: () => { check(); return null; },
      });
      if (!removed) throw new Error('Its files could not be removed.');
    } finally {
      lease.release();
    }
  }

  /** Write the time down while the user has unused sessions deleted, whose days only count while a daemon saw them pass (`deletionClock`). */
  private keepDeletionTime(): void {
    try {
      const chosen = this.settingsService.sessionDeletion();
      if (chosen) keepDeletionClock(chosen.clock, new Date());
    } catch (err) {
      // Time not written down only delays a deletion.
      console.warn(`Could not record the time: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The workspace's first socket of an open starts its one sweep, once the
   * reads that opened it have been answered. It runs in the background, one
   * session at a time, and is told to every socket on the workspace; a sweep
   * that fails says nothing, and frees nothing more.
   */
  private sweepLeftoversOnce(workspace: string): void {
    const ws = workspaceKey(workspace);
    // Named again before it was forgotten: the same open.
    const forget = this.leftoverForgets.get(ws);
    if (forget) clearTimeout(forget);
    this.leftoverForgets.delete(ws);
    if (this.sweptWorkspaces.has(ws)) return;
    this.sweptWorkspaces.add(ws);
    const timer = setTimeout(() => {
      this.leftoverTimers.delete(ws);
      // One sweep of a workspace at a time: an open's waits for the last open's to end.
      const sweep = (this.leftoverSweeps.get(ws) ?? Promise.resolve()).then(() => this.leftovers(ws).run()).then(
        (result) => {
          this.tellLeftovers(ws, result);
          // A trimmed session's row says so, and is smaller: every list reads again.
          if (result.trimmed.sessions > 0) this.sessionsChanged(ws, 'trimmed');
          if (result.deleted) this.sessionsChanged(ws, 'deleted');
        },
        (err: unknown) => console.warn(`Could not sweep what earlier runs left in ${ws}: ${err instanceof Error ? err.message : String(err)}`),
      );
      this.leftoverSweeps.set(ws, sweep);
      void sweep.then(() => { if (this.leftoverSweeps.get(ws) === sweep) this.leftoverSweeps.delete(ws); });
    }, this.leftoverDeps.delayMs ?? LEFTOVER_SWEEP_MS);
    timer.unref?.();
    this.leftoverTimers.set(ws, timer);
  }

  /**
   * A swept workspace no socket names any more is closed: once that has
   * lasted {@link LEFTOVER_FORGET_MS} it is forgotten, a sweep still waiting
   * for it dropped, so the first socket of its next open sweeps again.
   */
  private forgetUnnamedSweeps(): void {
    const named = new Set([...this.clients.values()].flatMap((set) => [...set].flatMap((ws) => {
      const workspace = this.socketWorkspaces.get(ws);
      return workspace === undefined ? [] : [workspaceKey(workspace)];
    })));
    for (const ws of this.sweptWorkspaces) {
      if (named.has(ws) || this.leftoverForgets.has(ws)) continue;
      const forget = setTimeout(() => {
        this.leftoverForgets.delete(ws);
        this.sweptWorkspaces.delete(ws);
        const waiting = this.leftoverTimers.get(ws);
        if (waiting) clearTimeout(waiting);
        this.leftoverTimers.delete(ws);
      }, this.leftoverDeps.forgetMs ?? LEFTOVER_FORGET_MS);
      forget.unref?.();
      this.leftoverForgets.set(ws, forget);
    }
  }

  /** What is left once the user merged, discarded or removed one, told as a sweep that freed nothing on its own. */
  async leftoversChanged(workspace: string): Promise<void> {
    const ws = workspaceKey(workspace);
    this.tellLeftovers(ws, { freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, ...(await this.leftovers(ws).read()) });
  }

  /** Every socket that hears `workspace` reads its leftovers again: what went, and how many wait for the user. */
  private tellLeftovers(workspace: string, result: LeftoverSweepResult): void {
    const frame: LeftoversSweptFrame = { type: 'leftovers_swept', workspace, freed: result.freed, trimmed: result.trimmed, ...(result.deleted ? { deleted: result.deleted } : {}), unmerged: result.unmerged.length, unreadable: result.unreadable.length };
    const payload = JSON.stringify(frame);
    const sockets = new Set([...this.clients.values()].flatMap((set) => [...set]));
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN && this.hears(ws, workspace)) ws.send(payload);
    }
  }

  /** Another process writes the same file (the CLI, a TUI, another daemon): watched while anyone is connected to hear it. */
  private watchSettings(): void {
    this.settingsWatch ??= this.settingsService.watch((keys) => this.settingsChanged(keys));
    if (this.deletionTicks) return;
    this.deletionTicks = setInterval(() => this.keepDeletionTime(), DELETION_TICK_MS);
    this.deletionTicks.unref?.();
  }

  private stopWatchingSettings(): void {
    if (this.deletionTicks) clearInterval(this.deletionTicks);
    this.deletionTicks = null;
    this.settingsWatch?.dispose();
    this.settingsWatch = null;
  }

  /**
   * A pin or open another process wrote (VS Code, which holds no socket here)
   * told as this daemon's own routes tell theirs. Its own writes are heard
   * here too, a second word on the same change that a surface reads again
   * for nothing. A workspace with no state folder yet is watched for one, so
   * the first pin there is heard whoever writes it; one that could not be
   * watched at all is asked again by its next socket.
   */
  private watchSessionList(workspace: string): void {
    if (this.sessionListWatches.has(workspace)) return;
    const watch = watchSessionList(workspace, (change) => this.sessionsChanged(workspace, change));
    if (watch) this.sessionListWatches.set(workspace, watch);
  }

  private releaseUnusedSessionListWatches(): void {
    const named = new Set([...this.clients.values()].flatMap((set) => [...set].map((ws) => this.socketWorkspaces.get(ws))));
    for (const [workspace, watch] of this.sessionListWatches) {
      if (named.has(workspace)) continue;
      watch.dispose();
      this.sessionListWatches.delete(workspace);
    }
  }

  private connectAccountLimits(sessionId: string, ws: WebSocket): void {
    const workspace = this.sessionWorkspaces.get(sessionId);
    if (!workspace) {
      this.sendAccountLimits(sessionId, ws, []);
      return;
    }
    let monitor = this.accountLimits.get(workspace);
    if (!monitor) {
      monitor = new AccountLimitMonitor({ collectors: this.accountLimitCollectors(workspace) });
      this.accountLimits.set(workspace, monitor);
      monitor.subscribe((limits) => {
        for (const [id, clients] of this.clients) {
          if (this.sessionWorkspaces.get(id) !== workspace) continue;
          for (const client of clients) this.sendAccountLimits(id, client, limits, workspace);
        }
      });
    }
    this.sendAccountLimits(sessionId, ws, monitor.snapshots(), workspace);
    monitor.setForeground(true);
    monitor.surfaceConnected();
  }

  /** `workspace` is the account the limits are read from; none for the empty greeting of an id nobody holds. */
  private sendAccountLimits(sessionId: string, ws: WebSocket, limits: AccountLimitsFrame['limits'], workspace?: string): void {
    this.send(sessionId, workspace, JSON.stringify({ type: 'account_limits', sessionId, limits, stream: this.stream, revision: ++this.limitsRevision } satisfies AccountLimitsFrame), [ws]);
  }

  private releaseUnusedAccountLimits(): void {
    for (const [workspace, monitor] of this.accountLimits) {
      if ([...this.clients.keys()].some((id) => this.sessionWorkspaces.get(id) === workspace)) continue;
      monitor.dispose();
      this.accountLimits.delete(workspace);
    }
  }

  /** Set before any session is held. */
  followSessions(follower: SessionFollower): void {
    this.follower = follower;
  }

  private registerSession(sessionId: string, workspace: string, session: Session): void {
    this.sessions.set(sessionId, session);
    this.sessionWorkspaces.set(sessionId, workspace);
    this.follower?.opened(sessionId, workspace, session);
    // A socket subscribes to an id, which may be nobody's when it connects (a
    // surface opens it before adopting): the workspace taking the id now must
    // not reach a socket another one opened, through its limits or a broadcast.
    const clients = this.clients.get(sessionId);
    for (const ws of clients ?? []) {
      if (this.hears(ws, workspace)) continue;
      clients?.delete(ws);
      ws.close(4409, 'Session open for another workspace');
    }
    if (clients?.size === 0) this.clients.delete(sessionId);
    // A phone's screen opens its socket before it has the session opened.
    if (this.someSocket(sessionId, workspace, (ws) => this.metered.has(ws))) this.follower?.phoneOpened(sessionId);
    for (const ws of this.clients.get(sessionId) ?? []) this.connectAccountLimits(sessionId, ws);
    session.children.onChange(() => void this.tellTree(sessionId, session));
    session.onQueueChange(() => this.tellQueue(sessionId, session));
    if (session.queuedPrompts().length) this.tellQueue(sessionId, session);
    // A socket that was there first was told no tree when it came.
    if (this.clients.has(sessionId)) void this.tellTree(sessionId, session);
  }

  /** The tree as it stands. A failed read tells nothing: the list route is where a surface hears why. */
  private async tellTree(sessionId: string, session: Session, sockets?: WebSocket[]): Promise<void> {
    const children = await session.children.list().catch(() => []);
    if (children.length === 0 || this.sessions.get(sessionId) !== session) return;
    this.send(sessionId, this.sessionWorkspaces.get(sessionId), JSON.stringify({ type: 'child_tree', sessionId, children } satisfies ChildTreeFrame), sockets);
  }

  /**
   * The one way a frame of a session reaches its sockets: one that named
   * another workspace than `workspace`, the one the frame speaks for, hears
   * none of it. Registering a session closes such sockets, but frames are
   * sent outside that window too: a load announces its usage before the
   * session takes the id, and a replaced session's work may still be
   * settling once another workspace's holds it.
   */
  private send(sessionId: string, workspace: string | undefined, payload: string, sockets?: Iterable<WebSocket>): void {
    for (const ws of sockets ?? this.clients.get(sessionId) ?? []) {
      if (ws.readyState === ws.OPEN && this.hears(ws, workspace)) ws.send(payload);
    }
  }

  /** Whether a socket may hear what `workspace`'s session says: always, unless both name a workspace and they differ. */
  private hears(ws: WebSocket, workspace: string | undefined): boolean {
    const named = this.socketWorkspaces.get(ws);
    return named === undefined || workspace === undefined || sameWorkspace(named, workspace);
  }

  /** False for a child this root does not hold, or a root no longer loaded (ADR-0055 D20). */
  async watchChild(rootId: string, childId: string, ws: WebSocket, workspace?: string, machine?: MachineIdentity): Promise<boolean> {
    if (workspace !== undefined) this.socketWorkspaces.set(ws, workspace);
    // Not presence, which the root's socket says, but a Disconnect closes this one too.
    if (machine) this.socketMachines.set(ws, { ...machine, since: new Date().toISOString() });
    const session = this.sessions.get(rootId);
    const child = await session?.children.find(childId);
    const held = this.sessionWorkspaces.get(rootId);
    if (!child || this.sessions.get(rootId) !== session || !this.hears(ws, held)) return false;
    this.childStreams.join(rootId, childId, child, ws, held);
    return true;
  }

  unwatchChild(rootId: string, childId: string, ws: WebSocket): void {
    this.socketMachines.delete(ws);
    this.childStreams.leave(rootId, childId, ws);
  }
  /** What a read of the child taken now accounts for on its socket; refused, as {@link live} is, once another workspace holds the root. */
  childPosition(rootId: string, childId: string, workspace: string | undefined): StreamStamp {
    this.live(rootId, workspace);
    return this.childStreams.position(rootId, childId);
  }

  /**
   * `workspace` is the one of the Session that speaks, which need not be the one
   * holding the id by the time it does.
   *
   * A socket that is not keeping up (a client whose event loop is busy) leaves
   * its frames piling in the daemon, each one stamped and serialized for it. A
   * frame cannot be dropped or merged once numbered without a client reading a
   * gap and reloading, and a reload returns no task output, so what shrinks is
   * decided before the number: a run of one task's output is told as one frame,
   * for every socket (ADR-0063), and so is all that streams while a phone
   * follows, whose relay counts each frame (ADR-0090). Anything else of the
   * session is told at once and what is held just before it, so nothing passes
   * or trails what followed it. Status updates
   * are not merged here: each replaces what a client holds, but a client that
   * folded the one before it can differ from one that never saw it.
   */
  private broadcast(sessionId: string, workspace: string | undefined, msg: SessionMessage | SessionNotice): void {
    const audience = {
      metered: () => this.someSocket(sessionId, workspace, (ws) => this.metered.has(ws)),
      behind: () => this.someSocket(sessionId, workspace, (ws) => ws.bufferedAmount > SLOW_SOCKET_BYTES),
    };
    if (this.held.hold(sessionId, workspace, msg, audience)) return;
    this.held.flush(sessionId);
    this.emit(sessionId, workspace, msg);
  }

  private emit(sessionId: string, workspace: string | undefined, msg: SessionMessage | SessionNotice): void {
    const monitor = workspace ? this.accountLimits.get(workspace) : undefined;
    if (msg.type === 'planner_usage') monitor?.invalidate();
    else if (msg.type === 'task_log' && msg.events.some((event) => event.type === 'turn_end')) {
      const task = flattenTasks(this.sessions.get(sessionId)?.planTasks ?? []).find((task) => task.id === msg.taskId);
      const runner = task && assignedRunnerOf(task);
      if (runner) monitor?.invalidate(runner);
    }
    const frame = { ...msg, ...this.sequence.next(sessionId) } satisfies SessionFrame;
    const whole = JSON.stringify(frame);
    const sockets = [...(this.clients.get(sessionId) ?? [])];
    const phones = sockets.filter((ws) => this.metered.has(ws));
    if (phones.length === 0) return this.send(sessionId, workspace, whole);
    this.send(sessionId, workspace, whole, sockets.filter((ws) => !this.metered.has(ws)));
    // The same message under the same number: a phone's may be the shorter for a very large session.
    this.send(sessionId, workspace, frameForPhone(frame, whole), phones);
  }

  private someSocket(sessionId: string, workspace: string | undefined, is: (ws: WebSocket) => boolean): boolean {
    for (const ws of this.clients.get(sessionId) ?? []) {
      if (ws.readyState === ws.OPEN && this.hears(ws, workspace) && is(ws)) return true;
    }
    return false;
  }

  hasSession(sessionId: string): boolean { return this.sessions.has(sessionId); }

  /** Whether the session open under this id is this workspace's: only then do the id's live accessors speak for it. */
  holds(sessionId: string, workspace: string): boolean { return this.heldHere(sessionId, workspace) !== undefined; }

  /** Whether a session's first message arrived and still waits, for its planner to be found or asked: no plan is made or saved yet, so a load finds none. */
  isOpening(sessionId: string, workspace: string): boolean {
    return [...this.opening].some((first) => first.sessionId === sessionId && sameWorkspace(first.workspace, workspace)) && !this.heldHere(sessionId, workspace)?.planState;
  }

  /** Whether the session open under this id is another workspace's: what the id's live accessors say is not this workspace's to read or act on. */
  heldElsewhere(sessionId: string, workspace: string): boolean { return this.sessions.has(sessionId) && !this.holds(sessionId, workspace); }

  /**
   * The session open under this id, as a client in `workspace` reaches it: the
   * one lookup a route goes through to reach a live session by id. The pool
   * keeps one session per id, so while another workspace holds it the id names
   * that project's session, not the caller's, and the call is refused rather
   * than served or acted on there. Undefined when none is open; a caller that
   * names no workspace reaches it by the id alone.
   */
  live(sessionId: string, workspace: string | undefined): Session | undefined {
    const held = this.sessionWorkspaces.get(sessionId);
    if (held !== undefined && workspace !== undefined && !this.heldHere(sessionId, workspace)) throw new SessionOpenElsewhereError(sessionId, held);
    return this.sessions.get(sessionId);
  }

  /** The session open here under this id for this workspace, if any: an id names a session only within its workspace. */
  private heldHere(sessionId: string, workspace: string): Session | undefined {
    const held = this.sessionWorkspaces.get(sessionId);
    return held !== undefined && sameWorkspace(held, workspace) ? this.sessions.get(sessionId) : undefined;
  }

  /**
   * Whether a session's run holds its landing branch (ADR-0062 G7): this
   * host's own word for a session open here; for one another live host holds,
   * that host's word in its lease record, or the saved record where the holder
   * says nothing; and for one nobody holds, nothing is at work.
   */
  userRunIsLive(sessionId: string, workspace: string, plan: LegacyPlanState): boolean {
    const session = this.heldHere(sessionId, workspace);
    if (session) return session.runIsLive;
    const held = (this.leaseHost ?? processLeaseHost()).peek(sessionId, workspace);
    return held !== null && (held.holder.runLive === true || savedRunLooksLive(plan));
  }

  /**
   * The other live host whose lease says a run of this session is at work,
   * which refuses a delete here (ADR-0049 L8). Its word alone, since a run in
   * the user's own folder leaves nothing else to judge by; a host that is
   * gone says nothing, whatever its last lease reads.
   */
  runLiveElsewhere(sessionId: string, workspace: string): SessionLeaseRecord | null {
    const held = (this.leaseHost ?? processLeaseHost()).peek(sessionId, workspace);
    return held && !held.orphanedRunners && held.holder.runLive === true ? held.holder : null;
  }

  /** The last of {@link runLiveElsewhere} before the files go, which also tells an idle holder to close the session (ADR-0049 L9). */
  markDeleted(sessionId: string, workspace: string): SessionLeaseRecord | null {
    return (this.leaseHost ?? processLeaseHost()).markDeleted(sessionId, workspace);
  }

  /**
   * A user git action into the session's timeline (ADR-0062 G6): straight in
   * for a session open here, else left in its directory for whichever host
   * holds it, or next opens it, to fold (ADR-0049 L5).
   */
  recordUserAction(sessionId: string, workspace: string, text: string): void {
    const session = this.heldHere(sessionId, workspace);
    if (session?.planState) session.recordUserAction(text);
    else appendUserAction(sessionId, workspace, { text, at: new Date().toISOString() });
  }

  isExecuting(sessionId: string): boolean { return this.sessions.get(sessionId)?.isExecuting ?? false; }
  /** A run not settled in any session held here: what a TUI asks about before it quits (ADR-0084 M7). */
  runLive(): boolean {
    return [...this.sessions.values()].some((session) => session.runIsLive);
  }
  /** Work under way in any session held here, which stopping this daemon would cut off: a run not settled, or a planner turn answering. */
  workLive(): boolean {
    for (const session of this.sessions.values()) {
      if (session.runIsLive || session.plannerTurnId !== undefined) return true;
    }
    return false;
  }
  getPlan(sessionId: string): LegacyPlanState | null { return this.sessions.get(sessionId)?.planState ?? null; }
  /**
   * The plan of a session this process is holding, straight from its store —
   * null for an id the pool never adopted. Reading it through the saved file
   * instead answers as if nothing were running.
   */
  getPlanState(sessionId: string): PlanState | null {
    return this.sessions.get(sessionId)?.currentPlanState ?? null;
  }
  getGoal(sessionId: string): string { return this.sessions.get(sessionId)?.currentGoal ?? ''; }
  /**
   * What the session list says of a session beyond its saved record. `run`
   * (`SessionRunActivity`): for one held here for this workspace, this daemon's
   * own word, by the test and the count the open session's header uses, so its
   * row reads the same open or not; for one another host holds, that host's
   * lease's `runLive`. `planner`: for one held here, that its planner has a turn
   * or a compaction in flight. `needsYou`: for one held here, what waits on the
   * user in it, as its escalations say; for one no host holds, its run's work
   * where `saved` says that is unmerged, which is all that outlasts its host.
   * `heldBy`: that other host. Its lease is read without
   * taking it and only counted while the holder lives (ADR-0049). An id held
   * here for another workspace says nothing of this one's.
   */
  listedActivity(sessionId: string, workspace: string, saved?: Pick<SessionListEntry, 'unmerged'>): Pick<SessionListEntry, 'run' | 'planner' | 'needsYou' | 'heldBy'> {
    const session = this.heldHere(sessionId, workspace);
    if (session) {
      const planner = session.plannerTurnId !== undefined || session.plannerCompaction() !== undefined ? { planner: { live: true as const } } : {};
      // What waits on the user, as the Needs you list derives it: a run that ended on a failure leaves its saved status Started.
      const waits = needsYou(session.escalations());
      const waiting = waits ? { needsYou: waits } : {};
      if (!session.isExecuting && !session.activity.advancesOnItsOwn) return { ...planner, ...waiting };
      return { ...planner, ...waiting, run: { live: true, ...planProgressCount(session.runSnapshot().tasks) } };
    }
    let held: ReturnType<LeaseHost['peek']>;
    try {
      held = (this.leaseHost ?? processLeaseHost()).peek(sessionId, workspace);
    } catch {
      // An unreadable lease is no word that a run is live, and must not cost the whole list.
      return {};
    }
    // A holder that died with runners still going is no run and holds nothing: nothing drives it on.
    if (!held) return saved?.unmerged ? { needsYou: { count: 1 } } : {};
    if (held.orphanedRunners) return {};
    const { pid, host, runLive } = held.holder;
    return { ...(runLive === true ? { run: { live: true } } : {}), heldBy: { pid, ...(host ? { host } : {}) } };
  }
  /** Null for a session this process is not holding: there is no run to describe. */
  runSnapshot(sessionId: string): RunView | null { return this.sessions.get(sessionId)?.runSnapshot() ?? null; }
  /** The planner turn answering in a session this process holds, if one is. */
  plannerTurnId(sessionId: string): string | undefined { return this.sessions.get(sessionId)?.plannerTurnId; }
  /** The planner compaction running in a session this process holds, as its start was announced; it has no turn to name. */
  plannerCompaction(sessionId: string): ReturnType<Session['plannerCompaction']> { return this.sessions.get(sessionId)?.plannerCompaction(); }
  /** What the planner turn running in a session this process holds has shown so far (ADR-0017 R1); read it in the tick its position is. */
  plannerTurn(sessionId: string): ReturnType<Session['plannerTurn']> { return this.sessions.get(sessionId)?.plannerTurn(); }
  plannerDetection(sessionId: string): ReturnType<Session['plannerDetection']> | undefined { return this.sessions.get(sessionId)?.plannerDetection(); }
  /** The planner's approval requests still waiting, as they were announced. */
  announcedApprovals(sessionId: string): ApprovalRequestMessage[] { return this.sessions.get(sessionId)?.announcedApprovals() ?? []; }
  /** The last broadcast of the session so far: a snapshot taken now accounts for it and everything before. */
  streamPosition(sessionId: string): StreamStamp {
    // The session already holds what is held back here: told now, it is at or below the position, and drawn once.
    this.held.flush(sessionId);
    return this.sequence.position(sessionId);
  }

  private runtimeSettings(): SessionRuntimeSettings {
    return sessionRuntimeSettings(this.settingsService.getAll());
  }

  /** The settings a session reads, its runners its own ({@link ownRunners}) where it holds a list. */
  private settingsOf(session: Session | undefined): SessionRuntimeSettings {
    const settings = this.runtimeSettings();
    const own = session && this.ownRunners(session);
    return own ? { ...settings, enabledRunners: own } : settings;
  }

  private createSessionFor(sessionId: string, workspace: string, modelOverride?: string): Session {
    // Rejected here rather than left to the planner: a non-existent workspace
    // otherwise reaches the harness adapter's `spawn` as an ENOENT that reads
    // as a missing agent binary, not a missing directory.
    assertWorkspaceExists(workspace);
    // Any folder that exists is a workspace, git or not, marker or not (ADR-0071).
    // The session's config reads the session's own planner choice (ADR-0085),
    // which the session holds once it exists.
    const held: { session?: Session } = {};
    const config = this.plannerConfig(modelOverride, workspace, undefined, () => held.session);
    const fsAdapter = new PoolFileSystem(workspace);
    const broadcast = (msg: SessionMessage) => {
      this.broadcast(sessionId, workspace, msg);
      // One that was replaced may still be winding down under the same id.
      if (held.session && this.sessions.get(sessionId) === held.session) this.follower?.said(sessionId, msg);
    };
    const runner = new PoolAwareRunner(sessionId, broadcast, this.runner);
    const session = createSession({
      config,
      notifications: { info() {}, warn() {}, error() {}, async confirm() { return undefined; } },
      runner,
      registry: this.registry,
      workspaceRoot: () => workspace,
      fsAdapter,
      broadcast,
      // The notification channel above is silent here; this is how a client hears how the run isolates.
      onNotice: (notice) => this.broadcast(sessionId, workspace, notice),
      onDeletedElsewhere: () => {
        if (this.sessions.get(sessionId) === held.session) this.destroy(sessionId, { notifyClients: true });
      },
      // The planner gate asks a signed-out planner again with this workspace's own probe (ADR-0052).
      signIn: this.sessionSignIn(workspace),
      modelResolver: this.resolverFor(workspace),
      settings: () => this.settingsOf(held.session),
      onDelegationTold: () => this.delegationTold(),
      sessionId,
      ...(this.leaseHost ? { leaseHost: this.leaseHost } : {}),
      // Its runners name its own planner, never the default another session's pick moved (ADR-0085).
      spawnEnv: () => this.plannerSpawnEnv(held.session, workspace),
    });
    held.session = session;
    this.plannerFallbacks.set(session, new PlannerFallback((message) => this.broadcast(sessionId, workspace, { type: 'notice', level: 'info', message })));
    this.seedPlanner(session, workspace);
    this.seedRunners(session);
    return session;
  }

  /**
   * The planner variables a process `session` spawns starts with (ADR-0085):
   * the planner its next turn plans with, under the names the default is
   * kept under, so a coding agent's key route reads its vendor and model in
   * place of the default the daemon's environment holds.
   */
  private plannerSpawnEnv(session: Session | undefined, workspace: string): Record<string, string> {
    const { provider, model, effort } = (session ? this.sessionConfig(session, workspace) : this.plannerConfig(undefined, workspace)).planner;
    const [providerName, modelName, effortName] = PLANNER_CHOICE_ENV;
    return { [providerName]: provider, [modelName]: model, [effortName]: effort };
  }

  /**
   * A new session starts with the default (ADR-0085), as it stands once the
   * installed-planner probe has answered: before then the default can be the
   * fallback that answer replaces, and until the seed lands the session
   * follows the default as it is. A saved session's own choice, restored as
   * its plan is loaded, or a pick, comes first and is kept.
   */
  private seedPlanner(session: Session, workspace: string): void {
    const seed = () => {
      if (!session.plannerChoice()) session.choosePlanner(this.defaultPlannerChoice(workspace));
    };
    if (installedPlannerAnswered()) seed();
    else void installedPlannerDetected().then(seed);
  }

  /** What a new session in `workspace` starts with: the default, resolved as the next turn would plan with it. */
  private defaultPlannerChoice(workspace: string | undefined): SessionPlannerChoice {
    const { provider, model, effort } = this.plannerConfig(undefined, workspace).planner;
    return { provider, model, effort };
  }

  /** `session`'s config as a read or a change judges it: its own choice, else the default. */
  private sessionConfig(session: Session, workspace: string | undefined): WebConfig {
    return this.plannerConfig(undefined, workspace, undefined, () => session);
  }

  /**
   * The one way the pool builds a config that answers "who plans": sessions,
   * the settings response and the switch judgement all route through it, so
   * what the settings route reports is what the next turn plans with. The
   * lists are handed over as a reader, not a snapshot, so a credential change
   * reaches a session that is already open.
   */
  private plannerConfig(
    modelOverride?: string,
    workspace?: string,
    catalog: (provider: PlannerBackendId) => PlannerModelCandidate[] = (provider) => this.plannerCatalogFor(provider, workspace),
    session?: () => Session | undefined,
  ): WebConfig {
    return new WebConfig({
      enabledRunners: this.enabledRunnerOverride(),
      modelOverride,
      providerModelLists: () => this.cachedProviderLists,
      pickedModel: () => (this.pickedModel?.workspace === workspaceKey(workspace) ? this.pickedModel : undefined),
      agentCatalog: (provider) => catalog(provider).map((model) => model.id),
      ...(session ? {
        plannerChoice: () => session()?.plannerChoice(),
        plannerFallback: () => {
          const held = session();
          return held && this.plannerFallbacks.get(held);
        },
      } : {}),
    });
  }

  /**
   * The user's runner choice, or undefined when they have never made one —
   * which is what lets `WebConfig` fall back to the environment's defaults.
   * Read per call rather than cached: the settings file is shared with the
   * VS Code extension host, and `getAll()` already invalidates on mtime.
   */
  private enabledRunnerOverride(): string[] | undefined {
    return this.settingsService.getEnabledRunners();
  }

  /**
   * A new session starts with the default as saved (ADR-0086). With none
   * saved it holds no list and follows the default as it is computed live,
   * so an agent or key added later still joins it, until the first write of
   * the default pins it ({@link pinUnlistedSessions}). A list restored from
   * its saved plan, or carried by the request that creates it, replaces this.
   */
  private seedRunners(session: Session): void {
    const saved = this.enabledRunnerOverride();
    if (saved !== undefined && !session.enabledRunnerList()) session.chooseRunners(saved);
  }

  /**
   * A held session's own list. One holding none while a default is saved was
   * opened before any was, following the default computed from what is
   * installed; a first default another process wrote (VS Code, an older
   * daemon), which {@link pinUnlistedSessions} never saw, leaves it on that
   * list, pinned here the first time it is read (ADR-0086).
   */
  private ownRunners(session: Session): RunnerId[] | undefined {
    const own = session.enabledRunnerList();
    if (own || this.enabledRunnerOverride() === undefined || ![...this.sessions.values()].includes(session)) return own;
    const shown = new WebConfig().enabledRunners;
    session.chooseRunners(shown);
    return shown;
  }

  /** The default a new session starts with: the saved list, else the one computed live from what is installed. */
  private defaultRunners(): RunnerId[] {
    return new WebConfig({ enabledRunners: this.enabledRunnerOverride() }).enabledRunners;
  }

  /**
   * The list a request naming `sessionId` is answered with (ADR-0086): that
   * session's own when this daemon holds it, else the default. An id no
   * manifest names is left in, as the settings file's is; a reader filters it.
   */
  runnerListOf(sessionId: string | undefined, workspace: string | undefined): RunnerId[] {
    const live = sessionId ? this.heldSession(sessionId, workspace) : undefined;
    return (live && this.ownRunners(live)) ?? this.defaultRunners();
  }

  /**
   * The session open here under `sessionId` that a toggle or a list names, or
   * none: one another workspace holds is not this caller's, and its list is
   * left alone, as a session this daemon does not hold is.
   */
  private heldSession(sessionId: string, workspace: string | undefined): Session | undefined {
    return workspace === undefined ? this.sessions.get(sessionId) : this.heldHere(sessionId, workspace);
  }

  /**
   * Switch `id` on or off (ADR-0086). In a session this daemon holds, that
   * session's list changes and the default follows it; with no session, or
   * one this daemon does not hold, the default alone changes and no open
   * session does. Persisted, not held in memory: the daemon dies with the
   * TUI, and a process-local default meant every reopen reinstated the
   * environment's over what the user had chosen.
   */
  setRunnerEnabled(id: string, enabled: boolean, sessionId?: string, workspace?: string): void {
    const live = sessionId ? this.heldSession(sessionId, workspace) : undefined;
    if (live) {
      live.chooseRunners(toggled(this.ownRunners(live) ?? this.defaultRunners(), id, enabled));
      this.followRunners(live);
    } else {
      this.pinUnlistedSessions();
      // Worked out from the file as it is when written, not from an earlier read.
      this.settingsService.updateEnabledRunners((saved) => toggled(saved ?? new WebConfig().enabledRunners, id, enabled));
    }
    this.settingsChanged(['enabledRunners']);
  }

  /**
   * The default follows the session the user last acted in (ADR-0086), as
   * the planner default does (ADR-0085): a toggle there, and a message sent
   * there while its list differs from the default. Written only when it
   * differs; a session that holds no list follows the default already.
   */
  private followRunners(session: Session): void {
    const list = this.ownRunners(session);
    if (!list) return;
    // With none saved, the first write pins the open sessions to the default
    // computed live, which is a stale guess until the installed-planner probe
    // answers: the move waits for it, if the session is still held then.
    if (this.enabledRunnerOverride() === undefined && !installedPlannerAnswered()) {
      void installedPlannerDetected().then(() => {
        if ([...this.sessions.values()].includes(session)) this.followRunners(session);
      }, () => undefined);
      return;
    }
    const saved = this.enabledRunnerOverride();
    if (saved !== undefined && sameRunnerList(saved, list)) return;
    this.pinUnlistedSessions();
    this.settingsService.setEnabledRunners(list);
    this.settingsChanged(['enabledRunners']);
  }

  /**
   * Before the default is first written, every open session that holds no
   * list takes the one it was showing, the default computed live, so that
   * write changes none of them (ADR-0086). Once a default is saved, every
   * session is seeded with a list and none is left to pin.
   */
  private pinUnlistedSessions(): void {
    if (this.enabledRunnerOverride() !== undefined) return;
    const live = this.defaultRunners();
    for (const session of this.sessions.values()) if (!session.enabledRunnerList()) session.chooseRunners(live);
  }

  /**
   * What `sessionId`, or a client in `workspace`, plans with: an open
   * session's own planner, else the default a new session starts with
   * (ADR-0085). The planner's model is judged against that workspace's
   * runner catalog (see {@link settingsWorkspace}). Names the default planner
   * choice and Parallel tasks keys whose last save failed (`unsavedEnvKeys`).
   */
  getSettings(sessionId?: string, workspace?: string): SettingsResponse & Pick<SettingsUpdateResponse, 'unsavedEnvKeys'> {
    const live = sessionId ? this.live(sessionId, workspace) : undefined;
    const config = this.plannerConfig(undefined, this.settingsWorkspace(sessionId, workspace), undefined, live ? () => live : undefined);
    const userSettings = this.settingsService.getAll();
    const savedRun = this.settingsService.getRunSettings();
    const unusedPlanningKey = config.unusedPlanningKey();
    return {
      orchestratorModel: config.orchestratorModel,
      // Who plans (ADR-0009) — a vendor id, or one of the three harness
      // planners. Surfaces need it to render the planner picker and to know
      // whether the planner model comes from a runner catalog or a vendor one.
      aiProvider: config.aiProvider,
      // A harness planner's thinking effort (ADR-0009). Surfaces need it back
      // to render the current level; without it the picker shows "default"
      // for a planner that is running at "high".
      plannerThinkingEffort: config.plannerThinkingEffort ?? '',
      ...(unusedPlanningKey ? { unusedPlanningKey } : {}),
      // The saved level, read through the service so an environment override
      // is reported the way the next plan will read it (ADR-0001, ADR-0030).
      autonomousMode: this.settingsService.autonomousMode(),
      maxParallel: config.maxParallelSessions,
      traces: config.traces,
      modelAllowlist: userSettings.modelAllowlist,
      // The model remembered per planner backend (this task), so a surface can
      // render what's remembered without a second round-trip.
      plannerModels: userSettings.plannerModels,
      // An open session shows what it was opened with; a closed or unknown id
      // falls back to the file, which is what a new session starts from (ADR-0030).
      // Cleanup and deletion are one setting for every session, so they always come from the file.
      run: live ? { ...live.runSettings(), logCleanupDays: savedRun.logCleanupDays, sessionDeletionDays: savedRun.sessionDeletionDays } : savedRun,
      // Read here, where the kill switch lives: a renderer or webview cannot read this process's environment (ADR-0055 D21).
      delegationOffered: delegationOffered(),
      ...(live?.delegationPending ? { delegationPending: true } : {}),
      ...(this.unsavedChoices.size > 0 ? { unsavedEnvKeys: [...this.unsavedChoices] } : {}),
    };
  }

  /**
   * Save the user's run settings, and apply them at once to `sessionId`'s run
   * when that session is open here (ADR-0030). Other sessions keep the values
   * they were opened with. Throws a {@link RunSettingsError}, saving nothing,
   * for a value out of range.
   */
  updateRunSettings(changes: Partial<GlobalRunSettings>, sessionId?: string, workspace?: string): SettingsResponse {
    // Looked up first, so a change refused for another workspace's session saves nothing either.
    const live = sessionId ? this.live(sessionId, workspace) : undefined;
    this.settingsService.updateRunSettings(changes);
    // The days count from now, so their record starts now.
    if (changes.sessionDeletionDays) this.keepDeletionTime();
    live?.applyRunSettings(changes);
    this.settingsChanged(Object.keys(changes));
    return this.getSettings(sessionId, workspace);
  }

  /** The `containers` setting as a surface shows it: `prove` starts a throwaway container to measure (ADR-0059 L3). */
  containerStatus(prove: boolean, workspace?: string): Promise<ContainerStatus> {
    const { worktreeSetupCommand: setupCommand } = this.plannerConfig(undefined, workspace);
    return containerStatus(this.settingsService.getAll().containers, { prove, ...this.docker(), ...(setupCommand ? { setupCommand } : {}) });
  }

  /** The way a surface changes that setting, and where it then stands; a running Session keeps what it opened with. */
  async changeContainers(change: ContainerChange, workspace?: string): Promise<ContainerChangeResponse> {
    const refused = await changeContainers(change, { settings: this.settingsService, ...this.docker() });
    this.settingsChanged(['containers']);
    return { refused, status: await this.containerStatus(false, workspace) };
  }

  private docker(): { cli?: DockerCli } {
    return this.suppliedDockerCli ? { cli: this.suppliedDockerCli } : {};
  }

  /**
   * The workspace whose runner catalog a settings read or write is judged
   * against: an open session's own, else the one the client says it is in,
   * refused for a session another workspace holds under the id. Without either
   * the daemon's cwd stands in. One daemon serves several
   * workspaces, and each may name another Claude account in its environment.
   */
  private settingsWorkspace(sessionId: string | undefined, workspace: string | undefined): string | undefined {
    return (sessionId ? this.live(sessionId, workspace)?.workspaceRoot : undefined) ?? workspace;
  }

  /**
   * The catalog `selectPlanner` should judge `provider`'s
   * remembered model against — a harness planner's own runner catalog, or the
   * cross-provider picker list for a vendor (ADR-0009), same split as
   * `plannerModelItems` in the TUI reducer. Read from whatever the resolver
   * has already cached so this stays synchronous; the routes discover it
   * first where it decides the answer ({@link discoverPlannerCatalogs},
   * {@link writeSettings}), and a catalog still cold degrades to an empty one
   * rather than kicking off discovery mid-settings-write.
   */
  private plannerCatalogFor(provider: PlannerBackendId, workspace?: string): PlannerModelCandidate[] {
    return this.resolverFor(workspace).cachedPlannerCatalog(provider);
  }

  /**
   * Discover the runner catalog a settings read for `workspace` is judged
   * against, when the read consults one not yet held. Most reads consult
   * none — a vendor planner, a model picked in that workspace, an agent's
   * alias or remembered pick — and answer at once, however slow the runner
   * is to list its models (ADR-0040). Only a configured model whose owner
   * only the catalog can tell waits: a cold one would report the wrong model.
   * Never throws: a catalog that cannot be discovered stays empty.
   */
  async discoverPlannerCatalogs(sessionId: string | undefined, requestWorkspace: string | undefined): Promise<void> {
    const live = sessionId ? this.live(sessionId, requestWorkspace) : undefined;
    const workspace = this.settingsWorkspace(sessionId, requestWorkspace);
    const consulted: PlannerBackendId[] = [];
    void this.plannerConfig(undefined, workspace, (provider) => {
      consulted.push(provider);
      return this.plannerCatalogFor(provider, workspace);
    }, live ? () => live : undefined).planner;
    await this.discoverUnheld(workspace, consulted);
  }

  /**
   * Save a settings write, as a route makes it. A write that changes who
   * plans goes through the planner-change rule, after the planner changes
   * made before it, waiting for a catalog only where it decides the answer;
   * every other write (a key, an allowlist, a limit) lands at once (ADR-0040).
   * A planner change made in a session this daemon holds is that session's,
   * and the default follows it; one made in none changes the default alone,
   * and no open session (ADR-0085).
   */
  async writeSettings(changes: Record<string, unknown>, sessionId?: string, requestWorkspace?: string): Promise<SettingsUpdateResponse> {
    const change = plannerChangeOf(changes, admittedEnv(changes)?.accepted);
    if (!changesPlanner(change)) return this.saveSettings(changes, sessionId, requestWorkspace);
    const live = sessionId ? this.live(sessionId, requestWorkspace) : undefined;
    const workspace = this.settingsWorkspace(sessionId, requestWorkspace);
    const persist = changes.persist !== false;
    const selection = await this.plannerChanges.apply(change, live ? this.sessionPlannerHost(live, workspace) : this.plannerChangeHost(workspace, persist));
    if (live) {
      this.inheritedPlanners.delete(live);
      this.followSession(live, workspace, { picked: true, persist });
    }
    return this.saveSettings(changes, sessionId, requestWorkspace, selection);
  }

  /** Where a planner change made in `session` reads its state and catalogs, and saves its answer: the session alone. */
  private sessionPlannerHost(session: Session, workspace: string | undefined): PlannerChangeHost {
    return {
      store: sessionPlannerChoice({ session, config: () => this.sessionConfig(session, workspace), memory: this.plannerModelMemory }),
      catalogs: this.resolverFor(workspace),
      refuseBlockedRunner: (runner, askedSince) => this.refuseBlockedRunner(runner, workspace, { askedSince }),
    };
  }

  /**
   * The session the user just sent a message in, which the default follows
   * when it plans with another choice (ADR-0085). Each route a person's
   * message comes by asks here; a turn the session starts itself does not.
   */
  userSpokeIn(sessionId: string, workspace: string | undefined): Session {
    const session = this.session(sessionId, workspace);
    this.followSession(session, this.sessionWorkspaces.get(sessionId), { picked: false });
    this.followRunners(session);
    return session;
  }

  /**
   * The default follows the session the user last acted in (ADR-0085): every
   * pick there, and a message sent there while it plans with another choice
   * than the default's. A turn the user did not start never calls this.
   * While the installed-planner probe is out, the move waits for it, behind
   * the seeds of the sessions already open: a session still waiting for its
   * seed follows the default as it is, so moving it first would seed that
   * session with this one's choice. A save that fails is held in
   * {@link unsavedChoices}, so the settings read its `settings_changed` asks
   * for names it.
   */
  private followSession(session: Session, workspace: string | undefined, { picked, persist = true }: { picked: boolean; persist?: boolean }): void {
    if (!picked && this.inheritedPlanners.has(session)) return;
    const move = () => {
      const { provider, model, effort } = this.sessionConfig(session, workspace).planner;
      if (!picked && samePlannerChoice(this.defaultPlannerChoice(workspace), { provider, model, effort })) return;
      this.defaultStore(workspace, () => undefined, persist).save({ provider, model, effort });
      this.pickedModel = { model, provider, workspace: workspaceKey(workspace) };
      this.settingsChanged(['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT']);
    };
    if (installedPlannerAnswered() && !this.defaultMove) {
      move();
      return;
    }
    // In order behind any move already waiting, so the last one made is the one that stands.
    const waiting: Promise<void> = (this.defaultMove ?? Promise.resolve())
      .then(() => installedPlannerDetected())
      .then(move)
      .catch(() => undefined)
      .finally(() => {
        if (this.defaultMove === waiting) this.defaultMove = null;
      });
    this.defaultMove = waiting;
  }

  /**
   * The default's store (ADR-0085). Before it moves, every open session whose
   * own choice cannot plan pins the default as it stands, so the move does not
   * reach the session through its stand-in. Each move is saved to
   * `~/.ordewell/.env`, so a daemon started again seeds new sessions from it,
   * unless `persist` is false: a write sent with `persist: false`, a one-off
   * in the client's shell.
   */
  private defaultStore(workspace: string | undefined, notePick: (model: string, provider: PlannerBackendId) => void, persist = true): PlannerChoiceStore {
    const store = daemonPlannerChoice({
      config: () => this.plannerConfig(undefined, workspace),
      memory: this.plannerModelMemory,
      persist: (env) => { if (persist) this.saveChoices(env); },
      notePick,
    });
    return {
      ...store,
      save: (parts) => {
        this.pinFallbacks();
        store.save(parts);
      },
      notePick: (model, provider) => {
        this.pinFallbacks();
        store.notePick(model, provider);
      },
    };
  }

  /**
   * Save the default planner choice or Parallel tasks to `~/.ordewell/.env`,
   * holding each key whose save failed in {@link unsavedChoices}, and letting
   * go of each one saved, until a later save of it succeeds.
   */
  private saveChoices(env: Record<string, string>): void {
    const failed = saveChoices(env);
    for (const key of Object.keys(env).filter((name) => SAVED_CHOICE_ENV.includes(name))) {
      if (failed.includes(key)) this.unsavedChoices.add(key);
      else this.unsavedChoices.delete(key);
    }
  }

  /** Each open session's planner read once, which pins a stand-in for each whose own choice cannot plan now. */
  private pinFallbacks(): void {
    for (const [sessionId, session] of this.sessions) void this.sessionConfig(session, this.sessionWorkspaces.get(sessionId)).planner;
  }

  /** Where a planner change in `workspace` reads its state and catalogs, and saves its answer. */
  private plannerChangeHost(workspace: string | undefined, persist: boolean): PlannerChangeHost {
    return {
      store: this.defaultStore(workspace, (model, provider) => { this.pickedModel = { model, provider, workspace: workspaceKey(workspace) }; }, persist),
      catalogs: this.resolverFor(workspace),
      refuseBlockedRunner: (runner, askedSince) => this.refuseBlockedRunner(runner, workspace, { askedSince }),
    };
  }

  /**
   * Discover the catalogs of `providers` that `workspace`'s resolver does not
   * hold yet; a held one, or a degraded one discovery still remembers,
   * answers at once. Never throws.
   */
  private async discoverUnheld(workspace: string | undefined, providers: PlannerBackendId[]): Promise<void> {
    const resolver = this.resolverFor(workspace);
    await Promise.all([...new Set(providers)].map((provider) => resolver.plannerCatalog(provider)));
  }

  /**
   * Everything in a settings write but its planner change, which `selection`
   * says was already applied: the planner's own variables are then the rule's
   * to write, not the body's.
   */
  private saveSettings(changes: Record<string, unknown>, sessionId: string | undefined, requestWorkspace: string | undefined, selection?: PlannerSelectionResult): SettingsUpdateResponse {
    const workspace = this.settingsWorkspace(sessionId, requestWorkspace);

    // Only allowlisted keys reach `process.env`, and everything else comes back
    // to the caller by name — the daemon's environment is inherited by every
    // runner it spawns, so this write is the whole of `admitSettingsEnv`'s
    // reason to exist. All downstream reads below use `envChanges`, which is
    // the admitted subset, never the raw body.
    const admission = admittedEnv(changes);
    const envChanges = admission ? admission.accepted : undefined;

    let unsavedEnvKeys: string[] = [];
    if (envChanges) {
      const credentialKeys: string[] = [];
      let saved = false;
      for (const [key, value] of Object.entries(envChanges)) {
        if (selection && isPlannerChoiceEnv(key)) continue;
        // Ordewell's own, saved or not: a key held here after a failed save reaches no agent either (#511).
        setOrdewellEnv(key, removesCredential(key, value) ? undefined : value);
        // Only a credential or endpoint change touches what a catalog
        // contains. A planner, model or effort pick does not, and invalidating
        // on one would wipe the very cache `plannerCatalogFor` reads
        // synchronously, right before the next call's switch needs it.
        if (PROVIDER_CREDENTIAL_ENV.has(key)) credentialKeys.push(key);
        if (isSavedCredential(key)) saved = true;
      }
      // A key a surface set outlives this daemon. An inherited write is the
      // environment the client was started under, which may hold a key the
      // shell exported for its own life only: it is never written to disk, and
      // neither is a write its client sent as a one-off (`persist: false`).
      if (changes.inherited !== true && changes.persist !== false) {
        if (saved) unsavedEnvKeys = saveCredentials(envChanges);
        // Parallel tasks too (ADR-0030); the default planner choice is saved
        // where the default moves (`defaultStore`).
        if (envChanges.ORDEWELL_MAX_PARALLEL !== undefined) this.saveChoices({ ORDEWELL_MAX_PARALLEL: envChanges.ORDEWELL_MAX_PARALLEL });
        const traces = Object.entries(envChanges).filter(([key]) => key.startsWith('ORDEWELL_TRACES'));
        if (traces.length) this.saveChoices(Object.fromEntries(traces));
      }
      // The scheduler reads the limit on every tick, but a raised one would
      // only be seen at the next verdict; the runs waiting for a slot start now.
      if (envChanges.ORDEWELL_MAX_PARALLEL !== undefined) {
        for (const [id, session] of this.sessions) {
          session.reschedule().catch((err) => {
            console.error(`[web] reschedule failed for session ${id}: ${err instanceof Error ? err.message : err}`);
          });
        }
      }
      // A new/changed provider key or base URL must re-probe the catalog, every
      // workspace's included; without this the picker keeps serving the
      // pre-key cache until restart.
      if (credentialKeys.length > 0) {
        // Only the vendors these keys belong to: the others' catalogs, and the agents none of whose keys changed, keep theirs.
        this.modelResolver.invalidate({ vendors: vendorsOfEnvKeys(credentialKeys) });
        this.dropUnkeyedProviderLists();
        // A saved key can sign an agent in with no login of its own (ADR-0060,
        // R9): a signed-out verdict taken before it, recorded or cached, is no
        // longer evidence, and the next start must not be refused on it.
        forgetSignedOutRunnerAuth();
        for (const installation of new Set([this.runnerInstallation, ...this.workspaceInstallations.values()])) installation.refresh?.();
      }
    }

    if (changes.modelAllowlist && typeof changes.modelAllowlist === 'object') {
      const allowlist = changes.modelAllowlist as Record<string, unknown>;
      for (const [runner, ids] of Object.entries(allowlist)) {
        if (Array.isArray(ids)) {
          this.settingsService.setModelAllowlist(runner, ids.map(String));
        } else if (ids === null) {
          this.settingsService.setModelAllowlist(runner, undefined);
        }
      }
    }

    // Full/Guarded is a saved user setting (ADR-0030), not an environment
    // write: ORDEWELL_AUTONOMOUS_MODE is refused below on purpose.
    if (typeof changes.autonomousMode === 'boolean') {
      this.settingsService.setAutonomousMode(changes.autonomousMode);
    }

    if (envChanges) for (const monitor of this.accountLimits.values()) monitor.refresh();

    // Refused keys are named back rather than dropped: a client that sent one
    // wrote it to `.env` on the strength of this response, and would otherwise
    // reinstate the refusal as the next daemon's startup environment.
    const rejectedEnvKeys = admission?.rejected ?? [];
    const settings: SettingsUpdateResponse = this.getSettings(sessionId, workspace);
    if (rejectedEnvKeys.length > 0) settings.rejectedEnvKeys = rejectedEnvKeys;
    // The read names the default planner choice and Parallel tasks keys not saved, this write's or an earlier move's.
    unsavedEnvKeys = [...new Set([...unsavedEnvKeys, ...(settings.unsavedEnvKeys ?? [])])];
    if (unsavedEnvKeys.length > 0) settings.unsavedEnvKeys = unsavedEnvKeys;
    if (selection?.recall) settings.switchRecall = selection.recall;
    this.settingsChanged([...new Set([...Object.keys(changes), ...Object.keys(envChanges ?? {})])]);
    return settings;
  }

  /**
   * A vendor whose credential is gone keeps no list to route a model to it,
   * or the next turn would be sent to a planner the settings response no
   * longer names. Pruned rather than cleared: the vendors that still hold a
   * key keep routing their models until the catalog is discovered again, so
   * adding a second key does not move the planner off the first.
   */
  private dropUnkeyedProviderLists(): void {
    if (!this.cachedProviderLists) return;
    const keyed = new Set<string>(configuredProviders(new WebConfig()));
    this.cachedProviderLists = Object.fromEntries(
      Object.entries(this.cachedProviderLists).filter(([provider]) => keyed.has(provider)),
    );
  }

  setOrchestratorModel(model: string): string {
    process.env.ORCHESTRATOR_MODEL = model;
    this.settingsChanged(['ORCHESTRATOR_MODEL']);
    return model;
  }

  /**
   * The catalog as `workspace`'s runners see it: Claude Code's picker lineup
   * follows the `CLAUDE_CONFIG_DIR` that workspace's environment sets.
   * Without a workspace the daemon's cwd stands in.
   *
   * A list once discovered is held for the daemon's life, so `refresh`, the
   * user's own, asks every runner again.
   *
   * `cached` answers from what discovery already holds, spawning no runner's
   * CLI and fetching no catalog: a runner never discovered lists nothing. A
   * read that only flags assignments asks this way, since one cold or broken
   * CLI (an `opencode` that cannot start its service fails only after tens of
   * seconds) would otherwise hold it up, as `SessionCatalog.scope()` is never
   * held up either.
   *
   * `withinMs` bounds the wait for a client that gives up on its read: the
   * runners still being asked are named in `pendingRunners`, and their
   * discovery runs on for the next read to find.
   *
   * `sessionId`, of a session this daemon holds, answers `orchestratorModel`
   * with that session's own planner model; without one, the default's (ADR-0085).
   */
  async getProviderModels(workspace?: string, { cached = false, refresh = false, withinMs, sessionId }: { cached?: boolean; refresh?: boolean; withinMs?: number; sessionId?: string } = {}): Promise<ModelsResponse> {
    const live = sessionId ? this.live(sessionId, workspace) : undefined;
    const config = new WebConfig();
    const resolver = this.resolverFor(workspace);
    if (refresh && !cached) resolver.refreshRunnerModels();

    const runnerIds = this.registry.list().map((p) => p.manifest.name);
    const { runnerModels, orchestratorModels, pending } = cached
      ? { runnerModels: Object.fromEntries(runnerIds.map((id) => [id, resolver.getCachedRunnerModels(id)])), orchestratorModels: resolver.getCachedPickerOptions(), pending: [] as RunnerId[] }
      : await this.discoverProviderModels(resolver, runnerIds, withinMs);
    const providerErrors = resolver.getDiscoveryErrors();
    const providerStale = resolver.getStaleListings();
    const runnerErrors = resolver.getRunnerDiscoveryErrors();
    const plannerErrors = resolver.getPlannerDiscoveryErrors();

    const allModels: DiscoveredModel[] = [];
    const seen = new Set<string>();
    const modelsByRunner: Record<string, DiscoveredModel[]> = {};

    for (const id of runnerIds) {
      modelsByRunner[id] = runnerModels[id] ?? [];
      for (const m of modelsByRunner[id]) {
        if (!seen.has(m.modelId)) {
          seen.add(m.modelId);
          allModels.push(m);
        }
      }
    }

    const providers = configuredProviders(config);

    return {
      models: allModels,
      modelsByRunner,
      modesByRunner: runnerModesFrom(this.registry, runnerIds),
      orchestratorModel: (live ? this.sessionConfig(live, workspace) : this.plannerConfig(undefined, workspace)).orchestratorModel,
      providers,
      orchestratorModels,
      providerErrors,
      ...(Object.keys(providerStale).length > 0 ? { providerStale } : {}),
      runnerErrors: {
        ...runnerErrors,
        // A runner not asked yet, the vendor catalogs still loading ahead of it, has said nothing of itself.
        ...Object.fromEntries(pending.filter((id) => !runnerErrors[id] && modelsByRunner[id]?.length === 0)
          .map((id) => [id, unlistedRunnerMessage(this.registry.getManifest(id)?.displayName ?? id, 'pending')])),
      },
      ...(Object.keys(plannerErrors).length > 0 ? { plannerErrors } : {}),
      ...(pending.length > 0 ? { pendingRunners: pending } : {}),
    };
  }

  private async discoverProviderModels(resolver: ModelResolver, runnerIds: RunnerId[], withinMs?: number): Promise<{ runnerModels: Partial<Record<RunnerId, DiscoveredModel[]>>; orchestratorModels: OrchestratorOption[]; pending: RunnerId[] }> {
    const sandbox = this.codexSandbox.ensure();
    // Awaited below; marked handled now, so a failed catalog load before then
    // does not leave its rejection unhandled.
    sandbox.catch(() => {});
    const answered: Partial<Record<RunnerId, DiscoveredModel[]>> = {};
    const discovery = (async (): Promise<OrchestratorOption[]> => {
      // The vendor catalogs first: a runner started on a key Ordewell holds can
      // be handed the model that key's catalog says its account is served
      // (Qwen's, ADR-0060 R9), and a discovery begun before the catalog is held
      // would list a model the account may be refused, until the next refresh.
      const providerLists = await resolver.refresh();
      // A bounded read asks one runner at a time, all at once, so an answer is
      // held as it comes rather than when the slowest does.
      const asks = withinMs === undefined ? [runnerIds] : runnerIds.map((id) => [id]);
      await Promise.all([
        ...asks.map(async (ids) => {
          const found = await resolver.modelsForRunners(ids);
          for (const id of ids) answered[id] = found[id] ?? [];
        }),
        sandbox,
      ]);
      // `refresh()` populates the picker cache, so this is the same fetch — no
      // second network round-trip. Errors are whatever that fetch recorded.
      const orchestratorModels = await resolver.pickerOptions();
      this.cachedProviderLists = providerLists;
      return orchestratorModels;
    })();

    const orchestratorModels = withinMs === undefined ? await discovery : await withinTime(discovery, withinMs);

    return {
      runnerModels: Object.fromEntries(runnerIds.map((id) => [id, answered[id] ?? resolver.getCachedRunnerModels(id)])),
      orchestratorModels: orchestratorModels ?? resolver.getCachedPickerOptions(),
      pending: runnerIds.filter((id) => answered[id] === undefined),
    };
  }

  knowsRunner(id: string): boolean {
    return this.registry.getManifest(id) !== undefined;
  }

  getRunnerState(workspace?: string): { enabledRunners: RunnerId[]; orchestratorModel: string } {
    const config = this.plannerConfig(undefined, workspace);
    return { enabledRunners: config.enabledRunners, orchestratorModel: config.orchestratorModel };
  }

  /**
   * The resolver whose runner catalogs are discovered under `workspace`'s
   * environment, the one its tasks are launched with. Kept per workspace,
   * since one daemon serves several and a catalog is cached until refreshed;
   * the vendor catalogs are shared by all of them.
   */
  private resolverFor(workspace: string | undefined): ModelResolver {
    if (this.suppliedModelResolver || !workspace) return this.modelResolver;
    const key = workspaceKey(workspace);
    if (key === workspaceKey(undefined)) return this.modelResolver;
    return this.modelResolver.withRunnerEnv(key, async () => process.env, undefined, () => workspaceEnvOf(key, { root: key }));
  }

  /**
   * The probe that judges a login for `workspace`, cached so its auth
   * verdicts survive between runner-list refreshes. Without a workspace the
   * daemon's cwd is what the request would plan with anyway. A view of the
   * daemon's own probe: whether a CLI is installed is the host's, so one
   * `--version` answers detection and every workspace's list alike.
   */
  private installationFor(workspace: string | undefined): RunnerInstall {
    if (this.suppliedRunnerInstallation) return this.suppliedRunnerInstallation;
    if (!workspace) return this.runnerInstallation;
    const key = resolve(workspace);
    let installation = this.workspaceInstallations.get(key);
    if (!installation) {
      const host = this.runnerInstallation;
      installation = host instanceof RunnerInstallation
        ? host.at(key)
        : new RunnerInstallation(this.registry, undefined, undefined, {
          env: () => workspaceEnvOf(key, { root: key }),
          workspace: () => key,
        });
      this.workspaceInstallations.set(key, installation);
    }
    return installation;
  }

  /**
   * Runners whose CLI is actually installed on the host, with display name and
   * enabled state. Only these should be offered for selection — an uninstalled
   * runner can't be spawned. `workspace` names whose account the auth verdict
   * is about; without it the daemon's cwd stands in.
   */
  async getInstalledRunners(
    workspace?: string,
    options: { recheck?: readonly string[]; cached?: boolean } = {},
  ): Promise<RunnersResponse['runners']> {
    return (await this.listRunners(workspace, options)).runners;
  }

  /**
   * The runner list as `GET /api/runners` answers it: the installed runners,
   * and the planner model judged against the catalog the settings read
   * consults ({@link discoverPlannerCatalogs}).
   *
   * `withinMs` bounds the wait for a surface that gives up on its read, as a
   * partial model catalog does: on a slow machine one CLI's `--version` or
   * sign-in can outlast it. The answer then lists every runner judged so far
   * and names the others in `pendingRunners`; their probes run on, into the
   * caches a `cached` read answers from, so the surface reads again rather
   * than the user pressing Retry.
   */
  async getRunnerList(
    workspace?: string,
    { withinMs, sessionId, ...options }: { recheck?: readonly string[]; cached?: boolean; withinMs?: number; sessionId?: string } = {},
  ): Promise<RunnersResponse> {
    const started = Date.now();
    const { runners, pending } = await this.listRunners(workspace, options, withinMs, sessionId);
    const catalogs = this.discoverPlannerCatalogs(undefined, workspace);
    // A catalog still out leaves the planner model as the held catalog says; the next read has it.
    if (withinMs === undefined) await catalogs;
    else await withinTime(catalogs, Math.max(0, withinMs - (Date.now() - started)));
    return {
      runners,
      orchestratorModel: this.getRunnerState(workspace).orchestratorModel,
      platform: process.platform,
      ...(pending.length > 0 ? { pendingRunners: pending } : {}),
    };
  }

  private async listRunners(
    workspace: string | undefined,
    { recheck = [], cached = false }: { recheck?: readonly string[]; cached?: boolean },
    withinMs?: number,
    sessionId?: string,
  ): Promise<{ runners: RunnersResponse['runners']; pending: RunnerId[] }> {
    const installation = this.installationFor(workspace);
    const runners = this.registry.list();
    /** Each runner's verdict as it lands: its usability when installed, null when not. */
    const judged = new Map<RunnerId, RunnerUsability | null>();
    const sweep = (async () => {
      // The user's own recovery (a finished login, or a recheck asked for) is
      // asked before the list, so the list it answers already says what came of
      // it; the list on its own keeps what a turn or discovery recorded. Only a
      // registered runner is asked, so a request cannot spawn an unknown name.
      const check = this.signInCheck(workspace);
      await Promise.all(recheck.filter((runner) => this.registry.getManifest(runner)).map((runner) => recheckRunnerSignIn(runner, check)));
      // The runner list is the one place a user who just fixed their host looks
      // again, so every cached answer is asked afresh: the Codex sandbox, the
      // install verdicts, and the agent detection behind the no-choice defaults.
      // A `cached` list is a surface reading again on its own (Settings opening,
      // a window's focus): it takes what the probes hold, which expire by
      // themselves, and only the user's Refresh pays for a sweep.
      if (!cached) {
        await this.codexSandbox.refresh();
        // Detection asks the daemon's own probe, so a workspace's list refreshes
        // both: otherwise the list shows a new agent the planner cannot see.
        for (const probe of new Set([installation, this.runnerInstallation])) probe.refresh?.();
      }
      // A cached list starts no detection: every settings read waits on one out,
      // so a surface's own re-read would hold the page for a whole sweep. It
      // reads the last detection's answer, waiting only for one still out.
      const detected = cached ? installedPlannerDetected() : this.detectInstalledPlanner();
      // Asked beside detection, not after it: the probes share one install
      // cache, so a CLI both ask about is spawned once and the list costs one
      // sweep. Each runner on its own, so a bounded list holds every answer
      // as it lands rather than when the slowest does. The auth verdict rides
      // along, never gating the list: a signed-out agent is installed and
      // offered, and a surface flags it.
      const judging = Promise.all(runners.map(async (p) => {
        const id = p.manifest.name;
        const installed = (await installation.filterInstalled([id])).includes(id);
        judged.set(id, installed ? await installation.runnerUsability(id) : null);
      }));
      // Awaited below, after detection: a probe failing first is not unhandled meanwhile.
      judging.catch(() => undefined);
      await detected;
      await judging;
    })();
    if (withinMs === undefined) await sweep;
    else await withinTime(sweep, withinMs);

    // Read once detection has answered: with no saved set, the default is the
    // detected agent. A bounded list read before it shows the saved set or
    // the defaults, and the read that follows shows the detected one. A held
    // session's own list, when the request names one (ADR-0086).
    const enabled = new Set(this.runnerListOf(sessionId, workspace));
    const unlisted = this.resolverFor(workspace).getRunnerUnlisted();
    // An installed CLI that cannot be started — a Windows `.cmd` shim, or an
    // ACP agent below its minimum version — stays in the list as unavailable
    // with its reason, so a surface can say why instead of hiding it (ADR-0009,
    // ADR-0060). A provider runner is installed only while its provider is
    // configured, so one with no key is not here at all (ADR-0070).
    const listed = runners.flatMap((p): RunnersResponse['runners'] => {
      const usability = judged.get(p.manifest.name);
      if (!usability) return [];
      const { usable, reason, auth, version, perToken } = usability;
      const provider = inProcessProvider(p.manifest);
      return [{
        id: p.manifest.name,
        name: p.manifest.displayName,
        enabled: enabled.has(p.manifest.name),
        ...(usable ? {} : { usable: false, ...(reason ? { reason } : {}) }),
        ...(auth ? { auth } : {}),
        ...(version ? { version } : {}),
        // Read from the same record and discovery answer the write checks
        // read (`refuseBlockedRunner`), so the list and the refusal agree.
        readiness: runnerReadiness(usability, unlisted[p.manifest.name]),
        plans: runnerPlans(p.manifest.name),
        ...(p.manifest.account ? { account: { runner: p.manifest.account.runner, id: p.manifest.account.id, runnerId: p.manifest.name, label: p.manifest.account.label } } : {}),
        ...(provider ? { provider } : {}),
        ...(perToken ? { perToken } : {}),
      }];
    });
    return { runners: listed, pending: runners.map((p) => p.manifest.name).filter((id) => !judged.has(id)) };
  }

  async generatePlan(sessionId: string, goal: string, runners: RunnerId[] | undefined, workspace: string, modelOverride?: string, start: SessionStart = {}): Promise<PlanState> {
    const opening = this.openPlanningSession(sessionId, runners, workspace, modelOverride, start);
    const session = opening instanceof Promise ? await opening : opening;
    return migratePlanState(await this.firstTurn(sessionId, session, () => session.generatePlan(goal, runners)));
  }

  /**
   * Refuse a new pick of `runner` in `workspace` — a planner switched to it, it
   * switched on, a task moved onto it — when its readiness blocks one
   * (ADR-0052). The picker's list may be stale, so it is judged here, as the
   * send gate judges a planner: a recorded sign-out is asked again first, so a
   * sign-in done since lets the pick through. A choice already made is never
   * the caller's to pass here. A planner pick probes `runner` afresh; a runner
   * switched on or a task moved (`held`) is judged from the verdict held, so a
   * slow agent's probe never holds the switch, and a runner removed since it
   * was probed is refused at its start.
   */
  async refuseBlockedRunner(runner: string, workspace: string | undefined, { askedSince, held = false, onLateRefusal }: { askedSince?: number; held?: boolean; onLateRefusal?: (refusal: RunnerNotReadyError) => void } = {}): Promise<void> {
    const manifest = this.registry.getManifest(runner);
    if (!manifest) return;
    const resolver = this.resolverFor(workspace);
    await refuseBlockedPick(runner, manifest.displayName, {
      ...this.signInCheck(workspace),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(askedSince !== undefined ? { askedSince } : {}),
      ...(held ? { held } : {}),
      ...(onLateRefusal ? { onLateRefusal } : {}),
      unlisted: () => resolver.getRunnerUnlisted(),
    });
  }

  /** {@link refuseBlockedRunner} for a task edit: only a move onto another runner is a new pick. */
  async refuseBlockedTaskRunner(sessionId: string, workspace: string | undefined, taskId: string, runner: string): Promise<void> {
    const session = this.session(sessionId, workspace);
    const task = flattenTasks(session.planTasks).find((t) => t.id === taskId);
    if (!task || task.assignedRunner === runner) return;
    await this.refuseBlockedRunner(runner, session.workspaceRoot, { held: true });
  }

  /**
   * Switch `id` on or off for planning. Switching on is a new pick, judged by
   * {@link refuseBlockedRunner}; one already on stays on, and off is never refused.
   */
  /** The user's runner accounts (ADR-0082), each with its sign-in as `workspace`'s probe reads it. */
  async listAccounts(workspace?: string): Promise<AccountsResponse> {
    const installation = this.installationFor(workspace);
    const enabled = new Set(new WebConfig({ enabledRunners: this.enabledRunnerOverride() }).enabledRunners);
    const accounts = await Promise.all(listRunnerAccounts().map(async (account) => {
      const usability = await installation.runnerUsability(account.runnerId).catch(() => undefined);
      return accountEntry(account, enabled.has(account.runnerId), usability);
    }));
    return { accounts, agents: accountAgents() };
  }

  /**
   * Add an account and switch its runner on: the user made it to use it, and
   * until its login runs its readiness says it is signed out (ADR-0052), which
   * every picker already flags.
   */
  async addAccount({ sessionId, ...request }: AddAccountRequest, workspace?: string): Promise<AccountChangeResponse> {
    const account = addRunnerAccount(request);
    // The id may be one removed before, whose catalog came from another folder.
    this.modelResolver.forgetRunnerModels(account.runnerId);
    // On in the session it was added from, and the default follows (ADR-0086):
    // with none saved, built on the detected default once it has answered, as
    // a toggle is ({@link enableRunner}).
    await this.detectedBeforeFirstDefault();
    this.setRunnerEnabled(account.runnerId, true, sessionId, workspace);
    this.accountsChanged();
    return this.accountChange(account.runnerId, workspace);
  }

  /** A new label: the id, and every plan and setting naming it, stay. */
  async renameAccount(runnerId: string, label: string, workspace?: string): Promise<AccountChangeResponse> {
    renameRunnerAccount(runnerId, label);
    this.accountsChanged();
    return this.accountChange(runnerId, workspace);
  }

  /**
   * Forget an account and switch its runner off in the default; its folder
   * and the sign-in in it stay where they are. A session's list may keep the
   * id, which no manifest names now, so it is left out where the list is read.
   */
  async removeAccount(runnerId: string, workspace?: string): Promise<AccountChangeResponse> {
    const removed = removeRunnerAccount(runnerId);
    this.modelResolver.forgetRunnerModels(runnerId);
    await this.detectedBeforeFirstDefault();
    this.setRunnerEnabled(runnerId, false);
    this.installationFor(workspace).refresh?.();
    this.accountsChanged();
    return { account: accountEntry(removed, false), ...(await this.listAccounts(workspace)) };
  }

  /**
   * The agent's own login for an account, as the client's login terminal runs
   * any runner's (ADR-0052): the daemon names the command and the account's
   * variables, and the client runs it where the person can type.
   */
  accountLogin(runnerId: string): AccountLoginResponse {
    const account = findRunnerAccount(runnerId);
    if (!account) throw new RunnerAccountError(`No account "${runnerId}" on this machine.`, 404);
    const label = accountRunnerLabel(RUNNER_LABELS[account.runner] ?? account.runner, account.label);
    const signIn = accountSignIn(account);
    if ('byHand' in signIn) throw new RunnerAccountError(`Ordewell has no login to run for ${label}. ${signIn.byHand}`);
    return { runner: runnerId, label, argv: signIn.login, env: accountEnv(runnerId) };
  }

  private async accountChange(runnerId: string, workspace?: string): Promise<AccountChangeResponse> {
    const list = await this.listAccounts(workspace);
    const account = list.accounts.find((entry) => entry.runnerId === runnerId);
    if (!account) throw new RunnerAccountError(`No account "${runnerId}" on this machine.`, 404);
    return { account, ...list };
  }

  /**
   * Every open socket hears the new list, and each workspace's limits are read
   * again with a collector per account; the runner lists read the registry,
   * which reads the accounts afresh.
   */
  private accountsChanged(): void {
    for (const [workspace, monitor] of this.accountLimits) {
      monitor.dispose();
      this.accountLimits.delete(workspace);
    }
    const accounts = listRunnerAccounts().map(({ runner, id, runnerId, label }) => ({ runner, id, runnerId, label }));
    const payload = JSON.stringify({ type: 'accounts_changed', accounts } satisfies AccountsChangedFrame);
    for (const [sessionId, clients] of this.clients) {
      this.send(sessionId, undefined, payload);
      for (const ws of clients) if (ws.readyState === ws.OPEN) this.connectAccountLimits(sessionId, ws);
    }
  }

  /**
   * With no enabled set saved, the first write of the default, and the pin
   * of the open sessions before it, are built on the detected default, which
   * must have answered first (ADR-0086). With a set saved, nothing waits.
   */
  private async detectedBeforeFirstDefault(): Promise<void> {
    if (this.enabledRunnerOverride() === undefined) await installedPlannerDetected();
  }

  async enableRunner(id: string, enabled: boolean, workspace: string | undefined, sessionId?: string): Promise<void> {
    // A saved session this daemon does not hold (a restart since its surface
    // opened it) is still that session's to change, not the default's: refused
    // as a message to it is, so the surface opens it again (ADR-0086).
    if (sessionId && workspace !== undefined && !this.heldSession(sessionId, workspace) && hasSavedSession(sessionId, workspace)) throw new SessionNotFoundError();
    // A toggle saves the enabled set it changes. With none saved yet it is
    // built on the detected default, which must have answered: built on the
    // stale one, it would save claude-code over the agents the probe finds,
    // and pin the open sessions to it. With a set saved, a detection still
    // out has nothing to say to it.
    if (this.enabledRunnerOverride() === undefined) await installedPlannerDetected();
    const on = this.runnerListOf(sessionId, workspace).includes(id);
    // Every toggle of this runner supersedes the one before it, so a check
    // still out for an earlier switch-on changes nothing once it answers.
    const key = `${workspace ?? ''}\0${sessionId ?? ''}\0${id}`;
    const pick = ++this.pickSeq;
    this.runnerPicks.set(key, pick);
    const session = sessionId ? this.heldSession(sessionId, workspace) : undefined;
    if (enabled && !on) {
      await this.refuseBlockedRunner(id, workspace, {
        held: true,
        onLateRefusal: (refusal) => this.undoLateRunnerPick(key, pick, id, workspace, sessionId, session, refusal),
      });
    }
    // The refusal above awaited: a toggle made meanwhile is the newer pick.
    if (this.runnerPicks.get(key) !== pick) return;
    if (!enabled) this.refuseSwitchingOffLast(id, sessionId, workspace);
    this.setRunnerEnabled(id, enabled, sessionId, workspace);
  }

  /**
   * A client's switch-off leaves a runner to assign (ADR-0043). An id no
   * manifest names, a removed account's, runs nothing and does not count.
   */
  private refuseSwitchingOffLast(id: string, sessionId: string | undefined, workspace: string | undefined): void {
    const list = this.runnerListOf(sessionId, workspace);
    if (!list.includes(id) || toggled(list, id, false).some((other) => this.registry.getManifest(other))) return;
    const label = this.registry.getManifest(id)?.displayName ?? id;
    throw new Error(`${label} is the only runner on, so it stays on: switch another one on first.`);
  }

  private pickSeq = 0;
  /** The latest toggle of each runner (by workspace, session and id), for {@link undoLateRunnerPick}. */
  private readonly runnerPicks = new Map<string, number>();

  /**
   * A switch-on admitted on the held verdict once the grace passed is judged
   * when its probe answers (ADR-0086): an answer that says the runner cannot
   * be picked switches it back off, tells every client the list changed, and
   * says why. A pick since replaced, or a session no longer held, changes nothing.
   */
  private undoLateRunnerPick(key: string, pick: number, id: string, workspace: string | undefined, sessionId: string | undefined, session: Session | undefined, refusal: RunnerNotReadyError): void {
    if (this.runnerPicks.get(key) !== pick) return;
    if (session && (!sessionId || this.heldSession(sessionId, workspace) !== session)) return;
    if (!this.runnerListOf(sessionId, workspace).includes(id)) return;
    this.setRunnerEnabled(id, false, sessionId, workspace);
    const label = this.registry.getManifest(id)?.displayName ?? id;
    const notice: SessionNotice = { type: 'notice', level: 'warn', message: `${label} was switched back off. ${refusal.message}` };
    for (const target of sessionId ? [sessionId] : [...this.clients.keys()]) this.broadcast(target, workspace, notice);
  }

  /** The ids of `list` no manifest names, which a request starting a session is refused over (ADR-0086). */
  unknownRunners(list: readonly string[]): string[] {
    return list.filter((id) => this.registry.getManifest(id) === undefined);
  }

  /** The probe and the catalog that judge `workspace`'s account, for {@link recheckRunnerSignIn} and a pick's judgment. */
  /**
   * How a session's planner gate asks again in `workspace`, and a child's in
   * its own worktree. A worktree's probe and resolver view are the pool's, kept
   * for its lifetime as a root workspace's are: a child's end never lets them
   * go, since a Session may still be opening there, its probe out.
   */
  private sessionSignIn(workspace: string): SessionSignIn {
    return { installation: this.signInCheck(workspace).installation, at: (child) => this.sessionSignIn(child) };
  }

  private signInCheck(workspace: string | undefined): RunnerRecheck {
    const installation = this.installationFor(workspace);
    return {
      installation: {
        refresh: (runner) => installation.refresh?.(runner),
        recheck: (runner) => (installation.recheck ? installation.recheck(runner) : installation.runnerUsability(runner)),
        runnerUsability: (runner) => installation.runnerUsability(runner),
      },
      resolver: this.resolverFor(workspace),
      manifests: this.registry,
    };
  }

  /**
   * Build the session a new planning conversation runs in and register it in
   * place of any live one, for {@link firstTurn} to run its first turn on.
   * A planner recorded signed out is asked again first, as the first turn's
   * gate would ask it (ADR-0052), since the judgment below comes before that
   * gate; with nothing to ask the session is registered in this tick.
   */
  private openPlanningSession(sessionId: string, runners: RunnerId[] | undefined, workspace: string, modelOverride?: string, { planner, inheritedPlanner, enabledRunners }: SessionStart = {}): Session | Promise<Session> {
    // The one it replaces must be this workspace's: another's is not this conversation to end.
    this.live(sessionId, workspace);
    const session = this.createSessionFor(sessionId, workspace, modelOverride);
    // The list toggled before the first message (ADR-0086): the runners the
    // seat below judges, and the default follows once the session is seated.
    if (enabledRunners) session.chooseRunners(enabledRunners);
    const seat = (): Session | Promise<Session> => {
      const seated = this.askThenSeat(sessionId, runners, workspace, session);
      if (!enabledRunners) return seated;
      return seated instanceof Promise ? seated.then((held) => { this.followRunners(held); return held; }) : (this.followRunners(seated), seated);
    };
    if (planner) return this.startWithPlanner(session, workspace, planner).then(seat);
    if (inheritedPlanner) return this.startInherited(session, workspace, inheritedPlanner).then(seat);
    return seat();
  }

  /**
   * The planner the client's environment names (`AI_PROVIDER` in its shell),
   * switched to as no pick, then the model and effort that environment names
   * beside it, written to this session alone: never a write with no session,
   * which would move the default every new session starts from (ADR-0085),
   * and never through the pick rule, which would remember them for that
   * planner. A vendor's slug left for a coding agent is read past, to the
   * agent's own pick, as it is in the daemon's environment (ADR-0009).
   */
  private async startInherited(session: Session, workspace: string, inherited: SessionPlannerChoice): Promise<void> {
    await this.startWithPlanner(session, workspace, { provider: inherited.provider }, { picked: false });
    const own = inheritedModelOf(inherited);
    if (own) await this.sessionPlannerHost(session, workspace).store.save(own);
  }

  /**
   * A planner the request starting the session named (ADR-0085): applied to
   * the new session as a pick made in it is, so the default follows it too.
   * Refused whole, as a pick is, before the session takes anyone's place. One
   * the client's environment named (`picked: false`) is applied the same way
   * but is no pick: the default follows neither it nor a message sent in the
   * session, until a pick is made there.
   */
  private async startWithPlanner(session: Session, workspace: string, planner: SessionPlannerChoice, { picked = true }: { picked?: boolean } = {}): Promise<void> {
    try {
      await this.plannerChanges.apply(planner, this.sessionPlannerHost(session, workspace));
    } catch (err) {
      session.destroy();
      throw err;
    }
    if (picked) this.followSession(session, workspace, { picked: true });
    else this.inheritedPlanners.add(session);
  }

  private askThenSeat(sessionId: string, runners: RunnerId[] | undefined, workspace: string, session: Session): Session | Promise<Session> {
    const asking = installedPlannerAnswered() ? session.askPlannerSignIn() : null;
    return asking ? asking.then(() => this.seatPlanningSession(sessionId, runners, workspace, session)) : this.seatPlanningSession(sessionId, runners, workspace, session);
  }

  private seatPlanningSession(sessionId: string, runners: RunnerId[] | undefined, workspace: string, session: Session): Session {
    this.live(sessionId, workspace);
    // Judged on the new session's config (which carries the request's model)
    // and before the old session is destroyed, so a refusal leaves it alone.
    // Not while the installed-planner probe is out: its answer can be the
    // planner, and judging the openrouter fallback now would refuse the very
    // keyless first run the probe exists for, so that judgement is the first
    // turn's own gate. The runners are judged on the same terms: before the
    // probe answers, the enabled set is a guess a refusal must not rest on.
    if (installedPlannerAnswered()) {
      session.assertPlannerReady();
      session.assertRunnersEnabled(runners);
    }
    // After the new session is built, so a refusal above leaves the live one
    // alone; before the set, so its runners and planner turn stop broadcasting.
    this.destroy(sessionId);
    // Registered before the blocking call, not after: research inside
    // the first planner turn can raise an approval and await the answer, and
    // that answer arrives over POST /api/approvals/:sessionId — which 404s
    // until the session is in this map. Registering only on return made the
    // first approval of every session unanswerable until its 5-minute timeout.
    this.registerSession(sessionId, workspace, session);
    this.warmCodexSandbox();
    return session;
  }

  /**
   * Conversational planning (ADR-0002): start the planner dialogue for a
   * session. Returns the current plan state — a committed plan when the
   * planner had enough context, otherwise the dialogue so far (last
   * assistant message lives in conversationHistory).
   */
  async startPlanning(sessionId: string, goal: string, runners: RunnerId[] | undefined, workspace: string, modelOverride?: string, options?: Pick<GeneratePlanOptions, 'surface' | 'unattended' | 'admitted' | 'from' | 'attachments'> & SessionStart): Promise<LegacyPlanState> {
    // Another workspace's open under the id is refused as such first; one held here is this conversation's own, its goal sent again before the opening answered.
    if (!this.live(sessionId, workspace) && hasSavedSession(sessionId, workspace)) throw new SessionExistsError(sessionId);
    const { planner, inheritedPlanner, enabledRunners, ...planning } = options ?? {};
    const first = { sessionId, workspace };
    this.opening.add(first);
    try {
      const opening = this.openPlanningSession(sessionId, runners, workspace, modelOverride, { ...(planner ? { planner } : {}), ...(inheritedPlanner ? { inheritedPlanner } : {}), ...(enabledRunners ? { enabledRunners } : {}) });
      const session = opening instanceof Promise ? await opening : opening;
      return await this.firstTurn(sessionId, session, () => session.startPlanning(goal, runners, planning));
    } finally {
      this.opening.delete(first);
    }
  }

  /**
   * Planning nobody watches (ADR-0083): resolved once the goal is admitted,
   * past the planner and runner refusals, while its first turn runs on asking
   * nobody. How the turn ends is the session's to keep, as an opening that
   * fails keeps its failure in the transcript, so nothing here waits for it.
   * Worded for the command line: the person runs the plan with `ordewell run`.
   */
  async startUnattendedPlanning(sessionId: string, goal: string, runners: RunnerId[] | undefined, workspace: string): Promise<void> {
    let admitted: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => { admitted = resolve; });
    const planning = this.startPlanning(sessionId, goal, runners, workspace, undefined, { surface: 'cli', unattended: true, admitted });
    planning.catch(() => undefined);
    await Promise.race([opened, planning.then(() => undefined)]);
  }

  /** The workspaces of the sessions this daemon holds. */
  workspacesHeld(): string[] {
    return [...new Set(this.sessionWorkspaces.values())];
  }

  /** The folders this computer has saved sessions in: those it finds, and those it holds a session of. */
  projects(): KnownProject[] {
    return knownProjects(this.workspacesNamed());
  }

  /** A held session's own name for its folder first: its live status is told under that one. */
  private workspacesNamed(): string[] {
    return [...this.workspacesHeld(), ...scanWorkspacesImpl()];
  }

  /**
   * Whether `folder` is one of `projects()`, by a name this computer has for it
   * exactly: a phone may still hold the one no longer listed. Every request
   * of a phone asks, so what the last look found stands for a second; a folder
   * it did not find is looked for again, since a session may just have begun there.
   */
  isProject(folder: string): boolean {
    if (!this.projectsSeen.folders.has(folder) || Date.now() - this.projectsSeen.at > PROJECTS_STAND_MS) {
      this.projectsSeen = { at: Date.now(), folders: new Set(this.workspacesNamed().filter(hasSessions)) };
    }
    return this.projectsSeen.folders.has(folder);
  }

  /**
   * A session a phone starts, whose request may come twice: tapped twice, or
   * sent again after its answer was lost. Another client's second goal for an
   * id replaces the first; a phone's is refused, from the moment the first
   * arrived. An id whose start left nothing behind is free again.
   */
  async startOnce<T>(sessionId: string, workspace: string, start: () => Promise<T>): Promise<T> {
    const begun = this.live(sessionId, workspace)?.planState != null || hasSavedSession(sessionId, workspace);
    if (begun || this.startingOnce.has(sessionId)) throw new SessionExistsError(sessionId);
    this.startingOnce.add(sessionId);
    try {
      return await start();
    } finally {
      this.startingOnce.delete(sessionId);
    }
  }

  /**
   * Continue the planner dialogue with the user's reply: queued behind the
   * first turn, even while it waits for the installed-planner probe, and
   * refused only while a turn of another kind holds the conversation. The
   * session's own planner gate waits for the probe, asks a planner recorded
   * signed out again, and judges the planner, as it does for every turn.
   */
  async continuePlanning(sessionId: string, message: string, workspace: string | undefined, surface?: ClientSurface, extras?: Pick<GeneratePlanOptions, 'sender' | 'from' | 'attachments'>): Promise<LegacyPlanState> {
    const session = this.userSpokeIn(sessionId, workspace);
    return session.continueConversation(message, { surface, ...extras });
  }

  /** Condense a session's conversation. The summary turn is a planner turn, so `cancelPlanning` stops it. */
  async compactConversation(sessionId: string, workspace: string | undefined): Promise<ConversationCompaction & { plan: LegacyPlanState }> {
    const session = this.session(sessionId, workspace);
    const compaction = await session.compactConversation();
    return { ...compaction, plan: session.planState! };
  }

  /**
   * Send now (ADR-0023): the Session stops the planner turn in flight and
   * answers this message in the turn that replaces it, ahead of anything
   * waiting.
   */
  async forceSendPrompt(sessionId: string, message: string, workspace: string | undefined, surface?: ClientSurface, extras?: Pick<GeneratePlanOptions, 'sender' | 'takeQueued' | 'from' | 'attachments'>): Promise<LegacyPlanState> {
    const session = this.userSpokeIn(sessionId, workspace);
    return session.forceSendPrompt(message, { surface, ...extras });
  }

  /** Retry a compaction paused on the planner's context: a planner turn, and gated as one. */
  async retryPlannerCompaction(sessionId: string, workspace: string | undefined): Promise<LegacyPlanState> {
    const session = this.session(sessionId, workspace);
    return session.retryPlannerCompaction();
  }

  /**
   * Abort the planner turn in flight for a session, if any. Answers whether
   * there was one to cancel — the route reports that rather than 404ing a
   * session that simply is not planning right now.
   */
  cancelPlanning(sessionId: string, workspace: string | undefined): boolean {
    // A first turn still waiting for the probe is the session's to stop too.
    return this.live(sessionId, workspace)?.abortPlannerTurn() ?? false;
  }

  /** {@link cancelPlanning} by a client that named itself: its queued messages come back, others' stay (ADR-0084 M8). */
  stopPlanner(sessionId: string, workspace: string | undefined, by: PlanSender): CancelPlanningResponse {
    return this.live(sessionId, workspace)?.stopPlanner(by) ?? { cancelled: false, returned: [] };
  }

  /**
   * Register a session persisted on disk so its plan becomes executable and
   * editable. Only sessions planned in this process are otherwise addressable,
   * which left a restored plan readable but inert — every task endpoint
   * answered "Session not found".
   *
   * No LLM call happens here: the plan is adopted as saved, and the planner is
   * only contacted when the user next sends a message.
   */
  adoptSavedSession(sessionId: string, workspace: string): LegacyPlanState {
    // Re-adopting would clear the execution log and drop a running plan back to
    // its saved state, so a live session wins over the file. Only one held for
    // this workspace: an id names a session within its workspace, and another
    // project's session under the same id is not an answer for this one.
    const live = this.heldHere(sessionId, workspace);
    if (live?.planState) return live.planState;

    const saved = loadSession(sessionId, workspace);
    if (!saved) throw new SessionNotFoundError();
    const elsewhere = this.sessionWorkspaces.get(sessionId);
    if (!live && elsewhere !== undefined) throw new SessionOpenElsewhereError(sessionId, elsewhere);

    const session = this.createSessionFor(sessionId, workspace);
    // The saved id is adopted too, so later persists rewrite the same file
    // instead of forking the session under a fresh identity. Refused while
    // another live host runs the session (ADR-0049); the session built for
    // it is let go, and the one live here, if any, keeps running.
    try {
      session.loadPlan(saved.plan, saved.meta.goal, workspace, { sessionId: saved.meta.id });
    } catch (err) {
      session.destroy();
      throw err;
    }
    // A live session with no plan yet is mid-planning; replacing it must stop that turn.
    this.destroy(sessionId);
    this.registerSession(sessionId, workspace, session);
    // What another host recorded while it held the session, before this one took it (ADR-0062 G6).
    session.foldUserActions();

    return session.planState ?? saved.plan;
  }

  /**
   * Fork a session's conversation into a new session and adopt it, so the
   * fork is addressable at once — through the same path a saved session is
   * adopted by, reading back the file the fork was written to. The original
   * keeps running, or planning, untouched.
   */
  forkConversation(sessionId: string, workspace: string | undefined): AdoptedFork {
    return this.adoptFork(this.session(sessionId, workspace).forkConversation());
  }

  /** A rewind is a fork from an earlier point, so it is adopted the same way. */
  rewindConversation(sessionId: string, index: number, workspace: string | undefined): AdoptedFork & Pick<ConversationRewind, 'rewoundMessage' | 'rewoundAttachments'> {
    const fork = this.session(sessionId, workspace).rewindConversation(index);
    return { ...this.adoptFork(fork), rewoundMessage: fork.rewoundMessage, ...(fork.rewoundAttachments ? { rewoundAttachments: fork.rewoundAttachments } : {}) };
  }

  private adoptFork(fork: ConversationFork): AdoptedFork {
    return { sessionId: fork.sessionId, goal: fork.goal, plan: this.adoptSavedSession(fork.sessionId, fork.workspace) };
  }

  /**
   * Direct access to a session's interface — routes call the Session; the
   * pool only registers sessions and fans broadcasts out to WS clients. A
   * caller naming a workspace is refused another's, as {@link live} is. The
   * workspace is required, if only as undefined, so that no caller reaches a
   * session by its id without saying whose it asks for; and a route calls it
   * where it acts, after whatever it awaited, since the id may name another
   * project's session by then.
   */
  session(sessionId: string, workspace: string | undefined): Session {
    const session = this.live(sessionId, workspace);
    if (!session) throw new SessionNotFoundError();
    return session;
  }

  /**
   * Stop a session and drop it. A replacement under the same id (re-planning,
   * adopting) keeps its subscribers: they are watching the id, and the new
   * session's broadcasts continue on the same socket. An explicit delete or
   * close is different — the surface must stop drawing a session that no
   * longer exists — so those pass `notifyClients`.
   */
  destroy(sessionId: string, options?: { notifyClients?: boolean }): void {
    const workspace = this.sessionWorkspaces.get(sessionId);
    this.sessions.get(sessionId)?.destroy();
    this.held.end(sessionId);
    if (this.sessions.delete(sessionId)) this.follower?.closed(sessionId);
    this.sessionWorkspaces.delete(sessionId);
    this.releaseUnusedAccountLimits();
    // A root's socket outlives a replacement, its broadcasts arriving on it. A
    // child's cannot: it reads a directory that went with the old Session.
    this.childStreams.closeRoot(sessionId, options?.notifyClients ? 1001 : 1012);
    if (!options?.notifyClients) return;
    const clients = this.clients.get(sessionId);
    if (!clients) return;
    this.broadcast(sessionId, workspace, { type: 'notice', level: 'info', message: 'Session closed.' });
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.close(1001, 'Session closed');
    }
    this.clients.delete(sessionId);
  }

  /**
   * Close `workspace`'s session for a surface that is done with it: it is
   * dropped now, and this resolves once all it started has gone. Another
   * workspace's open under the id is left alone. Judged when called, not when
   * the request began: a delete calls this after its tree stop, by when the
   * id may name a session another project opened meanwhile.
   */
  async close(sessionId: string, workspace: string): Promise<void> {
    const session = this.heldHere(sessionId, workspace);
    if (!session) return;
    this.destroy(sessionId, { notifyClients: true });
    await session.gone;
  }

  /** Stop the whole tree of `workspace`'s session, if it holds the id, and wait until it has gone; the session stays open (ADR-0055 D16). */
  async stopTree(sessionId: string, workspace: string): Promise<void> {
    await this.heldHere(sessionId, workspace)?.stopSubtree();
  }

  /**
   * What `workspace`'s session's tree left in the engine, which only the
   * `containers` setting says to look for (ADR-0059 L6). Nothing while another
   * workspace holds the id: its tree runs in containers under the same id.
   */
  reclaim(sessionId: string, workspace: string): Promise<void> {
    if (this.heldElsewhere(sessionId, workspace)) return Promise.resolve();
    return reclaimContainers(sessionId, this.settingsService.getAll().containers);
  }

  /** The daemon is going. Every session is saved as it stands before any is stopped, so work this cuts is resumed, not lost or repeated (ADR-0081). */
  destroyAll(): void {
    for (const session of this.sessions.values()) session.leaveAsItStands();
    for (const id of this.sessions.keys()) this.destroy(id);
    this.stopWatchingSettings();
    for (const watch of this.sessionListWatches.values()) watch.dispose();
    this.sessionListWatches.clear();
    for (const timer of [...this.leftoverTimers.values(), ...this.leftoverForgets.values()]) clearTimeout(timer);
    this.leftoverTimers.clear();
    this.leftoverForgets.clear();
    if (this.settingsTelling) clearTimeout(this.settingsTelling);
    this.settingsTelling = null;
  }
}

export const scanWorkspaces = scanWorkspacesImpl;
export { SLOW_SOCKET_BYTES };

export function getSessionList(workspace: string) { return listSessions(workspace); }
export function getSession(sessionId: string, workspace: string) { return loadSession(sessionId, workspace); }

/**
 * A session and the children saved under it. Its tree stops first, since a
 * child at work cannot have its worktrees taken from under it (ADR-0055 D16).
 * Their runs go next: the files that follow are the only record that names
 * their worktrees and branches (D11). What git could not let go stops the
 * delete, with the records still in place and `close` not called, and is named
 * in the error. What the tree left in an engine goes last: its volumes are
 * nothing a person could go back to once its records have gone. That waits for
 * the session to have gone, not only stopped: a closing attempt still brings its
 * work back, and a helper that names a volume already taken makes it again, with
 * no label for anything to find it by.
 *
 * The session's own run goes after its children's, integration branch and
 * all, but only once git finds nothing in it or in theirs the user's branch
 * lacks, unless `discardUnmerged` gives that up; a task's work that never
 * landed is still kept on a branch, which the answer names. That is asked
 * before the tree stops, so a delete refused for it leaves a session at work running, and
 * again once it has stopped, since a closing attempt brings its work back. A
 * run still live once this host's tree has stopped refuses the delete too:
 * once the file has gone nothing would name it, nor list what it lands. With
 * `discardUnmerged` such a run is left as it was.
 *
 * A run another live host has at work refuses the delete whatever was asked
 * (ADR-0049 L8): that host would carry on and save the session back, its logs
 * gone. Asked before anything stops, before anything is removed, and last
 * before the files go, since the session is free to open elsewhere once closed.
 * One that holds it with no run at work is told, and closes it (L9).
 */
export async function removeSession(sessionId: string, workspace: string, stop: () => Promise<void>, close: () => Promise<void>, reclaim: () => Promise<void>, own: OwnRunRemoval = {}): Promise<RemovedSession> {
  const isolation = createWorktreeIsolation({ config: new WebConfig() });
  const keepUnmerged = own.discardUnmerged !== true;
  const refuseUnmerged = async (run: IsolationRun | null): Promise<void> => {
    if (!keepUnmerged) return;
    const ownHolds = run !== null && await isolation.holdsUnmergedWork(run);
    const children = await unmergedChildPlans(sessionId, workspace, isolation);
    if (ownHolds || children.length > 0) throw new Error(unmergedRefusal(ownHolds, children));
  };
  const refuseLiveElsewhere = (holder = own.runLiveElsewhere?.()): void => {
    if (holder) throw new Error(`The session was kept: its run is still at work in ${describeHolder(holder)}; stop it there first.`);
  };
  refuseLiveElsewhere();
  // A read of git alone, which a run at work can bear.
  await refuseUnmerged(ownRun(sessionId, workspace)?.run ?? null);
  await stop();
  const after = ownRun(sessionId, workspace);
  const live = after !== null && own.runIsLive?.(after.plan) === true;
  if (live && keepUnmerged) throw new Error(LIVE_RUN);
  const run = live ? null : after?.run ?? null;
  await refuseUnmerged(run);
  refuseLiveElsewhere();
  const kept = new Set<string>();
  const taken = (removal: IsolationRemoval): void => {
    for (const { branch } of removal.preserved) kept.add(branch);
    refuseKept(removal.refused);
  };
  try {
    taken(await discardChildRuns(sessionId, workspace, isolation));
    if (run) taken(await isolation.discard(run, { integration: 'delete' }));
    await close();
    await reclaim();
    refuseLiveElsewhere(own.markDeleted?.());
  } catch (err) {
    // The worktrees that did go are not found again by the next delete, so their branches are named now or never.
    if (kept.size === 0) throw err;
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`${why.replace(/\.$/, '')}. ${keptWorkLine([...kept])}`, { cause: err });
  }
  return { removed: deleteSession(sessionId, workspace), ...(kept.size > 0 ? { preserved: [...kept] } : {}) };
}

/** Where a delete kept work that never landed, for its answer and its refusal alike. */
export function keptWorkLine(branches: readonly string[]): string {
  return `Work that never landed was kept on ${branches.join(', ')}.`;
}

/** What a session delete is told of its own run and its child plans'. */
export interface OwnRunRemoval {
  /** Give up what the run and the child plans' runs hold that the user's branch lacks. */
  discardUnmerged?: boolean;
  /** Whether the saved run is live, which a delete refuses, or with `discardUnmerged` leaves alone (ADR-0062 G7). */
  runIsLive?: (plan: LegacyPlanState) => boolean;
  /** The other live host with a run of the session at work, which refuses the delete even with `discardUnmerged` (ADR-0049 L8). */
  runLiveElsewhere?: () => SessionLeaseRecord | null;
  /** {@link runLiveElsewhere} asked for the last time, telling a holder with no run at work that the session is deleted (ADR-0049 L9). */
  markDeleted?: () => SessionLeaseRecord | null;
}

export interface RemovedSession {
  /** Whether a saved file was there to remove. */
  removed: boolean;
  /** The branches a task's work that never landed was kept on as its worktree went. */
  preserved?: string[];
}

function unmergedRefusal(own: boolean, children: readonly UnmergedChildPlan[]): string {
  const plans = children.map(({ goal, tasks }) => `"${goal}"${tasks.length > 0 ? ` (${tasks.map((title) => `"${title}"`).join(', ')})` : ''}`).join(', ');
  const holders = [...(own ? ['its run'] : []), ...(plans ? [`its child ${children.length === 1 ? 'plan' : 'plans'} ${plans}`] : [])];
  return `The session was kept: ${holders.join(' and ')} ${Number(own) + children.length > 1 ? 'hold' : 'holds'} work your branch does not have. Merge it first, or delete the session with discardUnmerged (--discard-unmerged in the CLI and in /delete in the TUI) to give that work up.`;
}

const LIVE_RUN = 'The session was kept: its run is still at work. Stop it and merge what it made first, or delete the session with discardUnmerged (--discard-unmerged in the CLI and in /delete in the TUI) to give that work up.';

function refuseKept(refused: readonly { worktree: string; reason: string }[]): void {
  if (refused.length > 0) throw new Error(`The session was kept: ${refused.map(({ worktree, reason }) => `${worktree} (${reason})`).join(', ')}`);
}

/** The session's own saved run and the plan that holds it; a copy of another session's plan carries that session's run, never this one's. */
function ownRun(sessionId: string, workspace: string): { run: IsolationRun; plan: LegacyPlanState } | null {
  const saved = loadSession(sessionId, workspace);
  const run = saved?.plan.isolation?.run;
  if (!saved || !run || run.session !== sessionId) return null;
  // A record whose paths are not this workspace's own run folder is no run of the session's: the delete leaves it as it is.
  const fault = savedRunFault(run, { workspaceRoot: workspace });
  if (fault) {
    console.warn(refusedRunLine(run.id, fault));
    return null;
  }
  return { run, plan: saved.plan };
}

/** A write's `env`, split into what may reach `process.env` and what may not. */
function admittedEnv(changes: Record<string, unknown>): ReturnType<typeof admitSettingsEnv> | undefined {
  const raw = changes.env;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const admission = admitSettingsEnv(raw as Record<string, unknown>);
  const { ORDEWELL_TRACES: enabled, ORDEWELL_TRACES_PORT: port, ORDEWELL_TRACES_PATH: path } = admission.accepted;
  if (enabled !== undefined && enabled !== 'true' && enabled !== 'false') throw new Error('Use true or false for ORDEWELL_TRACES.');
  const traces = traceSettings(enabled === 'true', port ? Number(port) : undefined, path);
  if (typeof traces === 'string') throw new Error(traces);
  return admission;
}

/**
 * What a settings write asks of who plans. A pick arrives either as a
 * top-level field (a vendor model, `ordewell model set`) or through env
 * (`ordewell planner-effort`, the TUI's pickers); env wins, as it did when
 * both were written in that order. The provider is the name the client sent,
 * never re-derived from the model: a switch may have just cleared that model.
 * An `inherited` write is no pick at all: it is the environment a client was
 * started under, which the daemon would have inherited had the client spawned
 * it, so it is written as it stands and nothing in it is remembered.
 */
function plannerChangeOf(changes: Record<string, unknown>, envChanges: Record<string, string> | undefined): PlannerSelectionChange {
  return changes.inherited === true ? {} : {
    provider: envChanges?.AI_PROVIDER,
    model: envChanges?.ORCHESTRATOR_MODEL ?? stringField(changes.orchestratorModel),
    effort: envChanges?.ORDEWELL_PLANNER_EFFORT ?? stringField(changes.plannerThinkingEffort),
  };
}

/**
 * The model and effort a client's environment names beside its planner, as
 * that planner's: none for a vendor's slug left for a coding agent, which it
 * cannot run, and an effort goes with the model it is named beside, never
 * with the one the switch recalled; alone, it is a level of that one.
 */
function inheritedModelOf({ provider, model, effort }: SessionPlannerChoice): { model?: string; effort: string } | undefined {
  const named = model?.trim();
  const level = effort?.trim() ?? '';
  if (named) return runnerForProvider(provider) && isVendorModelFor(provider, named) ? undefined : { model: named, effort: level };
  return level ? { effort: level } : undefined;
}

function changesPlanner(change: PlannerSelectionChange): boolean {
  return Object.values(change).some((v) => v !== undefined);
}

function isPlannerChoiceEnv(key: string): boolean {
  return (PLANNER_CHOICE_ENV as readonly string[]).includes(key);
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Whether two workspaces are one project, as every judgement of whose an id is compares them. */
function sameWorkspace(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/** One spelling per workspace; a request that names none is the daemon's cwd's. */
function workspaceKey(workspace: string | undefined): string {
  return resolve(workspace ?? process.cwd());
}

/** Every agent an account can be added for, as an Add form offers them (ADR-0082). */
function accountAgents(): AccountsResponse['agents'] {
  return accountRunners().flatMap((runner) => {
    const support = runnerAccountSupport(runner);
    return support ? [{ runner, label: RUNNER_LABELS[runner] ?? runner, homeVariable: support.homeVariable, defaultHome: support.defaultHome }] : [];
  });
}

function accountEntry(account: RunnerAccount, enabled: boolean, usability?: { usable: boolean; reason?: string; auth?: RunnerAccountEntry['auth'] }): RunnerAccountEntry {
  const agentLabel = RUNNER_LABELS[account.runner] ?? account.runner;
  return {
    runner: account.runner,
    id: account.id,
    runnerId: account.runnerId,
    label: account.label,
    agentLabel,
    name: accountRunnerLabel(agentLabel, account.label),
    home: account.home,
    shownHome: shownFolder(account.home),
    homeVariable: runnerAccountSupport(account.runner)?.homeVariable ?? '',
    enabled,
    plans: runnerPlans(account.runnerId),
    ...(usability?.auth ? { auth: usability.auth } : {}),
    ...(usability && !usability.usable && usability.reason ? { reason: usability.reason } : {}),
    ...byHandOf(account),
  };
}

/** A folder as a person reads it, the home as `~`: a client does not know the daemon's home. */
function shownFolder(folder: string): string {
  const home = homedir();
  return home && folder.startsWith(home + sep) ? `~${folder.slice(home.length)}` : folder;
}

function byHandOf(account: RunnerAccount): { byHand?: string } {
  const signIn = accountSignIn(account);
  return 'byHand' in signIn ? { byHand: signIn.byHand } : {};
}


/** `list` with `id` switched on (appended, once) or off. */
function toggled(list: readonly RunnerId[], id: RunnerId, enabled: boolean): RunnerId[] {
  if (!enabled) return list.filter((runner) => runner !== id);
  return list.includes(id) ? [...list] : [...list, id];
}
