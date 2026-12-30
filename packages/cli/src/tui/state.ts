import type { ConnectedMachine, SessionPlannerActivity, SessionRunActivity, LastGoal, PlanListFilter } from '@ordewell/core';
import { taskPlacement, typedRunnerModelId, exampleGoalsFor } from '@ordewell/core/plan-utils';
import { DEFAULT_DAEMON_PORT, DEFAULT_MAX_PARALLEL, EMPTY_CONVERSATION, TERMINAL_UI_SIGN_IN, describeRunnerSignIn, signInOfVerdict, type AccountsResponse, EMPTY_HOLD, EMPTY_RUN, NO_TURN, RUN_SETTINGS_DEFAULTS, isTaskRunning, logContinues, logResumes, taskRef, taskRefOf, titledTaskRef, titledTaskRefOf, type AccountLimitSnapshot, type GlobalRunSettings, type OverrideDirection, type TaskStatus, type AttemptUsage, type AiProvider, type ApprovalBlock, type AwaitingReason, type ChildPlanEntry, type TreePlanRow, type ConversationView, type DecisionRecordEntry, type HandoffDigest, type IsolationHandoff, type IsolationLandedTask, type IsolationPreview, type PromptHold, type QueuedTaskMessage, type RunTask, type RunView, type SessionHolder, type SkipOrigin, type SupervisorLevel, type TaskIsolation, type TaskLogFollow, type TaskType, type TurnGate } from '@ordewell/core';
import type { PlannerPulse } from './plannerPulse';
import type { ComposerFile } from './attachFiles';
import { emptyEditor, type EditorState } from './editor';
import type { RunnersResponse } from '../apiClient';
import type { SaveSettingsEffect } from './reducers/settings';
import type { MergeYes } from './reducers/shared';
import type { StepperState } from './reducers/stepper';

export type RunStatus = 'idle' | 'starting' | 'executing';

/** A planner as picked: a blank or absent model or effort is left for the daemon to resolve. */
export interface PickedPlanner {
  provider: string;
  model?: string;
  effort?: string;
}

/**
 * This surface's own planner call: a turn, a /compact, or none. Apart from
 * `status` because the two overlap — a prompt sent mid-run, a run autorun
 * starts inside the turn that landed its plan — and neither may end the other.
 * `awaiting` is a call whose reply was lost in transit: the daemon runs a turn
 * to its end whether or not anyone waits, so the turn is neither failed nor
 * over until the daemon says so. `compacting` is a compaction this surface did
 * not ask for — the planner's own, another surface's, or one already running
 * when the session was adopted: it has no call here to settle it, so the
 * compaction's end event does (ADR-0017). `joined` is a turn the daemon was
 * running when the session was adopted: no call here will return its plan, so
 * the turn's own end on the stream settles it.
 */
export type PlannerStatus = 'idle' | 'planning' | 'condensing' | 'compacting' | 'awaiting' | 'joined';

export interface TaskView {
  /** An attempt of it has started: its chat exists from then on. Absent on a task never run. */
  attempted?: boolean;
  attemptUsage?: AttemptUsage[];
  id: string;
  order: number;
  title: string;
  description?: string;
  prompt?: string;
  /** What a delegated task's child plan must achieve, in place of a prompt (ADR-0055 D1). */
  goal?: string;
  /** A delegated task's row: its child's tasks, what it used, a Stop still winding down (ADR-0055 D20). */
  delegation?: RunTask['delegation'];
  type: TaskType;
  status: string;
  /** Advisory silence timestamp from VerdictEngine — set while the task's runner has gone quiet. */
  idleSince?: string | null;
  /** What its runner reported through `task_complete`, received while the attempt winds down (ADR-0018, L1). */
  completionReceived?: RunTask['completionReceived'];
  /** Which spawn of its starting runner waits for Ordewell's tools to connect (ADR-0025). */
  attaching?: RunTask['attaching'];
  /** Its running attempt's last running-long flag (ADR-0018 W1): advice the row shows, never a status. */
  runningLong?: RunTask['runningLong'];
  dependencies: string[];
  assignedRunner?: string;
  taskMode?: string;
  assignedModel?: {
    modelId: string;
    modelLabel: string;
    thinkingEffort?: string;
    availableVariants?: string[];
  };
  /** Absent until the daemon reports a task's isolation; quiet in the pane unless there is a conflict. */
  isolation?: TaskIsolationView;
  /** What an `awaiting_user` task waits on, when the daemon saved why. */
  awaitingReason?: AwaitingReason;
  /** When a task paused on a usage limit resumes on its own (ISO time); absent when it waits for a manual retry. */
  resumeAt?: string;
  /** Why a `skipped` task was skipped; absent when no reason was given. */
  skipReason?: string;
  /** Who skipped a `skipped` task; read by the loop rules (ADR-0045 L7). */
  skipOrigin?: SkipOrigin;
  /** The tasks it redoes, by id (ADR-0053): their rows say so while it is still to pass. */
  replaces?: string[];
  /** Held after a revert (ADR-0054): its row says who redoes it. */
  reverted?: true;
  /** The whole question of the checkpoint the task waits at, while it does. */
  checkpoint?: string;
  /** Asked at the person's own token limit for a subplanner: Continue or Stop here, and nothing typed goes with either (ADR-0056 M5). */
  atLimit?: true;
  /** A finished structured task the daemon can continue in its saved session (ADR-0018, K1). */
  continuable?: boolean;
  /** How many of its runner's tool requests wait for an answer (ADR-0018, A1); absent when none do. */
  awaitingApproval?: number;
  /** Added after the user approved the plan, so the scheduler leaves it for them (ADR-0035). */
  waitsForApproval?: boolean;
  /** Why it is held out of the scheduler; absent when it is not held. */
  holdReason?: string;
  /** What it is ready to start but for, in a tree of plans (ADR-0056 M5). */
  roomWait?: 'budget' | 'place';
  /** A loop's check between rounds that nothing will run (ADR-0045 L5). */
  loopStranded?: boolean;
  /** An ops task (ADR-0020): it runs in the user's checkout, never a worktree. */
  ops?: boolean;
  /** A research task (ADR-0037): its report goes to the planner and wakes it. */
  research?: boolean;
  /** What its latest attempt handed over (ADR-0047), as the plan keeps it: summary, digest findings and artifacts. */
  handoff?: HandoffDigest;
  /** A script task's body (ADR-0035): argument vectors run in order, or one script. Kept raw: the pane shows it with unseen characters spelled out. */
  commands?: string[][];
  script?: string;
  /** A script task's time limit; absent where it takes the default. */
  timeoutMs?: number;
  /** Set on a loop's check (ADR-0045): its body, by task id, and how many rounds it may run. */
  loop?: { body: string[]; maxRounds: number };
  /** The round of the check's latest run, past its first. */
  loopRound?: number;
  /** What a check's evidence said, so the pane can tell a check between rounds from one that failed outright (ADR-0045 L2). */
  verdict?: { outcome: string; reported?: string };
  /** Task skills attached by name, put in the runner's prompt at spawn. */
  skills?: string[];
  /** Set on a task an Act supervisor added during a run (ADR-0029). */
  addedBy?: 'supervisor';
  /** The ancestors whose work must be merged into the user's branch before this task can go on (ADR-0020). */
  mergeGate?: string[];
  /** The ancestors, by title, a force start went past the merge gate of. */
  forcedPastGate?: string[];
  /** Child tasks, recursively shaped the same way; absent until populated by `toTaskView`. */
  subtasks?: TaskView[];
}

