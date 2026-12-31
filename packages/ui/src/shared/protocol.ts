import type { AccountLimitSnapshot, AttachedName, Attachment, AttachmentKind, AttachmentMime, GlobalRunSettings, IsolationPreview, LastGoal,
  AiProvider, CheckpointAnswerKind, RunnerAuth, RunnerCommand, RunnerReadiness, RunnerSignIn, DisplayBlock, DiscoveredModel, PromptHold, RunnerId, RunActivity, RunView, SurfacePlan,
  TaskModelAssignment, ChildPlanEntry, ChildPlanView, CardEdit, IsolationMergeBlock, TreeOverview,
} from '@ordewell/core';

/*
 * The messages between the extension host and the chat webview, both ways.
 * Types only: the host (tsup) and the webview (Vite) each compile this file,
 * so neither can drift from what the other sends.
 */

/** One selectable planner backend, with the reason it can't be picked when it can't. */
export interface PlannerBackend {
  id: string;
  label: string;
  kind: 'harness' | 'vendor';
  /** Harness planners only: the runner whose catalog supplies this planner's models. */
  runner?: string;
  usable: boolean;
  reason?: string;
  /** The runner's own login verdict: a signed-out agent stays usable and is flagged. */
  auth?: RunnerAuth;
  /**
   * Harness planners only: the runner's readiness as its host judges it
   * (ADR-0052), which the picker words with core's `runnerEntryChoice`. A
   * host that sends none is read from `auth` alone.
   */
  readiness?: RunnerReadiness;
}

export interface RunnerMeta {
  id: string;
  displayName: string;
  enabled: boolean;
  /** The runner's readiness as its host judges it (ADR-0052); absent from a host that predates it. */
  readiness?: RunnerReadiness;
  /** What it uses may be billed per token, as far as the host knows (ADR-0055 D22). */
  perToken?: boolean;
}

export interface RunnerModeMeta {
  id: string;
  label: string;
  description: string;
  cliValue?: string;
  autonomous?: boolean;
  /** Why this host cannot run the mode (a failed probe); shown, never assignable. */
  unavailable?: string;
}

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  apiProvider?: AiProvider;
  description?: string;
  pricing?: string;
  /** Whether the model reads images, where its catalog lists its inputs; absent when unknown. */
  readsImages?: boolean;
}

/**
 * A file pasted or dropped on the composer, as it is sent: an image already
 * shrunk to its caps, its bytes in base64. The host uploads it to the session
 * and sends the message with what the upload answered.
 */
export interface ComposerFile {
  name: string;
  mime: AttachmentMime;
  data: string;
}

/**
 * A file the session keeps already, given back to the composer with its words
 * (a rewind, a prompt taken back): it goes again by reference, never uploaded
 * twice, since the composer holds no bytes for it.
 */
export interface KeptFile {
  kept: Attachment;
}

/** A file as the composer sends it: new bytes to upload, or one the session keeps. */
export type SentFile = ComposerFile | KeptFile;

/**
 * A file the chat asks to see: one a message of the session was sent with, by
 * its hash, or one still on the composer, which has its bytes.
 */
export type OpenableFile = { name: string; kind: AttachmentKind; sha256: string } | ComposerFile;

/** One message of the shared planner queue; `own` marks this client's. */
export interface SharedPrompt {
  id: string;
  text: string;
  own: boolean;
  /** The files it was sent with, by name: a Send now takes only as many messages as the cap on a message's files allows. */
  attachments?: AttachedName[];
}

/**
 * The plan and its run only. Whether a planner turn is out is not here: that
 * is `plannerTurn`, so a run started or stopped inside a turn leaves it open.
 */
export type ChatState = 'empty' | 'planDraft' | 'approved';

export type SystemCommand = 'cancel' | 'cancelResume' | 'cancelPlannerResend' | 'retryPlannerCompaction' | 'resumeNow' | 'skip' | 'retry' | 'forceStart' | 'runTask' | 'markComplete' | 'markIncomplete' | 'revertTask' | 'stopExecution' | 'executePlan';

/** One field edit from a task card; core owns it, with the not-started precondition it carries. */
export type TaskEdit = CardEdit;

/**
 * What a box gave up to send and did not get through, handed back to it: a task
 * card's message, a task's edited prompt, or the new task form. Nothing is sent
 * again by itself, since a call that was lost may have arrived.
 */
