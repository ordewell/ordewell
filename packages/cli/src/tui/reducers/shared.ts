import type { ConnectedMachine, LastGoal } from '@ordewell/core';
import type { AccountLimitSnapshot, AccountsResponse, AddAccountRequest } from '@ordewell/core';
import type { AiProvider, TreeOverview, TreePlanRow, ChildPlanEntry, ChildPlanView, ApprovalDecision, CheckpointAnswerKind, ApprovalRequestMessage, DaemonErrorCode, ExecutionSummary, IsolationPreview, PlannerTurnReplay, PlannerUsage, ResearchLogEntry, RunView, SerializedConversationMessage, SerializedPendingTurn, SessionMessage, SettingsResponse, SessionPlannerChoice, GlobalRunSettings, StreamStamp, TaskAction, TaskRevertPreview, TaskLogEvent, TaskStatus } from '@ordewell/core';
import type { Key } from '../keys';
import type { ComposerFile } from '../attachFiles';
import type {
  StopBelow,
  LandedTaskView, ModelView, ModeView, PickedPlanner, RewindTargetView, RunnerView, SessionView,
  SharedPrompt, TuiState,
} from '../state';
import { say } from '../transcript';

/**
 * The session messages that change the run or earn it a line, which the
 * `runMessage` action carries whole. The rest of the lifecycle stays its own
 * action: a checkpoint or a log is the task view's, not the run's.
 */
export type RunMessage = Extract<SessionMessage, {
  type: 'status_update' | 'task_started' | 'task_updated' | 'isolation_handoff' | 'isolation_merge' | 'run_closed'
    | 'review_needed' | 'review_approved' | 'execution_complete' | 'execution_stopped';
}>;

/** Side effects the runtime performs; the reducer itself stays pure. */
/** The yes a Merge all carries past what holds it for the user's say (ADR-0055 D9, ADR-0020), each asked on its own. */
export type MergeYes = { pastChecks?: true; besideOps?: true };