/**
 * The isolation view a surface shows, in core's own shape (ADR-0013): a mark
 * per task the run touched, and the handoff, read from a live status update or
 * from the saved plan by `isolationViewOfPlan`. The CLI names them for its own
 * callers; none of the values is re-declared here.
 */
export type TaskIsolationView = TaskIsolation;
export type LandedTaskView = IsolationLandedTask;
export type HandoffView = IsolationHandoff;

/**
 * Landed work not yet in the user's branch, including a possible merge gate.
 */
export interface RunMergeView {
  waitingAtGate: boolean;
  paused: boolean;
  handoff: HandoffView;
}

/** One mode a runner's manifest declares, as the mode picker offers it. */
export interface ModeView {
  id: string;
  label: string;
  description?: string;
  /** Tagged `autonomous: true` on the manifest — runs without permission prompts. */
  autonomous?: boolean;
  /** Why this host cannot run the mode (a failed probe); it is listed, never assignable. */
  unavailable?: string;
}

export interface SkillChoiceView {
  name: string;
  description: string;
}

/** A user message `/rewind` can land just before — `index` is its transcript position. */
export interface RewindTargetView {
  index: number;
  preview: string;
  /** The whole message, for the confirmation to quote — `preview` is one clipped line. */
  content: string;
  timestamp: string;
}

/** Runner ids toggled, and whether each was switched on. */
export type PickedRunners = Record<string, boolean>;

/** The daemon's runner row, as `getRunners` hands it over — auth included, never restated. */
export type RunnerView = RunnersResponse['runners'][number];

/** What a runner's row says about its sign-in, in the terminal UI's commands, or null (ADR-0052). */
export function runnerSignInLine(row: RunnerView): string | null {
  const signIn = signInOfVerdict(row.id, row.name, row.auth);
  return row.auth ? describeRunnerSignIn({ state: row.auth.state, ...(signIn ? { signIn } : {}) }, TERMINAL_UI_SIGN_IN) : null;
}

/**
 * Only a runner's own signed-out verdict, with a way in, raises an alarm:
 * `unknown` must never read as one, and a verdict with no way in has nowhere
 * to send the user (ADR-0052).
 */
export function signedOutWithWayIn(row: RunnerView): boolean {
  return row.auth?.state === 'signed-out' && runnerSignInLine(row) !== null;
}

export interface SessionView {
  id: string;
  goal: string;
  taskCount: number;
  status: string;
  createdAt: string;
  run?: SessionRunActivity;
  planner?: SessionPlannerActivity;
  /** The other machines on it as the list said, on the machine doing the work (ADR-0084 M9). */
  connected?: readonly ConnectedMachine[];
  /** What its data dir holds on disk, as the daemon measured it; absent from a daemon older than that. */
  dataBytes?: number;
  /** The live host that has it open, when that is not this daemon: a delete is refused while its run is at work there. */
  heldBy?: SessionHolder;
}

export interface ModelView {
  id: string;
  label: string;
  provider: string;
  /** The vendor serving a planner catalog row, which only that vendor's planner is offered (ADR-0009). */
  apiProvider?: AiProvider;
  /** The lab that made a vendor's model, where the vendor serving it is another (OpenRouter's Anthropic). */
  lab?: string;
  pricing?: string;
  variants?: { id: string; label: string }[];
  /** Executor runners that exposed this model during discovery. */
  runners?: string[];
  /** Why each runner's planner cannot start on it, keyed by runner id; its tasks can. */
  plannerRefusals?: Record<string, string>;
  /** Each runner's own effort levels for it, keyed by runner id: two runners listing one id may offer different ones. */
  variantsByRunner?: Record<string, { id: string; label: string }[]>;
}

export interface PickerItem {
  id: string;
  label: string;
  detail?: string;
  /** The detail a terminal too short for the whole list shows instead: what `?` explains in full, say. */
  shortDetail?: string;
  selected?: boolean;
  /** The row an id typed in the filter becomes: no list holds it, and the runner checks it when it starts (#483). */
  typed?: true;
  /**
   * Shown but not choosable — a coding agent whose CLI isn't installed, say.
   * Listing it with the reason beats hiding it: "why isn't Codex here?" is a
   * worse question than "Codex — not installed".
   */
  disabled?: boolean;
  /**
   * Needs attention but is still choosable: a signed-out agent can be picked
   * and will ask for its own login before planning. Distinct from `disabled`,
   * which cannot be chosen at all.
   */
  warn?: boolean;
  /**
   * A new pick of this row is refused with these words, its way back in: a
   * blocked runner (ADR-0052). Enter, or ticking it on, says them instead.
   */
  refusal?: string;
}

/** What the runtime should do with the item(s) the user picks. */
export type PickerAction =
  | { kind: 'set-key' }
  | { kind: 'load-session' }
  | { kind: 'delete-session' }
  | { kind: 'rewind' }
  | { kind: 'isolation-blocked' }
  | { kind: 'set-runners' }
  /** `/planner` while nothing can plan: choosing an agent says how to install it. */
  | { kind: 'install-agent' }
  /** `/accounts`: choosing an account opens what can be done with it, or adds one for that agent (ADR-0082). */
  | { kind: 'accounts' }
  | { kind: 'account'; runnerId: string }
  | { kind: 'choose-allowlist-runner' }
  | { kind: 'set-allowlist'; runner: string }
  | { kind: 'set-task-runner'; taskId: string }
  | { kind: 'set-task-model'; taskId: string }
  | { kind: 'set-task-effort'; taskId: string }
  | { kind: 'set-task-mode'; taskId: string }
  | { kind: 'set-task-deps'; taskId: string }
  | { kind: 'set-task-skills'; taskId: string }
  /** The escalation inbox: choosing a row opens that escalation's answers (ADR-0053). */
  | { kind: 'inbox' }
  | { kind: 'inbox-answer'; escalationId: string }
  /** `/remote` while machines are connected: choosing one asks before disconnecting it. */
  | { kind: 'connected' };

/** One message of the planner queue the daemon holds. */
export interface SharedPrompt {
  id: string;
  text: string;
  own: boolean;
  /** The files it was sent with, which the session keeps: a Send now that takes it and is refused gives them back. */
  files?: readonly ComposerFile[];
}

export interface PickerState {
  title: string;
  hint?: string;
  items: PickerItem[];
  filter: string;
  index: number;
  /** Multi-select pickers toggle with space and confirm the whole set on enter. */
  multi: boolean;
  chosen: string[];
  /**
   * A long list (models, sessions) narrows as the user types. A short fixed
   * one is numbered instead and a digit picks its row — the two can't share,
   * because model names contain digits.
   */
  filterable: boolean;
  /** What is typed in the filter is offered as a model id of its own, after the rows it matches. */
  typed?: boolean;
  /** The runner an id typed there is for: a provider runner starts only `<provider>:<model>`, so the id is joined to its own. */
  typedRunner?: string;
  /** What each choice does, read on `?` (an escalation's guide, #505): absent, the picker has nothing to explain. */
  explain?: PickerExplain;
  action: PickerAction;
}

/** A picker's explanation: its lines, drawn in place of the rows while `open`. */
export interface PickerExplain {
  /** One paragraph each; `lead` is the bullet or heading word the paragraph hangs from. */
  lines: { lead?: string; text: string }[];
  open: boolean;
  /** The first line in view, when the lines do not fit. */
  scroll?: number;
}