export type UnsentWords =
  /** `refused` says why: the box shows it, since it is no error of the planner's. */
  | { box: 'message'; taskId: string; text: string; refused?: string }
  | { box: 'prompt'; taskId: string; text: string }
  | { box: 'newTask'; draft: TaskDraft };

/** A hand-written task from the add form: only what a user can fill in. */
export interface TaskDraft {
  title: string;
  prompt?: string;
  assignedRunner?: string;
  assignedModel?: TaskModelAssignment;
  taskMode?: string;
  dependencies: string[];
}

export type IsolationActionKind = 'reviewDiff' | 'merge' | 'discard' | 'cleanup' | 'resolveConflict';

/**
 * What changed in the host's conversation view since the last patch: the ids
 * of every block in order, and the blocks that are new or changed. A block
 * absent from `order` is gone. See `ConversationViewHost` for why the host
 * sends patches rather than the whole view.
 */
export interface ConversationPatch {
  type: 'conversationPatch';
  order: readonly string[];
  changed: readonly DisplayBlock[];
  /**
   * The view was replaced (a reset, a reload): ids are numbered
   * afresh, so one the webview kept may name a different block now.
   */
  replaced?: true;
}

/** A person's answer to a question held by a task in a child plan: its text echoed as read, so a later one is not answered (ADR-0055 D20). */
export interface ChildCheckpointAnswer {
  /** This answer's own identity, which its `checkpointResult` names back. */
  answerId: string;
  childId: string;
  taskId: string;
  question: string;
  answer: CheckpointAnswerKind;
  /** A rejection's reason, or the person's own words. */
  reason?: string;
}

/** One answer to an escalation (ADR-0053); `requestId` is what the host's `escalationAnswered` replies to. */
export interface EscalationAnswer {
  requestId: string;
  id: string;
  option: string;
  note?: string;
  confirmed?: true;
}