export type Effect =
  /** `sessionId` is only ever set on the retry after a revived daemon (`openingRevived`): the session the refused attempt minted, not revived for again. */
  /** `planner`: the pick made before there was a session, which this one starts with (ADR-0085). */
  | { type: 'startConversation'; goal: string; sessionId?: string; files?: readonly ComposerFile[]; planner?: SessionPlannerChoice; /** The list a toggle made before this session asks it to start with (ADR-0086). */ enabledRunners?: string[] }
  /** `files` (here and on the turns below): the composer's, uploaded to the session as the message goes. */
  | { type: 'sendMessage'; sessionId: string; message: string; files?: readonly ComposerFile[] }
  /** Read the session back from the daemon after a planner turn's reply was lost, and settle the turn if the daemon is done with it. */
  | { type: 'reconcileTurn'; sessionId: string }
  /** The stream skipped a broadcast and no turn of this surface's is out: read the conversation back (ADR-0017). */
  | { type: 'resyncConversation'; sessionId: string }
  /** Send now in the planner chat (ADR-0023, F5): stop the turn in flight and answer `message` next. */
  | { type: 'forceSendPlannerMessage'; sessionId: string; message: string; queued?: true; files?: readonly ComposerFile[] }
  /** Hold a message in the daemon's queue, which every client of the session is shown (ADR-0084 M8). */
  | { type: 'queuePrompt'; sessionId: string; message: string; files?: readonly ComposerFile[] }
  /** An empty paste: the image on the system clipboard, if it holds one, goes on the composer. */
  | { type: 'pasteClipboardImage' }
  /** A paste that may be dropped files: each goes on the composer if all are there, else the text is typed. */
  | { type: 'attachDropped'; text: string }
  | { type: 'unqueuePrompt'; sessionId: string; id: string }
  /** `sessionId`, on this and the settings writes below, is the open session's (ADR-0085); absent with none. */
  | { type: 'setPlanner'; provider: string; /** The shell's AI_PROVIDER overrides this choice; said once the daemon accepts it. */ overrideNotice?: string; sessionId?: string }
  /** `/planner`'s three answers at once, so the daemon never holds a provider with the old backend's model. `noticeLevel` reddens the confirmation while that agent's own login is missing (ADR-0052). */
  | { type: 'setPlannerChoice'; provider: string; modelId: string; effort: string; notice: string; noticeLevel?: 'error'; sessionId?: string }
  /** `baseUrl` is Custom's endpoint, saved with the key, which may then be empty: no key, the one saved before cleared. */
  | { type: 'setApiKey'; provider: string; key: string; baseUrl?: string; sessionId?: string }
  /** Where `web_search` sends queries, with the keyed backend's key and, for SearXNG, its URL; an empty key clears the one saved before (ADR-0027). */
  | { type: 'setSearchBackend'; backend: 'brave'; key: string; sessionId?: string }
  | { type: 'setSearchBackend'; backend: 'searxng'; url: string; key: string; sessionId?: string }
  | { type: 'setAllowlist'; runner: string; modelIds: string[]; sessionId?: string }
  /** `sessionId`, on this and every effect that reads or changes the runner list, is the open session's (ADR-0086); absent with none. */
  | { type: 'setRunnerEnabled'; runner: string; enabled: boolean; sessionId?: string }
  /** Hands the terminal to the login command a runner's manifest declared; `label` names it in the notice. */
  | { type: 'plannerLogin'; command: readonly string[]; label: string; runner: string; sessionId?: string }
  /** Works out how `/update` would update this copy; answered with `updatePlanned` (ADR-0048). */
  | { type: 'planUpdate' }
  /** Exits the TUI and runs the update on its terminal in its place. */
  | { type: 'selfUpdate' }
  /** The runner picker's whole confirmed set, so one visit reports one result. */
  | { type: 'setRunners'; changes: { runner: string; enabled: boolean }[]; message: string; sessionId?: string }
  | { type: 'setMouseCapture'; enabled: boolean }
  /** A finished selection, already clipped to its pane and stripped of paint. */
  | { type: 'copyText'; text: string }
  | { type: 'loadModels' }
  | { type: 'loadSessions' }
  | { type: 'loadAccounts' }
  | { type: 'addAccount'; request: AddAccountRequest; sessionId?: string }
  /** `runner` is the account's runner id, which a rename leaves as it is. */
  | { type: 'renameAccount'; runner: string; label: string; sessionId?: string }
  | { type: 'removeAccount'; runner: string; sessionId?: string }
  | { type: 'disconnectMachine'; sessionId: string; machine: string; name: string }
  /** The agent's own login under an account's folder; the daemon names the command and the variable. */
  | { type: 'accountLogin'; runner: string; label: string; sessionId?: string }
  /** `rejoined`: it is the session of the daemon an earlier TUI left running. */
  | { type: 'loadSession'; sessionId: string; rejoined?: true }
  /** `discardUnmerged`: give up what the session's run holds that the user's branch lacks, which is otherwise refused. */
  | { type: 'deleteSession'; sessionId: string; discardUnmerged?: true }
  /** Pins or unpins it in the workspace's one list, the daemon's, which every surface shows. */
  | { type: 'setSessionPin'; sessionId: string; pinned: boolean }
  | { type: 'forkConversation'; sessionId: string }
  /** `pick` is `/rewind <n>`: the messages are wanted to quote message n in the confirmation, not to fill the picker. */
  | { type: 'loadRewindTargets'; sessionId: string; pick?: number }
  | { type: 'rewindConversation'; sessionId: string; index: number }
  | { type: 'compactConversation'; sessionId: string }
  | { type: 'cancelPlannerResend'; sessionId: string }
  | { type: 'retryPlannerCompaction'; sessionId: string }
  | { type: 'isolationReviewDiff'; sessionId: string }
  /** `branch` is only for the words the result is reported in; `repaired` likewise (ADR-0015). */
  | ({ type: 'isolationMerge'; sessionId: string; branch: string; group?: boolean; repaired?: LandedTaskView[] } & MergeYes)
  | { type: 'isolationDiscard'; sessionId: string; branch: string }
  | { type: 'isolationCleanup'; sessionId: string; branch: string }
  /** Replays a run a dirty tree parked; `stash` puts tracked changes aside first, `shared` runs in the working tree this once. */
  | { type: 'isolationContinue'; sessionId: string; mode: 'last-commit' | 'shared' }
  /** `watch`: the resolver may start now, and no stream is open to show it. */
  | { type: 'resolveConflict'; sessionId: string; taskId: string; watch?: true }
  | { type: 'closeSession'; sessionId: string }
  | { type: 'execute'; sessionId: string }
  | { type: 'stopExecution'; sessionId: string }
  /** Resume run (ADR-0081): what a restart left owed, landed, continued and started. */
  | { type: 'resumeRun'; sessionId: string }
  | { type: 'cancelPlanning'; sessionId: string }
  /** Schedules the stop-arm expiry; the runtime owns the timer, not the reducer. */
  | { type: 'disarmStop'; afterMs: number; arm: number }
  /** `watch` asks the runtime to hold the execution stream open for this action — see `taskActionEffect`. */
  /** `confirmed`: the user's yes to an override, with the status they were asked about (ADR-0029). */
  | { type: 'taskAction'; sessionId: string; taskId: string; action: TaskAction; watch?: boolean; confirmed?: { seen: TaskStatus } }
  /** Asks the daemon what reverting a task would take (ADR-0054), to confirm with the user. */
  | { type: 'previewRevert'; sessionId: string; taskId: string }
  /** The user's yes to that list; `seen` is the ids they were shown. */
  | { type: 'revertTask'; sessionId: string; taskId: string; seen: string[] }
  | { type: 'addTask'; sessionId: string; title: string; revision?: string }
  /** `/settings`: only the changed values, saved the way their headless commands save them, then `message` as one notice. */
  | { type: 'saveSettings'; run: Partial<GlobalRunSettings>; autonomous?: boolean; maxParallel?: number; traces?: Partial<import('@ordewell/core').TraceSettings>; message: string; sessionId?: string }
  | { type: 'updateTask'; sessionId: string; taskId: string; changes: Record<string, unknown>; message: string; revision?: string }
  | { type: 'removeTask'; sessionId: string; taskId: string; revision?: string }
  /** Reads a structured task's saved log (ADR-0018, P1) so its view opens with its history. `rootId`: the session is a child plan, read through this root. */
  | { type: 'openTaskLog'; sessionId: string; taskId: string; rootId?: string }
  /** Reads one saved attempt, for switching to an earlier one. */
  | { type: 'loadTaskAttempt'; sessionId: string; taskId: string; attempt: number; rootId?: string }
  /** A user message to a structured task. */
  | { type: 'sendTaskMessage'; sessionId: string; taskId: string; text: string }
  /** The task runner's own command (#66), never one of Ordewell's. */
  | { type: 'invokeTaskCommand'; sessionId: string; taskId: string; name: string; args: string }
  /** Takes back one queued message before it is delivered. `filled`: the text Esc put in the composer for it, which a refusal takes out again. */
  | { type: 'removeTaskMessage'; sessionId: string; taskId: string; messageId: string; filled?: string }
  | { type: 'interruptTask'; sessionId: string; taskId: string }
  /** Force send (ADR-0023, F1): interrupt the running turn and deliver `text` next. */
  | { type: 'forceSendTaskMessage'; sessionId: string; taskId: string; text: string }
  /** Force send one queued message, by id. */
  | { type: 'forceSendQueuedTaskMessage'; sessionId: string; taskId: string; messageId: string }
  /** Continue a finished structured task in its saved session, with `text` as its next turn (ADR-0018, K1). */
  | { type: 'continueTask'; sessionId: string; taskId: string; text: string; watch?: boolean }
  /** One escalation answered through the seam (ADR-0053); a refusal comes back in its words. */
  | { type: 'answerEscalation'; sessionId: string; id: string; option: string; note?: string; confirmed?: true; /** The answer spawns a runner: the execution stream is held open around it, as for `taskAction`. */ watch?: true }
  | { type: 'respondApproval'; sessionId: string; approvalId: string; granted: boolean }
  /** A task runner's tool request, answered from its task view (ADR-0018, A1). */
  | { type: 'answerTaskApproval'; sessionId: string; approvalId: string; answer: ApprovalDecision }
  /**
   * The checkpoint a task waits at, answered; `reply` is the person's own words, a rejection's are its reason.
   * `below`: given from a plan below the one that holds the task, so a refusal
   * has to find that person, and their words, rather than the plan it was sent to.
   */
  | { type: 'answerTaskCheckpoint'; sessionId: string; taskId: string; answer: CheckpointAnswerKind; reason?: string; raiseTokens?: number; question?: string; below?: true }
  /** Startup refreshes silently; only a typed `/refresh` sets `announce`. */
  /** `recheck`: the runners whose sign-in the user asked to look at again, by an explicit /refresh (ADR-0052). */
  | { type: 'refresh'; announce?: boolean; sessionId?: string; recheck?: string[] }
  /** The runners alone, as the daemon has them saved. */
  | { type: 'loadRunners'; sessionId?: string }
  /** The enabled runners and the allowlist, as they are saved now: what flags a task and ticks a picker. */
  | { type: 'loadScope'; sessionId?: string }
  /** A read-only look at this workspace's repositories, branches and isolation, for the welcome. `quiet`: the last answer stays on screen until this one. */
  | { type: 'loadIsolationPreview'; quiet?: true }
  /** The session changed last in this workspace, for the start screen. */
  | { type: 'loadLastGoal' }
  /** Opens a child plan's own socket, then reads it (ADR-0055 D20). A child that has one keeps it. */
  | { type: 'followChild'; rootId: string; childId: string }
  | { type: 'closeChild'; childId: string }
  /** The child read again over the socket it already has: a reply that cannot be trusted to have reached the stream. */
  | { type: 'readChild'; rootId: string; childId: string }
  /** `open`: the delegated task whose child should open once the tree is known. */
  | { type: 'listChildren'; rootId: string; open?: ChildToOpen }
  /** A page of every plan below the root, read for the list on screen. */
  | { type: 'readTree'; rootId: string; from: number }
  /** How the viewed plan is doing, read again as the tree moves; a daemon that cannot say changes nothing. */
  | { type: 'readPlanRow'; rootId: string; childId: string; node: string }
  | { type: 'messageChild'; rootId: string; childId: string; text: string }
  | { type: 'messageChildTask'; rootId: string; childId: string; taskId: string; text: string }
  /** `question` is the whole of what the task waits on, as the daemon compares it. */
  | { type: 'answerChildCheckpoint'; rootId: string; childId: string; taskId: string; answer: CheckpointAnswerKind; question: string; reason?: string }
  /** Stops one task from below the root: on the root's own command where the root holds it, on the child's route further down. */
  | ({ type: 'stopTaskBelow' } & StopBelow)
  /** A run's end stood with every task passed: show the first-run feedback notice if this machine still owes it (ADR-0075). */
  | { type: 'firstRunFeedback' }
  /** A run's work was merged: say the hint to `ordewell report` if this workspace has not heard it. */
  | { type: 'shareHint' }
  | { type: 'subplannerNote'; runners: string[]; message: string }
  /** Opens a page in the browser: only ever because the person typed the command that names it. */
  | { type: 'openLink'; url: string }
  /** Asks the daemon whether a run is live before the TUI quits. */
  | { type: 'checkQuit' }
  | { type: 'exit' };