/**
 * The rows a picker currently offers. Lives with `PickerState` rather than in
 * the reducer: the renderer needs the same list to paint and to keep the
 * highlight on screen, and importing it from the reducer pointed the render
 * layer back at the layer that drives it.
 */
export function visibleItems(picker: PickerState): PickerItem[] {
  return matchingItems(picker.items, picker.filter, picker.typed ? (text) => typedRunnerModelId(picker.typedRunner ?? '', text) : undefined);
}

/** `items` narrowed to what `filter` matches — the rule every filterable list shares. */
export function matchingItems(items: PickerItem[], text: string, typed?: (text: string) => string): PickerItem[] {
  const filter = text.trim().toLowerCase();
  if (!filter) return items;
  // `detail` carries the provider name, so typing e.g. "openrouter" narrows to
  // that provider's models alongside id/label matches.
  const matching = items.filter(
    (i) =>
      i.id.toLowerCase().includes(filter) ||
      i.label.toLowerCase().includes(filter) ||
      (i.detail ?? '').toLowerCase().includes(filter),
  );
  // Last, so Enter on the first match still picks the listed model, and the only row where nothing matches.
  const id = typed?.(text.trim());
  return id && !items.some((i) => i.id === id)
    ? [...matching, { id, label: `Use "${text.trim()}"`, detail: 'typed by hand: the runner checks it when it starts', typed: true }]
    : matching;
}

/** A planner approval prompt awaiting a yes/no. Mirrors the daemon's SessionMessage. */
export interface ApprovalRequestView {
  id: string;
  kind: 'external_path' | 'shell_command' | 'url_fetch' | 'web_search' | 'mcp_tool' | 'mcp_server' | 'task_start';
  subject: string;
  scope: string;
  detail?: string;
  /** What a script task runs, verbatim, for a start the user is asked to approve (ADR-0035). */
  body?: string;
}

export type Overlay =
  | { kind: 'help'; scroll?: number; sheet?: 'commands' | 'keys' }
  /** The planner's decision record (ADR-0067), read-only; `all` also lists what was superseded or retired. */
  | { kind: 'record'; scroll?: number; all?: boolean }
  /** `scroll` is how far into the request's `body` the card is read, when the body does not fit. */
  | { kind: 'approval'; request: ApprovalRequestView; scroll?: number }
  | { kind: 'picker'; picker: PickerState }
  | { kind: 'stepper'; stepper: StepperState }
  /**
   * The end-of-run handoff. `index` is the highlighted action; `diff` replaces
   * the action list while the integration branch's diff is being read.
   */
  | { kind: 'handoff'; index: number; diff: { lines: string[]; scroll: number } | null }
  | { kind: 'prompt'; title: string; hint?: string; value: string; action: PromptAction }
  | {
      kind: 'confirm';
      title: string;
      message: string;
      action: ConfirmAction;
      /** Text shown quoted under `message`; a blank line separates them. */
      quote?: string;
      /** Closing lines under the quote, one per `\n`. */
      note?: string;
      /** Named answers in place of the bare enter/esc; absent, enter runs `action` and esc cancels. */
      choice?: ConfirmChoice;
    };

export interface ConfirmOption {
  label: string;
  /** Whether choosing this runs the overlay's `action`; otherwise it just closes. */
  confirms: boolean;
  /** Run in place of the overlay's, where the options differ in what they do. */
  action?: ConfirmAction;
}

export interface ConfirmChoice {
  options: ConfirmOption[];
  /** The highlighted option — what enter chooses. */
  index: number;
}

/** A free-text prompt overlay — used where a list of options makes no sense. */
export type PromptAction =
  /** `baseUrl`: Custom's endpoint, given first, which makes this key optional. */
  | { kind: 'api-key'; provider: string; envVar: string; baseUrl?: string }
  /** Custom's endpoint, the first of its two prompts. */
  | { kind: 'api-base-url'; provider: string; envVar: string }
  /** The Brave Search key, which sends web searches to Brave (ADR-0027). */
  | { kind: 'search-key'; backend: 'brave' }
  | { kind: 'add-task' }
  /** A new account's name, the first of `/accounts`' two questions (ADR-0082). */
  | { kind: 'account-name'; runner: string }
  /** The folder it signs in under; enter with none makes a new one. */
  | { kind: 'account-home'; runner: string; label: string }
  | { kind: 'account-rename'; runnerId: string }
  /** The note an escalation's answer takes; `required` refuses an empty one. */
  | { kind: 'escalation-note'; escalationId: string; option: string; required: boolean; confirm?: string };

/** One task to stop from below the root. `planId` holds the task, `viewedId` is the plan the person asked from, and `done` is what it says there afterwards. */
export interface StopBelow {
  rootId: string;
  planId: string;
  taskId: string;
  viewedId: string;
  /** The child plan the question named, for a stop that ends one: a later attempt at the same task is another. */
  stops?: string;
  done: string;
}

/** A confirmation overlay for destructive actions — enter confirms, escape cancels, unless it offers a `choice`. */
export type ConfirmAction =
  /** Quitting during a live run: the TUI exits either way, and `keepRun` leaves its daemon to finish. */
  | { kind: 'quit'; keepRun: boolean }
  | { kind: 'new-session' }
  /** `/update`: the TUI exits and the update runs on its terminal (ADR-0048). */
  | { kind: 'update' }
  | { kind: 'remove-task'; taskId: string }
  /** Asked from a plan below the root: the run is the root's, and every plan in it ends (ADR-0055). */
  | { kind: 'stop-run'; rootId: string }
  /** Asked from there too: one task of a plan below the root, or that plan itself by the task it works for. */
  | ({ kind: 'stop-below' } & StopBelow)
  | { kind: 'delete-session'; sessionId: string; discardUnmerged?: true }
  /** Forgets a runner account; its folder is kept (ADR-0082). */
  | { kind: 'remove-account'; runnerId: string }
  | { kind: 'force-start-gated'; taskId: string }
  /** Mark complete or Mark not done; `seen` is the status the user was asked about, which the daemon holds the task to (ADR-0029). */
  | { kind: 'mark-override'; taskId: string; direction: OverrideDirection; seen: TaskStatus }
  /** `menu` is the `/settings` stepper the question was asked from, reopened once it is answered. */
  | { kind: 'save-settings'; effect: SaveSettingsEffect; menu?: StepperState }
  /** `seen` is the task ids the user was shown, which the daemon holds the revert to (ADR-0054). */
  | { kind: 'revert-task'; taskId: string; seen: string[] }
  /** `pastChecks` / `besideOps`: the user was asked about the checks that have not passed (ADR-0055 D9) or the ops tasks running in the checkout (ADR-0020), and said yes. */
  | ({ kind: 'merge-run' } & MergeYes)
  | { kind: 'discard-run' }
  | { kind: 'rewind'; index: number }
  | { kind: 'disconnect-machine'; sessionId: string; machine: string; name: string }
  /** The yes an escalation option's own question asks for; the answer carries it as `confirmed`. */
  | { kind: 'answer-escalation'; escalationId: string; option: string; note?: string };

export type Focus = 'chat' | 'plan';

/** One terminal cell, 1-based in both axes — the way a mouse report names it. */
export interface Cell {
  col: number;
  row: number;
}