export type WebviewToHost =
  | { type: 'refreshChildren' }
  /** `taskId`: the task of it to land on, such as the one whose question a person is sent to. */
  | { type: 'openChild'; childId: string; taskId?: string }
  /** One page of the plans below the root, or below the plan at `under`, answered by the `treePage` that names the request. */
  | { type: 'readTree'; requestId: string; under?: string; from: number }
  | { type: 'closeChild' }
  | { type: 'messageChild'; childId: string; text: string }
  | ({ type: 'answerChildCheckpoint' } & ChildCheckpointAnswer)
  | { type: 'openChildTaskLog'; childId: string; taskId: string }
  /** Stop one task of the child plan that holds it; the host asks first where a plan stands below that task. */
  | { type: 'stopChildTask'; childId: string; taskId: string }
  /** Stop a child plan with every plan below it; the host asks first. */
  | { type: 'stopChildPlan'; childId: string }
  | { type: 'getTaskCommands'; taskId: string }
  | { type: 'invokeTaskCommand'; taskId: string; name: string; args: string }
  /** Chat input: a message for the planner, or a slash command. */
  | {
      type: 'sendMessage';
      text: string;
      runners?: RunnerId[];
      /** The user typed it, so the conversation shows it as theirs; a button's message is not echoed. */
      typed?: boolean;
      /** Try Again's: the message of a turn that failed, sent as it was, and shown already. */
      again?: boolean;
      /** The files pasted or dropped with it, or given back to the composer; with any, `text` may be empty. */
      attachments?: SentFile[];
    }
  | { type: 'sendSystemCommand'; command: SystemCommand; taskId?: string; requestId?: number }
  // `revision`: the plan the edit was made on, which a host sharing the session
  // refuses once it has changed (ADR-0084 M8).
  | { type: 'editTask'; taskId: string; edit: TaskEdit; revision?: string }
  /** Asks the host to remove a task; the host confirms first, naming what depends on it. */
  | { type: 'removeTask'; taskId: string; revision?: string }
  | { type: 'addTask'; draft: TaskDraft; revision?: string }
  /** Remove a message from the queue every client of the session shares, whoever queued it. */
  | { type: 'unqueuePrompt'; id: string; toComposer: boolean }
  /** The user's answer to a task paused at a checkpoint; a rejection resumes the agent with the reason. A delegated task's approval may carry words and a raise of its budget (ADR-0056 M5, M8). */
  | { type: 'answerCheckpoint'; /** This answer's own identity, which its `checkpointResult` names back. */ answerId: string; taskId: string; approved: boolean; /** `reason` is the person's own answer, neither a yes nor a no. */ reply?: true; reason?: string; raiseTokens?: number; /** The one the person was shown: the answer lands on no other. */ question?: string }
  /** A user message to a structured task (ADR-0018): queued behind its turn, or delivered at once if it waits for input. */
  | { type: 'sendTaskMessage'; taskId: string; text: string }
  /** Take back a message still queued behind a structured task's turn. */
  | { type: 'removeQueuedTaskMessage'; taskId: string; id: string }
  /** Force send (ADR-0023, F1): interrupt the task's running turn and deliver `text` next, ahead of anything queued. */
  | { type: 'sendTaskMessageNow'; taskId: string; text: string }
  /** Force send a message still queued behind a structured task's turn. */
  | { type: 'sendQueuedTaskMessageNow'; taskId: string; id: string }
  /** Stop a structured task's running turn; the task then waits for input. */
  | { type: 'interruptTask'; taskId: string }
  /**
   * The user answered an in-chat approval card. The id is the request's, so the
   * host resolves the same prompt any other surface would.
   */
  | { type: 'resolveApproval'; id: string; granted: boolean }
  /**
   * A prompt typed while the planner answers. The host holds it and sends it
   * when the turn ends — or at once, if the turn ended before this arrived.
   */
  | { type: 'holdPrompt'; text: string; attachments?: SentFile[] }
  /**
   * Take back the newest queued prompt. With `toComposer`, the composer was
   * empty and the host answers with `promptUnsent` to fill it; otherwise the
   * prompt is discarded.
   */
  | { type: 'unsendPrompt'; toComposer: boolean }
  /**
   * Send now (ADR-0023, F5): stop the planner turn in flight and answer, in
   * the turn that replaces it, everything held glued in the order typed with
   * `text` last. `text` is the composer's and may be empty. With no turn
   * running it is a plain send.
   */
  | { type: 'sendMessageNow'; text: string; attachments?: SentFile[] }
  /** Remove attachments: delete every file the session's messages were sent with, leaving each one's name in its message. */
  | { type: 'removeAttachments' }
  /** A picture a message was sent with, small, answered by the `attachmentPicture` of that hash. */
  | { type: 'lookAtAttachment'; sha256: string }
  /** Show an attached file in the host's own preview. */
  | { type: 'openAttachment'; file: OpenableFile }
  | { type: 'ready' }
  /** The user's answer to an escalation in the inbox; the host asks the Session and replies with `escalationAnswered`. */
  | ({ type: 'answerEscalation' } & EscalationAnswer)
  /**
   * Detect coding agents and re-discover models: a per-task model dropdown
   * opened, so a stale or degraded catalog self-heals, or a
   * no-planner error's Try Again, for an agent installed since the last look.
   */
  /** `rediscover` is the user asking (Try Again, a Retry), not a picker opening: every runner is asked again. */
  | { type: 'refreshModels'; rediscover?: boolean }
  /** The first screen waits for an agent installed or signed in outside the view: ask every agent quietly, and draw the planners only if one changed. */
  | { type: 'lookForAgents' }
  /** Open an https page in the user's browser, such as an agent's install guide: a desktop window does not follow a link itself. */
  | { type: 'openLink'; url: string }
  | { type: 'stopResearch' }
  | { type: 'newSession' }
  /** The empty screen came up: what this folder's last session was, answered with `lastGoal`. */
  | { type: 'readLastGoal' }
  /** Open a saved session of this folder, as a pick from its list does. */
  | { type: 'openSession'; sessionId: string }
  /** A notice the webview raised (a task action, the watchdog) — the conversation belongs to the host. */
  | { type: 'addNote'; text: string }
  /** Open (or focus) the on-demand task-log tab for a structured task (ADR-0018, V1). */
  | { type: 'openTaskLog'; taskId: string }
  /** Open a workspace-relative file Ordewell kept, such as a handoff's saved patch (ADR-0050). */
  | { type: 'openFile'; path: string }
  /** The plan dock's dragged height in px, saved on release so every later session opens at it. */
  | { type: 'setPlanDockHeight'; height: number }
  /**
   * A Runners pill clicked: save the runner on or off in the open session's
   * list (ADR-0086), then re-send the runner list. It names the state
   * wanted, so a repeated or stale click can never flip a newer choice back;
   * `requestId` is what the host's `runnerChoiceSaved` answers.
   */
  | { type: 'setRunnerEnabled'; runnerId: RunnerId; enabled: boolean; requestId: string }
  /** The note on subplanners is about to be seen (ADR-0055 D22): answered by `subplannerNoteClaimed`, whether to show it. */
  | { type: 'claimSubplannerNote'; runners: RunnerId[]; requestId: string }
  /**
   * Who plans (ADR-0009) — a vendor provider id or one of the harness planners.
   * `requestId` is what the host's `plannerChoiceSaved` answers.
   */
  | { type: 'setPlanner'; provider: string; requestId: string }
  /** The planner's own model and thinking effort, a pair so neither can outlive the other, with the planner they were listed for: a model is that planner's alone (ADR-0009). */
  | { type: 'setPlannerModel'; modelId: string; effort?: string; provider?: string }
  /**
   * One setting changed in the Settings panel's Run block (ADR-0030). The host
   * validates and asks before Act, autorun or delegation; it answers with `setRunSettings`
   * either way, so a declined change shows its old value again.
   */
  | { type: 'changeSettings'; change: SettingsChange }
  /**
   * An action on an isolated run, from a task's conflict indicator or the
   * handoff card. Reviewing, merging, discarding and cleaning up are all
   * asymmetric operations the host alone can confirm and perform.
   */
  | { type: 'isolationAction'; action: IsolationActionKind; taskId?: string }
  /**
   * Sign a coding agent in with its own login, in a real terminal: the flows
   * are interactive. A runner names that agent; absent means the active planner.
   */
  | { type: 'loginPlanner'; runner?: string };