/** A delegated task, named by the plan that holds it: a task's id means nothing outside its plan. */
export type ChildToOpen = { parent: string; taskId: string } | PlanToOpen;

/** A plan below the root by its own id, however deep, and the task of it to land on. */
export type PlanToOpen = { plan: string; taskId?: string };

export type ChatRestored = { type: 'chatRestored'; history: SerializedConversationMessage[]; researchLog?: ResearchLogEntry[]; plannerUsage?: PlannerUsage; pendingTurns?: SerializedPendingTurn[]; sessionId?: string };

export type { TaskAction };

export type Action =
  | { type: 'key'; key: Key }
  | { type: 'sessionStarted'; sessionId: string; goal: string }
  /**
   * Names the session let go when it is known, so a late clear cannot take the
   * one loaded since. `unreached` is an opening refused before any server saw
   * it: it never held run settings of its own, so the welcome's still stand.
   */
  | { type: 'sessionCleared'; sessionId?: string; unreached?: true }
  | { type: 'sessionDeleted'; sessionId: string }
  /** A short id typed after /delete, resolved: asked about before anything goes. `id`, not `sessionId`: it is for the screen it was typed on. */
  | { type: 'deleteSessionResolved'; id: string; discardUnmerged?: true }
  /** A saved session's records, which the conversation is rebuilt from as a reload would show it. */
  | ChatRestored
  /**
   * A planner turn's call died after the request went out (a timeout, a reset):
   * the daemon may still be running the turn or have finished it, so it is
   * neither a failure nor an end.
   */
  | { type: 'turnLost'; sessionId: string; /** Why the request failed, short and without the request: shown beside the warning. */ reason?: string }
  /**
   * The session as the daemon holds it after a lost reply, with the conversation
   * to redraw from it. `plannerTurnId` is the turn the daemon is running now, if
   * one is: the gate's turn is over only when the daemon names a different one
   * or none at all. `plannerCompaction` is the compaction it is running, which
   * has no turn: the planner is busy with it, not lost.
   */
  | { type: 'turnReconciled'; plan: unknown; plannerTurnId?: string; plannerCompaction?: Extract<SessionMessage, { type: 'planner_compaction' }>; chat: ChatRestored; sessionId: string; reason?: string }
  /** A session was adopted while the daemon runs planner turn `turnId`, which no call here will settle. */
  /** `replay`: what the turn has shown so far, as the load read it (ADR-0017 R1); absent from an older daemon. */
  | { type: 'turnJoined'; turnId: string; sessionId: string; replay?: PlannerTurnReplay }
  | { type: 'queueChanged'; sessionId: string; queue: readonly SharedPrompt[] }
  | { type: 'presenceChanged'; sessionId: string; machines: readonly ConnectedMachine[] }
  | { type: 'presenceCleared' }
  /** The machine doing the work closed this client's connection: it is not asked for again on its own. */
  | { type: 'disconnected'; sessionId: string; reason?: string }
  | { type: 'promptsReturned'; sessionId: string; texts: readonly string[]; files?: readonly ComposerFile[] }
  | { type: 'promptTakenBack'; sessionId: string; text: string; files?: readonly ComposerFile[] }
  /** A planner turn's call returned its plan: the one action that ends the turn. */
  | { type: 'planUpdated'; plan: unknown; sessionId?: string }
  /**
   * `/compact` answered with the plan it left. The conversation is not redrawn:
   * the transcript's new entries fold into the view that is on screen, so a
   * summary whose frames were lost still lands, then the turn ends as any does.
   */
  | { type: 'compacted'; plan: unknown; sessionId: string }
  /** The plan as the daemon holds it after a request that is not a planner turn; a turn out stays out. */
  | { type: 'planRefreshed'; plan: unknown; sessionId: string }
  /** A saved session is now the one on screen; nothing of the last session's turn carries over. */
  | { type: 'sessionLoaded'; sessionId: string; goal: string }
  /** A plan the daemon broadcast, not one a call of this surface returned. */
  | { type: 'planBroadcast'; plan: unknown; sessionId: string }
  /** One planner message from the session, as it came: core's conversation view decides what it shows. */
  /** `at`: when it arrived here (ISO), set by whoever reads the socket, so the reducer reads no clock. */
  | { type: 'sessionMessage'; message: SessionMessage; sessionId?: string; at?: string }
  /** The next events of a structured task's attempt, live (ADR-0018, P1). */
  | { type: 'accountLimits'; limits: readonly AccountLimitSnapshot[]; sessionId: string }
  | { type: 'taskLog'; position?: StreamStamp; taskId: string; attempt: number; events: TaskLogEvent[]; sessionId?: string }
  /** The daemon refused to take a queued message back: the runner has it. `filled` is the text Esc put in the composer for it. */
  | { type: 'taskMessageKept'; sessionId: string; taskId: string; messageId: string; filled?: string; message: string }
  /** A structured task's saved log, read when its view opens or an attempt is switched to. `attempts` is omitted when a switch already knows the list. */
  | { type: 'taskLogLoaded'; position?: StreamStamp; taskId: string; attempts?: number[]; attempt: number; events: TaskLogEvent[]; sessionId?: string }
  /** Open a task's saved log in the chat pane. */
  | { type: 'taskViewRequested'; taskId: string; sessionId: string }
  /**
   * A message of the run itself, as the Session sent it: core folds it into the
   * run and words its notice, the same calls every surface makes (ADR-0017).
   */
  | { type: 'runMessage'; message: RunMessage; sessionId?: string }
  /** A task asked a checkpoint question; the chat pane says so, and where to answer. */
  | { type: 'taskCheckpoint'; taskId: string; title: string; summary: string; sessionId?: string }
  /** The run as the daemon sends it when a socket connects, before the next update. */
  | { type: 'runSnapshot'; view: RunView; approvals?: ApprovalRequestMessage[]; sessionId?: string }
  /** The edit the open planner turn holds, as it would leave the plan; null once it landed or was dropped. */
  | { type: 'isolationBlocked'; message: string; repos?: string[]; fromLastCommit?: true; sessionId?: string }
  | { type: 'handoffDiff'; diff: string; sessionId?: string }
  /** A merge request this pane made ended without a merge to answer it (a transport failure), so the next merge result is not its own. */
  | { type: 'mergeAbandoned'; sessionId?: string }
  /**
   * The daemon would not merge until asked: past a check that has not passed
   * (ADR-0055 D9), or beside an ops task running in the checkout (ADR-0020).
   * `message` names them; `given` is the yes the refused request already carried.
   */
  | { type: 'mergeHeld'; message: string; asked: keyof MergeYes; given?: MergeYes; sessionId?: string }
  /** The scheduled expiry of an armed stop; the arm simply lapses. */
  | { type: 'stopDisarmed'; arm: number }
  /** The execution socket dropped before the run reported an end; whatever the pane shows as running no longer has a feed. */
  | { type: 'executionLost'; sessionId?: string }
  /** The session's standing subscription went with the daemon (see `follow` in effects). */
  | { type: 'followLost'; sessionId: string }
  /** A standing subscription opened; on a reconnect this is what reads a lost turn's end back. */
  | { type: 'followRestored'; sessionId: string }
  /** The session's stream numbered a broadcast past the next one, or a daemon restarted: this surface missed some. */
  | { type: 'streamGap'; sessionId: string }
  /** The conversation as the daemon holds it, read after a {@link streamGap}. */
  | { type: 'conversationResynced'; chat: ChatRestored; sessionId: string }
  /** `read` and `sessionId` say which read this answers, so a late one cannot paint another session's values (ADR-0030). */
  | { type: 'settingsLoaded'; settings: Partial<SettingsResponse>; read?: number; sessionId?: string }
  /** What the daemon made of a pick sent with no session, or that it refused it. */
  | { type: 'plannerAccepted'; pick: PickedPlanner; planner: PickedPlanner }
  | { type: 'plannerRefused'; pick: PickedPlanner }
  | { type: 'modelsLoaded'; models: ModelView[]; orchestratorModels?: ModelView[]; providers?: AiProvider[]; providerErrors?: Record<string, string>; providerStale?: Record<string, number>; runnerErrors?: Record<string, string>; plannerErrors?: Record<string, string>; modesByRunner?: Record<string, ModeView[]> }
  /** `pins` absent: they could not be read (an older daemon), and the ones held stay. */
  | { type: 'sessionsLoaded'; sessions: SessionView[]; pins?: string[] }
  | { type: 'sessionPinsLoaded'; pins: string[] }
  /** The daemon says the workspace's list or pins changed on some surface (`sessions_changed`). */
  | { type: 'sessionsChanged' }
  | { type: 'sessionForked'; sessionId: string; goal: string }
  | { type: 'inputPrefilled'; text: string; sessionId?: string; files?: readonly ComposerFile[] }
  | { type: 'revertPreviewed'; sessionId: string; taskId: string; preview: TaskRevertPreview }
  | { type: 'rewindTargetsLoaded'; targets: RewindTargetView[]; sessionId?: string; pick?: number }
  /** `sessionId` is whose list `enabled` is, null for the default: an answer about a session since left is dropped (ADR-0086). */
  | { type: 'runnersLoaded'; runners: RunnerView[]; platform?: string; orchestratorModel?: string; sessionId?: string | null }
  /** The daemon opened `sessionId` with the runners toggled before it, so they are held no longer. */
  | { type: 'runnerPickTaken'; sessionId: string }
  | { type: 'runnerPickRefused'; changes: { runner: string; enabled: boolean }[] }
  | { type: 'accountsLoaded'; accounts: AccountsResponse }
  /** An account was added, renamed or removed, by this surface or another. */
  | { type: 'accountsChanged' }
  /** A key was saved and its vendor now plans with no model: `/planner`'s model step for it. */
  | { type: 'pickPlannerModel'; provider: string }
  /** The welcome's repositories and branches: `read` is the request this answers, so an older one cannot land on a newer. */
  /** The terminal's window came to the front. */
  | { type: 'windowFocused' }
  | { type: 'isolationPreviewLoading'; read: number }
  | { type: 'isolationPreviewLoaded'; preview: IsolationPreview; read: number }
  | { type: 'isolationPreviewFailed'; message: string; read: number }
  | { type: 'lastGoalLoaded'; last: LastGoal | null }
  /** A load ended with nothing drawn and nothing failed: its link was closed under it. */
  | { type: 'loadAbandoned' }
  /** The daemon answered again after a revive: what it serves for this workspace may have changed with it. */
  | { type: 'daemonReconnected' }
  /** Another surface saved the settings file the runners and the allowlist live in. */
  | { type: 'sharedSettingsChanged' }
  /**
   * `code` is the daemon's stable reason for a refusal, when it gave one.
   * `turn` marks a failure of the planner turn's own call, the only kind that
   * ends the turn; anything else failing mid-turn leaves it running. A turn's
   * failure names the session it was for, as every other turn result does, and
   * so does an approval answer's: once that session is off screen it is dropped.
   * `unsent` is the user's message a refusal before any turn started (409
   * planner_not_ready) kept from being sent: it goes back to the composer,
   * and so do the files it carried, `unsentFiles`. A turn that reached no
   * server and no revived one gives back its files alone: its text is still
   * on screen to copy, and they are not.
   */
  | { type: 'failed'; message: string; code?: DaemonErrorCode; turn?: true; sessionId?: string; unsent?: string; unsentFiles?: readonly ComposerFile[] }
  /**
   * What a paste put on the composer: the files taken, why each refused one
   * was, and, for a paste that named no files after all, its text to type.
   */
  | { type: 'filesTaken'; files: readonly ComposerFile[]; refused: readonly string[]; text?: string }
  /** The daemon refused an opening and has been revived: the reducer decides whether the opening is still the one on screen to retry. */
  | { type: 'openingRevived'; sessionId: string; goal: string; files?: readonly ComposerFile[] }
  /**
   * `holdPlace` is for a notice that reports on text already on screen rather
   * than moving the conversation on: it must not take a scrolled-back reader
   * to the tail. The copy count is the one such notice.
   */
  /** `sessionId` names the session a notice is about, so one the user has left is not shown on another. */
  /** `sessionId`: the session it is about, dropped once another is shown; null for the screen with none. */
  | { type: 'notice'; message: string; level?: 'info' | 'warn' | 'error'; holdPlace?: boolean; sessionId?: string | null }
  /** The planner of `sessionId` could not be read as it opened (ADR-0085). */
  | { type: 'plannerUnread'; sessionId: string; reason: string }
  /** The run's end stands (`run_concluded`): no turn of the supervisor's can continue it. */
  | { type: 'runConcluded'; summary: ExecutionSummary; sessionId: string; feedbackDue?: boolean }
  /** What `/update` would run, or why it runs nothing (`status` non-zero when that is a failure). */
  /** The version check named a newer version; `line` is its full sentence, as the transcript shows it. */
  | { type: 'updateKnown'; latest: string; line: string }
  /** The daemon's answer to `checkQuit`. */
  | { type: 'quitChecked'; live: boolean }
  /** At start: this TUI joined the daemon an earlier one left, which holds `sessionId`. */
  | { type: 'rejoin'; sessionId: string }
  | { type: 'updatePlanned'; plan: { kind: 'run'; shown: string } | { kind: 'none'; message: string; status: number } }
  | { type: 'resize'; rows: number; cols: number }
  /** Every plan below `sessionId`, the root, whole: the list replaces the one held (ADR-0055 D20). */
  | { type: 'childTree'; sessionId: string; children: ChildPlanEntry[] }
  /** The same list, read on request; `open` is the delegated task waiting on it. */
  | { type: 'childrenListed'; sessionId: string; children: ChildPlanEntry[]; open?: ChildToOpen }
  /** A child plan as the daemon holds it, on opening and on every read after. */
  | { type: 'childOpened'; sessionId: string; view: ChildPlanView }
  | { type: 'treeRead'; sessionId: string; view: TreeOverview }
  | { type: 'planRow'; sessionId: string; row: TreePlanRow }
  /** The subplanner has the message: `queued`, it reads it when its turn ends. */
  | { type: 'childMessaged'; sessionId: string; status: 'woken' | 'queued' }
  /** A child route refused; `text` is what was being sent, to give back. */
  | { type: 'childFailed'; sessionId: string; message: string; code?: DaemonErrorCode; text?: string }
  /** The daemon no longer serves this child: the plans at and below it leave the screen. */
  | { type: 'childGone'; sessionId: string; message: string }
  /** Typed words whose editor closed on send, and which the call did not land. */
  | { type: 'wordsRefused'; sessionId: string; taskId?: string; text: string }
  | { type: 'spinnerTick' };