/**
 * A drag in progress, or the range it left behind. `pane` is decided by where
 * the button went down and never moves after that: both panes are painted on
 * the same physical rows, so a range allowed to span the divider would splice
 * the neighbour's text into every copied line.
 */
export interface Selection {
  anchor: Cell;
  head: Cell;
  pane: Focus;
}

/**
 * What the chat pane shows when it has been swapped for a structured task's
 * log (ADR-0018, V1). `view` is core's own block view, folded from the saved
 * log on open and then from the live `task_log` stream, so a reload and a live
 * run draw identically.
 */
export interface TaskLogState extends TaskLogFollow {
  taskId: string;
  /**
   * Which pending message ctrl-r acts on, as picked with ctrl-n/ctrl-p; null
   * until one is picked, which defaults to the newest (see `queuedTarget`).
   * Esc and ctrl-s take no pick: they act on the whole queue, newest or oldest.
   */
  queuedIndex: number | null;
  /**
   * Queued messages whose removal has been asked for and not yet answered:
   * the row goes only when the log says so, so a quick second Esc aims past
   * these at the next newest.
   */
  removing?: readonly string[];
  /**
   * Why the last key was refused, drawn in the view in place of its key hints
   * until the next key that is not a scroll: the planner chat, where other
   * notices go, is not on screen.
   */
  notice?: string;
  /** The task's question changed over words already in the composer: enter says so once instead of sending them. */
  overtaken?: true;
}

/**
 * The index of the pending message the task view's keys act on: the one
 * picked, or the newest not already being sent now. -1 when there is none.
 */
export function queuedTarget(tv: TaskLogState): number {
  const { queued } = tv.view;
  if (tv.queuedIndex !== null) return Math.min(tv.queuedIndex, queued.length - 1);
  for (let i = queued.length - 1; i >= 0; i--) if (!queued[i].forced) return i;
  return -1;
}

/**
 * A queued message of the person's the runner can still give back: not one Ordewell sent, not being sent now, not
 * handed over, not already on its way back. Esc takes back only these (ADR-0023 F1).
 */
export const removable = (tv: TaskLogState, message: QueuedTaskMessage): boolean =>
  !message.from && !message.forced && !message.handedOver && !tv.removing?.includes(message.id);

/** The index of the queued message Esc takes back next: the newest removable one, or -1. */
export function newestRemovable(tv: TaskLogState): number {
  for (let i = tv.view.queued.length - 1; i >= 0; i--) if (removable(tv, tv.view.queued[i])) return i;
  return -1;
}

/**
 * The index of the queued message an empty ctrl-s force sends by id (ADR-0023 F1): the oldest removable one, which
 * takes the rest queued with it, else the oldest the runner already holds, which the interrupt makes it read next.
 * -1 when neither is left.
 */
export function sendNowTarget(tv: TaskLogState): number {
  const { queued } = tv.view;
  const own = queued.findIndex((m) => removable(tv, m));
  if (own >= 0) return own;
  return queued.findIndex((m) => m.handedOver && !m.forced && !m.from && !tv.removing?.includes(m.id));
}

/** What a force send took out of the queue and the composer, glued into the one message it sent. */
export interface ForcedPrompt {
  text: string;
  /** The files it carried: the queued messages' it took, then the composer's. */
  files?: readonly ComposerFile[];
}

/** A turn failure drawn ahead of its saved copy: its text, and the id of the user line the turn answered (null before any). */
export interface FailureAhead {
  text: string;
  afterUser: string | null;
}

/**
 * The plan below a root that is on screen (ADR-0055 D20). `TuiState` always
 * holds the plan being viewed, so the panes and keys read it as they read a
 * root; this says it is a child, and keeps the plan it was opened from whole,
 * still following, for Esc to land back on.
 */
export interface ChildFrame {
  entry: ChildPlanEntry;
  parent: TuiState;
  /** How it is doing, as the tree says it, as of the last read; an older daemon has none. */
  row?: TreePlanRow;
  /** Where the cursor goes once the plan is read, for one opened from elsewhere: `open` opens that task too. */
  aim?: { taskId: string; open?: true };
  /** Until the first read of the child lands, there is nothing to show of it yet. */
  reading: boolean;
  /** Its socket is down and the effects side is bringing it back; what is on screen may be behind. */
  lost: boolean;
}

