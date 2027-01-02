import { questionForBox } from './taskMessages';
import { attachedNames, DISCONNECTED_CLOSE_CODE, EMPTY_RUN, interruptedFacts, type DaemonRouteId, type RouteBody, type RouteResponse } from '@ordewell/core/plan-utils';
import type { ConnectedMachine, PresenceFrame } from '@ordewell/core';
import type {
  AccountChangeResponse, AddAccountRequest, AdoptSessionResponse, AiProvider, ChildPlanEntry, ConversationForkResponse, ConversationRewindResponse, ExecutionCommand, GlobalRunSettings, LastGoal, ModelsResponse, PlanResponse, RunTask,
  SessionChatPart, SessionFrame, SessionHeld, SessionMessage, SessionPlannerChoice, SessionResponse, SettingsResponse, SettingsUpdateResponse, StreamStamp, SurfacePlan,
  SurfacePlanState, Task, RunnerSignIn, PlannerQueueFrame, SettingsChangedFrame, SessionsChangedFrame, LeftoversSweptFrame, Attachment,
} from '@ordewell/core';
import {
  DaemonRefusal, describeSignInOutcome, isProviderRunner, loginEndOf, providerRunnerLoginNote, providerRunnerNamed, ReconnectBackoff, rejoinPlanTree, resumeOwed,
  glued, type HeldPrompt, runnerEntryReadiness, SHARE_HINT, signInAction, signInOfVerdict, VENDORS, waitForSignIn, walkPlan, withRunStatus,
} from '@ordewell/core/plan-utils';
import type { DaemonFrame } from '@ordewell/core/plan-utils';
import type { ChatBridge } from '../bridge';
import { INITIAL_HOST_STATE, reduceHost, type HostState } from '../chat/hostState';
import { runnerName } from '../design/runnerName';
import {
  resolveSlashAlias, slashHelp,
  type ComposerFile, type HostToWebview, type OpenableFile, type SentFile, type SettingsChange, type WebviewToHost,
} from '../protocol';
import { AgentDetection } from './AgentDetection';
import { ChatRouter, type ChatHostPort } from './ChatRouter';
import type { ChatSessionHost, ChatTurn, TurnOutcome } from './ChatSessionHost';
import { runSettingRiskConfirmations } from './confirmations';
import { daemonCall, isUnknownRoute, LostCall, messageOf, type DaemonRouteParams, type DaemonTransport, type HolderView, type JoinRefusal, type JoinResult, type StreamEvent } from './daemonTransport';
import { DaemonChildHost } from './DaemonChildHost';
import { FollowedChild } from './FollowedChild';
import { daemonWebviewSession } from './daemonWebviewSession';
import { DaemonSessionStream, type DaemonSessionState } from './DaemonStream';
import type { Confirm, HostEnv } from './hostEnv';
import { keyEntryEnv, keyEntryRefusal, unsavedChoiceWarning, unsavedKeyWarning, vendorNowPlansNote, type KeyEntryAnswer, type KeyEntryRequest } from './keyEntry';
import { takeOverRefusal } from './holding';
import { parseMachines } from './presence';
import type { MergeCall } from './MergeAll';
import { HeldPlannerChoice, plannerBody, splitPlannerChange, type PlannerChange } from './plannerChoice';
import { HeldRunnerList } from './runnerChoice';
import { SessionParts, type PartAnswer, type TaskRead } from './SessionParts';
import type { ReadingBack } from '../shared/readingBack';
import { SessionView, type SessionCue } from './SessionView';
import { TaskLogViewHost } from './TaskLogViewHost';
import { isolationFailed, type ChildPlanPort, type RunBlock } from './WebviewHandler';

/** What the frame shows of the session; the chat instances read their own state off the messages instead. */
export interface SessionSnapshotView {
  sessionId: string;
  goal: string;
  /** The saved session being opened, while the current one stays visible. */
  opening?: string;
  /** The chat's state as every message so far reduced it: the same fold each ChatApp makes. */
  state: HostState;
  /**
   * Whether `state` holds the session's conversation: it is read once more
   * after the session is on screen, over its socket, and until then an empty
   * chat says nothing. *Lost* is a read whose answer never came, or a socket
   * closed before it; one the daemon refused is *drawn*, with its error.
   */
  conversation: 'loading' | 'drawn' | 'lost';
  /** Set while what is shown is only as it was last known: its socket closed, or it was {@link DaemonSessionHost.recall}ed, and it is not read whole since. */
  behind?: true;
  /** Set when the daemon refused the lease: another host holds the session (#16 draws the banner). */
  held: SessionHeld | null;
  /** A saved session adopted from disk whose run stopped unfinished, with nothing at work on it when this daemon opened it (W17). */
  restored: boolean;
  /** The saved state of a session another host holds: drawn, and nothing writes (W16). */
  readOnly: boolean;
  /**
   * Where the plan is, for a session read in parts whose plan was never here
   * yet: on its way, or it did not come and {@link DaemonSessionHost.readPlanAgain}
   * asks for it. Absent once it was.
   */
  planRead?: 'loading' | 'lost';
  /** The plan's progress as the chat's read tells it, until the plan itself does. */
  progress?: { done: number; total: number };
  /** What is above the oldest message on screen, for a session read in parts; {@link DaemonSessionHost.readOlder} asks for more. */
  earlier?: ReadingBack;
  /** How this window reaches a session another Ordewell daemon holds (W16, ADR-0063 H8); null for its own sessions and a VS Code holder. */
  link: HeldLink | null;
  /** The other machines on each session, as the open socket says (ADR-0084 M9). A session it has said nothing of is absent. */
  presence: Readonly<Record<string, readonly ConnectedMachine[]>>;
  /** The machine doing the work closed this window's connection, in its words; null while connected. */
  disconnected: string | null;
  /** Every plan below the session, as the tree last said, parents before their children. */
  children: readonly ChildPlanEntry[];
  /**
   * How many times the socket said the workspace's session list or pins
   * changed with no session frame to say it (`sessions_changed`): a pin or an
   * open on any surface. The Sessions list reads again each time it moves.
   */
  sessionsRevision: number;
  /**
   * How many times the socket said what earlier runs left in the workspace
   * changed (`leftovers_swept`), what the daemon's own sweep last freed there,
   * null until it freed something, and the unused sessions it last deleted,
   * null until it deleted one. The Left over list reads again each time it
   * moves.
   */
  leftovers: { revision: number; freed: { bytes: number; runs: number; worktrees?: number } | null; deleted: { sessions: number; days: number } | null };
}

/**
 * The window's tie to the daemon that holds its session. *Joined* drives the
 * session through that daemon, live; *refused* says why it could not and
 * shows the saved state instead; *gone* is a holder that exited, whose session
 * nothing runs until the person continues it here.
 */
export type HeldLink =
  | { kind: 'joining'; port: number }
  /** `away`: its socket dropped and its daemon does not answer yet, while its pid still holds the lease. */
  | { kind: 'joined'; holder: HolderView; away?: boolean }
  | { kind: 'refused'; reason: JoinRefusal; message: string }
  | { kind: 'gone'; holder: HolderView };

/** What only the frame can do for the session: open a tab, a file, the plan panel. */
export interface SessionNavigator {
  openTask(taskId: string, view: 'chat' | 'changes', options?: { preview?: boolean }): void;
  /** Show the log of a task of the child plan `childId`; absent where the frame has no place for one. */
  openChildTask?(childId: string, taskId: string, title: string): void;
  /** Show the child plan `childId` on a screen of its own, at one of its tasks where one is named; only a surface whose chat has no pane for it. */
  openChild?(childId: string, taskId?: string): void;
  openFile(path: string): void;
  /** Show an attached file: one a message of `sessionId` was sent with, or one still on the composer. Absent where the surface opens them itself. */
  openAttachment?(sessionId: string, file: OpenableFile): void;
  /** Dock the plan panel, or open it as a drawer where the window is too narrow for it. */
  showPlan(): void;
  /** Bring the planner's conversation to the front: a child plan opens there, whichever surface asked for it. */
  showPlanner?(): void;
  /** Show the workspace's sessions, for the chat's own Load session. */
  showSessions?(): void;
  /** Open the Settings tab, where the chat's /planner and /allowlist pick. */
  showSettings?(): void;
  /** Show what waits on the person, where that has a screen to itself. */
  showNeedsYou?(): void;
}

/** What the Changes view does for the session: show the run's review, and Merge all behind its preflight. */
export interface Reviewer {
  open(): void;
  mergeAll(): Promise<void>;
}

export type { Confirm };

/**
 * What the workspace's agent detection says: it holds across a session switch,
 * held or joined, because no session changes which agents are installed. The
 * settings detection reads with them go too, since a mounted chat's state
 * keeps them across a switch and a chat that mounts later must match it.
 */
const CATALOG: ReadonlySet<HostToWebview['type']> = new Set<HostToWebview['type']>([
  'setRunners', 'setModels', 'setModelsByRunner', 'setModesByRunner', 'setConfiguredProviders', 'setModelConfig',
  'setPlannerBackends', 'agentDetection', 'modelDiscovery', 'setModelDiscoveryErrors', 'setModelOptions', 'setModelAllowlist', 'setRunSettings',
  'setSkills', 'setTaskSkills',
]);

// The last of each of these says all there is: a chat that mounts after it was sent is given it again.
const STICKY: ReadonlySet<HostToWebview['type']> = new Set<HostToWebview['type']>([
  'setState', 'planUpdated', 'runView', 'runActivity', 'accountLimits', 'children', ...CATALOG,
]);

/** What Take over came to, said to the person either way (W16). */
export interface TakeOverOutcome {
  ok: boolean;
  message: string;
}

/** How often a read-only view reads the holder's saved state again: the file changes as the holder saves, never by a frame. */
const WATCH_MS = 2000;

const LOGIN_NO_TERMINAL = 'The login terminal could not be opened.';

/** Where the chat's dragged plan-dock height is kept between sessions, as VS Code keeps it in its global state. */
const PLAN_DOCK_HEIGHT_KEY = 'ordewell.planDockHeight';

/** A saved session as its parts, each serialized so the next read tells which of them the holder changed. */
interface SavedParts { goal: string; conversation: string; plan: string; run: string }

function savedParts(saved: SessionResponse): SavedParts {
  return { goal: saved.meta.goal, conversation: JSON.stringify(saved.conversation), plan: JSON.stringify(saved.plan), run: JSON.stringify(saved.run) };
}

/** How a wait for the session's next read ended: drawn, refused by the computer, or the window left the session. */
type Redrawn = 'drawn' | 'unread' | 'left';