export interface Step {
  state: TuiState;
  effects: Effect[];
}

export function step(state: TuiState, effects: Effect[] = []): Step {
  return { state, effects };
}

export const exit = (state: TuiState): Step => step({ ...state, exiting: true }, [{ type: 'exit' }]);

/** A daemon that goes with the TUI takes its run with it, so there is nothing to ask. */
export const requestQuit = (state: TuiState): Step => (state.quitAsks ? step(state, [{ type: 'checkQuit' }]) : exit(state));

export const fail = (state: TuiState, message: string): Step => step(reportError(state, message));

/**
 * A local error, where the user can see it. The chat pane draws a task's own
 * log while one is open, so the planner transcript would swallow it: the view's
 * notice row is the one place that is on screen.
 */
export function reportError(state: TuiState, message: string): TuiState {
  return state.taskView
    ? { ...state, taskView: { ...state.taskView, notice: message } }
    : say(state, 'error', message);
}

/**
 * A notice answers the key that was refused. Any next key that is not just
 * scrolling dismisses it, so the view's own key hints come back — a script
 * view has no composer whose next send would clear it.
 */
export function clearNotice(state: TuiState): TuiState {
  return state.taskView?.notice
    ? { ...state, taskView: { ...state.taskView, notice: undefined } }
    : state;
}