export interface TuiState {
  editor: EditorState;
  /** Set while a plan below the root is on screen. */
  child: ChildFrame | null;
  /** Every plan below the root, as the root's socket last sent it. `child` holds a copy of the row in view. */
  childTree: ChildPlanEntry[];
  /** How each of them is doing, by session, as last read: only while the pane shows one. */
  treeRows: Readonly<Record<string, TreePlanRow>>;
  /** How many times the editor has been emptied, which picks the empty planner composer's tip (#137). */
  composerTipSeq: number;
  /** A run was merged in this folder, as its last session or the one on screen showed: tips wait for it. */
  mergedBefore: boolean;
  /** `ordewell demo`, as this copy is run from another terminal. */
  demoCommand: string;
  /**
   * The chat pane's content: core's display blocks (#51), fed every planner
   * `SessionMessage` and every line the TUI adds itself as a `LocalEntry`.
   */
  conversation: ConversationView;
  accountLimits: readonly AccountLimitSnapshot[];
  servedModels: Record<string, { attempt: number; model?: string; assignment?: string }>;
  /** Set while the chat pane is drawing a structured task's log; null is the planner chat. */
  taskView: TaskLogState | null;
  /** The planner turn the conversation has open, and the one the user stopped — core's stop rule. */
  turnGate: TurnGate;
  /**
   * Whether thinking, command and subagent blocks draw in full. One switch for
   * the whole conversation on purpose: with no block opening on its own there
   * is no set of expanded ids and no focus cursor to keep in step with a
   * stream that inserts, replaces and retracts blocks under them.
   */
  detailAll: boolean;
  status: RunStatus;
  planner: PlannerStatus;
  sessionId: string | null;
  /**
   * The session whose opening turn is on screen, kept past a `sessionCleared`
   * (which lets `sessionId` go) so the refusal that follows lands on the welcome
   * it left. A failure naming any other session is an abandoned turn's, and
   * lands nowhere.
   */
  openingSessionId: string | null;
  goal: string;
  /**
   * The run as core folds it (ADR-0017): every `SessionMessage` that changes a
   * task, the handoff or a merge goes through `reduceRun`, and `tasks`,
   * `handoff`, `runMerge` and the run settings below are derived from it. A
   * plan refresh therefore keeps every status-only field the stream reported.
   */
  run: RunView;
  /**
   * Set from the moment this pane sends a Merge all until the merge it made is
   * heard on the stream: that result is worded by the request's own answer, and
   * any other (an automatic merge, the supervisor's, another window's) by the
   * reducer.
   */
  mergeAsked: boolean;
  /** Derived from `run`; the pane's own shape for a run task. */
  tasks: TaskView[];
  /** What the planner has recorded as it went (ADR-0067), every entry, closed ones included. */
  decisionRecord: DecisionRecordEntry[];
  focus: Focus;
  /** Index into `planRows` (`planView.ts`) for the plan pane's cursor. */
  selectedTask: number;
  /** The row the cursor was on is gone, so it is on none until the person moves it: `selectedTask` is only where it stood. */
  cursorLost: boolean;
  /** What the plan pane is narrowed to; null shows all of it. */
  planFilter: PlanListFilter | null;
  /** Whether what is over is unfolded; null until the person says, and then it is once nothing else is left. */
  doneOpen: boolean | null;
  /** The task or subtask the cursor stands on where the list would not draw it: folded away or filtered out while the cursor was there. */
  heldTask: string | null;
  /** The person has used the plan pane: until then its cursor stays on the first row, whatever comes to stand there. */
  planUsed: boolean;
  /** The row open in place, a task's or a subplanner's: what is inside it, and with `taskDetail` the task's complete specification. */
  expandedTaskId: string | null;
  /** The open row shows its specification, not only the rows inside it. */
  taskDetail: boolean;
  /** Editable draft of the expanded task's prompt; set together with `expandedTaskId`. */
  taskEditor: EditorState | null;
  /** Lines the transcript is scrolled back from its tail; 0 follows live output. */
  scroll: number;
  /**
   * The plan pane's viewport, as an absolute line offset. It holds still while
   * the cursor walks inside it and moves only to keep the selection on screen.
   * `null` means nothing has positioned it yet: it is derived from the
   * selection until the first key or resize settles it into a number.
   */
  planScroll: number | null;
  runners: RunnerView[];
  sessions: SessionView[];
  /** The workspace's pinned session ids, as the daemon's one list holds them: the session picker shows them first. */
  sessionPins: string[];
  /** The open `/rewind` picker's rows; `null` until the daemon has answered. */
  rewindTargets: RewindTargetView[] | null;
  /** The runner accounts and the agents that take them (ADR-0082); `null` until the daemon has answered. */
  accounts: AccountsResponse | null;
  models: ModelView[];
  /** Each runner's manifest modes, keyed by runner id — a task's mode picker reads its own runner's list. */
  modesByRunner: Record<string, ModeView[]>;
  /** Every `applies-to: task` skill, user-only ones included — what a task's skills picker offers. */
  taskSkills: SkillChoiceView[];
  /** Cross-provider catalog for the orchestrator (planner) model picker. */
  orchestratorModels: ModelView[];
  /** Per-provider catalog-fetch failures, keyed by provider id. */
  providerErrors: Record<string, string>;
  /** For a provider in {@link providerErrors} whose last good list is offered meanwhile, when that list was loaded (ms since the epoch). */
  providerStale: Record<string, number>;
  /** Why a runner with an empty catalog lists nothing, keyed by runner id: what its empty picker says in place of a refresh. */
  runnerErrors: Record<string, string>;
  /** Why a runner's planner has no model to choose, where {@link runnerErrors} does not say it: its tasks may still have some. */
  plannerErrors: Record<string, string>;
  orchestratorModel: string;
  /**
   * Who plans (ADR-0009): a vendor provider id, or one of the three harness
   * planners. Drives `/planner`, and decides whether its model step offers the
   * cross-provider catalog or that coding agent's own models.
   */
  plannerProvider: string;
  /**
   * AI_PROVIDER as the shell exported it, before `.env` filled gaps. The
   * resolver reads it before a saved planner, so a switch it overrides must
   * say so; a value only `.env` supplied is the choice the switch replaces.
   */
  plannerEnvOverride: string;
  /**
   * Thinking effort for a harness planner — one of the selected model's own
   * variants, or empty for the agent's default. Meaningless for a vendor
   * planner, whose effort is baked into the model id.
   */
  plannerEffort: string;
  /**
   * The vendor whose key the daemon found but does not plan with, because the
   * detected coding agent plans (ADR-0076); empty when none was passed over.
   * The welcome says so once.
   */
  unusedPlanningKey: string;
  /**
   * The note on subplanners (ADR-0055 D22): the session it was last judged for
   * as it opened, '' where none was, and the runners this window asked about.
   */
  subplannerNote: { judged: string | null; asked: readonly string[] };
  /**
   * The model (and effort) last picked for each planner backend, keyed by
   * AiProvider — the settings file's `plannerModels`, so `/planner` can
   * pre-select what switching to a backend would restore.
   */
  plannerModels: Record<string, { model: string; effort?: string }>;
  /** A planner picked with no session yet, which the first message opens with (ADR-0085). */
  pickedPlanner: (PickedPlanner & { before: PickedPlanner | null }) | null;
  /** Runners toggled with no session yet, which the first message opens with (ADR-0086). */
  pickedRunners: PickedRunners | null;
  /** How many tasks run at once in a run, as the daemon reports it. */
  maxParallel: number;
  traces?: import('@ordewell/core').TraceSettings;
  configuredProviders: AiProvider[];
  /**
   * Custom's endpoint as this terminal last set or loaded it, empty while none:
   * what `/key-set` offers to keep when it asks for the endpoint again. The
   * daemon reports no endpoint, so this is the TUI's own environment's.
   */
  customEndpoint: string;
  allowlist: Record<string, string[]>;
  autonomous: boolean;
  /** The user's run settings (ADR-0030), as the daemon last answered them. */
  runSettings: GlobalRunSettings;
  /**
   * Whether `runSettings` came from the user's saved settings rather than the
   * defaults it starts with. The welcome only makes a claim about autorun once
   * this is true: a saved `autorun: true` would otherwise be contradicted by a
   * first frame painted before the daemon answers.
   */
  runSettingsKnown: boolean;
  /**
   * Whether the daemon offers delegation (ADR-0056 M9): it does unless it runs
   * under the kill switch `ORDEWELL_DELEGATION=0`. Offered turns nothing on:
   * the budget in `runSettings` does. False until a settings answer says so.
   */
  delegationOffered: boolean;
  /** Whether a change of Subplanners still waits for the user's next message to reach this session's planner (ADR-0055 D21). */
  delegationPending: boolean;
  /** The newest settings answer applied; an older one's workspace values are dropped. */
  settingsRead: number;
  /**
   * The newest answer applied for this session's run values. Apart from
   * `settingsRead` because a write answers with no session's run, and must
   * still outrank an older read without dropping the session's own (ADR-0030).
   */
  runSettingsRead: number;
  /**
   * The newest answer applied for the planner shown, which is the open
   * session's own (ADR-0085). Apart from `settingsRead`: an answer for no
   * session, which says only the default, must not outrank an older read
   * of the session's own planner and drop it.
   */
  plannerRead: number;
  /**
   * Whether the daemon has named who plans and listed the installed runners.
   * It answers both only once its probe for coding agents has, so until then
   * the welcome says it is detecting: a first frame of "not set" and "none
   * enabled" read as an install with nothing usable on it.
   */
  plannerKnown: boolean;
  runnersKnown: boolean;
  /** A planner turn waits on the daemon's probe for coding agents, and no planner has heard of it yet. */
  plannerDetecting: boolean;
  /** Whether `configuredProviders` came from the catalog; until then a key may be set and not yet reported. */
  providersKnown: boolean;
  /**
   * The repositories and branches the daemon would isolate, with the run
   * settings that decide it: `undefined` before the launch read has been
   * asked for or answered, `null` while a read is in flight, then the answer.
   * Not cleared when a plan exists: the welcome owns it only while no plan
   * has been produced, and only a run's own start check is authoritative.
   */
  isolationPreview: IsolationPreview | null | undefined;
  /**
   * The session changed last here, which the start screen names: `undefined`
   * while that is not known, `null` where there is none.
   */
  lastGoal: LastGoal | null | undefined;
  /** An answer that came while the user typed, held back so nothing moves under them: shown once the composer is empty; undefined for none. */
  lastGoalHeld: LastGoal | null | undefined;
  /** Enter opened the last goal and its session is on its way: a goal sent meanwhile would race it. */
  openingLast: boolean;
  /** The newest preview read this surface started; an older answer is dropped. */
  isolationPreviewRead: number;
  /** The version check's one-time notice (ADR-0048), on the one start that shows it; empty on every other. */
  versionCheckNotice: string;
  /**
   * A newer version the check named, and the line that tells how to get it
   * (ADR-0048). Kept for the life of the process, whichever session is on
   * screen: the transcript line scrolls away, this is what stays in view.
   */
  knownUpdate: { latest: string; line: string } | null;
  runAutoMerge: boolean | null;
  /** The current run's own level, and why its supervisor stopped if it did; null before any run. */
  runSupervisor: { level: SupervisorLevel; unsupervised?: string } | null;
  /**
   * Whether the terminal's mouse is captured for wheel scrolling. On by
   * default; `/mouse off` hands it back when selecting text out of the
   * transcript matters more than the wheel. See terminal.ts.
   */
  mouseCapture: boolean;
  /**
   * The cells the user is dragging over, or `null` when nothing is selected.
   * Lives only for the drag: release both copies the text and clears this,
   * because `Cell`s name screen rows, not content, and the copy notice appends
   * a chat message that reflows the transcript underneath a standing highlight.
   */
  selection: Selection | null;
  workspace: string;
  /** The isolated run awaiting a decision, if any. Cleared once it is discarded. */
  handoff: HandoffView | null;
  /** Null once everything landed is merged into the user's branch. */
  runMerge: RunMergeView | null;
  /** A planner turn that hit the planner's usage limit goes again at this time (read off the plan); null when none waits. */
  plannerResend: { runner?: string; at: string } | null;
  /** The planner paused on its context, waiting for `/compact retry` or `/stop` (read off the plan); null when it is not. */
  plannerPause: { model: string } | null;
  /** When the planner's open turn was last heard from, and its call in flight (see `plannerPulse.ts`). */
  plannerPulse: PlannerPulse | null;
  overlay: Overlay | null;
  /** What came up while a stop's question was being answered, shown once it is: see `holdStopQuestion`. */
  overlaysBehind: Overlay[];
  /** The viewed plan went and this one took its place with the words written there: the first Enter says where they would go. */
  movedUnasked: boolean;
  /**
   * Approval prompts not yet shown. The planner blocks on each one, so they are
   * answered one at a time rather than stacking modals on top of each other.
   */
  pendingApprovals: ApprovalRequestView[];
  /**
   * Prompts held back while a planner turn answers. They are visible as dimmed
   * bubbles (so "did I send that?" has a visible answer) and go out one per
   * settling turn, oldest first.
   */
  queuedPrompts: PromptHold;
  /** The files on the planner composer, checked and waiting to go with the next message it sends. */
  composerFiles: readonly ComposerFile[];
  /** The plan an open editor or picker was opened on, which the edit it makes names (ADR-0084 M8). */
  editBase: string | null;
  /** The planner queue as the daemon last told it, every client's messages; `own` marks this terminal's (ADR-0084 M8). */
  sharedQueue: readonly SharedPrompt[];
  /** The other machines on each session of the daemon, as its socket says (ADR-0084 M9); empty off the machine doing the work. */
  presence: Readonly<Record<string, readonly ConnectedMachine[]>>;
  /**
   * A first Esc during a planner turn: the stop is armed and one more Esc
   * commits it. Cleared by `stopDisarmed`, which the runtime schedules, or by
   * the next key that is not Esc.
   */
  stopArmed: boolean;
  /**
   * The arm `stopArmed` belongs to. Each arming bumps it, so the expiry a
   * previous arm scheduled can never disarm a later one out of turn.
   */
  stopArmToken: number;
  /**
   * The user stopped the turn still in flight. The daemon answers an aborted
   * turn with an error, and that error is the stop itself, not news.
   */
  stopRequested: boolean;
  /**
   * A force send stopped the turn in flight and the forced turn follows. The
   * stopped turn's error is not news either, and the prompts held behind it
   * keep their order rather than draining into the turn already on its way.
   * It holds what the send took, so a send that itself fails can give it back.
   */
  forceSendPending: ForcedPrompt | null;
  /**
   * A turn's failure this view drew from the call's answer before the daemon's
   * saved copy of it arrived on the stream: the text, and the user line the
   * turn answered (see `reducers/turnFailure.ts`).
   */
  failureAhead: FailureAhead | null;
  toast: string;
  rows: number;
  cols: number;
  exiting: boolean;
  /** The machine the workspace is on when `--ssh` reached it (ADR-0084 M5), '' for this one. */
  remoteHost: string;
  /** The daemon's `process.platform`, once its runner list said it. */
  daemonPlatform?: string;
  /** This computer and the port of the server the session is on, as `/remote` words them. */
  reachedAs: { platform: string; user: string; hostname: string; port: number };
  /**
   * What quitting during a run asks (ADR-0084 M7): `keep`, whether to leave the
   * run going, as this TUI's daemon outlives it; `stop`, whether to stop the run,
   * as its daemon goes with it (Windows). False where the daemon is another machine's.
   */
  quitAsks: 'keep' | 'stop' | false;
  /** How the person answered that: the daemon is left running as this TUI exits. */
  keepRunOnExit: boolean;
  /** Cycles while a task is running to animate the plan pane's spinner. */
  spinnerFrame: number;
  /**
   * The clock of the frame being drawn (epoch ms), which the activity line's
   * elapsed time counts to (#81). The app sets it as it paints, so the reducer
   * and renderer read no clock; 0 until then shows no time.
   */
  now: number;
}