/** One change from the Settings panel's Run block: Full/Guarded, run settings (ADR-0030) or the parallel limit. */
export interface SettingsChange {
  autonomous?: boolean;
  run?: Partial<GlobalRunSettings>;
  maxParallel?: number;
  traces?: Partial<import('@ordewell/core').TraceSettings>;
}

export type HostToWebview =
  /** Answers `lookAtAttachment`, always: no `picture` where there is none, or it could not be read. */
  | { type: 'attachmentPicture'; sha256: string; picture?: { mime: string; data: string } }
  | { type: 'children'; children: ChildPlanEntry[]; rootId: string }
  /**
   * A child plan was asked for, by any surface of this host: the views that
   * follow are wanted, also by a chat that had left the last one. A host with
   * one chat need not send it.
   */
  | { type: 'childOpening'; childId: string; taskId?: string }
  | { type: 'treePage'; requestId: string; view: TreeOverview }
  | { type: 'treePage'; requestId: string; view?: undefined; error: string }
  | { type: 'childView'; view: ChildPlanView }
  | { type: 'childClosed' }
  | { type: 'childConversation'; childId: string; message: ConversationPatch }
  | { type: 'childMessageResult'; childId: string; status?: 'queued' | 'woken'; error?: string }
  /** `taskId`: the one task of it the news is about, for a tab that shows that task alone. */
  | { type: 'childNotice'; childId: string; taskId?: string; message: string }
  | { type: 'taskCommands'; taskId: string; commands: readonly RunnerCommand[] }
  | ({ type: 'wordsBack' } & UnsentWords)
  | { type: 'setState'; state: ChatState }
  | ConversationPatch
  /**
   * A planner turn opened or closed: what turns a send into a hold, and Esc
   * into unsend or stop. `startedAt` (ISO) dates an open one for its elapsed
   * time (#81); an older daemon sends none.
   */
  | { type: 'plannerTurn'; active: boolean; startedAt?: string }
  /** The planner is working without producing anything visible; keeps the webview's watchdog quiet. */
  | { type: 'plannerLiveness' }
  /** A planner turn waits on the probe for coding agents (ADR-0009), or nothing does any longer. */
  | { type: 'plannerDetection'; waiting: boolean }
  /**
   * The open turn itself produced something: an event carrying its turn id.
   * Unlike liveness, which names no turn, this says the turn is still out, so
   * a webview whose watchdog gave up on it locks the composer again.
   */
  | { type: 'plannerTurnAlive' }
  | { type: 'planUpdated'; plan: SurfacePlan }
  /**
   * The run as the host folded every session event: each task's plan fields and
   * what the status stream said, the run's merge view, usage, run settings,
   * handoff and last Merge all result. One message per change — the webview
   * mirrors it, and a late joiner is sent `Session.runSnapshot()` through this
   * same message.
   */
  | { type: 'runView'; view: RunView }
  /** The seam refused a checkpoint answer, so the question still waits: the card comes back with its words. */
  /** What became of one answer, at the root or in a child: taken with no `error`, refused with one. */
  | { type: 'checkpointResult'; answerId: string; error?: string }
  /**
   * What the scheduler is doing after an Execute settled: the authoritative
   * word that ends the webview's own "Starting…" and starts the run's real
   * state. `requestId` is the Execute that asked, so a reply that outlives the
   * session it belonged to is dropped.
   */
  | { type: 'runActivity'; activity: RunActivity; requestId?: number }
  /** A merge has just landed. For a view that does not draw the conversation, where the merge's own line is. */
  | { type: 'merged' }
  /**
   * The Session's verdict on one `answerEscalation`, in its own words when it
   * refused. A refusal is shown by the inbox, not as a toast: the entry it
   * names has usually left the list by the time it arrives.
   */
  | { type: 'escalationAnswered'; requestId: string; id: string; ok: true }
  /** `heldBy`: a Merge all it stopped was held by the user's checkout, so a surface that can clear that offers to. */
  | { type: 'escalationAnswered'; requestId: string; id: string; ok: false; message: string; heldBy?: IsolationMergeBlock[] }
  | { type: 'taskOutput'; taskId: string; text: string }
  /** The queued prompts the host is holding for the next planner turn, oldest first. */
  | { type: 'heldPrompts'; prompts: PromptHold }
  /** The planner queue every client of the session shares, oldest first (ADR-0084 M8). */
  | { type: 'sharedQueue'; queue: SharedPrompt[] }
  /**
   * Queued text the host gave back, to go above whatever is in the input, with
   * the files it was sent with: the session keeps them already, so the
   * composer sends them again as they are (see {@link KeptFile}).
   */
  | { type: 'promptUnsent'; text: string; attachments?: Attachment[] }
  /**
   * The host sent what was held as the next turn's message, as the user's own
   * send would: what the turn before it failed with, and its Try Again, are over.
   */
  | { type: 'heldPromptsSent' }
  /**
   * `code` names an error whose way out is detecting again: no planner was
   * ready for the goal. `resend` is the message whose planner turn failed, which
   * Try Again sends again. `signIn` is the agent the failure itself names as
   * signed out, with its ways in, so the error offers that agent's sign-in and
   * never the planner picked since (ADR-0052). `connection_lost`: the way to the
   * daemon went under a call, whose words are back in the composer or which may
   * have been done, so nothing here offers to send it again; `mayBeDone` says it was the second.
   */
  | { type: 'showError'; error: string; code?: 'planner_not_ready' | 'connection_lost'; mayBeDone?: true; resend?: string; signIn?: RunnerSignIn }
  | { type: 'setModels'; models: DiscoveredModel[] }
  /** `platform`: the `process.platform` the host runs its agents on; absent from a daemon that predates it. */
  | { type: 'setRunners'; runners: RunnerMeta[]; platform?: string }
  /**
   * The answer to one `setRunnerEnabled`, saved, refused or failed: `enabled`
   * is what the session's list holds for that runner now. Only this settles a
   * pill click; a runner list names no request, so one that discovery began
   * before the save can neither settle the click nor undo it.
   */
  | { type: 'runnerChoiceSaved'; requestId: string; runnerId: RunnerId; enabled: boolean }
  /**
   * The answer to one `setPlanner`, saved, refused or failed, sent once the
   * planner state and model catalog it led to have been sent. Only this
   * settles a planner pill click: a planner state names no request, so one
   * from a detection that began before the save cannot settle it.
   */
  | { type: 'plannerChoiceSaved'; requestId: string }
  /** The remembered plan dock height in px; absent until the user first drags it. */
  | { type: 'planDockHeight'; height?: number }
  /** The user's autonomy level, run settings (ADR-0030) and parallel limit, sent on ready and after each change. */
  /**
   * `delegationOffered`: whether this build offers delegation, which only the host can read (ADR-0055 D21).
   * `delegationPending`: a change of it waits for the user's next message to reach the planner.
   */
  | { type: 'setRunSettings'; autonomous: boolean; run: GlobalRunSettings; maxParallel: number; traces?: import('@ordewell/core').TraceSettings; delegationOffered?: boolean; delegationPending?: boolean }
  /** `/settings`: open the Settings panel at its Run block. */
  | { type: 'openSettings' }
  /** Answers `claimSubplannerNote`: whether to show the note now. */
  | { type: 'subplannerNoteClaimed'; requestId: string; show: boolean }
  /** Discovered skills (global ~/.ordewell/skills/ + workspace .ordewell/skills/, global wins over workspace) for the /skill-name suggestion dropdown. */
  | { type: 'setSkills'; skills: { name: string; description: string; appliesTo?: 'planner' | 'task'; userOnly?: true }[] }
  /** Every `applies-to: task` skill, user-only ones included: what a task card's skill chips can attach. */
  | { type: 'setTaskSkills'; skills: { name: string; description: string }[] }
  | { type: 'setConfiguredProviders'; providers: AiProvider[] }
  | { type: 'setModelOptions'; modelOptions: ModelOption[] }
  /** The per-runner model allowlist, sent on ready and after each change: what a task card flags a model against. */
  | { type: 'setModelAllowlist'; allowlist: Record<string, string[]> }
  | { type: 'setModelsByRunner'; modelsByRunner: Partial<Record<RunnerId, DiscoveredModel[]>> }
  /**
   * The login a `loginPlanner` asked for has ended, so the webview clears its
   * pending state. `runner` is the agent the host actually signed in — the
   * resolved one, even when the request named none — and `message` is the short
   * reason a sign-in did not finish, shown inline.
   */
  | { type: 'plannerLoginEnded'; runner?: string; ok: boolean; message?: string }
  /** `notice` is the one line the runner list shows while a runner's modes are off on this host, and the page that explains it. */
  | { type: 'setModesByRunner'; modesByRunner: Record<string, RunnerModeMeta[]>; notice?: { line: string; docs: string } | null }
  | { type: 'setModelConfig'; modelConfig: { orchestrator: string; orchestratorProvider?: string } }
  /**
   * `unusedPlanningKey` names the vendor whose key the host found but does
   * not plan with, because the coding agent it detected plans (ADR-0076); the
   * first screen says so once. Absent when the user named the planner.
   */
  | { type: 'setPlannerBackends'; backends: PlannerBackend[]; provider: string; runner?: string; effort?: string; unusedPlanningKey?: AiProvider }
  /**
   * Where the host's detection of the coding agents stands: under way, or
   * failed with why, which the chat shows with a Retry (`refreshModels`) in
   * place of "Detecting coding agents…". A runner or planner list ends it.
   */
  | { type: 'agentDetection'; state: 'detecting' | 'failed'; error?: string }
  /** A pending catalog is not an empty catalog, even when the runner list has already arrived. */
  | { type: 'modelDiscovery'; state: 'loading' | 'ready' | 'failed'; error?: string }
  /**
   * `errors`: each API provider whose model list failed, in plain words for a
   * sentence that names it. `stale`: for one of them whose last good list is
   * offered meanwhile, when that list was loaded (ms since the epoch).
   */
  | { type: 'setModelDiscoveryErrors'; errors: Record<string, string>; stale?: Record<string, number>; runnerErrors?: Record<string, string>; plannerErrors?: Record<string, string> }
  /**
   * A session was (re)loaded: the webview drops the previous session's plan,
   * task output, isolation and any stuck busy state. The conversation itself
   * arrives as a `conversationPatch`. `loading`: its plan is still to come,
   * and until then nobody knows whether a run is under way.
   */
  | { type: 'restoreChat'; loading?: boolean }
  /**
   * Every installed runner's account limits as the host's monitor last read
   * them, sent on each change and on ready. Live account data: it outlives a
   * restored or new session, and is never part of the planner's usage.
   */
  | { type: 'accountLimits'; limits: readonly AccountLimitSnapshot[] }
  /**
   * What the workspace's repositories and branches say about isolated worktrees,
   * read now. `null` is "being read": sent when the answer shown belongs to a
   * workspace or a webview that is gone, so an old branch is never shown as
   * current. A read that failed arrives as a `failed` preview, never as null.
   */
  | { type: 'isolationPreview'; preview: IsolationPreview | null }
  /** The session of this folder changed last, for the empty screen; null where there is none, or it cannot be read. */
  | { type: 'lastGoal'; last: LastGoal | null };