/** The host's timings, which a test shortens; each absent is the app's own. */
export interface DaemonSessionHostOptions {
  /** False where nothing says a session was restored: an open then costs one read less. */
  tellRestored?: boolean;
  /**
   * Reads the session as soon as its socket is joined again, which also has a
   * computer that restarted hold it once more: its socket says nothing of a
   * session it has not loaded.
   */
  rereadOnRejoin?: boolean;
  /**
   * Reads a session in parts (ADR-0090, "Opening a session"): the chat first
   * and beside its socket, then the plan, and later only what changed of
   * each. For a transport whose socket says where it begins (`parts`).
   */
  inParts?: boolean;
  /** The id of the new session the host opens on; minted here without one. */
  newSessionId?: string;
  /**
   * A new session's first message is never sent twice (the phone): one whose
   * answer was lost, or that the computer says it has already, is looked for
   * once the computer is there, and followed when it is.
   */
  startOnce?: boolean;
  /**
   * For a daemon on this computer: how long a message whose answer was lost is
   * looked for before its words go back to the composer unsettled. Absent (the
   * phone), it is looked for until there is a way to the computer.
   */
  lostWaitMs?: number;
  detectionTimeoutMs?: number;
  watchMs?: number;
  pollMs?: number;
  loginTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** How often, and how far apart, a new session that may have started is looked for before it is said not to have. */
const START_LOOKS = 10;
const START_LOOK_MS = 1000;

/** A first message the computer may have: its answer never came, or the answer is that the session is there. */
function mayHaveStarted(error: unknown): boolean {
  return isUnanswered(error) || (error instanceof DaemonRefusal && error.code === 'session_exists');
}

/** What the session says of a message whose answer was lost. */
type Arrival = 'there' | 'not-there' | 'unknown';

const NOT_ARRIVED = 'The connection to Ordewell broke before your message arrived, so it was not sent. It is back in the message box: send it again.';
const NOT_ANSWERED = 'Ordewell\'s background service stopped while the planner was answering. Your message is kept: send "go on" to have it answered.';
const NOT_STARTED = 'The connection to Ordewell broke while the run was starting, and the run is not going now. Start it again.';

/** A call that left and got no answer: the daemon may have carried it out. */
function isUnanswered(error: unknown): error is LostCall {
  return error instanceof LostCall && error.lost === 'unanswered';
}

/** A call that got no answer from the daemon at all, not even a refusal. */
function isUnreached(error: unknown): boolean {
  return error instanceof LostCall || (error instanceof DaemonRefusal && !error.status);
}

/** What a read-only view may still ask: local navigation, the catalog, and leaving for a new session. */
const READ_ONLY_ALLOWED: ReadonlySet<WebviewToHost['type']> = new Set<WebviewToHost['type']>([
  'ready', 'refreshModels', 'lookForAgents', 'openLink', 'openTaskLog', 'openFile', 'lookAtAttachment', 'openAttachment', 'getTaskCommands', 'newSession',
]);

/** Why a read-only view changes nothing: the chat's pickers and the Settings tab's say the same. */
const READ_ONLY_REFUSAL = 'This session is open in another Ordewell host, so this view is read-only. Take it over to make changes here.';

function randomHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function mintSessionId(): string {
  return `session-${randomHex()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A saved session's phase-tagged plan as the chat draws a plan: its pending tasks and its execution log, joined. */
function planOfSaved(state: SurfacePlanState): SurfacePlan {
  const saved = state as unknown as { phase?: string; pendingTasks?: Task[]; executionLog?: Task[] };
  const tasks = rejoinPlanTree(saved.pendingTasks ?? [], saved.phase === 'executing' ? saved.executionLog ?? [] : []);
  const rest = { ...(state as unknown as Record<string, unknown>) };
  delete rest.pendingTasks;
  delete rest.executionLog;
  delete rest.phase;
  return { ...rest, tasks } as unknown as SurfacePlan;
}

/** The holder a load was refused for, when the refusal is the lease's (ADR-0049). */
function heldOf(error: unknown): SessionHeld | null {
  return error instanceof DaemonRefusal && error.code === 'session_held' ? error.sessionHeld ?? null : null;
}

/** The daemon's word that it holds no such session, as against no word from it at all. */
function isNotFound(error: unknown): boolean {
  return error instanceof DaemonRefusal && error.code === 'session_not_found';
}

/** Nothing starts a task that ended this way unless the person asks. */
const OVER: ReadonlySet<string> = new Set(['completed', 'skipped', 'failed']);

/** Whether a run of this plan stopped with something cut off or still to do: a run that came to its end has nothing to resume. */
function leftUnfinished(plan: SurfacePlan): boolean {
  if (!hasRunHistory(plan)) return false;
  // A surface plan's tasks are the plan's tasks as sent: the cast names them so.
  return resumeOwed(plan.tasks as Task[]) || [...walkPlan(plan.tasks)].some(({ task }) => !OVER.has(task.status));
}

/** Whether anything has happened in this plan: a run, or a task that left `pending`. */
function hasRunHistory(plan: SurfacePlan): boolean {
  if (plan.status === 'running' || plan.status === 'completed') return true;
  return [...walkPlan(plan.tasks)].some(({ task }) => task.status !== 'pending' && task.status !== 'approved');
}

function isFrame(value: unknown): value is DaemonFrame {
  return isRecord(value) && typeof value.type === 'string';
}

/** The daemon's word that the runner accounts changed (`AccountsChangedFrame`, ADR-0082), which core's session frames do not include. */
function isAccountsChanged(frame: { type: string }): boolean {
  return frame.type === 'accounts_changed';
}

/** The daemon's frames about what its clients share (ADR-0084 M8), which core's session frames do not include either. */
function isPresence(frame: { type: string }): frame is PresenceFrame {
  return frame.type === 'presence';
}

function isPlannerQueue(frame: { type: string }): frame is PlannerQueueFrame {
  return frame.type === 'planner_queue';
}

function isSettingsChanged(frame: { type: string }): frame is SettingsChangedFrame {
  return frame.type === 'settings_changed';
}

/** Only credential and endpoint changes invalidate the provider catalog. */
function isProviderCatalogKey(key: string): boolean {
  return Object.values(VENDORS).some((vendor) => [vendor.apiKeyEnvVar, ...vendor.detectEnvVars, vendor.baseUrlEnvVar].includes(key));
}

function isSessionsChanged(frame: { type: string }): frame is SessionsChangedFrame {
  return frame.type === 'sessions_changed';
}

function isLeftoversSwept(frame: { type: string }): frame is LeftoversSweptFrame {
  return frame.type === 'leftovers_swept';
}

/**
 * `settings`: a change that may be this window's own save, which a view reads
 * again without a sign of it. `accounts`: an account added, renamed, removed or
 * signed in, read again the same way, so its agent's row holds still.
 */
type CatalogListener = (why?: 'settings' | 'accounts') => void;

function runBlockOf(settings: SettingsResponse): RunBlock {
  return { autonomous: settings.autonomousMode, run: settings.run, maxParallel: settings.maxParallel, delegationOffered: settings.delegationOffered === true, delegationPending: settings.delegationPending === true };
}

/** The holder as a link to a gone one keeps it: the lease names who, and the version was never proved. */
function holderViewOf(record: SessionHeld['holder']): HolderView {
  const host = record.host;
  return {
    port: host?.kind === 'daemon' ? host.port : 0,
    pid: record.pid,
    ...(host?.kind === 'daemon' && host.ownerPid !== undefined ? { ownerPid: host.ownerPid } : {}),
    since: record.since,
  };
}

/**
 * Keeps the newest of one kind of read in flight at most once, with one more
 * queued behind it: plan cues come with every status tick of a run, and each
 * would otherwise be a read of its own.
 */
class Coalesced {
  private running = false;
  private again = false;
  constructor(private readonly run: () => Promise<void>) {}
  request(): void {
    if (this.running) { this.again = true; return; }
    this.running = true;
    void this.run().finally(() => {
      this.running = false;
      if (this.again) { this.again = false; this.request(); }
    });
  }
}

/** A session's socket opened before there is a stream to hear it: what it says meanwhile is kept, in order. */
class EarlySocket {
  private listener: ((event: StreamEvent) => void) | null = null;
  private readonly said: StreamEvent[] = [];
  private readonly off: () => void;

  constructor(open: (listener: (event: StreamEvent) => void) => () => void) {
    this.off = open((event) => { if (this.listener) this.listener(event); else this.said.push(event); });
  }

  /** Hands the socket on, with what it said so far; returns the undo of opening it. */
  hand(listener: (event: StreamEvent) => void): () => void {
    for (const event of this.said.splice(0)) listener(event);
    this.listener = listener;
    return this.off;
  }

  leave(): void {
    this.off();
  }
}

/** From this many on, a wait for the conversation is said to have failed, though its socket is still tried. */
const MOST_UNREAD_CLOSES = 2;

/**
 * A daemon socket's stream that knows the session it follows may not exist on
 * disk yet. A new session's transcript is the planner's first turn, which the
 * socket is already streaming: redrawing from a load would wipe it, so while
 * the session is fresh only the run is taken from what was read.
 */
class SessionStream extends DaemonSessionStream {
  constructor(private readonly sessionView: SessionView, post: (msg: HostToWebview) => void, hooks: ConstructorParameters<typeof DaemonSessionStream>[2], private readonly fresh: () => boolean, private readonly turnSeen: (queued: boolean) => void, private readonly drawing: () => void, private readonly redrawn: () => void, private readonly waits: (frame: SessionFrame) => boolean) {
    super(sessionView, post, hooks);
  }

  /** Tells a frame held before, as if it came now. */
  tell(frame: SessionFrame): void {
    super.broadcast(frame);
  }

  /** Reads now, for a socket that may have nothing to say until the session is loaded. */
  reread(): void {
    void this.reload();
  }

  // A hook rather than a look at the socket: a frame behind a load is applied only after it.
  protected override broadcast(frame: Parameters<DaemonSessionStream['broadcast']>[0]): void {
    if (this.waits(frame)) return;
    super.broadcast(frame);
    if (frame.type === 'planner_turn_started' && frame.prompt !== undefined) this.turnSeen(frame.queued === true);
  }

  protected override loaded(state: DaemonSessionState): StreamStamp | undefined {
    if (!this.fresh()) {
      this.drawing();
      const position = super.loaded(state);
      this.redrawn();
      return position;
    }
    if (state.run) this.sessionView.adopt({ run: state.run });
    return undefined;
  }
}

/**
 * One workspace's session, as a host follows it over the daemon (ADR-0063):
 * the host side of every chat instance's bridge, folding the session socket
 * through {@link SessionView} as the extension host folds its in-process
 * Session, and answering each webview message with the daemon route that does
 * the same. The plan pane, the planner panel and each task tab read the one
 * session through it, so they never disagree about what it holds.
 *
 * It reaches the daemon only through its {@link DaemonTransport}, and what
 * only the host can do (a dialog, a link, a login, storage) only through its
 * {@link HostEnv}: the desktop renderer, the phone and VS Code each supply
 * the two, and run this same logic.
 */
export class DaemonSessionHost {
  private readonly view: SessionView;
  private readonly router: ChatRouter;
  private readonly chat: ChatSessionHost;
  /** The plans below the open session (ADR-0055 D20), read through the daemon's child routes and the child's own socket. */
  private readonly children: DaemonChildHost;
  /** The child plans a task tab is open on, or was. */
  private readonly followed = new Map<string, FollowedChild>();
  private readonly ports = new Set<(msg: HostToWebview) => void>();
  private readonly sticky = new Map<HostToWebview['type'], HostToWebview>();
  private readonly taskLogs = new Map<string, TaskLogViewHost>();
  private readonly storeListeners = new Set<() => void>();
  private readonly feedbackListeners = new Set<() => void>();
  private readonly reread = new Coalesced(() => this.readPlan());
  /** An account change in Settings and its own socket frame often come together: one detection runs, one more queued. */
  private readonly accountsReread = new Coalesced(() => this.refreshCatalog('accounts'));
  private pendingSettingsKeys: Set<string> | null = new Set();
  private readonly settingsReread = new Coalesced(() => {
    const changedKeys = this.pendingSettingsKeys === null ? undefined : [...this.pendingSettingsKeys];
    this.pendingSettingsKeys = new Set();
    return this.rereadSettings(changedKeys);
  });
  /** The unsaved default planner or Parallel tasks warning last said, so each read naming it again says nothing more. */
  private unsavedChoicesSaid: string | undefined;
  private snapshot: SessionSnapshotView;
  /** What is held of the open session, where it is read in parts. */
  private readonly parts: SessionParts | null;
  /** A chat read before its socket's stream was there to ask for it. */
  private firstRead: PartAnswer | null = null;
  private stream: SessionStream | null = null;
  private unsubscribe: (() => void) | null = null;
  /**
   * A session the planner is starting: the chat draws its first turn from the
   * socket, and a load takes only the run. The daemon saves it as soon as it
   * admits the first message, so the goal is the session's from the turn's
   * start ({@link firstMessage}), and stays its own when that turn fails.
   */
  private fresh = true;
  /** The first message of the fresh session, while the daemon has it: a Stop reaches the daemon, and its turn's start names the goal. */
  private firstMessage: string | null = null;
  /**
   * The fresh session whose first turn failed where the daemon could not be
   * asked whether it kept the session: asked again before the next send
   * ({@link continueKept}).
   */
  private unconfirmed: string | null = null;
  /** Set from following a kept session again until it is drawn: what is held by then goes back to the composer. */
  private holdsForRedraw = false;
  /**
   * Planner turns in flight, by the session each was asked in: a switch does
   * not end the last session's turn, and its end must not count against the
   * next session's.
   */
  private readonly turns = new Map<string, number>();
  private catalogRead = false;
  /** The latest skills read's status listener, set while it is in flight or failed and waits for the daemon to be back. */
  private skillsRetry: (() => void) | null = null;
  /** The latest isolation preview read's status listener, set while it is in flight or failed and waits for the daemon to be back. */
  private isolationRetry: (() => void) | null = null;
  /** Counts isolation preview reads: only the latest one shows or waits. */
  private isolationReads = 0;
  /** Whether the latest isolation preview read is still out, and whether the checkout changed since it began. */
  private isolationReading = false;
  private isolationOutdated = false;
  /** Whether the notice drawn is git's answer, not a failure. */
  private isolationAnswered = false;
  /** Undoes the wait of the latest last session read for the daemon to be back; null before the first, so only a host that asked reads again. */
  private lastGoalRetry: (() => void) | null = null;
  private readonly agents: AgentDetection;
  /** Stops reading the catalog again on the host's focus. */
  private readonly offFocus: () => void;
  /** What each chat instance keeps across a remount, by the place it is drawn in. */
  private readonly savedStates = new Map<string, unknown>();
  private rejoin: (() => void) | null = null;
  /** Waiting for the session to be drawn from its next read, or for the window to leave it. */
  private readonly redraws: Array<(redrawn: Redrawn) => void> = [];
  private readonly rejoinBackoff = new ReconnectBackoff();
  /** Sockets in a row that closed before the conversation was read ({@link closedUnread}). */
  private unreadCloses = 0;
  /** Continue here is adopting the session: a second click is the same takeover, not another. */
  private continuing = false;
  protected navigator: SessionNavigator | null = null;
  /** The Changes view's review of the run and its preflighted Merge all (#19); absent while that view is not registered. */
  private reviewer: Reviewer | null = null;
  /** Text, and files the session keeps, for the planner's composer that no planner chat was mounted to take yet. */
  private prefill: Extract<HostToWebview, { type: 'promptUnsent' }> | null = null;
  private plannerChats = 0;
  /** Messages whose session was left while their files uploaded, by session: each goes back to the composer when its session is on screen again. */
  private readonly keptUnsent = new Map<string, HeldPrompt[]>();
  /** Sessions files were uploaded to before a first message started them: no list offers one, so the next new session is it. */
  private readonly unstarted = new Set<string>();
  /** Answers on their way to a run whose holder this window has left, by session: an open of it waits, since both use the one join. */
  private readonly answering = new Map<string, Promise<void>>();
  /** Why an answer did not reach its run, by session left since: said when that session is on screen again, not over another one. */
  private readonly undelivered = new Map<string, Error>();
  /** The open under way, for an answer to the session it opens. */
  private openRead: Promise<void> = Promise.resolve();
  /** The last status a plan cue gave the dock, kept over re-reads until the next one: a stop is a draft at once. */
  private dock: 'draft' | null = null;
  /** The session the transport has joined a holder's daemon for on this window's behalf, until the window leaves it. */
  private holderSession: string | null = null;
  /**
   * The newest request to show a session, numbered. The plan list opens a
   * session on every click without waiting for the last, so two loads race and
   * the one that answers last would win; only the newest request may draw.
   */
  private shown = 0;
  private stopWatching: (() => void) | null = null;
  /** A refused join's holder is watched for its exit, so Continue here can be offered (W16). */
  private stopHolderWatch: (() => void) | null = null;
  private readonly watchMs: number;
  private readonly options: DaemonSessionHostOptions;
  /** Views that re-read the catalog after a sign-in or a key: Settings draws its own copy of it. */
  private readonly catalogListeners = new Set<CatalogListener>();
  /** Planner picks, one after another, so the last one asked for is the one saved. */
  private plannerPicks: Promise<void> = Promise.resolve();
  /** The last pick asked for in each session: a pick overtakes only an earlier one of its own session. */
  private readonly latestPlannerPick = new Map<string, symbol>();
  /**
   * A new session's planner pick, until its first message starts the session
   * with it (ADR-0085). Each new session gets its own, as its runner list
   * does: a first turn still in flight when the window moves on keeps it.
   */
  private heldPlanner = new HeldPlannerChoice();
  /**
   * The held pick and runner list of each new session whose first message is
   * out, until that turn has saved to the session what was held after it. A
   * write made to the session directly meanwhile, the window having come back
   * to it, is newer: it supersedes what is still owed for the same choice.
   */
  private readonly sentPlanners = new Map<string, HeldPlannerChoice>();
  private readonly sentRunners = new Map<string, HeldRunnerList>();
  /** The held pick a first turn is saving to its session, which a later pick's write must not be overtaken by. */
  private readonly releasingPlanner = new Map<string, Promise<unknown>>();
  /**
   * A new session's runner list, until its first message starts the session
   * with it (ADR-0086). Each new session gets its own: a first turn still in
   * flight when the window moves on keeps the one it was sent with.
   */
  private heldRunners = new HeldRunnerList();
  /** Held switches made in a new session, applied one after another in the order they were clicked. */
  private heldSwitches: Promise<unknown> = Promise.resolve();
  /** The writes a released list owed its session, which a later click's write must not be overtaken by. */
  private readonly releasing = new WeakMap<HeldRunnerList, Promise<unknown>>();
  /** Picks made in a new session that are still being held: its first message waits for them (ADR-0085). */
  private heldPicks: Promise<unknown> = Promise.resolve();
  /** How the daemon tells this window's queued messages and Stop from another client's. */
  private readonly clientId = randomHex();
  /** Told that the host is let go, while something waits for the daemon. */
  private readonly letGo = new Set<(there: boolean) => void>();
  /** Turns the daemon has opened from its queue, so a failure answered after one is not shown over it. */
  private queuedTurns = 0;

  constructor(readonly workspace: string, private readonly transport: DaemonTransport, private readonly env: HostEnv, options: DaemonSessionHostOptions = {}) {
    this.options = options;
    this.watchMs = options.watchMs ?? WATCH_MS;
    this.view = new SessionView((msg) => this.emit(msg));
    this.parts = options.inParts ? new SessionParts({
      view: this.view,
      ask: (params) => this.askLoad(this.sessionId, params),
      heard: () => this.stream?.position,
      showPlan: (plan) => this.showPlan(plan),
      shown: () => { for (const log of this.taskLogs.values()) log.refresh(); },
      wantPlan: () => this.reread.request(),
      unsure: () => this.redraws.length > 0 || this.turnsIn(this.sessionId) > 0 || this.view.conversation.kept.stopped,
      tell: (frame) => this.stream?.tell(frame),
      moved: () => this.update({ earlier: this.parts?.back }),
    }) : null;
    const subscribeChild = transport.subscribeChild?.bind(transport);
    this.children = new DaemonChildHost({
      call: (route, params, body) => this.call(route, params, body),
      ...(subscribeChild ? { subscribeChild } : {}),
      rootId: () => this.sessionId,
      post: (message) => {
        if (message.type === 'childOpening') this.navigator?.showPlanner?.();
        this.emit(message);
      },
      openTaskLog: (childId, taskId, title) => {
        if (!this.navigator?.openChildTask) return false;
        this.navigator.openChildTask(childId, taskId, title);
        return true;
      },
    });
    this.router = new ChatRouter(this.view.conversation, {
      generating: () => this.generating,
      answering: () => this.turnsIn(this.sessionId) > 0,
      converse: (text, turn) => {
        // Sending is asking to be connected: without the socket the reply would not be drawn.
        this.reconnectSession();
        return this.turn(text, turn);
      },
      attach: (files) => this.upload(files),
      keepUnsent: (sessionId, message) => { this.keptUnsent.set(sessionId, [...(this.keptUnsent.get(sessionId) ?? []), message]); },
      queue: {
        // Until the daemon's turn is seen there is nothing to wait behind there, and the chat holds.
        ready: () => this.snapshot.state.isResearchActive && !this.fresh,
        add: async (text, attachments) => {
          try {
            await this.call('plans.queueMessage', { sessionId: this.sessionId }, {
              message: text, surface: this.env.surface, client: this.clientId, ...(attachments?.length ? { attachments: [...attachments] } : {}),
            });
          } catch (error) {
            if (!isUnanswered(error)) throw error;
            const how = await this.arrived(text, false);
            if (how !== 'there') throw this.lostMessage(how, error);
          }
        },
        remove: async (id) => {
          const answer = await this.call('plans.unqueueMessage', { sessionId: this.sessionId, queueId: id });
          if (!answer.removed || answer.text === undefined) return undefined;
          return { text: answer.text, ...(answer.attachments?.length ? { attachments: answer.attachments } : {}) };
        },
      },
      sessionId: () => this.sessionId,
      childPlans: () => this.children.plans(),
      tasks: () => this.planTasks(),
      advancesOnItsOwn: () => this.view.run.current.activity?.advancesOnItsOwn === true,
      mergeGate: async (taskId) => (await this.call('plans.mergeGate', { sessionId: this.sessionId, taskId })).mergeGate.map((t) => t.id),
      revertPreview: (taskId) => this.call('plans.revertPreview', { sessionId: this.sessionId, taskId }),
      execute: (command) => this.execute(command),
      ask: (request) => this.env.confirm(request),
      starting: (start) => this.startingRun(start),
      refuse: (error) => this.showError(error),
      executePlan: (requestId) => this.executePlan(requestId),
      stopped: () => this.emit({ type: 'setState', state: 'planDraft' }),
      cancelPlannerResend: async () => { await this.call('plans.cancelResend', { sessionId: this.sessionId }); },
      retryPlannerCompaction: async () => { await this.call('plans.retryCompact', { sessionId: this.sessionId }); },
      settled: () => this.refreshPlan(),
      handoff: () => this.view.run.current.handoff ?? this.view.run.current.runMerge,
      isExecuting: () => this.snapshot.state.isExecuting,
      interrupted: () => interruptedFacts(this.view.run.current.tasks),
      mergeCall: () => this.mergeCall(this.sessionId),
      trailerDisclosure: () => this.trailerDisclosure(),
    }, this.chatHostPort());
    this.chat = this.router.chat;
    this.agents = new AgentDetection(transport, workspace, (msg) => this.emit(msg), options.detectionTimeoutMs, () => this.sessionId, undefined, () => (this.fresh ? this.heldPlanner : null), () => (this.fresh ? this.heldRunners : null));
    // A vendor list that failed is read again when the host comes to the front (ADR-0040).
    this.offFocus = env.onFocus(() => {
      this.agents.windowFocused();
      // Committed, switched or edited in another window: the notice names the checkout of now.
      this.checkoutChanged();
      // Merged in a terminal, or a run that ended meanwhile: the empty screen says it as it is now.
      if (this.fresh && this.lastGoalRetry) void this.readLastGoal();
    });
    const sessionId = options.newSessionId ?? mintSessionId();
    this.snapshot = { sessionId, goal: '', state: INITIAL_HOST_STATE, conversation: 'drawn', held: null, restored: false, readOnly: false, link: null, presence: {}, disconnected: null, children: [], sessionsRevision: 0, leftovers: { revision: 0, freed: null, deleted: null } };
    this.follow(sessionId);
  }

  get sessionId(): string { return this.snapshot.sessionId; }

  // useSyncExternalStore's pair: the snapshot object changes only when something in it did.
  readonly subscribe = (listener: () => void): (() => void) => {
    this.storeListeners.add(listener);
    return () => this.storeListeners.delete(listener);
  };

  /**
   * This session's run came to where the first-run feedback notice is due
   * (ADR-0075): its end standing, or a merge after it. An event, not state: a
   * window that opens the session later did not see it happen.
   */
  onFeedbackDue(listener: () => void): () => void {
    this.feedbackListeners.add(listener);
    return () => { this.feedbackListeners.delete(listener); };
  }

  private feedbackDue(): void {
    for (const listener of [...this.feedbackListeners]) listener();
  }

  readonly getSnapshot = (): SessionSnapshotView => this.snapshot;

  setNavigator(navigator: SessionNavigator | null): void {
    this.navigator = navigator;
  }

  setReviewer(reviewer: Reviewer | null): void {
    this.reviewer = reviewer;
  }

  /**
   * A sign-in, a key or a planner switch changed what the daemon lists: a
   * view that holds its own copy (Settings) re-reads it, and so it does when
   * the settings changed anywhere. Returns the undo.
   */
  onCatalogChange(listener: CatalogListener): () => void {
    this.catalogListeners.add(listener);
    return () => { this.catalogListeners.delete(listener); };
  }

  /**
   * The runner accounts changed (ADR-0082), here or on another surface: every
   * picker reads the runners again, each account's planner and runner among them.
   */
  accountsChanged(): void {
    this.accountsReread.request();
  }

  /**
   * A settings answer for `sessionId` as the planner pickers show it: a new
   * session's held pick in place of the daemon's default (ADR-0085), so the
   * Settings tab and the chat show one choice.
   */
  plannerShown<T extends SettingsResponse>(settings: T, sessionId: string): T {
    return sessionId === this.sessionId && this.fresh ? this.heldPlanner.shownOn(settings) : settings;
  }

  /** A catalog Settings read, after its Refresh: the chat's pickers draw it too, asking nothing again. */
  showModels(models: ModelsResponse): void {
    this.agents.showCatalog(models);
  }

  /**
   * Detect the agents anew, every probe asked again, and tell every catalog
   * reader: for what changes the agents themselves (a saved key, an account, a
   * finished login), where the answer is worth the wait.
   */
  private async refreshCatalog(why?: 'accounts'): Promise<void> {
    await this.agents.detect();
    await this.sendSkills();
    for (const listener of [...this.catalogListeners]) listener(why);
  }

  /**
   * Read what the daemon holds again after a pick or switch, which changes no
   * agent: the pickers keep what they show while it answers, and nothing is
   * probed anew. Settles once the planner is drawn, when `planner` is set,
   * leaving the catalog to finish behind it.
   */
  private async rereadCatalog({ planner = false }: { planner?: boolean } = {}): Promise<void> {
    let drawn!: () => void;
    const plannerDrawn = new Promise<void>((resolve) => { drawn = resolve; });
    const read = this.agents.reread({ plannerDrawn: drawn, overtake: planner });
    const told = read.then(async () => {
      await this.sendSkills();
      for (const listener of [...this.catalogListeners]) listener();
    });
    // Behind the planner, a failure has no caller to tell.
    await (planner ? Promise.race([plannerDrawn, told.catch(() => undefined)]) : told);
  }

  /** Another client's save, or this window's own coming back: what is drawn from the settings is read again. */
  private async rereadSettings(changedKeys?: readonly string[]): Promise<void> {
    // Told first: a view reading its own copy waits on no agent the chat's read waits for.
    for (const listener of [...this.catalogListeners]) listener('settings');
    // A legacy daemon omits changedKeys, preserving its old full-invalidation behaviour.
    const keys = changedKeys === undefined || changedKeys.some(isProviderCatalogKey);
    await this.agents.reread({ keys, changedKeys });
    // A default moved by a message, or by another window, is told only by this read.
    this.noteUnsavedChoices(this.agents.lastSettings);
  }

  /** Coalesce keys from settings_changed frames; an absent list means legacy unknown. */
  private requestSettingsReread(frame: SettingsChangedFrame): void {
    if (!Array.isArray(frame.changedKeys)) this.pendingSettingsKeys = null;
    else if (this.pendingSettingsKeys !== null) for (const key of frame.changedKeys) this.pendingSettingsKeys.add(key);
    this.settingsReread.request();
  }

  /**
   * Tell the chat once when the daemon could not save the default planner or
   * Parallel tasks (`unsavedEnvKeys`): the desktop app has no file of its own,
   * so the next start would quietly go back to the saved ones. Said again only
   * once it was saved and then failed anew, or the unsaved ones changed.
   */
  private noteUnsavedChoices(settings: unknown): void {
    if (!settings) return;
    const warning = unsavedChoiceWarning(settings);
    if (warning && warning !== this.unsavedChoicesSaid) this.view.conversation.note('system', warning);
    this.unsavedChoicesSaid = warning;
  }

  /**
   * The workspace's skills for the slash menu and the task cards' chips, as
   * VS Code sends them: the user-invocable ones to type, and every task skill
   * to attach by hand. A read that fails leaves the menu as it was.
   */
  private async sendSkills(): Promise<void> {
    this.skillsRetry?.();
    // Listening from the start, as the isolation preview's read does: a phone's
    // connection can be back before the read it broke is told so.
    let inFlight = true;
    let connectedMeanwhile = false;
    const stop = this.transport.onStatus((status) => {
      if (status.state !== 'connected') return;
      if (inFlight) connectedMeanwhile = true;
      else void this.sendSkills();
    });
    this.skillsRetry = stop;
    try {
      const { skills } = await this.call('skills.list', { workspace: this.workspace });
      if (this.skillsRetry !== stop) return;
      stop();
      this.skillsRetry = null;
      this.emit({
        type: 'setSkills',
        skills: skills.filter((s) => s.userInvocable).map((s) => ({ name: s.name, description: s.description, appliesTo: s.appliesTo, ...(s.userOnly ? { userOnly: true as const } : {}) })),
      });
      this.emit({
        type: 'setTaskSkills',
        skills: skills.filter((s) => s.appliesTo === 'task').map((s) => ({ name: s.name, description: s.description })),
      });
    } catch {
      // The built-in commands still list. The first read is made at the chat's
      // ready, which can come before the daemon this app starts is up (a slow
      // start on Windows): once the transport says it is connected, it is asked again,
      // as a failed agent detection is.
      if (this.skillsRetry !== stop) return;
      inFlight = false;
      if (connectedMeanwhile) void this.sendSkills();
    }
  }

  /** The height the person last dragged the plan dock to, as the chat expects it on its ready. */
  private replayPlanDockHeight(): void {
    const saved = Number(this.env.storage.get(PLAN_DOCK_HEIGHT_KEY));
    if (Number.isFinite(saved) && saved > 0) this.emit({ type: 'planDockHeight', height: saved });
  }

  /**
   * The workspace's isolation as the startup view and the approval card show
   * it (W2, W4). Read per chat that mounts, as VS Code reads it per webview;
   * a failed read is a `failed` preview, never a missing one. `again`: an
   * answer is on screen, which a daemon that cannot be reached leaves there
   * until it is back.
   */
  private async readIsolationPreview(again = false): Promise<void> {
    // Two chats read at their ready at once: only the latest read shows its
    // answer or waits, so an older one that settles late neither hides a
    // newer preview nor leaves a listener behind.
    this.isolationRetry?.();
    const read = ++this.isolationReads;
    this.isolationReading = true;
    this.isolationOutdated = false;
    let inFlight = true;
    let connectedMeanwhile = false;
    // The read at ready can come before the daemon is up, and nothing else
    // reads it before a run starts: once the transport says it is connected, it is
    // read again, as the skills are, so the card does not keep the failure.
    // Listening from the start also catches a connection made while the
    // failing read was still out.
    const stop = this.transport.onStatus((status) => {
      if (status.state !== 'connected') return;
      if (inFlight) connectedMeanwhile = true;
      else void this.readIsolationPreview(again);
    });
    this.isolationRetry = stop;
    try {
      const answer = await this.call('workspaces.isolationPreview', { workspace: this.workspace });
      if (read !== this.isolationReads) return;
      stop();
      this.isolationRetry = null;
      this.isolationReading = false;
      this.isolationAnswered = true;
      this.emit({ type: 'isolationPreview', preview: answer.preview });
      if (this.isolationOutdated) void this.readIsolationPreview(true);
    } catch (error) {
      if (read !== this.isolationReads) return;
      inFlight = false;
      this.isolationReading = false;
      if (!again || !isUnreached(error)) {
        this.isolationAnswered = false;
        this.emit({ type: 'isolationPreview', preview: { status: 'failed', repos: [], shared: [], error: messageOf(error) } });
      }
      if (connectedMeanwhile || this.isolationOutdated) void this.readIsolationPreview(again);
    }
  }

  /**
   * The checkout moved, or may have: a commit, a switch, a stash or an edit,
   * here or in a terminal. Where the notice is on screen it is read again, the
   * last answer staying drawn until the next. Changes that come while a read
   * is out bring one more after it, however many they are, so a burst in a
   * large repository never runs two at once nor puts the answer off for good.
   */
  checkoutChanged(): void {
    // Before the first chat is up there is no notice: its own read is the first.
    if (this.isolationReads === 0 || !this.namesCheckout()) return;
    if (this.isolationReading) this.isolationOutdated = true;
    else void this.readIsolationPreview(this.isolationAnswered);
  }

  /** Whether the notice is drawn: on the empty screen, and on the card of a plan that waits to be run. */
  private namesCheckout(): boolean {
    return this.fresh || this.draftWaits();
  }

  private draftWaits(): boolean {
    const { plan, isExecuting } = this.snapshot.state;
    return !isExecuting && plan !== null && plan.tasks.length > 0 && (plan.status === 'draft' || plan.status === 'rejected');
  }

  /** The folder's last session for the empty screen. A failed read is none, asked again once the daemon is back. */
  private async readLastGoal(): Promise<void> {
    this.lastGoalRetry?.();
    let failed = false;
    let connectedMeanwhile = false;
    const stop = this.transport.onStatus((status) => {
      if (status.state !== 'connected') return;
      if (failed) void this.readLastGoal();
      else connectedMeanwhile = true;
    });
    this.lastGoalRetry = stop;
    let last: LastGoal | null = null;
    try {
      ({ last } = await this.call('sessions.last', { workspace: this.workspace }));
    } catch {
      failed = true;
    }
    // Only the latest read answers, so an older one that settles late hides no newer answer.
    if (this.lastGoalRetry !== stop) return;
    if (!failed) stop();
    this.emit({ type: 'lastGoal', last });
    if (failed && connectedMeanwhile) void this.readLastGoal();
  }

  /** Opened by the person, from the empty screen: recorded as a click in the Sessions list is. */
  private async openSession(sessionId: string): Promise<void> {
    void this.call('sessions.open', { id: sessionId, workspace: this.workspace }).catch(() => undefined);
    await this.open(sessionId);
    // It did not open: deleted since, perhaps, so what is offered is read again.
    if (this.fresh && this.lastGoalRetry) void this.readLastGoal();
  }

  /**
   * The key entry, from Settings or the command palette: one vendor's key,
   * written through the daemon's settings route as the TUI's `/key-set` does.
   * True when a key was saved. The key is never kept here or logged.
   */
  async enterApiKey(provider?: AiProvider, runnerLabel?: string): Promise<boolean> {
    if (provider !== undefined && !Object.hasOwn(VENDORS, provider)) {
      this.showError(new Error(`Unknown provider: ${provider}`));
      return false;
    }
    let answer: KeyEntryAnswer | null;
    try {
      const request: KeyEntryRequest = {
        ...(provider !== undefined ? { provider } : {}),
        ...(runnerLabel !== undefined ? { runnerLabel } : {}),
      };
      answer = await this.env.askForKey(request);
    } catch (error) {
      this.showError(error);
      return false;
    }
    if (!answer) return false;
    try {
      await this.saveApiKey(answer);
      return true;
    } catch (error) {
      this.showError(error);
      return false;
    }
  }

  private async saveApiKey(answer: KeyEntryAnswer): Promise<void> {
    const saved = await this.call('settings.update', undefined, {
      env: keyEntryEnv(answer),
      workspace: this.workspace,
      sessionId: this.sessionId,
    });
    const refused = keyEntryRefusal(saved, answer.provider);
    if (refused) throw new Error(refused);
    const unsaved = unsavedKeyWarning(saved, answer.provider);
    if (unsaved) this.view.conversation.note('system', unsaved);
    await this.refreshCatalog();
    // A vendor that now plans has no default model, so the next goal would be
    // refused for want of one: the key route goes on to that pick. A coding
    // agent that still plans needs none (ADR-0076).
    const next = vendorNowPlansNote(saved, answer.provider);
    if (next) {
      this.view.conversation.note('system', next);
      this.navigator?.showSettings?.();
    }
  }

  /**
   * Put text in the planner's composer ahead of the draft, unsent, as a
   * queued prompt taken back is: the person reads it and sends it. A planner
   * chat that mounts later is given it on its `ready`. `attachments`: files
   * this window's session keeps, which go back on the composer with the text.
   */
  askPlanner(text: string, attachments: readonly Attachment[] = []): void {
    const unsent: Extract<HostToWebview, { type: 'promptUnsent' }> = { type: 'promptUnsent', text, ...(attachments.length > 0 ? { attachments: [...attachments] } : {}) };
    if (this.plannerChats > 0) { this.emit(unsent); return; }
    this.prefill = unsent;
  }

  /** Show a task's chat in its tab, the way a card's "Open chat" does; nothing while no task tab kind is registered. */
  openTask(taskId: string, view: 'chat' | 'changes', options?: { preview?: boolean }): void {
    if (options) this.navigator?.openTask(taskId, view, options);
    else this.navigator?.openTask(taskId, view);
  }

  /**
   * A bridge for one chat instance: each mounts on its own and says `ready`
   * when it can draw. `place` keys what the instance saves, so the planner and
   * the plan list do not overwrite each other's.
   */
  port(place: string): ChatBridge {
    let listener: ((msg: HostToWebview) => void) | null = null;
    return {
      post: (msg) => {
        if (msg.type === 'ready' && listener) {
          this.replay(listener);
          if (place === 'conversation' && this.prefill !== null) { listener(this.prefill); this.prefill = null; }
        }
        void this.handle(msg);
      },
      subscribe: (next) => {
        listener = next;
        this.ports.add(next);
        if (place === 'conversation') this.plannerChats++;
        return () => {
          this.ports.delete(next);
          if (place === 'conversation') this.plannerChats--;
          if (listener === next) listener = null;
        };
      },
      getState: () => this.savedStates.get(place),
      setState: (state) => { this.savedStates.set(place, state); },
    };
  }

  /**
   * A task's log (ADR-0018, V1), kept for as long as the session: a tab that
   * closes and comes back finds its place. Its saved attempt is read over REST
   * and the socket's `task_log` batches are joined after it by the stream
   * position the daemon stamps on both.
   */
  taskLog(taskId: string): TaskLogViewHost {
    let log = this.taskLogs.get(taskId);
    if (!log) {
      const { sessionId, workspace } = this;
      const params = { id: sessionId, workspace, taskId };
      log = new TaskLogViewHost(taskId, {
        subject: () => {
          const found = this.task(taskId);
          const task = found?.task;
          return {
            ...(found ? { task: found.task, label: found.label } : {}),
            idleSince: task?.idleSince ?? null,
            continuable: task?.continuable === true,
            approvals: task?.awaitingApproval ?? 0,
            asks: questionForBox(task),
            ...(this.snapshot.behind ? { behind: true } : {}),
            ...(task?.isolation?.state === 'conflict' && task.isolation.repairWaits ? { repairWaits: task.isolation.repairWaits } : {}),
          };
        },
        accountLimits: () => this.snapshot.state.accountLimits,
        attempts: () => this.call('sessions.taskLog', params),
        readAttempt: (attempt, page) => this.call('sessions.taskLogAttempt', { ...params, attempt: String(attempt), ...page }),
        inPages: this.parts !== null,
        execute: async (command) => { await this.call('plans.executeCommand', { sessionId }, command); },
        messageWithFiles: (message, attachments) => this.call('plans.taskMessage', { sessionId, taskId }, { message, attachments: [...attachments] })
          .catch((error: unknown) => { throw isUnknownRoute(error) ? new Error('This computer cannot take files for a running task yet. Update Ordewell on the computer, then try again.') : error; }),
        removeAttachments: async () => {
          // The files are the open session's, and a log kept from one since left removes none.
          if (this.sessionId !== sessionId) return false;
          if (this.snapshot.readOnly) throw new Error(READ_ONLY_REFUSAL);
          return this.router.removeAttachments();
        },
        invokeTaskCommand: (name, args) => this.call('plans.taskCommands', { sessionId, taskId }, { name, args }),
        openFile: (path) => this.navigator?.openFile(path),
      });
      this.taskLogs.set(taskId, log);
    }
    return log;
  }

  /** A plan below the open session, followed for as long as a task tab is open on it. */
  childPlan(childId: string): FollowedChild {
    let child = this.followed.get(childId);
    if (!child) {
      const subscribeChild = this.transport.subscribeChild?.bind(this.transport);
      child = new FollowedChild(childId, {
        call: (route, params, body) => this.call(route, params, body),
        ...(subscribeChild ? { subscribeChild } : {}),
        rootId: () => this.sessionId,
        accountLimits: () => this.snapshot.state.accountLimits,
        openFile: (path) => this.navigator?.openFile(path),
        inPages: this.parts !== null,
      });
      this.followed.set(childId, child);
    }
    return child;
  }

  /** Another session is shown from here on: the tabs on the last one's plans go with it. */
  private leaveFollowed(next?: string): void {
    if (next === this.sessionId) return;
    for (const child of this.followed.values()) child.close();
    this.followed.clear();
  }

  /** A task of the run as it stands, with its plan label. */
  task(taskId: string): { task: RunTask; label: string } | undefined {
    for (const placed of walkPlan(this.view.run.current.tasks)) {
      if (placed.task.id === taskId) return { task: placed.task, label: placed.label };
    }
    return undefined;
  }

  /**
   * Open a saved session, taking its lease (ADR-0063). A session another host
   * holds is refused with that host named: the saved state is shown read-only,
   * and the frame offers what to do about it (W16).
   */
  async open(sessionId: string): Promise<void> {
    const request = ++this.shown;
    this.update({ opening: sessionId });
    try {
      const read = this.openRequested(sessionId, request);
      this.openRead = read;
      await read;
    } finally {
      if (request === this.shown) this.update({ opening: undefined });
    }
  }

  private async openRequested(sessionId: string, request: number): Promise<void> {
    // A newer open (or New session) supersedes this one. What it loaded stays
    // with the daemon, which keeps every session it has loaded live; it is
    // just never drawn here, nor its error shown over the newer session.
    const superseded = (): boolean => request !== this.shown;
    const answer = this.answering.get(sessionId);
    if (answer) {
      await answer;
      if (superseded()) return;
    }
    // Read before the load: a session this daemon already holds is live, and a
    // load of a saved one always answers with a run. This is what tells a
    // restored session (W17) from one that was already at work.
    const wasLive = this.options.tellRestored === false || await this.savedIsLive(sessionId);
    if (superseded()) return;
    // The socket is asked for beside the chat and not after it, and heard once the session is this window's.
    const early = this.parts ? new EarlySocket((listener) => this.transport.subscribe(sessionId, listener)) : null;
    let adopted: PartAnswer;
    try {
      adopted = await this.askLoad(sessionId, early ? { part: 'chat' } : {});
    } catch (error) {
      early?.leave();
      if (superseded()) return;
      const held = heldOf(error);
      if (held) {
        if (held.holder.host?.kind === 'daemon') { await this.join(sessionId, held, superseded); return; }
        this.update({ held, link: null });
        await this.viewHeld(sessionId, superseded);
        return;
      }
      this.showError(error);
      return;
    }
    if (superseded()) { early?.leave(); return; }
    if (early) this.switchTo(sessionId, false, 'goal' in adopted ? adopted.goal : '', undefined, { socket: early, read: adopted });
    else this.adopt(sessionId, adopted as AdoptSessionResponse, wasLive);
  }

  /** The one read of a session that has the daemon hold it: whole, or the part named, from a daemon that knows the parts. */
  private async askLoad(sessionId: string, part: DaemonRouteParams): Promise<PartAnswer> {
    return this.call('sessions.load', { id: sessionId, workspace: this.workspace, ...part });
  }

  private adopt(sessionId: string, adopted: AdoptSessionResponse, wasLive: boolean): void {
    this.switchTo(sessionId, false, adopted.goal);
    this.showLoaded(adopted);
    this.update({ restored: !wasLive && leftUnfinished(adopted.plan) });
  }

  /**
   * Drive a session another Ordewell daemon holds through that daemon, as one
   * more of its clients (ADR-0063 H8): the transport checks the holder and routes the
   * session's calls and socket there, so it stays the session's one live host
   * (ADR-0049). A join it refuses shows why, over the saved state.
   */
  private async join(sessionId: string, held: SessionHeld, superseded: () => boolean): Promise<void> {
    this.cancelHolderWatch();
    const host = held.holder.host;
    if (host?.kind === 'daemon') this.update({ held, link: { kind: 'joining', port: host.port } });
    const joined = await this.transport.join(sessionId);
    // A join made for a window that has moved on is let go, so the transport closes the holder's connection once nothing else uses it.
    if (superseded()) {
      if (joined.ok && this.holderSession !== sessionId) void this.transport.leave(sessionId);
      return;
    }
    if (!joined.ok) {
      this.update({ held, link: { kind: 'refused', reason: joined.reason, message: joined.message } });
      await this.viewHeld(sessionId);
      this.watchRefused(sessionId, held, joined.recheckMs);
      return;
    }
    let saved: SessionResponse | null;
    try {
      saved = await this.readJoined(sessionId);
    } catch (error) {
      if (this.holderSession !== sessionId) void this.transport.leave(sessionId);
      if (superseded()) return;
      this.update({ link: null });
      this.showError(error);
      return;
    }
    if (superseded()) {
      if (this.holderSession !== sessionId) void this.transport.leave(sessionId);
      return;
    }
    this.switchTo(sessionId, false, saved?.meta.goal ?? '', { held, link: { kind: 'joined', holder: joined.holder } });
    this.holderSession = sessionId;
    if (saved) this.showPlan(planOfSaved(saved.plan));
  }

  /** The session as its holder serves it now; null before its planner's first turn has written a file. */
  private async readJoined(sessionId: string): Promise<SessionResponse | null> {
    try {
      return await this.call('sessions.get', { id: sessionId, workspace: this.workspace });
    } catch (error) {
      if (error instanceof DaemonRefusal && error.code === 'session_not_found') return null;
      throw error;
    }
  }

  private get joined(): boolean {
    return this.snapshot.link?.kind === 'joined';
  }

  /** Whether the daemon already holds this session live, read before a load adopts it. */
  private async savedIsLive(sessionId: string): Promise<boolean> {
    // Only a session this daemon runs is live by being shown: a held one's was another host's.
    if (sessionId === this.sessionId && !this.fresh && !this.snapshot.held) return true;
    try {
      const saved = await this.call('sessions.get', { id: sessionId, workspace: this.workspace });
      return saved.run !== undefined;
    } catch {
      // The load will answer with the refusal that matters.
      return false;
    }
  }

  /**
   * Show what the daemon serves of a session another host holds, from its file
   * (W16). Every write is refused while it is drawn; taking the session over
   * is the way out (ADR-0049).
   */
  async viewHeld(sessionId: string, superseded: () => boolean = () => false): Promise<void> {
    try {
      const saved = await this.call('sessions.get', { id: sessionId, workspace: this.workspace });
      if (superseded()) return;
      this.showReadOnly(sessionId, saved);
      this.watch(sessionId, savedParts(saved));
    } catch (error) {
      if (!superseded()) this.showError(error);
    }
  }

  /**
   * Redraw a read-only view whenever the holder saves the session: it sends this
   * window no frames. Each part is compared on its own and only the one that
   * changed is drawn again: the plan with its conversation is megabytes in a
   * long session, and a holder's save moves one of them far more often than both.
   */
  private watch(sessionId: string, seen: SavedParts): void {
    let last = seen;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = (): void => { timer = setTimeout(() => { void read(); }, this.watchMs); };
    const read = async (): Promise<void> => {
      try {
        const saved = await this.call('sessions.get', { id: sessionId, workspace: this.workspace });
        if (stopped) return;
        const now = savedParts(saved);
        const before = last;
        last = now;
        if (now.goal !== before.goal && saved.meta.goal !== this.snapshot.goal) this.update({ goal: saved.meta.goal });
        if (now.conversation !== before.conversation && saved.conversation) this.view.reload(saved.conversation);
        if (now.plan !== before.plan) this.showPlan(planOfSaved(saved.plan));
        if (now.run !== before.run && saved.run) this.emit({ type: 'runView', view: saved.run });
      } catch {
        // A file mid-write or a daemon away: the next read tells.
      }
      if (!stopped) next();
    };
    this.stopWatching = () => { stopped = true; clearTimeout(timer); };
    next();
  }

  /**
   * A refused join leaves no socket to close, so its holder's exit is read
   * from the lease instead: asking the transport to join again answers `free` once the
   * lease is gone, which is the moment Continue here may adopt the session
   * (W16). A holder that becomes joinable is joined then, and the saved state
   * stays on screen read-only until either answer arrives.
   */
  private watchRefused(sessionId: string, held: SessionHeld, recheckMs?: number): void {
    this.cancelHolderWatch();
    const link = this.snapshot.link;
    if (link?.kind !== 'refused' || held.holder.host?.kind !== 'daemon') return;
    if (link.reason === 'free') {
      this.update({ link: { kind: 'gone', holder: holderViewOf(held.holder) } });
      return;
    }
    if (link.reason === 'own' || link.reason === 'vscode' || link.reason === 'no-host') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      stopped = true;
      clearTimeout(timer);
      if (this.stopHolderWatch === stop) this.stopHolderWatch = null;
    };
    this.stopHolderWatch = stop;
    // A refusal from another machine says how soon to ask again, since each ask there is an ssh login.
    let pause = recheckMs ?? this.watchMs;
    const current = (): boolean => !stopped && this.sessionId === sessionId && this.snapshot.link === link;
    const tick = async (): Promise<void> => {
      if (!current()) { stop(); return; }
      let joined: JoinResult;
      try {
        joined = await this.transport.join(sessionId);
      } catch {
        if (!stopped) timer = setTimeout(() => { void tick(); }, pause);
        return;
      }
      if (!current()) { stop(); return; }
      if (!joined.ok && joined.reason === 'free') {
        stop();
        this.update({ link: { kind: 'gone', holder: holderViewOf(held.holder) } });
        return;
      }
      if (joined.ok) {
        stop();
        await this.open(sessionId);
        return;
      }
      pause = joined.recheckMs ?? this.watchMs;
      timer = setTimeout(() => { void tick(); }, pause);
    };
    timer = setTimeout(() => { void tick(); }, pause);
  }

  private cancelHolderWatch(): void {
    this.stopHolderWatch?.();
    this.stopHolderWatch = null;
  }

  /** Adopt a session whose holder has exited into the app's own daemon (W16): a run it left is drawn as W17's restored one. */
  async continueHere(): Promise<void> {
    // The banner and the read-only view stay until the adoption is through: a
    // write offered as the banner disappears would be refused (W16).
    if (this.snapshot.link?.kind !== 'gone' || this.continuing) return;
    this.continuing = true;
    try {
      await this.open(this.sessionId);
    } finally {
      this.continuing = false;
    }
  }

  /**
   * Try the lease again: refused while the holder lives, allowed once it and
   * its runners are gone (ADR-0049 L3). Either way the outcome is the
   * person's to read, the refusal naming who still holds the session.
   */
  async takeOver(): Promise<TakeOverOutcome> {
    const sessionId = this.sessionId;
    let adopted: AdoptSessionResponse;
    try {
      adopted = await this.call('sessions.load', { id: sessionId, workspace: this.workspace });
    } catch (error) {
      const held = heldOf(error);
      if (!held) return { ok: false, message: messageOf(error) };
      this.update({ held });
      return { ok: false, message: takeOverRefusal(held) };
    }
    this.adopt(sessionId, adopted, false);
    return { ok: true, message: 'This window now runs the session.' };
  }

  /** A new session in this workspace, offered the held one's goal as its first message, unsent (W16). */
  startHere(): void {
    this.blank(this.snapshot.goal);
  }

  /**
   * Rejoin the session's socket and take its fresh `run_snapshot`, so a view
   * that outlived a disconnected daemon never infers progress it did not see.
   */
  resync(): void {
    // A disconnected window comes back only when the person asks (ADR-0084 M9).
    if (this.snapshot.readOnly || this.snapshot.disconnected !== null) return;
    const sessionId = this.sessionId;
    this.cancelRejoin();
    this.dispose();
    this.follow(sessionId);
    this.refreshPlan();
  }

  /** A blank session: nothing is created on the daemon until the first message starts the planner. */
  newSession(): void {
    this.blank();
  }

  /** `offer`: text for the composer, ahead of a kept message the session gives back: the composer takes one unsent prompt, so they go as one. */
  private blank(offer?: string): void {
    this.shown++;
    // The daemon keeps an unsent first message's files under the id they were uploaded to.
    const sessionId = [...this.keptUnsent.keys()].find((id) => this.unstarted.has(id)) ?? mintSessionId();
    if (offer) this.keptUnsent.set(sessionId, [{ text: offer }, ...(this.keptUnsent.get(sessionId) ?? [])]);
    this.switchTo(sessionId, true, '');
    this.emit({ type: 'setState', state: 'empty' });
    // Its screen names the commit the next run starts from, which a merge in the session before it moved.
    void this.readIsolationPreview();
  }

  /** Re-read the plan now, as after a command whose result the socket may not carry. */
  refreshPlan(): void {
    if (this.fresh || this.snapshot.readOnly) return;
    this.parts?.planMoved();
    this.reread.request();
  }

  /** What a held session's saved state draws: its conversation, the plan, its run if the file carries one, and no socket. */
  private showReadOnly(sessionId: string, saved: SessionResponse): void {
    this.leaveFollowed(sessionId);
    this.leaveHolder(sessionId);
    this.dispose();
    this.cancelRejoin();
    for (const log of this.taskLogs.values()) log.setState(undefined);
    this.taskLogs.clear();
    this.parts?.forget();
    this.fresh = false;
    this.dock = null;
    this.update({
      disconnected: null,
      behind: undefined,
      planRead: undefined,
      progress: undefined,
      earlier: undefined,
      sessionId,
      goal: saved.meta.goal,
      children: [],
      restored: false,
      readOnly: true,
      // It is in what was read: nothing follows.
      conversation: 'drawn',
      state: reduceHost(this.snapshot.state, { type: 'restoreChat', now: Date.now() }),
    });
    this.emit({ type: 'restoreChat' });
    this.view.conversation.reset();
    this.view.run.reset();
    for (const type of [...this.sticky.keys()]) if (!CATALOG.has(type)) this.sticky.delete(type);
    if (saved.conversation) this.view.reload(saved.conversation);
    this.showPlan(planOfSaved(saved.plan));
    this.emit({ type: 'runView', view: saved.run ?? { ...EMPTY_RUN } });
    this.sayUndelivered(sessionId);
    this.leaveHeldPlanner();
    this.leaveHeldRunners();
    if (this.catalogRead) void this.agents.sessionChanged();
  }

  /** Every message a chat instance posts, through the router the extension host shares (ADR-0017 Q2). */
  async handle(msg: WebviewToHost): Promise<void> {
    if (this.snapshot.readOnly && !READ_ONLY_ALLOWED.has(msg.type)) {
      this.showError(new Error(READ_ONLY_REFUSAL));
      return;
    }
    await this.router.route(msg);
  }

  /**
   * A message sent as words whatever its first one is, for a surface that has
   * told a command from prose itself: the router would run `/settings page`.
   */
  protected async sendAsWritten(text: string, files: readonly SentFile[]): Promise<void> {
    try {
      await this.chat.send(text, false, undefined, files);
    } catch (error) {
      this.showError(error);
    }
  }

  /** The workspace's host is let go (tests): its window hooks and the catalog's own re-reads stop. */
  release(): void {
    this.skillsRetry?.();
    this.skillsRetry = null;
    this.leaveFollowed();
    for (const gone of [...this.letGo]) gone(false);
    this.dispose();
    this.lastGoalRetry?.();
    this.lastGoalRetry = null;
    this.offFocus();
    this.agents.dispose();
  }

  dispose(): void {
    // The plans below the session left go with it.
    this.children.leave();
    for (const child of this.followed.values()) child.pause();
    this.cancelRejoin();
    this.cancelHolderWatch();
    this.stopWatching?.();
    this.stopWatching = null;
    this.stream?.close();
    this.unsubscribe?.();
    this.stream = null;
    this.unsubscribe = null;
  }

  /** What the shared chat router asks of this window: the daemon's routes, and the frame for what only it can open. */
  private chatHostPort(): ChatHostPort {
    const shown = () => daemonWebviewSession((route, params, body) => this.call(route, params, body), {
      id: this.sessionId, workspace: this.workspace, client: this.clientId, started: !this.fresh || this.firstMessage !== null,
    });
    return {
      get session() { return shown(); },
      post: (message) => this.emit(message),
      // An edit answers only ok and the plan's new revision, so the plan is read again; one refused as outdated shows the other client's change by it.
      planMoved: () => this.refreshPlan(),
      redraw: (saved) => {
        this.view.reload(saved);
        this.showPlan(saved);
      },
      // The run's diff is the Changes view's to draw (#19); without it, the daemon's read is what it says.
      reviewDiff: async (read) => {
        if (this.reviewer) this.reviewer.open();
        else await read();
      },
      // Every Merge all, the plan card's too, goes through the preflight where the Changes view is there to ask it.
      mergeInReview: async () => {
        const { reviewer } = this;
        await reviewer?.mergeAll();
        return reviewer !== null;
      },
      // The card's model picker shows the chosen runner's models: read beside the edit, not after it.
      runnerPicked: (runner) => { void this.agents.runnerChosen(runner); },
      ready: async () => {
        this.view.conversation.resync();
        this.replayPlanDockHeight();
        void this.readIsolationPreview();
        if (!this.catalogRead) { this.catalogRead = true; await Promise.all([this.agents.detect(), this.sendSkills()]); }
      },
      refreshModels: (rediscover) => this.agents.detect({ refresh: rediscover }),
      lookForAgents: () => this.agents.look(),
      slashCommand: (text) => {
        const [word, ...args] = text.split(/\s+/);
        return this.slashCommand(resolveSlashAlias(word ?? ''), args);
      },
      newSession: () => this.newSession(),
      readLastGoal: () => { void this.readLastGoal(); },
      openSession: (sessionId) => this.openSession(sessionId),
      setPlanner: (provider) => this.setPlanner(provider),
      setPlannerModel: (change) => this.setPlannerModel(change),
      setRunnerEnabled: (runnerId, enabled) => this.setRunnerEnabled(runnerId, enabled),
      claimSubplannerNote: (runners) => this.claimSubplannerNote(runners),
      runnerOn: (runnerId) => this.snapshot.state.enabledRunnerIds.includes(runnerId),
      runnersSettled: () => this.rereadCatalog(),
      runBlock: async (sessionId) => runBlockOf(await this.call('settings.get', { workspace: this.workspace, sessionId })),
      saveRunBlock: (change, sessionId) => this.saveRunBlock(change, sessionId),
      showRunBlock: (block) => this.emit({ type: 'setRunSettings', ...block }),
      loginPlanner: (runner) => this.loginPlanner(runner),
      openTaskLog: (taskId) => this.navigator?.openTask(taskId, 'chat'),
      openFile: (path) => this.navigator?.openFile(path),
      lookAtAttachment: async (sha256) => {
        const { mime, data } = await this.call('sessions.attachment', { id: this.sessionId, workspace: this.workspace, hash: sha256, preview: '1' });
        return { mime, data };
      },
      openAttachment: (file) => this.navigator?.openAttachment?.(this.sessionId, file),
      openLink: (url) => this.env.openExternal(url),
      setPlanDockHeight: (height) => this.env.storage.set(PLAN_DOCK_HEIGHT_KEY, String(height)),
      children: this.childPort(this.children),
      failed: (_what, error) => this.showError(error),
    };
  }

  /** What the chat's child plans go through: the pane's own, but for a surface that shows a child on a screen of its own. */
  protected childPort(pane: ChildPlanPort): ChildPlanPort {
    return pane;
  }

  private get generating(): boolean {
    return this.snapshot.state.isResearchActive || this.turnsIn(this.sessionId) > 0;
  }

  private turnsIn(sessionId: string): number {
    return this.turns.get(sessionId) ?? 0;
  }

  /**
   * One planner turn: the first of a fresh session starts it, every later one
   * is a message. A turn whose session was left meanwhile ended well enough:
   * nothing is given back into another session's composer.
   */
  /**
   * The composer's files, each kept in this window's session by the daemon,
   * in order: what it answers is what the message names. The session need
   * not be open yet: a fresh one's goal is sent after its files.
   */
  private async upload(files: readonly ComposerFile[]): Promise<Attachment[]> {
    const sessionId = this.sessionId;
    if (this.fresh && this.firstMessage === null) this.unstarted.add(sessionId);
    const kept: Attachment[] = [];
    for (const file of files) kept.push(await this.call('sessions.uploadAttachment', { id: sessionId, workspace: this.workspace }, file));
    return kept;
  }

  private async turn(text: string, { now, queued, runners, attachments: files }: ChatTurn): Promise<TurnOutcome> {
    const attachments = files?.length ? { attachments: [...files] } : {};
    let outcome: TurnOutcome = { ok: true };
    const queuedBefore = this.queuedTurns;
    /** A first message the daemon refused and kept no session of: nothing was sent, so the composer takes it back. */
    let refused = false;
    await this.plannerTurn(async (sessionId) => {
      let response: PlanResponse;
      if (this.fresh && this.unconfirmed === sessionId) {
        await this.continueKept(sessionId);
        if (sessionId !== this.sessionId) return;
      }
      if (this.fresh) {
        // A pick made before this message waits for the session's planner to
        // be read before it is held: the message carries it all the same.
        await this.heldPicks;
        if (sessionId !== this.sessionId) return;
        // The chat sends the runners its pills have on, including a click still
        // being saved; the daemon's list is only the fallback (as VS Code does).
        // Pills short of this session's whole list are no pick of anyone's, so
        // none is named then and the daemon plans with what is enabled.
        const chosen = this.agents.showsRunnersOf(sessionId) ? runners ?? this.snapshot.state.enabledRunnerIds : [];
        // Picked before the first message: the session starts with it, and no other session's choice moves (ADR-0085).
        const heldPlanner = this.heldPlanner;
        const planner = heldPlanner.current;
        // So is its runner list: toggled before this message, it is this session's alone (ADR-0086).
        const heldRunners = this.heldRunners;
        const enabledRunners = heldRunners.switched ? await this.heldRunnerList(sessionId, heldRunners) : null;
        if (sessionId !== this.sessionId) return;
        heldRunners.send();
        this.sentPlanners.set(sessionId, heldPlanner);
        this.sentRunners.set(sessionId, heldRunners);
        this.firstMessage = text;
        this.unstarted.delete(sessionId);
        try {
          response = await this.call('plans.converseStart', { sessionId, workspace: this.workspace }, {
            goal: text, surface: this.env.surface, ...(chosen.length ? { runners: [...chosen] } : {}), ...(planner ? { planner } : {}),
            ...(enabledRunners ? { enabledRunners: [...enabledRunners] } : {}), ...attachments,
          });
        } catch (error) {
          let unknown: LostCall | undefined;
          if (this.options.startOnce && mayHaveStarted(error)) {
            if (await this.startStands(sessionId, planner)) return;
            heldRunners.unsend();
            unknown = new LostCall(messageOf(error), 'unanswered');
          } else if (this.options.lostWaitMs !== undefined && isUnanswered(error)) {
            const how = await this.startArrived(sessionId, planner);
            if (how === 'there') return;
            heldRunners.unsend();
            // The next send asks for the session first, so it can never plan anew over one that is there after all.
            if (sessionId === this.sessionId) this.unconfirmed = sessionId;
            unknown = this.lostMessage(how, error);
          } else if (sessionId === this.sessionId) refused = await this.firstTurnFailed(sessionId, text, error, heldPlanner, planner, heldRunners);
          // Left meanwhile, a session the daemon may not hold cannot be written to.
          else heldRunners.drop();
          this.unsent(sessionId, heldPlanner, heldRunners);
          throw unknown ?? error;
        } finally {
          if (sessionId === this.sessionId) this.firstMessage = null;
        }
        // The session is the daemon's now, whether or not this window is still on it.
        this.releaseHeldRunners(sessionId, heldRunners);
        this.releaseHeldPlanner(sessionId, heldPlanner, planner);
        if (sessionId !== this.sessionId) return;
        this.fresh = false;
        this.update({ goal: text });
      } else {
        const message = { message: text, surface: this.env.surface, client: this.clientId, ...attachments };
        try {
          response = now
            ? await this.call('plans.converseMessageNow', { sessionId }, { ...message, ...(queued ? { queued } : {}) })
            : await this.call('plans.converseMessage', { sessionId }, message);
        } catch (error) {
          // A turn lasts longer than a phone's connection: one that goes on is followed again, not failed.
          const said = isUnanswered(error) ? this.view.conversation.lastSaid() : undefined;
          if (!isUnanswered(error) || said === undefined || !said.endsWith(text)) throw error;
          const how = await this.arrived(said, true);
          if (how !== 'there') throw this.lostMessage(how, error);
          this.sayUnanswered(sessionId);
          return;
        }
        if (sessionId !== this.sessionId) return;
      }
      this.showPlan(response.plan);
    }, (error) => {
      // A Send now's message the chat gives back to the composer instead. The
      // socket can say a queued turn opened before this answer arrives.
      if (this.queuedTurns === queuedBefore) this.showError(error, now || refused ? undefined : text);
      outcome = { ok: false, ...(error instanceof DaemonRefusal ? { code: error.code } : {}), ...(error instanceof LostCall || refused ? { unsent: true } : {}) };
    });
    return outcome;
  }

  /**
   * A fresh session's first turn failed. Refused before any turn started (the
   * planner not ready), nothing was sent and no session came of it: the chat
   * gives the message back. Otherwise the daemon saved the session as it
   * admitted the goal and keeps it, goal and failure, so it is this window's
   * session from now on; a refusal that came before admission (no runner
   * enabled, say) left the daemon none, which only it can say. A daemon that
   * cannot be asked (it died in the turn) is asked again before the next send.
   * True when the daemon says it holds no such session: nothing came of it.
   */
  private async firstTurnFailed(sessionId: string, goal: string, error: unknown, heldPlanner: HeldPlannerChoice, planner: SessionPlannerChoice | null, heldRunners: HeldRunnerList): Promise<boolean> {
    // Until a session is known to have come of it, the runner list stays held: the next send carries it all.
    const stayHeld = (none = false): boolean => {
      heldRunners.unsend();
      return none;
    };
    if (error instanceof DaemonRefusal && error.code === 'planner_not_ready') return stayHeld();
    // A saved session under this id that the daemon does not hold: it is continued, not planned anew.
    if (error instanceof DaemonRefusal && error.code === 'session_exists') {
      this.unconfirmed = sessionId;
      return stayHeld();
    }
    // No answer at all: the daemon died in the turn. The one started in its place could say the session is
    // saved, but does not hold it: the next send loads it first.
    if (error instanceof DaemonRefusal && error.status === undefined) {
      if (sessionId === this.sessionId) this.unconfirmed = sessionId;
      return stayHeld();
    }
    try {
      await this.call('sessions.get', { id: sessionId, workspace: this.workspace });
    } catch (lookup) {
      if (sessionId === this.sessionId && !isNotFound(lookup)) this.unconfirmed = sessionId;
      return stayHeld(isNotFound(lookup));
    }
    // Started with the list and planner it was sent with: what was switched or
    // picked since is owed to it, the window still on it or not.
    this.releaseHeldRunners(sessionId, heldRunners);
    this.releaseHeldPlanner(sessionId, heldPlanner, planner);
    if (sessionId !== this.sessionId) return false;
    this.fresh = false;
    this.update({ goal });
    return false;
  }

  /**
   * Whether the session of a first message that may have arrived is there:
   * followed from now on if so. One the computer is only just opening is not
   * saved yet, so it is asked for more than once.
   */
  protected async startStands(sessionId: string, sent: SessionPlannerChoice | null = null): Promise<boolean> {
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
    for (let looked = 0; looked < START_LOOKS;) {
      if (!await this.reachable()) return true;
      try {
        await this.continueKept(sessionId, sent);
        if (sessionId !== this.sessionId) return true;
        if (!this.fresh) {
          // Drawn first: only then is it known whether its turn still runs, which what is typed next waits for.
          await new Promise<Redrawn>((resolve) => { this.redraws.push(resolve); });
          return true;
        }
        looked += 1;
        if (looked < START_LOOKS) await sleep(START_LOOK_MS);
      } catch (error) {
        // The connection went again: that look said nothing.
        if (!(error instanceof LostCall)) throw error;
        await sleep(START_LOOK_MS);
      }
    }
    return false;
  }

  /**
   * {@link startStands} for a daemon on this computer, which comes back soon
   * or not at all: once it answers, a session it does not hold never started.
   * One it is yet to open is waited for as long as it says so.
   */
  private async startArrived(sessionId: string, sent: SessionPlannerChoice | null): Promise<Arrival> {
    let until = Date.now() + (this.options.lostWaitMs ?? 0);
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
    for (;;) {
      if (!await this.within(until, this.reachable(), false)) return this.gone(sessionId) ? 'there' : 'unknown';
      try {
        const opening = await this.continueKept(sessionId, sent);
        if (this.gone(sessionId)) return 'there';
        if (opening) {
          await sleep(START_LOOK_MS);
          until = Date.now() + (this.options.lostWaitMs ?? 0);
          continue;
        }
        if (this.fresh) return 'not-there';
        await this.within(until, new Promise<Redrawn>((resolve) => { this.redraws.push(resolve); }), 'unread');
        this.sayUnanswered(sessionId);
        return 'there';
      } catch (error) {
        // An answer, whatever it says, is about the session; no answer says nothing of it.
        if (error instanceof DaemonRefusal && error.status !== undefined) return 'unknown';
        if (Date.now() >= until) return 'unknown';
        await sleep(START_LOOK_MS);
      }
    }
  }

  /** The window left the session meanwhile: another one's composer is no place for its words. */
  private gone(sessionId: string): boolean {
    return sessionId !== this.sessionId;
  }

  /** `settled`, or `late` once the clock reaches `until`. */
  private within<T>(until: number, settled: Promise<T>, late: T): Promise<T> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(late), Math.max(0, until - Date.now()));
      void settled.then((value) => { clearTimeout(timer); resolve(value); });
    });
  }

  /** The lost message as it is said now that the session was asked. The phone's own screens word it for themselves. */
  private lostMessage(how: Arrival, error: LostCall): LostCall {
    return how === 'not-there' && this.options.lostWaitMs !== undefined ? new LostCall(NOT_ARRIVED, 'not-made') : error;
  }

  /**
   * A message that arrived, but whose turn went with a daemon that stopped:
   * the session waits for a word, and nothing else on screen would say so.
   */
  private sayUnanswered(sessionId: string): void {
    if (this.options.lostWaitMs === undefined || this.gone(sessionId)) return;
    if (this.snapshot.state.isResearchActive || !this.view.conversation.waitsForReply()) return;
    this.showError(new LostCall(NOT_ANSWERED, 'not-made'));
  }

  /** Settles once the daemon is there: false when the host was let go first. */
  private reachable(): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (there: boolean): void => { off(); this.letGo.delete(done); resolve(there); };
      const off = this.transport.onStatus(({ state }) => { if (state === 'connected') done(true); });
      this.letGo.add(done);
      void this.transport.status().then(({ state }) => { if (state === 'connected') done(true); }, () => undefined);
    });
  }

  /**
   * Before the next send after a first turn the daemon could not be asked
   * about: a session it kept is loaded and continued, its goal still waiting
   * in it for the planner, so a start can never plan anew over it. None kept
   * leaves the session fresh, for the send to start; a daemon still away
   * fails the send, and the one after asks again. Answers whether the daemon
   * has the first message and is yet to open its session.
   */
  private async continueKept(sessionId: string, sent: SessionPlannerChoice | null = null): Promise<boolean> {
    let adopted: AdoptSessionResponse;
    try {
      adopted = await this.call('sessions.load', { id: sessionId, workspace: this.workspace });
    } catch (error) {
      if (!isNotFound(error)) throw error;
      if (sessionId === this.sessionId) this.unconfirmed = null;
      return error instanceof DaemonRefusal && error.opening;
    }
    if (sessionId !== this.sessionId) return false;
    this.unconfirmed = null;
    this.fresh = false;
    this.releaseHeldPlanner(sessionId, this.heldPlanner, sent);
    this.releaseHeldRunners(sessionId, this.heldRunners);
    this.update({ goal: adopted.goal, conversation: 'loading' });
    this.showLoaded(adopted);
    // Left in the hold until then: more may be typed, and a refused send gives back what is held behind it.
    this.holdsForRedraw = true;
    // The stream read nothing while the session was fresh: joined again, it reads the transcript the session kept.
    this.dispose();
    this.follow(sessionId);
    return false;
  }

  /** What is held as a kept session is drawn goes back to the composer, since the redraw drops it. */
  private giveBackHeld(): void {
    if (!this.holdsForRedraw) return;
    this.holdsForRedraw = false;
    const held = this.view.conversation.takeHeld();
    this.view.conversation.giveBack(glued(held.map((p) => p.text)), held.flatMap((p) => p.attachments ?? []));
  }

  /**
   * A call that is a planner turn, counted while it runs so what is typed
   * meanwhile is held. Its caller releases the hold once it returns: the chat's
   * own turns through `chat`, after a Send now's give-back.
   */
  private async plannerTurn(run: (sessionId: string) => Promise<void>, failed: (error: unknown) => void): Promise<void> {
    const sessionId = this.sessionId;
    this.turns.set(sessionId, this.turnsIn(sessionId) + 1);
    try {
      await run(sessionId);
    } catch (error) {
      if (sessionId === this.sessionId) failed(error);
    } finally {
      const left = this.turnsIn(sessionId) - 1;
      if (left > 0) this.turns.set(sessionId, left);
      else this.turns.delete(sessionId);
    }
  }

  /**
   * A built-in the composer offers, as the extension's SlashParser and the
   * TUI answer it. The extension's quick picks are the Settings tab's rows here.
   */
  private async slashCommand(command: string, args: readonly string[]): Promise<void> {
    switch (command) {
      case '/key-set': {
        // `/key` arrives here as its alias, and its old `/key set <provider>`
        // with a leading `set`. A key typed after the provider is never read:
        // the dialog is the desktop's way in, so no secret sits in a message.
        // Either word in any case, as the terminal UI and the extension read them.
        const [first, second] = args;
        const named = (first?.toLowerCase() === 'set' ? second : first)?.toLowerCase();
        if (named !== undefined && !Object.hasOwn(VENDORS, named)) {
          this.showError(new Error(`Unknown provider: ${named}. Run /key-set with no provider to see the list.`));
          return;
        }
        await this.enterApiKey(named as AiProvider | undefined);
        return;
      }
      case '/login': {
        const named = args.join(' ').trim();
        if (!named) { await this.loginPlanner(); return; }
        // Asked before the planner list: a provider runner is listed with its
        // key, while the vendor planner of its name waits on the catalog.
        const provider = providerRunnerNamed(named);
        if (provider) { this.noProviderLogin(provider, provider); return; }
        const backend = this.snapshot.state.planner.backends.find((b) => (
          (b.runner ?? b.id) === named || b.label.toLowerCase() === named.toLowerCase()
        ));
        if (!backend) {
          this.showError(new Error(`Unknown coding agent: ${named}.`));
          return;
        }
        await this.loginPlanner(backend.runner ?? backend.id);
        return;
      }
      case '/refresh':
        await this.agents.detect({ refresh: true });
        return;
      case '/sessions':
        if (this.navigator?.showSessions) this.navigator.showSessions();
        else this.view.conversation.note('system', 'Open a session from the Sessions list in the sidebar.');
        return;
      case '/settings':
        this.emit({ type: 'openSettings' });
        return;
      case '/planner':
        if (args[0] !== undefined) { await this.pickPlanner(args[0]); return; }
        this.showSettings('Pick the planner, its model and its effort in Settings.');
        return;
      case '/allowlist':
        this.showSettings('Pick the models the planner may assign to each coding agent in Settings, under its row.');
        return;
      case '/compact':
        await this.compact();
        return;
      case '/fork':
        await this.fork();
        return;
      case '/rewind':
        await this.rewind(args[0]);
        return;
      case '/help':
        this.view.conversation.note('system', slashHelp());
        return;
      // The chat answers /new and /inbox itself; nothing else is a built-in.
      default:
        this.view.conversation.note('system', `${command} is not available in ${this.env.appName} yet.`);
    }
  }

  private showSettings(fallback: string): void {
    if (this.navigator?.showSettings) this.navigator.showSettings();
    else this.view.conversation.note('system', fallback);
  }

  /** `/planner <id>`: straight to that planner, refused with why when it cannot plan, as SlashParser does. */
  private async pickPlanner(arg: string): Promise<void> {
    const chosen = this.snapshot.state.planner.backends.find((b) => b.id === arg.toLowerCase());
    if (!chosen) {
      this.view.conversation.note('system', `Unknown planner: ${arg}. Run /planner with no argument to see the list.`);
      return;
    }
    if (!chosen.usable) {
      this.view.conversation.note('system', chosen.reason ?? `${chosen.label} is not available.`);
      return;
    }
    await this.setPlanner(chosen.id);
  }

  /**
   * These edit the transcript a planner turn is writing to, so they wait it
   * out. A note rather than an error: the chat takes an error as the end of
   * the turn, which would unlock the input under a live one.
   */
  private plannerIsAnswering(): boolean {
    if (!this.generating) return false;
    this.view.conversation.note('system', 'The planner is still answering: wait for its reply, or stop it first.');
    return true;
  }

  /** The session's own events draw the compaction where it happens (ADR-0017); the answer only carries the plan. */
  private async compact(): Promise<void> {
    if (this.plannerIsAnswering()) return;
    const condensed = this.sessionId;
    await this.plannerTurn(async (sessionId) => {
      const response = await this.call('plans.compact', { sessionId });
      if (sessionId === this.sessionId) this.showPlan(response.plan);
    }, (error) => this.showError(error instanceof LostCall ? error : new Error(`Could not condense the conversation: ${messageOf(error)}: nothing was changed.`)));
    // What was typed while it condensed waits for it like any turn's.
    if (condensed === this.sessionId) await this.chat.turnEnded();
  }

  /**
   * The daemon has already adopted the fork, so the window only follows it,
   * without the extension's run question: the original is not closed and may
   * go on running, as in the TUI.
   */
  private async fork(): Promise<void> {
    if (this.plannerIsAnswering()) return;
    const original = this.sessionId;
    let fork: ConversationForkResponse;
    try {
      fork = await this.call('plans.fork', { sessionId: original });
    } catch (error) {
      this.showError(error instanceof LostCall ? error : new Error(`Could not fork the conversation: ${messageOf(error)}`));
      return;
    }
    await this.open(fork.sessionId);
    if (this.sessionId !== fork.sessionId) return;
    this.view.conversation.note('system', `Forked ${original} into ${fork.sessionId}: you are in the fork now, and the original is kept. Use /sessions to go back.`);
  }

  /**
   * A rewind is a fork from just before the chosen message, followed as /fork
   * is; the message comes back into the composer to edit and send again. With
   * no message named, the chat lists the ones it can go back to.
   */
  private async rewind(arg: string | undefined): Promise<void> {
    if (this.plannerIsAnswering()) return;
    const original = this.sessionId;
    if (arg === undefined) {
      try {
        const { targets } = await this.call('plans.rewindTargets', { sessionId: original });
        this.view.conversation.note('system', targets.length === 0
          ? 'Nothing to rewind to yet: the only message so far is the goal.'
          : ['Send /rewind <message> to fork from just before one of these; the original is kept.', ...[...targets].reverse().map((t) => `/rewind ${t.index}  ${t.preview}`)].join('\n'));
      } catch (error) {
        this.showError(error instanceof LostCall ? error : new Error(`Could not rewind the conversation: ${messageOf(error)}`));
      }
      return;
    }
    if (!/^\d+$/.test(arg)) {
      this.view.conversation.note('system', 'Usage: /rewind [<message>]: or /rewind alone to list them.');
      return;
    }
    let fork: ConversationRewindResponse;
    try {
      fork = await this.call('plans.rewind', { sessionId: original }, { index: Number(arg) });
    } catch (error) {
      this.showError(error instanceof LostCall ? error : new Error(`Could not rewind the conversation: ${messageOf(error)}`));
      return;
    }
    await this.open(fork.sessionId);
    if (this.sessionId !== fork.sessionId) return;
    // Its files were copied into the fork, which keeps them for the message to go again.
    this.askPlanner(fork.rewoundMessage, fork.rewoundAttachments);
    this.view.conversation.note('system', `Rewound ${original} into a fork, ${fork.sessionId}: you are in the fork now, and the original is kept. Use /sessions to go back.`);
  }

  /** The planner backend a runner id names, if the daemon listed it. */
  private backendOf(runnerId: string | undefined): HostState['planner']['backends'][number] | undefined {
    const backends = this.snapshot.state.planner.backends;
    if (runnerId !== undefined) return backends.find((b) => (b.runner ?? b.id) === runnerId);
    const chosen = this.snapshot.state.planner.provider;
    return backends.find((b) => b.id === chosen);
  }

  /**
   * Sign one coding agent in from the chat (ADR-0052). No path switches the
   * planner: a runner names that agent, and absent names the planner it is on.
   * The agent's own status command is the verdict; a terminal that closes or
   * five minutes of polling ends the attempt as a failure the surface shows.
   */
  private async loginPlanner(runnerId?: string): Promise<void> {
    if (runnerId !== undefined && isProviderRunner(runnerId)) {
      this.noProviderLogin(runnerId, runnerId);
      return;
    }
    if (runnerId !== undefined && !this.backendOf(runnerId)) {
      // The daemon lists only agents it found: one it does not list has no
      // verdict to word, and a login for a missing binary would only fail.
      this.emit({
        type: 'plannerLoginEnded', runner: runnerId, ok: false,
        message: `Ordewell does not list the coding agent “${runnerId}”; refresh the runners and try again.`,
      });
      return;
    }
    const backend = this.backendOf(runnerId);
    // A vendor is listed only once it is configured, and its key is its one
    // way in, as it is for the provider runner under the same id (ADR-0070).
    if (backend?.kind === 'vendor' && Object.hasOwn(VENDORS, backend.id)) {
      this.noProviderLogin(backend.id as AiProvider, runnerId);
      return;
    }
    const runner = backend ? (backend.runner ?? backend.id) : undefined;
    if (!runner) {
      const message = 'The active planner is not a coding agent; there is no login to run.';
      this.emit({ type: 'plannerLoginEnded', ok: false, message });
      this.view.conversation.note('system', message);
      return;
    }
    const label = backend?.label ?? runnerName(runner);
    const signIn = signInOfVerdict(runner, label, backend?.auth);
    await this.runLogin(runner, label, signIn);
  }

  /** A provider's runner or planner has no login: its key, or Custom's endpoint, is its way in (ADR-0070). */
  private noProviderLogin(provider: AiProvider, runnerId: string | undefined): void {
    const message = providerRunnerLoginNote(provider);
    this.emit({ type: 'plannerLoginEnded', ...(runnerId !== undefined ? { runner: runnerId } : {}), ok: false, message });
    this.view.conversation.note('system', message);
  }

  private async runLogin(runner: string, label: string, signIn: ReturnType<typeof signInOfVerdict>): Promise<void> {
    // A key-based agent has no login Ordewell could run: the key entry is its way in.
    if (signInAction(signIn) === 'key' && signIn?.key) {
      const saved = await this.enterApiKey(signIn.key.provider, label);
      this.emit({
        type: 'plannerLoginEnded', runner, ok: saved,
        ...(saved ? {} : { message: 'The key was not saved.' }),
      });
      return;
    }
    if (!signIn?.login || signIn.login.length === 0) {
      const message = `Ordewell has no login for ${label}.`;
      this.emit({ type: 'plannerLoginEnded', runner, ok: false, message });
      this.view.conversation.note('system', message);
      return;
    }

    let terminal;
    try {
      terminal = await this.env.openLogin(runner, label);
    } catch (error) {
      const detail = messageOf(error);
      const message = detail ? `${LOGIN_NO_TERMINAL} ${detail}` : LOGIN_NO_TERMINAL;
      this.emit({ type: 'plannerLoginEnded', runner, ok: false, message });
      this.view.conversation.note('system', message);
      return;
    }

    let rechecked = false;
    const outcome = await waitForSignIn({
      ended: terminal.ended.then((code) => loginEndOf(code)),
      signedIn: () => this.runnerSignedIn(runner),
      recheck: () => { rechecked = true; return this.recheckRunner(runner); },
      ...(this.options.pollMs !== undefined ? { pollMs: this.options.pollMs } : {}),
      ...(this.options.loginTimeoutMs !== undefined ? { timeoutMs: this.options.loginTimeoutMs } : {}),
      ...(this.options.sleep !== undefined ? { sleep: this.options.sleep } : {}),
      ...(this.options.now !== undefined ? { now: this.options.now } : {}),
    });
    if (outcome.kind === 'signed-in') {
      // The probe that the login changed is what redraws every pill and row.
      await this.refreshCatalog();
      this.emit({ type: 'plannerLoginEnded', runner, ok: true });
      return;
    }
    // A recheck changed what the daemon records, so both roles are redrawn from it.
    if (rechecked) await this.refreshCatalog();
    const message = describeSignInOutcome(outcome, { runner, label });
    this.emit({ type: 'plannerLoginEnded', runner, ok: false, message });
    if (outcome.kind === 'timed-out') this.view.conversation.note('system', message);
  }

  /** The daemon's recheck of one runner's sign-in, the user's recovery after a login that exited cleanly (ADR-0052). */
  private async recheckRunner(runner: string): Promise<{ state: 'signed-in' | 'signed-out' | 'unknown'; signIn?: RunnerSignIn } | undefined> {
    const list = await this.call('runners.list', { workspace: this.workspace, recheck: runner });
    const entry = list.runners.find((row) => row.id === runner);
    if (!entry?.auth) return undefined;
    // The readiness carries the ways in marked as a missing key, which the verdict alone may not.
    const readiness = runnerEntryReadiness(entry);
    const signIn = readiness.kind === 'blocked' ? readiness.signIn : entry.auth.signIn;
    return { state: entry.auth.state, ...(signIn ? { signIn } : {}) };
  }

  /**
   * Whether the runner's own status command now says signed in. A read that
   * fails is no answer, so it stays `false` and the next poll asks again.
   */
  private async runnerSignedIn(runner: string): Promise<boolean> {
    try {
      const list = await this.call('runners.list', { workspace: this.workspace });
      return list.runners.find((entry) => entry.id === runner)?.auth?.state === 'signed-in';
    } catch {
      return false;
    }
  }

  /**
   * Who plans (ADR-0009): the daemon judges the pick and the next detection
   * redraws every pill. Picks are saved in order, and one a later pick overtook
   * is left to that pick, so writes the daemon finishes out of order cannot
   * leave an earlier pick saved. The answer goes out whatever happened, once
   * the planner and catalog the daemon holds have been sent, since the chat
   * keeps the picker closed until then.
   */
  private async setPlanner(provider: string): Promise<void> {
    const pick = Symbol(provider);
    // The session the pick was made in, which a write still queued behind another goes to (ADR-0085).
    const sessionId = this.sessionId;
    const wasFresh = this.fresh;
    const held = this.heldFor(wasFresh);
    this.latestPlannerPick.set(sessionId, pick);
    const latest = () => this.latestPlannerPick.get(sessionId) === pick;
    const saved = this.plannerPicks.then(async () => {
      if (!latest()) return;
      try {
        await this.savePlannerPick(sessionId, held, { provider });
      } catch (error) {
        // Refused or failed: the detection below still sends the planner the
        // daemon holds, which an earlier, overtaken pick may have changed.
        this.showError(error);
      }
    });
    // Queued behind earlier picks, it is not held yet: the first message waits for it there too.
    if (wasFresh) this.waitBeforeFirstMessage(saved);
    const turn = saved.then(async () => {
      if (latest()) await this.rereadCatalog({ planner: true });
    });
    this.plannerPicks = turn.catch(() => undefined);
    await turn;
  }

  /** The planner's own model and effort, a pair so neither outlives the other, saved with the planner it was listed for (ADR-0009). */
  private async setPlannerModel(change: PlannerChange): Promise<void> {
    await this.savePlannerPick(this.sessionId, this.heldFor(this.fresh), change);
    await this.rereadCatalog({ planner: true });
  }

  /** The held choice of the new session a pick is made in, which the pick goes to wherever the window is by the time it is saved; null in a session the daemon holds. */
  private heldFor(fresh: boolean): HeldPlannerChoice | null {
    return fresh ? this.heldPlanner : null;
  }

  /**
   * A planner pick goes to the session it was made in (ADR-0085). A session
   * the daemon does not hold yet keeps it here until its first message; one
   * the window has left since, unsent, is gone and its pick with it, and one
   * left with its first message out is owed it once that turn has started
   * the session. Any other is the daemon's to save, for that session alone.
   * `held` is the new session's held choice the pick was made in, if any.
   */
  private savePlannerPick(sessionId: string, held: HeldPlannerChoice | null, change: PlannerChange): Promise<void> {
    if (sessionId !== this.sessionId || !this.fresh) return this.writePlannerPick(sessionId, held, change);
    // A new session's pick is built on what the pickers show, which is the
    // session left's until this one's planner is read.
    return this.waitBeforeFirstMessage(this.agents.plannerSettled().then(() => this.writePlannerPick(sessionId, held, change)));
  }

  /** A pick the new session's first message must carry, though it is not held yet. */
  private waitBeforeFirstMessage<T>(pick: Promise<T>): Promise<T> {
    this.heldPicks = Promise.all([this.heldPicks, pick.catch(() => undefined)]);
    return pick;
  }

  private async writePlannerPick(sessionId: string, held: HeldPlannerChoice | null, change: PlannerChange): Promise<void> {
    if (sessionId === this.sessionId && this.fresh) {
      const { state } = this.snapshot;
      this.heldPlanner.pick({
        aiProvider: state.planner.provider,
        orchestratorModel: state.modelConfig?.orchestrator ?? '',
        plannerThinkingEffort: state.planner.effort ?? '',
      }, change);
      return;
    }
    if (held && sessionId !== this.sessionId) {
      // Made in a new session the window has left since: its first turn, still
      // out, saves the pick to it once the session exists.
      if (this.sentPlanners.get(sessionId) === held) return held.owe(change);
      // Never sent, the session is gone and its pick with it; started, it is the daemon's (below).
      if (!held.released) return;
    }
    await this.supersedeHeldPlanner(sessionId);
    this.noteUnsavedChoices(await this.call('settings.update', undefined, { ...plannerBody(change), workspace: this.workspace, sessionId }));
  }

  /**
   * The session now exists on the daemon, started with `sent`: a pick made
   * while it was being created is saved to it, as a pick in it would be,
   * whether or not the window is still on it.
   */
  private releaseHeldPlanner(sessionId: string, held: HeldPlannerChoice, sent: SessionPlannerChoice | null): void {
    const { choice: later, owed } = held.release();
    if (this.sentPlanners.get(sessionId) === held) this.sentPlanners.delete(sessionId);
    // A planner alone still lets the daemon recall its model, as the held pick showed.
    const changes = [
      ...(later && later !== sent ? [{ provider: later.provider, ...(later.model !== undefined ? { model: later.model, effort: later.effort ?? '' } : {}) }] : []),
      // Picked after the window left, in order: the daemon takes each on the session's planner.
      ...owed,
    ];
    if (changes.length === 0) return;
    const write = (async () => {
      // Each pick is the daemon's to take or refuse on its own, as in a session
      // it holds: a refused one never keeps a later one from being saved.
      let refused: { error: unknown } | null = null;
      for (const change of changes) {
        try {
          await this.call('settings.update', undefined, { ...plannerBody(change), workspace: this.workspace, sessionId });
        } catch (error) {
          refused ??= { error };
        }
      }
      if (refused) throw refused.error;
    })();
    this.releasingPlanner.set(sessionId, write);
    void write.then(
      () => (sessionId === this.sessionId ? this.rereadCatalog() : undefined),
      (error: unknown) => { if (sessionId === this.sessionId) this.showError(error); },
    ).finally(() => {
      if (this.releasingPlanner.get(sessionId) === write) this.releasingPlanner.delete(sessionId);
    });
  }

  /**
   * A pick written to `sessionId` directly is newer than one its first turn
   * still owes it: that one is not saved, and one being saved lands first.
   */
  private async supersedeHeldPlanner(sessionId: string): Promise<void> {
    this.sentPlanners.get(sessionId)?.clear();
    await this.releasingPlanner.get(sessionId)?.catch(() => undefined);
  }

  /** The window leaves a new session: a pick its sent first message owes goes on with that turn, one never sent goes with the window. */
  private leaveHeldPlanner(): void {
    this.heldPlanner = new HeldPlannerChoice();
  }

  /** A first message that started no session this window can write to: nothing is owed to it from its turn. */
  private unsent(sessionId: string, heldPlanner: HeldPlannerChoice, heldRunners: HeldRunnerList): void {
    if (this.sentPlanners.get(sessionId) === heldPlanner) this.sentPlanners.delete(sessionId);
    if (!heldRunners.released && this.sentRunners.get(sessionId) === heldRunners) this.sentRunners.delete(sessionId);
  }

  /** The line on the commit trailer, for the merge confirmation about to be shown (ADR-0030); none from a daemon that does not know it. */
  async trailerDisclosure(): Promise<string | undefined> {
    return this.call('settings.trailerNote').then(({ line }) => line, () => undefined);
  }

  /** Whether to show the note on subplanners for `runners` now (ADR-0055 D22); a daemon older than it never says so. */
  async claimSubplannerNote(runners: string[]): Promise<boolean> {
    return this.call('settings.subplannerNote', undefined, { runners }).then(({ show }) => show, () => false);
  }

  /** A Runners pill: the open session's own list (ADR-0086), answered with what the daemon holds of it now. */
  private async setRunnerEnabled(runnerId: string, enabled: boolean): Promise<boolean> {
    const sessionId = this.sessionId;
    const held = this.fresh;
    const on = await this.chooseRunner(sessionId, runnerId, enabled);
    if (held || sessionId !== this.sessionId) return on;
    try {
      const { runners } = await this.call('runners.list', { workspace: this.workspace, sessionId });
      const row = runners.find((entry) => entry.id === runnerId);
      return row ? row.enabled !== false : on;
    } catch {
      // The write landed: a list that cannot be read does not undo it, and the detection that follows reads it again.
      return on;
    }
  }

  /**
   * Add a runner account (ADR-0082), switched on in `sessionId`'s list and the
   * default (ADR-0086). The account is the machine's, so the app's own daemon
   * adds it; a session another process holds is not that daemon's to switch,
   * so its holder switches the new runner on there.
   */
  async addAccount(sessionId: string, request: Omit<AddAccountRequest, 'sessionId'>): Promise<AccountChangeResponse> {
    const added = await this.call('accounts.add', { workspace: this.workspace }, { ...request, ...(sessionId ? { sessionId } : {}) });
    if (sessionId === this.sessionId && this.joined) {
      await this.call('runners.setEnabled', { id: added.account.runnerId, workspace: this.workspace }, { enabled: true, sessionId });
    }
    return added;
  }

  /**
   * Switch one runner in `sessionId`'s list (ADR-0086), from the chat's pills
   * or the Settings tab, and answer whether that session now has it on. A
   * session the daemon does not hold yet keeps the change here until its
   * first message; one the window has left since, unsent, is gone and its
   * list with it. Any other is the daemon's to save, for that session alone,
   * at its holder when another process holds it. A refusal throws.
   */
  async chooseRunner(sessionId: string, runnerId: string, enabled: boolean): Promise<boolean> {
    this.refuseReadOnly(sessionId);
    if (sessionId === this.sessionId && this.fresh) {
      const held = this.heldRunners;
      // In the order clicked: a switch-on waits for its sign-in to be asked
      // again, which a switch-off clicked after it must not overtake. It is
      // built on the runners and settings read for this session, never on the
      // model catalog a detection under way may still be reading.
      const switching = this.heldSwitches.catch(() => undefined)
        .then(() => this.agents.plannerSettled())
        .then(async () => {
          if (enabled) await this.refuseBlockedRunner(runnerId);
          return this.holdRunner(held, sessionId, runnerId, enabled);
        });
      this.heldSwitches = switching;
      return this.waitBeforeFirstMessage(switching);
    }
    await this.supersedeHeldRunner(sessionId, runnerId);
    // This window's workspace: switching on is a new pick the daemon judges
    // by that workspace's sign-in and catalog (ADR-0052).
    await this.call('runners.setEnabled', { id: runnerId, workspace: this.workspace }, { enabled, sessionId });
    return enabled;
  }

  /**
   * A planner or runner change for the open session while its view is
   * read-only is refused, as the chat's pickers are: no daemon this window can
   * write to holds the session, and the write would move the default alone.
   */
  private refuseReadOnly(sessionId: string | undefined): void {
    if (this.snapshot.readOnly && (sessionId === undefined || sessionId === this.sessionId)) throw new Error(READ_ONLY_REFUSAL);
  }

  /**
   * A switch written to `sessionId` directly is newer than one its first
   * turn still owes it for the same runner: that one is not saved, and the
   * owed writes being saved land first.
   */
  private async supersedeHeldRunner(sessionId: string, runnerId: string): Promise<void> {
    const sent = this.sentRunners.get(sessionId);
    if (!sent) return;
    sent.forget(runnerId);
    await this.releasing.get(sent)?.catch(() => undefined);
  }

  /**
   * Switching on is a new pick, which the daemon refuses for a runner blocked
   * in this workspace (ADR-0052). A held toggle has no write to be refused
   * at, so the daemon judges it on its own (`runners.judgePick`), as its write
   * would: that runner alone is asked, so no other agent's probe holds the
   * switch up, and a recorded sign-out is asked again first, so a sign-in
   * done since lets it through. A refusal throws as the write's would.
   */
  private async refuseBlockedRunner(runnerId: string): Promise<void> {
    await this.call('runners.judgePick', { id: runnerId, workspace: this.workspace });
  }

  /**
   * A switch in a new session: held while the daemon does not hold the
   * session; written to it once it does, a first turn having ended while the
   * switch waited; and dropped with a session the window left unsent.
   */
  private async holdRunner(held: HeldRunnerList, sessionId: string, runnerId: string, enabled: boolean): Promise<boolean> {
    if (held.dropped) return enabled;
    if (held.released) {
      await this.releasing.get(held)?.catch(() => undefined);
      await this.call('runners.setEnabled', { id: runnerId, workspace: this.workspace }, { enabled, sessionId });
      return enabled;
    }
    held.toggle(runnerId, enabled);
    if (held !== this.heldRunners || !this.fresh) return enabled;
    // The pills and the Settings tab show the held list; no daemon frame will say it changed.
    this.agents.showRunners();
    for (const listener of [...this.catalogListeners]) listener('settings');
    return enabled;
  }

  /**
   * The list a new session's first message starts it with: the default with
   * the held switches applied. The default is read whole, so a runner whose
   * probe had not answered when the pills were drawn keeps its state in it; a
   * read that fails or runs out of time leaves the list the pills show.
   */
  private async heldRunnerList(sessionId: string, held: HeldRunnerList): Promise<string[]> {
    return held.listOver(await this.agents.enabledRunners(sessionId) ?? this.snapshot.state.enabledRunnerIds);
  }

  /** The window leaves a new session: a list it sent goes on to that session with its turn, one never sent goes with the window. */
  private leaveHeldRunners(): void {
    if (!this.heldRunners.sent) this.heldRunners.drop();
    this.heldRunners = new HeldRunnerList();
  }

  /** The runner rows for `sessionId` as the pills show them: a new session's held list over the daemon's default (ADR-0086). */
  runnersShown<T extends { id: string; enabled: boolean }>(rows: readonly T[], sessionId: string): T[] {
    return sessionId === this.sessionId && this.fresh ? this.heldRunners.shownOn(rows) : [...rows];
  }

  /**
   * The session now exists on the daemon, started with `sent`: a toggle made
   * while it was being created is saved to it, as a toggle in it would be.
   */
  private releaseHeldRunners(sessionId: string, held: HeldRunnerList): void {
    const changes = held.release();
    const done = () => { if (this.sentRunners.get(sessionId) === held) this.sentRunners.delete(sessionId); };
    if (changes.length === 0) return done();
    const writes = (async () => {
      for (const { id, enabled } of changes) {
        await this.call('runners.setEnabled', { id, workspace: this.workspace }, { enabled, sessionId });
      }
    })();
    this.releasing.set(held, writes);
    void writes.then(
      () => (sessionId === this.sessionId ? this.rereadCatalog() : undefined),
      // A session the window has left meanwhile is not the one its error would be shown in.
      (error: unknown) => { if (sessionId === this.sessionId) this.showError(error); },
    ).finally(done);
  }

  /** The chat's Run block (ADR-0030): one write, answered with the values as the daemon holds them. */
  private async saveRunBlock({ autonomous, run, maxParallel }: SettingsChange, sessionId: string): Promise<RunBlock> {
    const saved = await this.call('settings.update', undefined, {
      workspace: this.workspace, sessionId,
      ...(autonomous !== undefined ? { autonomousMode: autonomous } : {}),
      ...(run ? { run } : {}),
      ...(maxParallel !== undefined ? { env: { ORDEWELL_MAX_PARALLEL: String(maxParallel) } } : {}),
    });
    this.noteUnsavedChoices(saved);
    return runBlockOf(saved);
  }

  /**
   * A write from the Settings tab: the Run block's risk questions first, so
   * the tab is no way round them, then the values as the daemon holds them to
   * every chat, whose Run block and approval note would otherwise show the old
   * ones until the next detection. Null when the user declined and nothing
   * was written.
   */
  async saveSettings(body: Record<string, unknown>): Promise<SettingsUpdateResponse | null> {
    // The planner is the session's: a read-only view's pick has no session
    // here to go to, and must never fall through to the default.
    if (splitPlannerChange(body).change) this.refuseReadOnly(typeof body.sessionId === 'string' ? body.sessionId : undefined);
    const run = body.run;
    if (typeof run === 'object' && run !== null) {
      // Delegation is left out: the Subplanners row asks its own question before it writes.
      for (const request of runSettingRiskConfirmations(run as Partial<GlobalRunSettings>, 0, false)) {
        if (await this.env.confirm(request) === null) return null;
      }
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
    const { change, rest } = splitPlannerChange(body);
    if (change && sessionId === this.sessionId && this.fresh) {
      // The Settings tab's pick in a new session is held as the chat's is, never the daemon's default.
      await this.savePlannerPick(sessionId, this.heldPlanner, change);
      const more = Object.keys(rest).some((key) => key !== 'workspace' && key !== 'sessionId');
      const next: SettingsUpdateResponse = more
        ? await this.call('settings.update', undefined, { ...rest, workspace: this.workspace })
        : await this.call('settings.get', { workspace: this.workspace, sessionId });
      if (more) this.emitRunSettings(next);
      this.noteUnsavedChoices(next);
      return this.plannerShown(next, sessionId);
    }
    if (change && sessionId) await this.supersedeHeldPlanner(sessionId);
    const next = await this.call('settings.update', undefined, { ...body, workspace: this.workspace });
    this.emitRunSettings(next);
    this.noteUnsavedChoices(next);
    return next;
  }

  private emitRunSettings(settings: SettingsResponse): void {
    this.emit({ type: 'setRunSettings', ...runBlockOf(settings) });
  }

  /** Approve and run the plan, or, with a run under way, approve what waits for approval (#95). */
  private async executePlan(requestId: number | undefined): Promise<void> {
    try {
      if (this.snapshot.state.isExecuting) {
        await this.execute({ command: 'run_plan' });
      } else {
        const { sessionId } = this;
        await this.startingRun(() => this.call('plans.execute', { sessionId }).catch((error: unknown) => this.startedAnyway(sessionId, error)));
        this.emit({ type: 'setState', state: 'approved' });
      }
    } finally {
      // The click showed "Starting…" before this answered: the activity settles it either way.
      const activity = this.view.run.current.activity;
      if (activity) this.emit({ type: 'runActivity', activity, ...(requestId !== undefined ? { requestId } : {}) });
    }
  }

  /** A start whose answer was lost: only the daemon knows whether the run goes, and it is never started a second time to find out. */
  private async startedAnyway(sessionId: string, error: unknown): Promise<void> {
    if (this.options.lostWaitMs === undefined || !isUnanswered(error)) throw error;
    const now = await this.askAfter(sessionId);
    if (!now) throw error;
    // The plan reads approved for as long as its run lasts, so the run says whether it goes; a daemon that restarted holds none.
    const activity = now.run?.activity;
    const goes = activity !== undefined && (activity.starting || activity.running || activity.scheduled || activity.resumable || activity.advancesOnItsOwn);
    if (!goes && planOfSaved(now.plan).status !== 'completed') throw new LostCall(NOT_STARTED, 'not-made');
  }

  /** The session as the daemon has it after a call to it was lost; undefined when it cannot say. */
  private async askAfter(sessionId: string): Promise<SessionResponse | undefined> {
    const until = Date.now() + (this.options.lostWaitMs ?? 0);
    if (!await this.within(until, this.reachable(), false)) return undefined;
    return this.call('sessions.get', { id: sessionId, workspace: this.workspace }).catch(() => undefined);
  }

  /**
   * The last run's handoff and merge cards go before the call, not after it:
   * the new run's first status reaches the socket before the call answers, and
   * clearing cards afterward would hide the new run's merge state. Per-task
   * isolation marks stay until core sends `run_closed`, since later updates
   * carry only the tasks that moved. A start the daemon refused takes the run
   * back from a fresh snapshot.
   */
  private async startingRun(call: () => Promise<unknown>): Promise<void> {
    // Starting is asking to be connected: without the socket the run would not be drawn.
    this.reconnectSession();
    // The run reads the checkout itself; the card is there again if it is refused or asks about uncommitted changes.
    this.checkoutChanged();
    this.view.run.clearIsolation();
    try {
      await call();
    } catch (err) {
      this.resync();
      throw err;
    }
  }

  /**
   * The plan's own tasks, as the chat's cards were drawn from them: the run
   * view's copy carries less. The plan is read when it changed, not on a
   * status tick, so each task's status is the run view's: what a person is
   * asked about, and what their yes is held to, is the status it has now.
   */
  private planTasks(): Task[] {
    // A surface plan's tasks are the plan's tasks as sent: the cast names them so (ui's App does the same).
    return withRunStatus((this.snapshot.state.plan?.tasks ?? []) as Task[], this.view.run.current.tasks);
  }

  /**
   * Merge all once the person has said yes elsewhere: the Changes view's
   * preflight asks its own question (ADR-0062 G8). False when it did not merge,
   * the refusal already shown.
   */
  async mergeConfirmed(): Promise<boolean> {
    try {
      return await this.chat.mergeConfirmed();
    } catch (error) {
      this.showError(error instanceof LostCall ? error : new Error(isolationFailed(error)));
      return false;
    } finally {
      this.refreshPlan();
    }
  }

  /**
   * The daemon's merge for the session on screen when Merge all began: a session
   * switched to while a question is open is not sent its yes. What it holds the
   * merge for is its refusal's code; any other refusal is thrown.
   */
  private mergeCall(sessionId: string): MergeCall {
    return async (yes) => {
      const waited = (this.view.run.current.handoff ?? this.view.run.current.runMerge) !== null;
      try {
        const merged = await this.call('plans.isolationMerge', { sessionId }, yes);
        // Nothing left to land (the run is merged and closed): the daemon's words, as the other surfaces say them.
        if ('outcome' in merged && merged.outcome === 'nothing') this.view.conversation.note('system', merged.message);
        return { kind: 'done' };
      } catch (error) {
        if (error instanceof DaemonRefusal && error.code === 'merge_past_check') return { kind: 'held', hold: 'pastChecks', message: error.message };
        if (error instanceof DaemonRefusal && error.code === 'merge_beside_ops') return { kind: 'held', hold: 'besideOps', message: error.message };
        // Its answer was lost: a run with nothing left to hand over is the merge done.
        if (this.options.lostWaitMs !== undefined && waited && isUnanswered(error)) {
          const run = (await this.askAfter(sessionId))?.run;
          if (run && !run.handoff && !run.runMerge) return { kind: 'done' };
        }
        throw error;
      }
    };
  }

  private async execute(command: ExecutionCommand): Promise<void> {
    await this.call('plans.executeCommand', { sessionId: this.sessionId }, command);
  }

  /** The plan as the daemon holds it now. A load is the read that returns the whole surface plan; this host holds the lease already. */
  private async readPlan(): Promise<void> {
    const sessionId = this.sessionId;
    if (this.parts && !this.joined && !this.fresh) return this.readPlanPart(sessionId);
    try {
      // A load at the holder would adopt the session again over its live turn.
      const plan = this.joined
        ? await this.readJoined(sessionId).then((saved) => saved && planOfSaved(saved.plan))
        : (await this.call('sessions.load', { id: sessionId, workspace: this.workspace })).plan;
      if (plan && sessionId === this.sessionId) this.showPlan(plan);
    } catch (error) {
      if (sessionId === this.sessionId) this.readFailed(error);
    }
  }

  private showLoaded(adopted: AdoptSessionResponse): void {
    this.showPlan(adopted.plan);
    if (adopted.plannerCompaction) this.view.receive(adopted.plannerCompaction);
  }

  private showPlan(plan: SurfacePlan): void {
    const status = this.dock && plan.status !== 'running' ? this.dock : plan.status;
    const waited = this.draftWaits();
    this.emit({ type: 'planUpdated', plan: { ...plan, status } });
    this.emit({ type: 'setState', state: plan.tasks.length === 0 ? 'empty' : plan.status === 'draft' || plan.status === 'rejected' ? 'planDraft' : 'approved' });
    // Planning took its time: the card that offers the run names the checkout of now.
    if (!waited && this.draftWaits()) this.checkoutChanged();
  }

  /** `resend` is the message a failed planner turn answered, which Try Again sends again. */
  private showError(error: unknown, resend?: string): void {
    // No planner ready is the one refusal whose Try Again means detecting again:
    // its message is back in the composer already.
    const noPlanner = error instanceof DaemonRefusal && error.code === 'planner_not_ready';
    // The agent the refusal names as signed out, whatever planner is picked since (ADR-0052).
    const signIn = error instanceof DaemonRefusal ? error.signIn : undefined;
    // The person is told to look before doing it again: what they look at is read anew.
    if (this.options.lostWaitMs !== undefined && isUnanswered(error)) this.refreshPlan();
    this.emit({
      type: 'showError', error: messageOf(error),
      ...(noPlanner ? { code: 'planner_not_ready' as const }
        // The words are back in the composer, or what was asked may be done: sending again is the person's to choose.
        : error instanceof LostCall ? { code: 'connection_lost' as const, ...(error.lost === 'unanswered' ? { mayBeDone: true as const } : {}) } : resend !== undefined ? { resend } : {}),
      ...(signIn ? { signIn } : {}),
    });
  }

  /** A read lost with the connection is made again with it, and the host says the connection is gone: it is no news of the session's. */
  private readFailed(error: unknown): void {
    if (!(error instanceof LostCall)) this.showError(error);
  }

  private cue(cue: SessionCue): void {
    switch (cue.type) {
      case 'reveal':
        return;
      case 'plan':
        this.dock = cue.dock === 'draft' ? 'draft' : null;
        // A status tick is in the run view already; the plan is read for what
        // only the plan holds, and the plan-level status the dock draws is the
        // one thing a tick can move (a run starting or going quiet).
        if (cue.dock !== 'run' || (!this.parts?.missing && this.planStatusMoved())) this.refreshPlan();
        return;
      case 'settled':
        this.dock = cue.dock === 'draft' ? 'draft' : null;
        this.refreshPlan();
        if (this.view.run.current.activity) this.emit({ type: 'runActivity', activity: this.view.run.current.activity });
        return;
      case 'confirm':
        void this.isolationBlocked(cue.request);
        return;
      case 'commands':
        void this.router.taskCommands(cue.taskId);
        return;
      case 'feedbackDue':
        this.feedbackDue();
        return;
      case 'merged':
        this.emit({ type: 'merged' });
        this.checkoutChanged();
        // The hint is asked for first: main hands out none while the notice is owed, so one merge never brings both.
        this.sayShareHint();
        if (cue.feedbackDue) this.feedbackDue();
        return;
    }
  }

  /**
   * The one-time hint to `ordewell report`, once per workspace. A line of the
   * conversation, so the command can be copied: the app has no shell to run it
   * in and gets no button for it. The host holds the claim; one that offers
   * none never shows it.
   */
  private sayShareHint(): void {
    void this.env.claimShareHint?.(this.workspace).then((shown) => {
      if (shown) this.view.conversation.note('system', SHARE_HINT);
    }, () => {});
  }

  /** Whether the run says the plan is running while the plan shown says it is not, or the reverse. An older daemon's run says nothing, so it is read. */
  private planStatusMoved(): boolean {
    const activity = this.view.run.current.activity;
    return !activity || activity.scheduled !== (this.snapshot.state.plan?.status === 'running');
  }

  private async isolationBlocked(request: Extract<SessionCue, { type: 'confirm' }>['request']): Promise<void> {
    // The blocked run waits for this answer and does not ask again: it gets it, on screen or not.
    const { sessionId, joined } = this;
    const choice = await this.env.confirm(request);
    if (choice === null) return;
    while (this.snapshot.opening === sessionId) await this.openRead.catch(() => undefined);
    if (!joined || sessionId === this.sessionId) { await this.answerBlocked(sessionId, choice); return; }
    const sent = this.answerHolder(sessionId, choice);
    this.answering.set(sessionId, sent);
    await sent;
    if (this.answering.get(sessionId) === sent) this.answering.delete(sessionId);
  }

  /**
   * The window left the holder with the session, and only the holder runs what
   * is blocked: it is joined again for this one call. A join refused leaves the
   * call to the app's own daemon, which holds the session by then or says who does.
   */
  private async answerHolder(sessionId: string, choice: string): Promise<void> {
    const rejoined = await this.transport.join(sessionId).then((result) => result.ok, () => false);
    await this.answerBlocked(sessionId, choice);
    if (rejoined) void this.transport.leave(sessionId);
  }

  private async answerBlocked(sessionId: string, choice: string): Promise<void> {
    try {
      if (choice === 'last_commit') await this.call('plans.isolationFromLastCommit', { sessionId });
      else if (choice === 'shared_root') await this.call('plans.isolationRunWithout', { sessionId });
    } catch (error) {
      const said = error instanceof LostCall ? error : new Error(`Could not continue the run: ${messageOf(error)}`);
      if (sessionId === this.sessionId) this.showError(said);
      else this.undelivered.set(sessionId, said);
    }
  }

  /** `start`: how a session read in parts begins, with its chat read already or as it was remembered. */
  private switchTo(sessionId: string, fresh: boolean, goal: string, link: Pick<SessionSnapshotView, 'held' | 'link'> = { held: null, link: null }, start: { socket?: EarlySocket; read?: PartAnswer; draw?: () => void } = {}): void {
    this.leaveFollowed(sessionId);
    this.leaveHolder(sessionId);
    this.cancelHolderWatch();
    this.dispose();
    this.settleRedraws('left');
    this.holdsForRedraw = false;
    for (const log of this.taskLogs.values()) log.setState(undefined);
    this.taskLogs.clear();
    this.fresh = fresh;
    if (!start.draw) this.parts?.forget();
    // A pick or a runner list held for an unsent session goes nowhere once the
    // window leaves it; one whose first message is out goes on with its turn.
    this.leaveHeldPlanner();
    this.leaveHeldRunners();
    this.dock = null;
    this.unreadCloses = 0;
    this.redrawn = false;
    const same = sessionId === this.sessionId;
    this.update({ sessionId, goal, opening: undefined, planRead: undefined, progress: undefined, earlier: undefined, conversation: fresh ? 'drawn' : 'loading', behind: start.draw && true, ...link, children: [], restored: false, readOnly: false, disconnected: null, state: reduceHost(this.snapshot.state, { type: 'restoreChat', now: Date.now() }) });
    this.emit({ type: 'restoreChat', ...(fresh ? {} : { loading: true }) });
    this.view.conversation.reset();
    this.view.run.reset();
    this.sticky.delete('planUpdated');
    this.sticky.delete('runView');
    this.sticky.delete('children');
    if (start.draw) {
      start.draw();
      this.update({ conversation: 'drawn', earlier: this.parts?.back, ...this.planState() });
    }
    this.firstRead = start.read ?? null;
    this.follow(sessionId, false, start.socket);
    void this.readRunSettings(sessionId);
    // The pickers show this session's own planner (ADR-0085); before the chat is up its first detection reads it.
    if (this.catalogRead) void this.agents.sessionChanged();
    // The same session taken over or continued here plans as it was saved, not
    // as its holder answered: the Settings tab, which reads again only for
    // another session, is told.
    if (same) for (const listener of [...this.catalogListeners]) listener('settings');
    const unsent = this.keptUnsent.get(sessionId);
    this.keptUnsent.delete(sessionId);
    if (unsent) this.askPlanner(glued(unsent.map((p) => p.text)), unsent.flatMap((p) => p.attachments ?? []));
    this.sayUndelivered(sessionId);
  }

  private sayUndelivered(sessionId: string): void {
    const error = this.undelivered.get(sessionId);
    this.undelivered.delete(sessionId);
    if (error) this.showError(error);
  }

  /**
   * The daemon answers a live session with its own run settings, so the Run
   * block and the approval note the catalog kept from the last session are
   * read again for this one, as the extension sends them on each load.
   */
  private async readRunSettings(sessionId: string): Promise<void> {
    try {
      const settings = await this.call('settings.get', { workspace: this.workspace, sessionId });
      if (sessionId === this.sessionId && typeof settings.run === 'object' && settings.run !== null) this.emitRunSettings(settings);
    } catch (error) {
      if (sessionId === this.sessionId && !(error instanceof LostCall)) this.emit({ type: 'showError', error: `Could not read this session's run settings: ${messageOf(error)}` });
    }
  }

  /** A window that moves off a session it joined lets the transport close the holder's connection once nothing else uses it. */
  private leaveHolder(next?: string): void {
    const joined = this.holderSession;
    if (joined === null || joined === next) return;
    this.holderSession = null;
    void this.transport.leave(joined);
  }

  private follow(sessionId: string, reread = false, socket?: EarlySocket): void {
    const stream = new SessionStream(this.view, (msg) => this.emit(msg), {
      load: () => this.load(sessionId),
      cue: (cue) => this.cue(cue),
      notice: (notice) => this.view.conversation.note('system', notice.message),
      failed: (error) => {
        // Another host took it since it was remembered, or while this window was away: it is opened as one that is held.
        if (this.parts && sessionId === this.sessionId && heldOf(error)) { void this.open(sessionId); return; }
        this.readFailed(error);
        if (sessionId !== this.sessionId) return;
        const lost = error instanceof LostCall;
        this.conversationRead(lost ? 'lost' : 'drawn');
        // Refused, not lost: no later read will draw what waits for this one.
        if (lost) return;
        this.giveBackHeld();
        this.settleRedraws('unread');
      },
    }, () => this.fresh, (queued) => {
      // A queued message going ends what a failed turn offered (ADR-0017 Q2):
      // the conversation has moved on, and Try Again would draw it twice.
      if (queued) {
        this.queuedTurns++;
        this.emit({ type: 'heldPromptsSent' });
      }
      // What was typed before the daemon's turn was seen joins its queue now.
      void this.chat.shareHeld().catch((error: unknown) => this.showError(error));
    }, () => {
      if (sessionId === this.sessionId) this.giveBackHeld();
    }, () => {
      if (sessionId !== this.sessionId) return;
      this.redrawn = true;
      this.catchUp();
      this.conversationRead('drawn');
      this.settleRedraws('drawn');
    }, (frame) => this.parts?.holds(frame) === true);
    this.stream = stream;
    if (this.snapshot.conversation === 'lost' && this.unreadCloses < MOST_UNREAD_CLOSES) this.update({ conversation: 'loading' });
    // Read beside the socket: it says where it begins, and what was told before that is in the read or asked for again.
    if (this.parts && !this.fresh) stream.reread();
    const listen = (event: StreamEvent): void => {
      if (this.stream !== stream) return;
      if (!event) return;
      if (event.kind === 'closed') {
        this.redrawn = false;
        if (!this.fresh) this.update({ behind: true });
        // Disconnected from the machine doing the work: joining again on its own would undo that.
        if (event.code === DISCONNECTED_CLOSE_CODE) {
          this.cancelRejoin();
          this.update({ disconnected: event.reason || 'Disconnected', presence: {} });
          this.conversationRead('lost');
          return;
        }
        this.closedUnread(stream);
        if (this.joined) void this.rejoinHolder(sessionId);
        else this.reconnect(sessionId);
        return;
      }
      if (!isFrame(event.frame)) return;
      // A socket that greets and then closes, each time, is no success: the pause goes on growing.
      if (event.frame.type !== 'connected') this.rejoinBackoff.reset();
      // Unstamped and about the machine, not this session: no transcript or run is drawn from it.
      if (isAccountsChanged(event.frame)) { this.accountsChanged(); return; }
      if (isSettingsChanged(event.frame)) { this.requestSettingsReread(event.frame); return; }
      // The workspace's list or pins, changed on some surface: the Sessions list reads them again.
      if (isSessionsChanged(event.frame)) { this.update({ sessionsRevision: this.snapshot.sessionsRevision + 1 }); return; }
      // What earlier runs left, swept or acted on from any surface: the lists read it again, and so does the empty screen, which names the last run and the branch.
      const workspaceFrame: { type: string } = event.frame;
      if (isLeftoversSwept(workspaceFrame)) {
        const { freed, deleted } = workspaceFrame;
        const { revision, freed: before, deleted: deletedBefore } = this.snapshot.leftovers;
        this.update({ leftovers: { revision: revision + 1, freed: freed?.runs > 0 || (freed?.worktrees ?? 0) > 0 ? freed : before, deleted: deleted ?? deletedBefore } });
        if (this.lastGoalRetry && this.fresh) { void this.readLastGoal(); void this.readIsolationPreview(); }
        return;
      }
      // Widened first: narrowing a session frame to one it never is leaves nothing to read.
      const shared: { type: string } = event.frame;
      if (isPlannerQueue(shared)) {
        // The files themselves stay on the host, for a Send now that takes the message and is refused to give back.
        this.view.conversation.showQueue(shared.queue.map(({ id, text, sender, attachments }) => ({
          id, text, own: sender?.client === this.clientId, ...(attachments?.length ? { attachments: attachedNames(attachments), files: attachments } : {}),
        })));
        return;
      }
      if (isPresence(shared)) {
        const machines = parseMachines(shared.machines);
        // An empty list stays: it outranks what the sessions list last read.
        this.update({ presence: { ...this.snapshot.presence, [shared.sessionId]: machines } });
        return;
      }
      // A joined socket hears the queue only if something waits, so it starts empty, and so does who is connected.
      if (event.frame.type === 'connected') {
        this.view.conversation.showQueue([]);
        this.update({ presence: {} });
      }
      const wasGenerating = this.generating;
      stream.receive(event.frame);
      this.settleParts();
      if (reread && !this.parts && event.frame.type === 'connected') {
        reread = false;
        stream.reread();
      }
      // The daemon saved the session as it admitted the first message, before the turn started: it is listed now.
      if (event.frame.type === 'planner_turn_started' && this.fresh && this.firstMessage !== null && this.snapshot.goal !== this.firstMessage) this.update({ goal: this.firstMessage });
      this.toTaskLogs(event.frame);
      // A turn's ended frame can trail the answer of the route that ran it, so
      // the frame releases what that answer could not (a Retry compaction's).
      if (wasGenerating && !this.generating) void this.chat.release();
    };
    this.unsubscribe = socket ? socket.hand(listen) : this.transport.subscribe(sessionId, listen);
  }

  /** The parts held follow what the socket told, and a surface what they say of the plan. */
  private settleParts(): void {
    if (!this.parts) return;
    this.parts.settle();
    this.showPlanState();
    this.catchUp();
  }

  /** Whether the chat was read since the session was {@link SessionSnapshotView.behind}. */
  private redrawn = false;

  private catchUp(): void {
    if (!this.snapshot.behind || !this.redrawn || this.parts?.owes) return;
    this.update({ behind: undefined });
    for (const log of this.taskLogs.values()) log.refresh();
  }

  private planState(): Pick<SessionSnapshotView, 'planRead' | 'progress'> {
    return this.parts?.missing ? { planRead: this.snapshot.planRead ?? 'loading' } : { planRead: undefined, progress: undefined };
  }

  private showPlanState(): void {
    const next = this.planState();
    if (next.planRead !== this.snapshot.planRead) this.update(next);
  }

  /** The person nears the oldest message on screen, or asks again for a page that did not come. */
  readOlder(): void {
    void this.parts?.readOlder();
  }

  /** Whether an opened task still lacks what the list came without. */
  taskRead(taskId: string): TaskRead | undefined {
    return this.parts?.taskRead(taskId);
  }

  /** The task on screen, or none any more: it is read whole, and again as it changes. */
  lookAtTask(taskId: string | undefined): void {
    this.parts?.lookAt(taskId);
  }

  /** The person asks for the plan again, after it did not come. */
  readPlanAgain(): void {
    if (this.snapshot.planRead !== 'lost') return;
    this.lostPlans = 0;
    this.update({ planRead: 'loading' });
    this.reread.request();
  }

  /** Reads in a row of a plan never here yet that got no answer: like the chat's, twice may be this read breaking the connection. */
  private lostPlans = 0;

  private async readPlanPart(sessionId: string): Promise<void> {
    if (this.snapshot.planRead === 'lost' && this.lostPlans >= MOST_UNREAD_CLOSES) return;
    if (this.snapshot.planRead === 'lost') this.update({ planRead: 'loading' });
    try {
      await this.parts!.readPlan();
      this.lostPlans = 0;
    } catch (error) {
      if (sessionId !== this.sessionId) return;
      this.readFailed(error);
      if (!this.parts!.missing) return;
      if (error instanceof LostCall && error.lost === 'unanswered') this.lostPlans += 1;
      // Asked for again with the next chat, once there is a connection: until then it is on its way.
      const away = error instanceof LostCall && (await this.transport.status()).state !== 'connected';
      if (sessionId === this.sessionId && this.parts!.missing && (!away || this.lostPlans >= MOST_UNREAD_CLOSES)) this.update({ planRead: 'lost' });
      return;
    }
    if (sessionId === this.sessionId) this.settleParts();
  }

  /**
   * The session as it looks now, for a host that shows it again before it is
   * read; null when there is nothing whole to keep. `ask` is what the next
   * open then asks first, for one that asks ahead of the page.
   */
  remember(): { text: string; ask: Record<string, string> } | null {
    if (this.fresh || this.snapshot.readOnly) return null;
    return this.parts?.remember(this.sessionId, this.snapshot.goal) ?? null;
  }

  /** Shows a session as {@link remember} kept it, at once, and then as it stands. False for words that are no memory of it. */
  recall(sessionId: string, text: string): boolean {
    const memory = this.parts?.recall(sessionId, text);
    if (!memory) return false;
    this.shown++;
    this.switchTo(sessionId, false, memory.goal, undefined, { draw: memory.draw });
    return true;
  }

  /** How the read of the conversation went, while nothing is drawn: a later one that fails takes nothing off the screen. */
  private conversationRead(outcome: 'drawn' | 'lost'): void {
    if (this.snapshot.conversation !== 'drawn') this.update({ conversation: outcome });
    if (outcome === 'drawn') this.unreadCloses = 0;
  }

  /** A socket closed with nothing read from it: lost at once while the daemon is away, and once one after another closes. It is joined again either way. */
  private closedUnread(stream: SessionStream): void {
    if (this.snapshot.conversation === 'drawn') return;
    if (++this.unreadCloses >= MOST_UNREAD_CLOSES) { this.conversationRead('lost'); return; }
    void this.transport.status().then((status) => {
      if (status.state !== 'connected' && this.stream === stream) this.conversationRead('lost');
    });
  }

  /** Read the conversation again, after its answer never came. */
  protected readConversation(): void {
    if (this.snapshot.conversation !== 'lost') return;
    this.unreadCloses = 0;
    if (this.snapshot.disconnected !== null) this.update({ disconnected: null });
    this.cancelRejoin();
    this.dispose();
    this.follow(this.sessionId, true);
  }

  /** Connect again after the machine doing the work disconnected this window. */
  reconnectSession(): void {
    if (this.snapshot.disconnected === null) return;
    this.dispose();
    this.update({ disconnected: null });
    this.follow(this.sessionId);
  }

  /** Close another machine's connections to the daemon that holds this session. */
  async disconnectMachine(machine: string): Promise<void> {
    try {
      await this.call('sessions.disconnect', { id: this.sessionId, workspace: this.workspace }, { machine });
    } catch (error) {
      this.showError(error);
    }
  }

  /**
   * A socket that closed is joined again: when the daemon comes back, or, if
   * it never left (it closed this one socket), after a pause that doubles each
   * time, so a socket it keeps refusing is not asked for in a loop. The new
   * stream's first frame reloads the session.
   */
  private reconnect(sessionId: string): void {
    this.cancelRejoin();
    const again = (): void => {
      if (sessionId !== this.sessionId) return;
      this.dispose();
      this.follow(sessionId, this.options.rereadOnRejoin);
    };
    const offStatus = this.transport.onStatus((status) => { if (status.state === 'connected') again(); });
    const timer = setTimeout(() => {
      void this.transport.status().then((status) => { if (status.state === 'connected') again(); });
    }, this.rejoinBackoff.next());
    this.rejoin = () => { offStatus(); clearTimeout(timer); };
  }

  /**
   * A joined session's socket closed: its holder dropped it, restarted, or
   * exited. Asking the transport to join again tells which: the same or a new daemon
   * holding it is followed again, a lease that freed is the holder gone (W16),
   * and one whose daemon does not answer yet is asked again after a pause.
   */
  private async rejoinHolder(sessionId: string): Promise<void> {
    this.cancelRejoin();
    const link = this.snapshot.link;
    if (link?.kind !== 'joined') return;
    const joined = await this.transport.join(sessionId);
    if (sessionId !== this.sessionId || this.snapshot.link !== link) return;
    if (joined.ok) {
      this.rejoinBackoff.reset();
      this.update({ link: { kind: 'joined', holder: joined.holder } });
      this.dispose();
      this.follow(sessionId);
      return;
    }
    if (joined.reason === 'free') {
      this.dispose();
      this.leaveHolder();
      // Nothing runs the session now: what is drawn stays, and nothing writes until it is continued here.
      this.update({ link: { kind: 'gone', holder: link.holder }, readOnly: true });
      return;
    }
    if (joined.reason === 'unreachable') {
      // Its pid still holds the lease: the holder is away, not gone, and nothing may continue it here yet.
      if (!link.away) this.update({ link: { ...link, away: true } });
      const timer = setTimeout(() => { void this.rejoinHolder(sessionId); }, this.rejoinBackoff.next());
      this.rejoin = () => clearTimeout(timer);
      return;
    }
    this.leaveHolder();
    this.update({ link: null });
    await this.open(sessionId);
  }

  /**
   * Whether the session has `text`, a message that left and got no answer. Only
   * the computer knows: its socket is joined again, once there is a way to it,
   * and what the read that follows draws is the answer. `drawn`: the chat shows
   * the message already, as a turn's is and a queued one is not. What is held
   * here by then, typed during the look too, goes back to the composer.
   */
  private async arrived(text: string, drawn: boolean): Promise<Arrival> {
    const { conversation } = this.view;
    const before = conversation.timesSaid(text) + (drawn ? 0 : 1);
    this.holdsForRedraw = true;
    const redrawn = new Promise<Redrawn>((resolve) => { this.redraws.push(resolve); });
    this.dispose();
    this.follow(this.sessionId, true);
    // Left meanwhile: another session's composer is no place for it.
    const { lostWaitMs } = this.options;
    const how = await (lostWaitMs === undefined ? redrawn : this.within(Date.now() + lostWaitMs, redrawn, 'unread'));
    if (how === 'left') return 'there';
    // Not drawn in time: nothing gave it back yet.
    this.giveBackHeld();
    if (how !== 'drawn') return 'unknown';
    return conversation.timesSaid(text) >= before || conversation.queues(text) ? 'there' : 'not-there';
  }

  private settleRedraws(redrawn: Redrawn): void {
    for (const resolve of this.redraws.splice(0)) resolve(redrawn);
  }

  private cancelRejoin(): void {
    this.rejoin?.();
    this.rejoin = null;
  }

  private async load(sessionId: string): Promise<DaemonSessionState> {
    if (this.fresh) return { conversation: {} };
    if (this.parts && !this.joined) return this.loadChat(sessionId, this.parts);
    if (this.joined) {
      const saved = await this.readJoined(sessionId);
      if (!saved) return { conversation: {} };
      const plan = planOfSaved(saved.plan);
      if (sessionId === this.sessionId) {
        this.showPlan(plan);
        if (saved.plannerCompaction) this.view.receive(saved.plannerCompaction);
      }
      return {
        conversation: { ...saved.conversation, ...(saved.meta?.trimmedAt ? { trimmedAt: saved.meta.trimmedAt } : {}) },
        ...(saved.run ? { run: saved.run } : {}),
        ...(saved.plannerTurnId ? { plannerTurnId: saved.plannerTurnId } : {}),
        // What the turn has shown so far: the chat was emptied when this window left the session (ADR-0017 R1).
        ...(saved.plannerTurn ? { plannerTurn: saved.plannerTurn } : {}),
        ...(saved.position ? { position: saved.position } : {}),
      };
    }
    return this.loadedWhole(sessionId, await this.call('sessions.load', { id: sessionId, workspace: this.workspace }));
  }

  private async loadChat(sessionId: string, parts: SessionParts): Promise<DaemonSessionState> {
    const { firstRead } = this;
    this.firstRead = null;
    // What waits for the redraw is not told by a conversation that stays as it is.
    const answer = firstRead ?? await this.askLoad(sessionId, parts.chatQuery());
    if (sessionId !== this.sessionId) return { conversation: {} };
    const state = parts.took(answer);
    if (!state) {
      this.update({ earlier: undefined });
      return this.loadedWhole(sessionId, answer as AdoptSessionResponse);
    }
    const { goal, progress, plannerCompaction } = answer as SessionChatPart;
    this.update({ ...(goal ? { goal } : {}), earlier: parts.back, ...this.planState(), ...(parts.missing && progress ? { progress } : {}) });
    if (plannerCompaction) this.view.receive(plannerCompaction);
    return state;
  }

  private loadedWhole(sessionId: string, adopted: AdoptSessionResponse): DaemonSessionState {
    if (sessionId === this.sessionId) this.showLoaded(adopted);
    return {
      conversation: { ...adopted.plan, ...(adopted.trimmedAt ? { trimmedAt: adopted.trimmedAt } : {}) },
      ...(adopted.run ? { run: adopted.run } : {}),
      ...(adopted.plannerTurnId ? { plannerTurnId: adopted.plannerTurnId } : {}),
      ...(adopted.plannerTurn ? { plannerTurn: adopted.plannerTurn } : {}),
      ...(adopted.position ? { position: adopted.position } : {}),
    };
  }

  /** Every frame reaches the open task logs too, in the order the socket gave it: each folds what is its own. */
  private toTaskLogs(frame: DaemonFrame): void {
    if (this.taskLogs.size === 0) return;
    if (frame.type === 'run_snapshot') {
      for (const log of this.taskLogs.values()) log.refresh();
      return;
    }
    // The logs are read from disk, so a daemon that restarted answers them before it holds the session.
    if (frame.type === 'connected') for (const log of this.taskLogs.values()) log.followedAgain();
    if (frame.type === 'connected' || frame.type === 'child_tree' || frame.type === 'account_limits' || frame.type === 'notice') {
      if (frame.type === 'account_limits') for (const log of this.taskLogs.values()) log.pushAccountLimits();
      return;
    }
    const message: SessionMessage & Partial<StreamStamp> = frame;
    for (const log of this.taskLogs.values()) log.receive(message);
  }

  private emit(msg: HostToWebview): void {
    if (msg.type === 'children') {
      this.update({ children: msg.children });
      for (const child of this.followed.values()) child.refresh(msg.children);
    }
    if (STICKY.has(msg.type)) this.sticky.set(msg.type, msg);
    const state = reduceHost(this.snapshot.state, { ...msg, now: Date.now() });
    if (state !== this.snapshot.state) this.update({ state });
    for (const port of [...this.ports]) port(msg);
  }

  private replay(listener: (msg: HostToWebview) => void): void {
    // A view drawn while the session is still read has missed that word.
    if (this.snapshot.state.sessionLoading) listener({ type: 'restoreChat', loading: true });
    for (const msg of this.sticky.values()) listener(msg);
  }

  private update(changes: Partial<SessionSnapshotView>): void {
    this.snapshot = { ...this.snapshot, ...changes };
    for (const listener of [...this.storeListeners]) listener();
  }

  protected call<Id extends DaemonRouteId>(route: Id, params?: DaemonRouteParams, body?: RouteBody<Id>): Promise<RouteResponse<Id>> {
    return daemonCall(this.transport, route, params, body);
  }
}