export { isTaskRunning };

/**
 * A planner turn the user can still call off — research rounds included, which
 * are part of planning and carry no status of their own.
 * Every in-flight question and hint is asked through here, so a new status
 * that counts as planning cannot be missed in one place and honoured in
 * another.
 */
export const plannerInFlight = (state: TuiState): boolean =>
  state.planner !== 'idle';

/** What the merged run left open, while the planner's composer is empty and takes it: gone from the moment a message is on its way, whatever the daemon last said. */
export const offeredGoal = (state: TuiState): string | undefined =>
  state.taskView || state.child || state.editor.text !== '' || plannerInFlight(state) || state.queuedPrompts.length > 0 ? undefined : state.run.nextGoal;

/**
 * The plan pane has something of its own open — a task's prompt editor, or a
 * parent's revealed subtask rows — that Esc backs out of before it means
 * anything else. An overlay on top still owns the key, so this is false then.
 */
export const planPaneOpen = (state: TuiState): boolean =>
  state.focus === 'plan' && !state.overlay && (!!state.taskEditor || !!state.expandedTaskId);

/** The request the task view's approval keys answer: the oldest one still waiting in the attempt on screen. */
export function waitingApproval(tv: TaskLogState): ApprovalBlock | undefined {
  return tv.view.blocks.find((b): b is ApprovalBlock => b.type === 'approval' && b.status === 'pending' && b.approvalId !== undefined);
}

/**
 * The question the task view's checkpoint keys answer, while the task waits at
 * it. The daemon sends it with the status, so a view opened after the question
 * was asked still has it.
 */
export function waitingCheckpoint(task: TaskView | undefined): string | undefined {
  return task?.status === 'awaiting_user' && task.awaitingReason === 'checkpoint' ? task.checkpoint : undefined;
}