/**
 * A planner/execution result carries the session id it was produced for. A
 * turn from a session that `/new` has since replaced must not touch the
 * fresh state, even though its promise/socket callback fires afterwards.
 */
export const stale = (state: TuiState, sessionId: string | null | undefined): boolean =>
  sessionId !== undefined && sessionId !== state.sessionId;

/**
 * A turn's failure is reported on the screen its session left behind only when
 * it is the opening a clear let go (`openingSessionId`): any other session's —
 * one `/new` or a load has replaced, whose abandoned turn the daemon fails when
 * it closes the session — lands on nothing, welcome included.
 */
export const staleFailure = (state: TuiState, sessionId: string | undefined): boolean =>
  stale(state, sessionId) && sessionId !== state.openingSessionId;

/** What a person typed for an answer, which is theirs again if it is refused: a raise is typed as its number. */
export const answerWords = ({ reason, raiseTokens }: { reason?: string; raiseTokens?: number }): string | undefined =>
  reason ?? (raiseTokens === undefined ? undefined : String(raiseTokens));

/** Keeps a value inside `0..max`, where every offset this package clamps shares its zero. */
export function clamp(value: number, max: number): number {
  return Math.max(0, Math.min(max, value));
}

/** Keeps the cursor on a real row; an empty list has row 0 as its only resting place. */
export function clampSelection(index: number, rows: number): number {
  return Math.max(0, Math.min(index, rows - 1));
}

/** Commands that only make sense once a plan exists. */
export function withSession(state: TuiState, run: (sessionId: string) => Step): Step {
  if (!state.sessionId) {
    return fail(state, 'No active plan: describe a goal first, or load a session with /sessions.');
  }
  return run(state.sessionId);
}

/** A list filter and the prompt field are single-line fields with no cursor. */
export function editText(value: string, key: Key): string {
  if (key.name === 'char') return value + (key.char ?? '');
  // Single-line fields flatten a paste's newlines; a copied API key often
  // drags a trailing newline along, and it must not act as enter here either.
  if (key.name === 'paste') return value + (key.text ?? '').replace(/\n/g, ' ');
  if (key.name === 'backspace') return value.slice(0, -1);
  if (key.name === 'ctrl-u') return '';
  return value;
}

/** The row a digit key names on a numbered list (numbered from 1 on screen), or null for any other key. */
export function digitRow(key: Key): number | null {
  return key.name === 'char' && key.char !== undefined && /^[1-9]$/.test(key.char) ? Number(key.char) - 1 : null;
}