/**
 * A finished structured task the daemon can continue in its saved session
 * (ADR-0018, K1), or one paused on a usage limit it can resume there: the
 * composer continues it rather than messaging a turn. The rule is core's, so
 * the header that names the button and the key that runs it cannot disagree.
 */
export function continuesTask(task: TaskView | undefined): boolean {
  return task ? logContinues(task) : false;
}

/** Whether a task has an attempt under way, at work or waiting: what a stop or a plain message reaches. */
export const taskUnderWay = (task: TaskView | undefined): boolean => !!task && (isTaskRunning(task) || task.status === 'awaiting_user');

/** A task paused on a usage limit, whose composer resumes it now with what is typed. */
export function resumesTask(task: TaskView | undefined): boolean {
  return task ? logResumes(task) : false;
}

/**
 * Finds a task by id anywhere in the tree, subtasks included — `expandedTaskId`
 * names a subtask as often as a top-level task, and a top-level-only lookup
 * would treat every subtask as gone the moment one is expanded.
 */
export function findTask(tasks: TaskView[], id: string): TaskView | undefined {
  return taskPlacement(tasks, id)?.task;
}

/**
 * Whether the chat pane is showing a script task's log. A script runs no model,
 * so its log is output only: nothing queues, sends, interrupts or answers there
 * (ADR-0035).
 */
export function scriptTaskView(state: TuiState): boolean {
  return state.taskView ? findTask(state.tasks, state.taskView.taskId)?.type === 'script' : false;
}

/** The root's frame, whichever plan is viewed: a run and its stream are the root's. */
export function rootFrame(state: TuiState): TuiState {
  let frame = state;
  while (frame.child) frame = frame.child.parent;
  return frame;
}

/** A plan that has ended is read, not spoken to: only a Continue or a Retry from above brings it back. */
export const viewOnly = (state: TuiState): boolean => state.child?.entry.state === 'ended';

/**
 * What the plan above waits on from this plan's subplanner. A retried-away
 * child shares its task with the live one, and must not offer its question.
 */
export function questionAbove(state: TuiState): { task: TaskView; question: string } | null {
  const frame = state.child;
  if (!frame?.entry.taskId || frame.entry.state === 'ended') return null;
  const task = findTask(frame.parent.tasks, frame.entry.taskId);
  const question = waitingCheckpoint(task);
  return task && question ? { task, question } : null;
}

/** Those plans as a question or an answer names them; nothing for none. */
export const andBelow = (plans: number): string => (plans === 0 ? '' : ` and the ${plans === 1 ? 'plan' : `${plans} plans`} below it`);

/** The questions below `taskId` of `plan` that wait on the person, however deep: one its subplanner is on is not among them. */
export function leftToPersonBelow(tree: readonly ChildPlanEntry[], plan: string, taskId: string): number {
  const of = (child: ChildPlanEntry): number => (child.leftToPerson?.length ?? 0) + tree.filter((next) => next.parent === child.sessionId).reduce((sum, next) => sum + of(next), 0);
  return tree.filter((child) => child.parent === plan && child.taskId === taskId).reduce((sum, child) => sum + of(child), 0);
}

/** How many plans still going hang below the plan `sessionId`: what a stop of it takes along. */
export function livePlansBelow(tree: readonly ChildPlanEntry[], sessionId: string): number {
  return tree.filter((child) => child.parent === sessionId).reduce((sum, child) => sum + (child.state === 'ended' ? 0 : 1) + livePlansBelow(tree, child.sessionId), 0);
}

/**
 * The reference the plan renders for a task: "#2", or the dotted "#2.1" for a
 * subtask. Looked up against the tree, so a subtask is not named by the order
 * it has under its parent.
 */
export function refFor(state: TuiState, task: TaskView): string {
  return taskRefOf(state.tasks, task.id) ?? taskRef(task);
}

/** The reference and title the plan renders for a task, dotted for a subtask. */
export function titledRefFor(state: TuiState, task: TaskView): string {
  return titledTaskRefOf(state.tasks, task.id) ?? titledTaskRef(task);
}

/** A task list as run-view tasks: every level carries a `subtasks` array, which `reduceRun` walks. */
function asRunTasks(tasks: TaskView[]): RunTask[] {
  return tasks.map((task) => ({ ...task, subtasks: asRunTasks(task.subtasks ?? []) } as unknown as RunTask));
}

/**
 * Who a `TuiState` field belongs to, which decides what leaving a session
 * resets (ADR-0006 E1, R1): a `session` field is reset by `leaveSession`, a
 * `workspace` one outlives every session, and a `screen` one is the terminal's
 * own. A new field fails to compile until it is classified here.
 */
export type Scope = 'session' | 'workspace' | 'screen';

export const STATE_SCOPE = {
  editor: 'screen',
  // The frame and tree are navigation: the reducer runs a session switch on
  // the root beneath a child (`belongsAbove`), and `forgetTree` drops the tree.
  child: 'screen',
  childTree: 'screen',
  treeRows: 'screen',
  composerTipSeq: 'screen',
  mergedBefore: 'workspace',
  demoCommand: 'screen',
  conversation: 'session',
  accountLimits: 'session',
  servedModels: 'session',
  taskView: 'session',
  turnGate: 'session',
  detailAll: 'screen',
  status: 'session',
  planner: 'session',
  sessionId: 'session',
  openingSessionId: 'session',
  goal: 'session',
  // The run and everything `withRun` derives from it.
  run: 'session',
  tasks: 'session',
  decisionRecord: 'session',
  focus: 'screen',
  selectedTask: 'session',
  cursorLost: 'session',
  planFilter: 'session',
  doneOpen: 'session',
  heldTask: 'session',
  planUsed: 'session',
  expandedTaskId: 'session',
  taskDetail: 'session',
  taskEditor: 'session',
  scroll: 'session',
  planScroll: 'session',
  runners: 'workspace',
  sessions: 'workspace',
  sessionPins: 'workspace',
  rewindTargets: 'session',
  accounts: 'workspace',
  models: 'workspace',
  modesByRunner: 'workspace',
  taskSkills: 'workspace',
  orchestratorModels: 'workspace',
  providerErrors: 'workspace',
  providerStale: 'workspace',
  runnerErrors: 'workspace',
  plannerErrors: 'workspace',
  orchestratorModel: 'workspace',
  plannerProvider: 'workspace',
  plannerEnvOverride: 'workspace',
  plannerEffort: 'workspace',
  unusedPlanningKey: 'workspace',
  subplannerNote: 'screen',
  plannerModels: 'workspace',
  pickedPlanner: 'session',
  pickedRunners: 'session',
  maxParallel: 'workspace',
  traces: 'workspace',
  configuredProviders: 'workspace',
  customEndpoint: 'workspace',
  allowlist: 'workspace',
  autonomous: 'workspace',
  // The values are the file's until a session's own are read; what a session
  // knows of them is `runSettingsKnown`. Both counters only rise: a reset
  // would let an older answer in.
  runSettings: 'workspace',
  runSettingsKnown: 'session',
  delegationOffered: 'workspace',
  delegationPending: 'session',
  settingsRead: 'workspace',
  runSettingsRead: 'workspace',
  plannerRead: 'workspace',
  plannerKnown: 'workspace',
  runnersKnown: 'workspace',
  plannerDetecting: 'workspace',
  providersKnown: 'workspace',
  isolationPreview: 'workspace',
  isolationPreviewRead: 'workspace',
  lastGoal: 'workspace',
  lastGoalHeld: 'workspace',
  openingLast: 'session',
  versionCheckNotice: 'screen',
  knownUpdate: 'screen',
  runAutoMerge: 'session',
  runSupervisor: 'session',
  mouseCapture: 'screen',
  selection: 'screen',
  workspace: 'workspace',
  handoff: 'session',
  runMerge: 'session',
  mergeAsked: 'session',
  plannerResend: 'session',
  plannerPause: 'session',
  plannerPulse: 'session',
  // An approval prompt is the session's, and `leaveSession` drops it; any other
  // overlay is the person's and stays.
  overlay: 'screen',
  overlaysBehind: 'session',
  movedUnasked: 'session',
  pendingApprovals: 'session',
  queuedPrompts: 'session',
  composerFiles: 'session',
  sharedQueue: 'session',
  presence: 'workspace',
  editBase: 'session',
  stopArmed: 'session',
  stopArmToken: 'screen',
  stopRequested: 'session',
  forceSendPending: 'session',
  failureAhead: 'session',
  toast: 'screen',
  rows: 'screen',
  cols: 'screen',
  exiting: 'screen',
  remoteHost: 'screen',
  daemonPlatform: 'screen',
  reachedAs: 'screen',
  quitAsks: 'screen',
  keepRunOnExit: 'screen',
  spinnerFrame: 'screen',
  now: 'screen',
} satisfies Record<keyof TuiState, Scope>;

export type SessionKey = { [K in keyof typeof STATE_SCOPE]: (typeof STATE_SCOPE)[K] extends 'session' ? K : never }[keyof typeof STATE_SCOPE];

export const SESSION_KEYS = (Object.keys(STATE_SCOPE) as (keyof TuiState)[]).filter((key): key is SessionKey => STATE_SCOPE[key] === 'session');

/**
 * The run view a caller seeds the pane with: its own when it hands one, else
 * one built from the run-shaped fields it did hand (`tasks`, `handoff`,
 * `runMerge`). Keeping the two in step is what lets a caller that seeds tasks
 * directly still fold later messages through `reduceRun`.
 */
function seedRun(overrides: Partial<TuiState>): RunView {
  if (overrides.run) return overrides.run;
  return {
    ...EMPTY_RUN,
    tasks: asRunTasks(overrides.tasks ?? []),
    // Tasks alone say nothing of what waits on the person: that is read off each of them.
    ...(overrides.tasks ? { escalations: undefined } : {}),
    handoff: overrides.handoff ?? null,
    runMerge: overrides.runMerge
      ? { waitingAtGate: overrides.runMerge.waitingAtGate, paused: overrides.runMerge.paused, repos: overrides.runMerge.handoff.repos, landed: overrides.runMerge.handoff.landed }
      : null,
  };
}

export function initialState(overrides: Partial<TuiState> = {}): TuiState {
  return {
    editor: emptyEditor(),
    child: null,
    childTree: [],
    treeRows: {},
    composerTipSeq: 0,
    mergedBefore: false,
    demoCommand: 'ordewell demo',
    conversation: EMPTY_CONVERSATION,
    accountLimits: [],
    servedModels: {},
    taskView: null,
    turnGate: NO_TURN,
    detailAll: false,
    status: 'idle',
    planner: 'idle',
    sessionId: null,
    openingSessionId: null,
    goal: '',
    tasks: [],
    decisionRecord: [],
    focus: 'chat',
    selectedTask: 0,
    cursorLost: false,
    planFilter: null,
    doneOpen: null,
    heldTask: null,
    planUsed: false,
    expandedTaskId: null,
    taskDetail: true,
    taskEditor: null,
    scroll: 0,
    planScroll: null,
    runners: [],
    sessions: [],
    sessionPins: [],
    rewindTargets: null,
    accounts: null,
    models: [],
    modesByRunner: {},
    taskSkills: [],
    orchestratorModels: [],
    providerErrors: {},
    providerStale: {},
    runnerErrors: {},
    plannerErrors: {},
    orchestratorModel: '',
    plannerProvider: '',
    plannerEnvOverride: '',
    plannerEffort: '',
    unusedPlanningKey: '',
    subplannerNote: { judged: null, asked: [] },
    plannerModels: {},
    pickedPlanner: null,
    pickedRunners: null,
    maxParallel: DEFAULT_MAX_PARALLEL,
    configuredProviders: [],
    customEndpoint: '',
    allowlist: {},
    autonomous: false,
    runSettings: { ...RUN_SETTINGS_DEFAULTS },
    runSettingsKnown: false,
    delegationOffered: false,
    delegationPending: false,
    settingsRead: 0,
    runSettingsRead: 0,
    plannerRead: 0,
    plannerKnown: false,
    runnersKnown: false,
    plannerDetecting: false,
    providersKnown: false,
    isolationPreview: undefined,
    isolationPreviewRead: 0,
    lastGoal: undefined,
    lastGoalHeld: undefined,
    openingLast: false,
    versionCheckNotice: '',
    knownUpdate: null,
    runAutoMerge: null,
    runSupervisor: null,
    mouseCapture: true,
    selection: null,
    workspace: process.cwd(),
    handoff: null,
    runMerge: null,
    plannerResend: null,
    plannerPause: null,
    plannerPulse: null,
    overlay: null,
    overlaysBehind: [],
    movedUnasked: false,
    pendingApprovals: [],
    queuedPrompts: EMPTY_HOLD,
    composerFiles: [],
    sharedQueue: [],
    presence: {},
    editBase: null,
    stopArmed: false,
    stopArmToken: 0,
    stopRequested: false,
    forceSendPending: null,
    failureAhead: null,
    toast: '',
    rows: 24,
    cols: 80,
    exiting: false,
    remoteHost: '',
    reachedAs: { platform: process.platform, user: '', hostname: '', port: DEFAULT_DAEMON_PORT },
    quitAsks: false,
    keepRunOnExit: false,
    spinnerFrame: 0,
    now: 0,
    mergeAsked: false,
    ...overrides,
    run: seedRun(overrides),
  };
}

/** The welcome with nothing asked yet: no session, and none on its way. */
export function onStartScreen(state: TuiState): boolean {
  return state.sessionId === null && !state.child && !state.taskView && state.tasks.length === 0 && state.planner === 'idle';
}

/** Every way to plan is known, and there is none: the start screen is then about getting one. */
export const nothingCanPlan = (state: TuiState): boolean =>
  state.plannerKnown && state.runnersKnown && state.providersKnown && state.runners.length === 0 && state.configuredProviders.length === 0;

/** Something could plan the next goal now: a key, or an agent not known to be signed out. */
export const someoneReady = (state: TuiState): boolean =>
  state.configuredProviders.length > 0 || state.runners.some((row) => row.usable !== false && !signedOutWithWayIn(row));

/** The goals the start screen offers to try: none until something can plan them. */
export function startExamples(state: TuiState): readonly string[] {
  const canPlan = state.runnersKnown && someoneReady(state);
  return canPlan && onStartScreen(state) ? exampleGoalsFor(state.isolationPreview) : [];
}

/** Whether the composer holds words or files of the user's own: an example filled in and left as it was is not theirs yet. */
export function draftStarted(state: TuiState): boolean {
  return state.composerFiles.length > 0 || (state.editor.text !== '' && !startExamples(state).includes(state.editor.text));
}
