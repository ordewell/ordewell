import { flattenTasks, flattenTasksWithParents, pausedOnLimit, resumesOnItsOwn, waitsOnFailedTurn, worksOutsideCheckout, type RetryNote, type Task, type TaskReportTo, type TaskStatus } from '../models/Task';
import { isInterrupted } from '../models/cutReasons';
import type { LimitAnswer } from './TreeLedger';
import { limitIsTheirs } from './limitQuestion';
import { goneTaskText, type TaskNumbers } from './TaskNumbers';
import { resolveTaskRef, resolveUserTaskRef } from './TaskRefs';
import { shownMachine, type MachineLabel } from '../models/Machine';
import { actorAuthority, type ExecutionActor, type ExecutionCommandName, type ExecutionRecord, type ScriptConsent, type ScriptResult, type SupervisorLevel } from '../models/Execution';
import { landingStop, type LandingStop } from '../models/LandingStop';
import { scriptBodyOf, scriptBodyText, withinScriptConsent, type ScriptBody } from '../models/ScriptTask';
import { reportEnded, scriptResultOf, taskReport } from './taskReport';
import type { ApprovalDecision, ApprovalRequest, IApproval } from '../interfaces/IApproval';
import type { RunnerRequestVerdict } from './runnerRequestShapes';
import type { IsolationMergeResult, IsolationRevertResult } from '../interfaces/IWorktreeIsolation';
import { continuability, reopenMessage } from './continuation';
import { heldBehind, RESUME_MESSAGE, resumePlan, type ResumedTask, type ResumeRunResult } from './resumeRun';
import { SELF_REPO } from './repoPath';
import { quotedList } from '../utils/quotedList';
import type { GuardTarget, GuardTrip, LeftByRun } from './LoopGuards';
import type { AttemptReads } from './Attempts';
import { STOPPED_BEFORE_START, type StartAdmission, type TaskOrchestrator } from './TaskOrchestrator';
import type { ApprovalRecord } from './ApprovalRecord';
import type { RunControls } from './SessionSaves';
import { runOrigin } from './RunSupervision';
import { onlyAtGate, waitOf, type StartWait } from './readiness';
import { slotsFullRefusal, waitsRefusal } from './SlotPool';
import { heldDependencies } from './blocking';
import { escalationAct, type Escalation } from './escalations';
import type { BlockedRunAnswer, IsolationRefused } from './IsolationRunController';
import { checkStart, type CheckStart } from './LoopRounds';
import { mergeBesideOpsConfirmation, mergePastChecksConfirmation } from './mergeWording';
import { revertStopped } from './taskRevert';
import { manualOverrideConfirmation, manualOverrideStopFirst, type OverrideDirection } from '../taskRow/texts';
import { actionPhrase, type SurfaceControls, type UserAction } from './surfaceControls';
import { actsForUser, asksToApprove, startsUnattended } from './autonomy';
import { snapshotWrittenWords, undeclaredWritesWords } from './plannerModes';
import { droppedCommitsNotice, gitSettingNotice, integrationGoneNotice, landedNotice } from './mergeResultNotice';
import { checkpointNotWaiting, REPLY_IS_NO_YES } from './checkpointAnswer';
import { runsSealed } from './PlanChangeCheck';
import { parsePlanPath } from '../models/Handoff';
import { BELOW_WAIT, type BelowStop } from './ChildDirectory';
import { COMMAND_GRANTS, SCRIPT_PAST_THE_RULES, allowsCommand, missingGrant, rootAuthority, type Grant, type Mandate, type NodeAuthority } from './Mandate';

/** One call at the command seam, as every route words it (ADR-0029). Task references are resolved here. */
export type ExecutionCommand =
  | { command: 'run_plan' }
  | { command: 'run_task'; task: string }
  | { command: 'stop_task'; task: string }
  | { command: 'stop_run' }
  /**
   * `session`: continue the saved runner session with `message` (ADR-0018, K1),
   * or resume a task paused on a usage limit in it, the message optional;
   * `fresh`: a new attempt from the task's prompt, where a model's `message`
   * is its note for that attempt (ADR-0029) and a user's is not read.
   */
  | { command: 'retry_task'; task: string; from: 'fresh' | 'session'; message?: string; raiseTokens?: number }
  /** `force`: the user's force send (ADR-0023, F1), which interrupts the running turn and is read next. */
  | { command: 'message_task'; task: string; text: string; force?: boolean }
  /** `answer` is checked here rather than typed: an `allow` must reach the seam to be refused with its reason. */
  | { command: 'answer_approval'; task: string; approval?: string; answer: string; note?: string }
  /**
   * Merge all: the run's landed work into the user's branch (ADR-0013).
   * `pastChecks` and `besideOps` are the user's yes to the questions it asks
   * first (ADR-0055 D9, ADR-0020); nobody else's counts.
   */
  | { command: 'merge_all'; pastChecks?: true; besideOps?: true }
  /** End a task as skipped: nothing it did lands, and its dependents go ahead without it once the work it waited on is done. `reason` is required of anyone but the user. */
  | { command: 'skip_task'; task: string; reason?: string }
  /** The user's force start: past a failed dependency or a merge gate, queued behind dependencies still under way (ADR-0035). */
  | { command: 'force_start'; task: string }
  /**
   * The user vouches for the task's work, which lands as a passed verdict's
   * would; never anyone else (ADR-0029). An AI or script task is refused while
   * a run could advance it, and otherwise needs `confirmed`: the user's yes to
   * {@link manualOverrideConfirmation}, which a call cannot imply. `seen` is
   * the status the user was asked about: one that moved on since is refused.
   */
  | { command: 'mark_complete'; task: string; confirmed?: boolean; seen?: TaskStatus }
  /** The user takes a completion back: the task is not started again, and held until it is retried or started. Confirmed as Mark complete is. */
  | { command: 'mark_not_done'; task: string; confirmed?: boolean; seen?: TaskStatus }
  /**
   * The user takes a task's landed work off the integration branch, before
   * Merge all, with its landed dependents (ADR-0054). Needs `confirmed`, their
   * yes to what the preview listed; `seen` is the task ids it listed, and a
   * set that changed since is refused.
   */
  | { command: 'revert_task'; task: string; confirmed?: boolean; seen?: string[] }
  /** Stop a structured task's running turn, keeping its session: it then waits for the user's message. */
  | { command: 'interrupt_task'; task: string }
  /** Force send a message queued behind the running turn (ADR-0023, F1); `id` is the one `message_task` answered with. */
  | { command: 'force_send_queued'; task: string; id: string }
  /** Take back a message still queued behind the running turn. */
  | { command: 'remove_queued'; task: string; id: string }
  /** Keep a task paused on a usage limit from resuming on its own at the reset: it waits for the user's Resume now or Retry. */
  | { command: 'cancel_resume'; task: string }
  /**
   * The answer to the checkpoint a task waits at: it goes on, or is told `reason`
   * to act on, which anyone but the user must give. The user's, or the
   * supervisor's at Act (ADR-0029). `question` is the one a person was shown:
   * given, the answer lands on no other. `reply` makes `reason` the person's own
   * answer, neither a yes nor a no; a daemon that does not know it reads a no
   * with those words, never a yes.
   */
  | { command: 'answer_checkpoint'; task: string; answer: 'approve' | 'reject'; reply?: boolean; reason?: string; raiseTokens?: number; question?: string }
  /** The user signs off the plan's review: every task in it is approved, as executing it approves them, and it runs. */
  | { command: 'approve_review' }
  /**
   * The planner's own exact effect (ADR-0035): a script task added to the plan
   * and started in one step, answered with its result, or after a minute as
   * still running. Exactly one of `commands` or `script`; `dependencies` are
   * references to tasks in the plan now.
   */
  | { command: 'run_script'; title: string; commands?: string[][]; script?: string; timeoutMs?: number; outsideCheckout?: boolean; dependencies?: string[] }
  /**
   * The user's Resume run, for a host that came back (ADR-0081): each owed
   * landing lands, each task the restart cut with a saved session goes on in
   * it, told the host restarted, and the rest starts as Execute starts it. A
   * script or ops task the restart cut is never run again here: it is listed,
   * with why, for the user. Asked again, it lands and starts nothing twice.
   */
  | { command: 'resume_run' };

type RunScript = Extract<ExecutionCommand, { command: 'run_script' }>;

/** What a control answers besides its line, for the surface whose button asked. */
export type CommandPayload =
  /** `message_task`: the queued message's id, which the surface's button answers with. */
  | { kind: 'message'; id: string }
  /** `force_start` queued behind dependencies still under way, rather than started: the line saying so. */
  | { kind: 'queued'; line: string }
  /**
   * The user's `merge_all`, merged or stopped: what the Merge all card
   * renders. Whether it closed the run is the Session's `run_closed` (ADR-0013).
   */
  | { kind: 'merge'; result: IsolationMergeResult }
  /** The user's `revert_task`, reverted or stopped: which tasks, or the task and files, or the commands that do it by hand. */
  | { kind: 'revert'; result: IsolationRevertResult }
  /** The user's `merge_all` asked first: what it would merge past are these checks, named as the plan names them, and `pastChecks` is the yes (ADR-0055 D9). */
  | { kind: 'merge_hold'; checks: string[] }
  /** The user's `merge_all` asked first: these ops tasks run in their checkout, named as the plan names them, and `besideOps` is the yes (ADR-0020). */
  | { kind: 'merge_beside_ops'; tasks: string[] }
  /** The user's `resume_run`: what it landed, continued and started, and what it left for them (ADR-0081). */
  | { kind: 'resume'; result: ResumeRunResult };

/**
 * What a call came to: `message` is written for the caller, a model included,
 * to act on. A refusal carries a payload only where the act ran and stopped:
 * a Merge all that git would not take.
 */
export type CommandOutcome =
  | { ok: true; message: string; payload?: CommandPayload }
  /** `shows`: the waits whose words the message says whole, read by the planner it goes back to. */
  | { ok: false; outcome: 'refused' | 'declined'; message: string; payload?: CommandPayload; shows?: readonly string[] };

/** What the seam does with a valid command: run it, ask the user first, or refuse with a note the caller can act on. */
export type Consent = { kind: 'allow' } | { kind: 'ask' } | { kind: 'refuse'; reason: string };

/**
 * The effect allowlist (ADR-0035): the user's rule, by name, that covers every
 * command of a `commands` body, or null when none covers it all. A `script`
 * body is never covered.
 */
export type EffectAllowlist = (body: ScriptBody) => string | null;

/** Why the user's exclusions keep a script from running unasked, read at each check, or undefined where none does ({@link exclusionHold}). */
export type ExclusionHolds = (task: HeldFields) => string | undefined;

type HeldFields = Pick<Task, 'type' | 'commands' | 'script' | 'timeoutMs' | 'readOnly'>;

/** No effect is pre-approved until the user's rules are read: the allowlist has no built-in entries. */
const NO_EFFECTS: EffectAllowlist = () => null;

/** A start that leaves its loop's rounds as they are: the user's retry, which starts them over (ADR-0045 L7). */
const OWN_START: CheckStart = { kind: 'own' };

/** How long `run_script` waits for its task to end before it answers that it is still running (ADR-0035). */
export const SCRIPT_ANSWER_WAIT_MS = 60_000;

/**
 * What a supervisor's mandate leaves out, in the words of its level (ADR-0029).
 * Off: it does not act. Watch: it reads and suggests, and every execution
 * command it calls is refused. Act holds every grant the commands need; choosing
 * it is the consent, inside the loop guards, and what a command may never do,
 * like allowing an approval, is still refused by the command itself.
 */
const LEVEL_REFUSAL: Record<SupervisorLevel, string> = {
  act: 'That is not the supervisor\'s to do at any level. Suggest it to the user instead.',
  watch: 'You are the supervisor at Watch: you read and suggest, and cannot run, stop, retry, skip or message tasks, run scripts, answer approvals or merge. Suggest it to the user instead; their reply is an ordinary message, and you can do it then.',
  off: 'The supervisor is off for this run, so it cannot act. Suggest it to the user instead.',
};

/**
 * A check that stops an actor spinning (ADR-0029's loop guards): the trip —
 * the note naming the guard and what would be accepted, and what the user is
 * told — or null to let the call through. Run once the call is valid and
 * consented to, before anyone is asked.
 */
type UserActor = Extract<ExecutionActor, { kind: 'user' }>;

export type LoopGuard = (actor: ExecutionActor, command: ExecutionCommand, target: GuardTarget | undefined) => GuardTrip | null;

/**
 * The loop guards' part of a `run_plan`, which starts many tasks: the ones it
 * would start that a guard has it leave, and those it starts, told before it
 * acts, since a start may end before the call has answered.
 */
export interface RunPlanGuard {
  leaves(actor: ExecutionActor, starts: readonly GuardTarget[]): LeftByRun[];
  starts(actor: ExecutionActor, starts: readonly GuardTarget[]): void;
}

/** A runner request waiting on a task, as the caller is shown it. */
export interface WaitingRequest {
  id: string;
  subject: string;
  /** All it asks for, where `subject` names a command by its first line. */
  words: string;
}

/**
 * The orchestrator's reads the seam judges a call by, and the calls of its
 * that owe no save of their own, passed in as they are.
 */
export type RunReads = Pick<TaskOrchestrator,
  | 'holdReason' | 'oweContinues' | 'dropContinues' | 'slotFree'
  | 'isScheduling' | 'startsHeld' | 'hasLiveWork' | 'runHeld' | 'scheduledRun' | 'startsPending' | 'loopCarried' | 'awaitsResume' | 'advancesOnItsOwn'
  | 'repairWait' | 'loopRunsOn' | 'startWaits' | 'revertScope'
  | 'admitStart' | 'readyFailed' | 'startAtGate' | 'parkedNow' | 'freshStartOf' | 'startsChildPlan' | 'gatesMergeByThemselves' | 'holdStopped' | 'startQueued'
  | 'startedByRun' | 'holdGuarded' | 'takeRunRefusal' | 'mergeWords'>;

/** The user's calls whose every refusal is the reply's to tell, so the timeline draws none of them again. */
const ANSWERED_IN_REPLY: ReadonlySet<ExecutionCommandName> = new Set(['run_plan', 'approve_review', 'merge_all']);

/** Who approved what to run (ADR-0029, ADR-0035); a start the seam consented to approves before it acts. */
export type ApprovalReads = Pick<ApprovalRecord, 'planApproved' | 'isApproved' | 'waitsForApproval' | 'approve' | 'approvePlan'>;

/**
 * What only the Session can answer or do: its settings, its surfaces, the
 * operations that do more than one control, and the planner's script tasks.
 * Supplied from the operations behind the surfaces' buttons, so a command
 * lands exactly as the matching button press does, whoever asked.
 */
export interface ExecutionHost {
  /** Whether the open planner turn is a wake-up, which no person is in front of to ask. */
  wakeUp(): boolean;
  /** Stop a task of a plan below this one, `1/2:#3` as a view or a report shows it (ADR-0055 D20); absent where nothing is below. */
  stopBelow?(written: string, by: 'person' | 'above'): Promise<BelowStop | null>;
  /** Answer a question a plan below holds, by the escalation that lists it (ADR-0053); absent where nothing is below. */
  answerBelow?(id: string, answer: string, reason?: string): Promise<{ ok: boolean; message: string }>;
  /** The plan's task tree; null when there is no plan. */
  tasks(): readonly Task[] | null;
  /** The numbers the plan gave, to say what became of a task that left it. */
  numbers?(): TaskNumbers;
  /** Full autonomy: starts follow plan approval without a question. */
  autonomous(): boolean;
  /** How the user takes their own actions on the surface the session's live host serves (ADR-0030). */
  userControls(): SurfaceControls;
  /** Automatic merging is on and nothing holds it: a merge at a gate or a run's end happens without the user (ADR-0030). */
  mergesByThemselves(): boolean;
  /** The user's autorun setting, as it is now (ADR-0030). */
  autorun(): boolean;
  /** A plan the turn in flight submitted, whose start autorun makes as the turn ends (ADR-0030): a start on its way that no run holds yet. */
  submittedStartWaits(): boolean;
  maxParallel(): number;
  /** The run waits on the user to say how it starts, or to skip isolation, before anything does. */
  runBlocked(): boolean;
  /** The turned-away run can start from the last commit; absent, it cannot. */
  offersLastCommit?(): boolean;
  /** Why nothing may start here, as every surface says it: another host holds the session (ADR-0049). */
  heldRefusal(): string | null;
  /** The runner requests waiting on a task for an answer. */
  waitingRequests(taskId: string): readonly WaitingRequest[];
  /** The one wait a task is in now, by its id, and the words it waits with; undefined while it waits on nobody. */
  waitAsked(taskId: string): { asked: string; words: string } | undefined;
  /** Whether this planner has not been shown that wait's or request's words whole (ADR-0029). */
  unread(asked: string, actor: ExecutionActor): boolean;
  /**
   * A start is told who asked: whether a run it opens continues the last one
   * depends on it (ADR-0029). `keep` is what the run leaves as it is, failed or
   * waiting: Resume run's own, which it continues or leaves to the user (ADR-0081).
   */
  runPlan(actor: ExecutionActor, keep?: ReadonlySet<string>): Promise<void>;
  /**
   * Execute while a run is under way: the run takes in the tasks approved, each
   * starting once its dependencies finish. The user's Execute approves every
   * task first, `approved` of which had waited; the planner's approves none, and
   * `left` still wait. Answers the line that says so. `actor` is who asked: a
   * run the join opens is a person's start only when it is the user's own.
   */
  joinRun(approved: number, left: number, actor: ExecutionActor): Promise<string>;
  /** `note` is a model's note for the attempt it starts, a stopped task's (ADR-0029). */
  startTask(taskId: string, actor: ExecutionActor, note?: RetryNote): Promise<void>;
  /** `actor` is who stopped it: the user's stop holds the supervisor back from it (ADR-0029). */
  stopTask(taskId: string, actor: ExecutionActor): Promise<void>;
  /** `actor` is who stopped it: the user's Stop stands the supervisor down (ADR-0029). */
  stopRun(actor: ExecutionActor): void;
  /** The user's Stop found nothing to stop: what was admitted before it is withdrawn all the same. */
  stopAsked(): void;
  /** A start cleared its last check and is about to act; the user's ends their Stop (ADR-0029). */
  startAsked(actor: ExecutionActor): void;
  /** Whether the task is a delegated task's check (ADR-0055 D8). */
  checksDelegatedTask(taskId: string): boolean;
  /** The checks that hold every merge but the user's (ADR-0055 D9), each as its row names it. */
  mergeHold(): readonly string[];
  /** The ops tasks running in the user's checkout, which hold every merge but the one the user confirms (ADR-0020), each as its row names it. */
  opsInCheckout(): readonly string[];
  /** At Act outside Full, the runner configuration the run landed that no brief names (ADR-0028), which only the user merges into their branch. */
  unaskedLandedConfig(): readonly string[];
  /** A raise of the budget a delegated task's child was given (ADR-0056 M5); `person`: theirs, which lifts their own limit where the task has no budget. Null when it took; otherwise why not. */
  raiseChild(task: Task, tokens: number, person: boolean): Promise<string | null>;
  /** The same for a delegated task whose child has ended, which its Continue then goes on with. */
  raiseEndedChild(task: Task, tokens: number, person: boolean): Promise<string | null>;
  /** The person's answer for a subplanner at their token limit (ADR-0056 M5). Null when it took; otherwise why not. */
  answerLimit(taskId: string, answer: LimitAnswer): Promise<string | null>;
  /** What the request classifier makes of a waiting runner request, with its task's real worktree; undefined once it no longer waits. */
  requestShape(requestId: string): RunnerRequestVerdict | undefined;
  /** Answer a runner's request, as its card does; false once it was answered or withdrawn. */
  answerRequest(requestId: string, decision: ApprovalDecision): boolean;
  /** Keep the reason a person or the planner gave for refusing a task's request, to tell its runner again (ADR-0018 C3). */
  noteDenial(taskId: string, refused: string, note: string): void;
  /** Merge all, through the queue it shares with landings; `besideOps` past the ops tasks running in the checkout. */
  mergeAll(besideOps: boolean): Promise<IsolationMergeResult>;
  /** The plan's last isolated run closed with everything it landed merged into the user's branch, and no run has decided since. */
  runMerged(): boolean;
  /** Keep the call in the timeline, worded as `text`. */
  record(record: ExecutionRecord, text: string): void;
  /** A loop guard stopped a call: the user is told, as the supervisor's message. */
  guardTripped(trip: GuardTrip): void;
  /** The task an edit the open planner turn committed gave this handle; undefined when none did (ADR-0022 P2). */
  turnHandle(name: string): string | undefined;
  /**
   * The script task a `run_script` call would add (ADR-0035), checked as
   * edit_plan's add is, the supervisor's against its loop guards too — or
   * why it cannot be added. Not in the plan yet, so the start rule judges it
   * before anything changes.
   */
  draftScript(call: RunScript, actor: ExecutionActor): { ok: true; task: Task } | { ok: false; errors: string[] };
  /** Put a drafted script task in the plan now, unapproved. */
  addScript(task: Task, actor: ExecutionActor): void;
  /** Settles once the task's attempt is over, `ms` have passed, or `signal` aborted, whichever is first. */
  awaitEnd(taskId: string, ms: number, signal?: AbortSignal): Promise<void>;
  /** The task's result is owed to the planner, in a turn acting for whoever started it (ADR-0037, R2, R3). */
  owe(taskId: string, to: TaskReportTo): void;
  /** What waits on a person now, derived afresh (ADR-0053). */
  escalations(): readonly Escalation[];
  /** Add the task that merges a conflicted task's branch by hand; false when it has no conflict left. */
  resolveConflict(taskId: string): Promise<boolean>;
  /** Replay the run a dirty checkout turned away, as the user chose. */
  continueRun(how: BlockedRunAnswer): Promise<void>;
  /**
   * Switch a task its runner started in another mode to the mode it did
   * start in, with the tasks held behind the same refusal, and let those go
   * (ADR-0018 B2): the user's own edit, never made for them (ADR-0001). The
   * mode switched to and how many tasks; null when it failed on no such refusal.
   */
  switchMode(taskId: string): Promise<{ label: string; count: number } | null>;
  /**
   * Add a change task for what an ops task's attempt changed and had put back
   * (ADR-0020), and make the ops task depend on it: the user's own edit. The
   * change task's title; null when the task waits on no such revert.
   */
  moveOpsChange(taskId: string): Promise<string | null>;
  /** The end of a task's output, as a planner turn is told it; see {@link taskReport}. */
  reportTail(taskId: string): string | undefined;
}

export interface ExecutionCommandsDeps {
  orchestrator: RunReads;
  /** Each task's live attempt, as it stands at the call. */
  attempts: Pick<AttemptReads, 'liveAttempt'>;
  /** The run controls a call reaches, each saved before any surface hears of it (`SessionSaves.controls`). */
  controls: RunControls;
  approvals: ApprovalReads;
  host: ExecutionHost;
  /** The approval card channel a Guarded start asks through. */
  consent: Pick<IApproval, 'request'>;
  /** What this node may do unasked, read at each check (ADR-0056 M1); a root with nothing past what the host says unless set. */
  authority?: NodeAuthority;
  guards?: readonly LoopGuard[];
  /** The guards' part of a `run_plan`; it leaves nothing unless set. */
  runPlanGuard?: RunPlanGuard;
  /** What pre-approves a script's effect (ADR-0035); nothing does unless set. */
  effects?: EffectAllowlist;
  /** The user's `!` rules as they hold for a script; none unless given. */
  holds?: ExclusionHolds;
  now?: () => string;
  /** How long `run_script` waits for its task's end; a minute unless set. */
  scriptWaitMs?: number;
}

/** Commands that start work: they need the user's approval of what they start, and ask in Guarded. */
const STARTS: ReadonlySet<ExecutionCommandName> = new Set(['run_plan', 'run_task', 'retry_task', 'force_start', 'approve_review', 'run_script', 'resume_run']);

/**
 * What a session another host holds refuses before anything changes (ADR-0049).
 * The isolation refuses too, but too late: a new run has cleared the last one's
 * record by then, and a run without worktrees never reaches it. A skip counts,
 * since it restarts a run that ended on a failure.
 */
const REFUSED_WHILE_HELD: ReadonlySet<ExecutionCommandName> = new Set([...STARTS, 'skip_task']);

/**
 * What waits for a landing override, besides the starts: a skip restarts a run
 * that ended on a failure, so it would start work under the landing task.
 */
const HELD_BY_LANDING_OVERRIDE: ReadonlySet<ExecutionCommandName> = new Set([...STARTS, 'skip_task', 'revert_task']);

/** The user's own actions: a model asking for one is refused, and told how the user takes it on their surface. */
const USERS_ONLY: Partial<Record<ExecutionCommandName, UserAction>> = {
  force_start: 'forceStart',
  mark_complete: 'markComplete',
  mark_not_done: 'markNotDone',
  // It takes landed work off the branch: the user's own review decides that, never a model (ADR-0054).
  revert_task: 'revertTask',
  interrupt_task: 'interrupt',
  force_send_queued: 'forceSend',
  remove_queued: 'takeBackQueued',
  cancel_resume: 'cancelResume',
  // The review's sign-off is an older client's way to run the plan: the user's control for it is run.
  approve_review: 'runPlan',
  // The user's answer to a restart, which may land work and continue sessions: no model asks it for them (ADR-0081).
  resume_run: 'runPlan',
};

/**
 * The refusals that tell a model what the user does, worded with the control
 * their surface has for it: a terminal UI has commands and keys, not buttons
 * (ADR-0030).
 */
function userTurnRefusals(controls: SurfaceControls, mergesByThemselves: boolean) {
  const checkpoint = `The user answers it themselves (${controls.answerCheckpoint}): tell them what the runner asks and what you would answer, with why.`;
  return {
    // Automatic merging makes the merge itself, so a planner told to have the user merge would ask for what needs no one.
    merge: mergesByThemselves
      ? 'Merging is the user\'s, and automatic merging is on: landed work merges by itself at the merge gate of an approved task and at the end of the run. A task added since the user ran the plan waits for them to start it, and its gate merges then. Do not ask the user to merge.'
      : `Merging the run's landed work is the user's: they are in this conversation, and merge it themselves (${controls.merge}). Tell them the work is ready to merge.`,
    notApprovedYet: `The user has not run this plan yet, and they run it themselves (${controls.runPlan}). Ask them to.`,
    checkpointIsUsers: `A checkpoint is the user's to answer in their own turn: they are in this conversation. ${checkpoint} Only the supervisor at Act answers one, in a wake-up turn.`,
    /** The supervisor's own refusal for a checkpoint, by the level that denies it: the general one says the user's reply applies a suggestion, which a checkpoint's cannot. */
    checkpointBelowAct: {
      watch: `You are the supervisor at Watch: you read and suggest, and cannot answer a checkpoint. ${checkpoint}`,
      off: `The supervisor is off for this run, so it cannot answer a checkpoint. ${checkpoint}`,
    } satisfies Record<Exclude<SupervisorLevel, 'act'>, string>,
    skipIsUsers: `Skipping a task is the user's in their own turn: they are in this conversation, and skip it themselves (${controls.skipTask}). Suggest it, with why; only the supervisor at Act skips, in a wake-up turn.`,
  };
}

const SCRIPTS_ARE_THE_PLANNERS = 'run_script is the planner\'s: a person adds a script task to the plan and starts it themselves.';

const NO_PLAN_FOR_SCRIPT = 'There is no plan yet, so there is nowhere to add a script task. Submit a plan that holds it.';

/** What autorun needs below the root, where it approves a plan and starts it with no user behind it (ADR-0056 M6). */
const AUTORUN_GRANTS: readonly Grant[] = ['approve', 'control'];

const AUTORUN_JOINS_NOTHING = 'tasks are already running, and in Guarded autorun takes no plan into work under way. Run the plan yourself to start the rest.';
const AUTORUN_RESTARTS_NOTHING = 'a usage limit holds a task, and autorun takes no plan into that run. It resumes at its reset; run the plan yourself and the rest starts then.';

const OVERRIDE_LANDING = 'Another manual override is landing: wait for it to finish, then start or override again.';

const CONFLICT_ANSWERS = 'Add a resolver task, retry it, skip it or mark it complete.';

const ESCALATION_GONE = 'That is no longer waiting on you: it was answered, or the run moved on. Nothing was changed.';

const NEVER_ALLOWS = 'answer_approval never allows. A runner asks because its mode did not cover the request, and allowing it would widen the mode the plan gave the task. Deny it with a note saying what to do instead, or escalate it to the user.';

const ALLOWS_ONLY_THIS = 'At Act, answer_approval allows one request at a time: use "allow", never "allowForTask", which would widen the mode the plan gave the task for the rest of it.';

/** Why the supervisor's allow was refused: the classifier, not its judgement, is the boundary (ADR-0029). */
function classifierRefused(hint: string): string {
  return `Refused: the request classifier does not allow this request, so it cannot be allowed without a person (${hint}). Deny it with a note saying what to do instead.`;
}

/** An act that ran and stopped short: refused, with what it did for the surface to show, and with `said` what the timeline tells the user of it in place of `message`. */
class Stopped extends Error {
  constructor(message: string, readonly payload: CommandPayload | undefined, readonly said?: string) {
    super(message);
  }
}

interface Located {
  task: Task;
  ref: string;
  /** Paused on its runner's usage limit, or after a failed turn, as the call arrived: a continue of it is a resume, worded as one once it has run. */
  paused: boolean;
  /** Passed, with work git refused to land, as the call arrived: a retry of it from its session lands that work, and runs nothing. */
  landsKept: boolean;
}

interface Acted {
  message: string;
  payload?: CommandPayload;
  /** It approved and started nothing, a run on a plan already running: the answer says so, and no start is recorded. */
  startedNothing?: boolean;
  /** What the timeline's line of it goes on with: a leading-space sentence. */
  said?: string;
}

/**
 * `approves`: the tasks the start runs that the user has not approved, which
 * a Guarded planner start in their turn asks them to approve rather than
 * being refused for. `act` is told whether a Stop came since the call was
 * admitted, for a start that goes on after an await of its own.
 */
type Prepared =
  /** `kept` is the reason as the timeline keeps it, where the refusal's own words are the caller's alone. */
  | { refusal: string; kept?: string; shows?: readonly string[] }
  /** A question for the user rather than a refusal: nothing is wrong, and it is not kept in the timeline as one. */
  | { confirm: string; payload: CommandPayload }
  /** Nothing to do and nothing to keep: answered ok, recorded nowhere. */
  | { nothing: string }
  /** `starts`: what a `run_plan` would start, of which `act` leaves the ones it is given. */
  | { act: (stopped: () => boolean, leaves?: ReadonlySet<string>) => Promise<Acted>; approves?: Located[]; starts?: Located[]; asks?: true };

/**
 * The command seam (ADR-0029, #91): the one place an execution action
 * reaches the scheduler, whether the user, a planner turn or the supervisor
 * asked. It resolves the task, checks the call against the plan's state, who
 * asked and the user's approval, asks the user where consent needs a person,
 * runs the Session operation behind the matching button, and records the call
 * in the timeline with who asked. A refusal names the task and the reason,
 * worded for whoever asked to act on ({@link voiceOf}).
 */
export class ExecutionCommands {
  private readonly orchestrator: RunReads;
  private readonly attempts: ExecutionCommandsDeps['attempts'];
  private readonly controls: RunControls;
  private readonly approvals: ApprovalReads;
  private readonly host: ExecutionHost;
  private readonly authority: NodeAuthority;
  private readonly guards: readonly LoopGuard[];
  private readonly effects: EffectAllowlist;
  private readonly now: () => string;
  private readonly scriptWaitMs: number;
  /**
   * The script tasks whose `run_script` card is open. Their consent is the
   * card's to give, to the body it shows: executing the plan meanwhile leaves
   * them out, or a no on the card would come after a yes it never gave.
   */
  private readonly carded = new Set<string>();
  /**
   * The AI or script tasks whose manual override is landing. One lands at a
   * time, and nothing starts meanwhile: a run requested under it would race
   * the work it is landing, which was judged against a plan with no run.
   */
  private readonly overriding = new Set<string>();
  /**
   * When each Resume run's landing began, on a clock each Resume run also
   * reads as it plans (ADR-0081). A run skips an owed landing another began
   * after it planned, even one git has since refused: that run reports it, and
   * git is asked once. Cleared once no Resume run is live.
   */
  private readonly resumeLandings = new Map<string, number>();
  private resumeClock = 0;
  private resumeRuns = 0;

  constructor(private readonly deps: ExecutionCommandsDeps) {
    this.orchestrator = deps.orchestrator;
    this.attempts = deps.attempts;
    this.controls = deps.controls;
    this.approvals = deps.approvals;
    this.host = deps.host;
    this.authority = deps.authority ?? rootAuthority(() => ({ autorun: deps.host.autorun(), autonomous: deps.host.autonomous(), delegationTokens: 0, runners: [], models: {} }));
    this.guards = deps.guards ?? [];
    this.effects = deps.effects ?? NO_EFFECTS;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.scriptWaitMs = deps.scriptWaitMs ?? SCRIPT_ANSWER_WAIT_MS;
  }

  /**
   * `signal` ends a wait on the caller's behalf: `run_script` then answers
   * that its task is still running. A planner's call reads the plan as
   * committed, its own edits in the turn included (ADR-0022 P2).
   */
  async run(asked: ExecutionCommand, actor: ExecutionActor, signal?: AbortSignal): Promise<CommandOutcome> {
    if (asked.command === 'run_script') return this.runScript(asked, actor, signal);
    if (!this.host.tasks()) return { ok: false, outcome: 'refused', message: 'There is no plan yet, so there is nothing to run or stop.' };
    const located = 'task' in asked ? this.locate(asked.task, actor) : undefined;
    // A paused task has no turn to message: what is sent to it resumes it, and is consented to, guarded and recorded as that resume.
    const command: ExecutionCommand = asked.command === 'message_task' && located?.paused
      ? { command: 'retry_task', task: asked.task, from: 'session', message: asked.text }
      : asked;
    const consent = this.consent(actor, command.command);
    const below = command.command === 'stop_task' && !located && parsePlanPath(command.task) ? await this.stopBelow(command, actor, consent) : null;
    if (below) return below;
    if ('task' in command && !located) {
      const gone = goneTaskText(this.host.numbers?.(), this.host.tasks() ?? [], command.task);
      if (gone) return this.refuse(command, actor, undefined, gone);
      if (actor.kind === 'user') return this.refuse(command, actor, undefined, `There is no task "${command.task}" in this plan.`);
      return this.refuse(command, actor, undefined, `No task matches "${command.task}" in the current plan. Name it by id, "#order" (a subtask "#order.sub"), exact title, or the handle an edit_plan call of this reply gave it.`);
    }

    if (consent.kind === 'refuse') return this.refuse(command, actor, located, consent.reason);
    // Whoever speaks for a planner, whatever its level and autonomy: words may wait there for its next turn, and nothing else moves it.
    if (located?.task.atLimit && actor.kind !== 'user' && command.command !== 'message_task') return this.refuse(command, actor, located, limitIsTheirs(capitalize(describe(located))));

    const first = this.prepare(command, actor, located);
    if ('refusal' in first) return { ...this.refuse(command, actor, located, first.kept ?? first.refusal), message: first.refusal, ...(first.shows ? { shows: first.shows } : {}) };
    if ('confirm' in first) return { ok: false, outcome: 'refused', message: first.confirm, payload: first.payload };
    if ('nothing' in first) return { ok: true, message: first.nothing };
    // After the call's own refusals, which name the task an override is landing.
    if (this.overriding.size > 0 && HELD_BY_LANDING_OVERRIDE.has(command.command)) return this.refuse(command, actor, located, OVERRIDE_LANDING);
    const tripped = this.tripped(command, actor, located);
    if (tripped) return tripped;
    const left = first.starts ? this.leftByRun(command, actor, first.starts) : [];
    if ('ok' in left) return left;

    // A start counts as live work for Stop until it has acted — on the card, and while it starts (ADR-0029).
    const admission = STARTS.has(command.command) ? this.orchestrator.admitStart() : null;
    try {
      return await this.carryOut(command, actor, located, consent, first, admission, left);
    } finally {
      admission?.release();
    }
  }

  /**
   * A stop of a task further down (ADR-0055 D20), under this plan's own grant
   * and level, which hold everything below it: the plan that holds the task
   * carries it out and is told. Only a stop reaches past a plan's own tasks:
   * what else a task down there needs is its subplanner's to give. Null where
   * nothing is below, and the reference then names no task as it always did.
   */
  private async stopBelow(command: Extract<ExecutionCommand, { command: 'stop_task' }>, actor: ExecutionActor, consent: Consent): Promise<CommandOutcome | null> {
    if (consent.kind === 'refuse') return this.refuse(command, actor, undefined, consent.reason);
    const outcome = await this.host.stopBelow?.(command.task, actor.kind === 'user' ? 'person' : 'above') ?? null;
    if (!outcome) return null;
    if (!outcome.ok) return this.refuse(command, actor, undefined, outcome.message);
    // Named by its path, since a task of this plan may have the same id.
    this.keep(command, actor, { task: { ...outcome.task, id: outcome.ref }, ref: outcome.ref, paused: false, landsKept: false }, 'done');
    return { ok: true, message: outcome.message };
  }

  /**
   * The user's answer to an escalation (ADR-0053): the list derived afresh,
   * and the option chosen dispatched to the existing command for that wait, as
   * the user, so every check it has still applies and this adds no authority.
   * It takes no actor because it is the user's alone: no planner tool reaches
   * it, and the supervisor keeps its own tools. `confirmed` is the user's yes to
   * an option's `confirm`, which a choice cannot imply.
   */
  async answerEscalation(id: string, option: string, note?: string, confirmed = false, raiseTokens?: number, from?: MachineLabel): Promise<CommandOutcome> {
    const user: UserActor = { kind: 'user', ...(from ? { from } : {}) };
    const refused = (message: string): CommandOutcome => ({ ok: false, outcome: 'refused', message });
    // Its task is another plan's, so no command of this one may take the id.
    if (id.startsWith(BELOW_WAIT) && this.host.answerBelow) {
      if (raiseTokens !== undefined) return refused('A raise is the plan above that one to give. Nothing was changed.');
      const below = await this.host.answerBelow(id, option, note?.trim() || undefined);
      return below.ok ? { ok: true, message: below.message } : refused(below.message);
    }
    const escalation = this.host.escalations().find((e) => e.id === id);
    if (!escalation) return refused(ESCALATION_GONE);
    const chosen = escalation.options.find((o) => o.id === option);
    if (!chosen) {
      const offered = escalation.options.map((o) => `"${o.id}"`);
      return refused(`"${option}" is not an answer to this: use ${offered.length < 2 ? offered.join('') : `${offered.slice(0, -1).join(', ')} or ${offered[offered.length - 1]}`}. Nothing was changed.`);
    }
    if (chosen.confirm && !confirmed) return refused(`${chosen.confirm} Nothing was changed: it needs your explicit yes.`);
    const act = escalationAct(escalation, chosen.id, note, raiseTokens);
    if (act.kind === 'command') return this.run(act.command, user);
    if (act.kind === 'switch-mode') return this.switchModeAndRetry(escalation, act.task, user);
    if (act.kind === 'move-change') return this.moveChangeAndRetry(escalation, act.task);
    try {
      if (act.kind === 'continue-run') {
        await this.host.continueRun(act.how);
        return { ok: true, message: CONTINUED_RUN[act.how] };
      }
      const label = `task ${escalation.task?.ref} "${escalation.task?.title}"`;
      if (!(await this.host.resolveConflict(act.task))) return refused(`${capitalize(label)} has no conflict left to resolve.`);
      return { ok: true, message: `Added a task that resolves the conflict of ${label}.` };
    } catch (err) {
      return refused(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * The change task, then the ops task back in the run behind it, both as the
   * user. Its own start waits on that dependency, which `retry_task` refuses,
   * so this is the Retry button's path, which leaves the start to the scheduler.
   */
  private async moveChangeAndRetry(escalation: Escalation, taskId: string): Promise<CommandOutcome> {
    const label = `task ${escalation.task?.ref} "${escalation.task?.title}"`;
    try {
      const added = await this.host.moveOpsChange(taskId);
      if (added === null) return { ok: false, outcome: 'refused', message: `${capitalize(label)} has no reverted change left to move. Nothing was changed.` };
      await this.controls.retryTask(taskId, 'user');
      return { ok: true, message: `Added "${added}" for the change, and ${label} runs again once it lands.` };
    } catch (err) {
      return { ok: false, outcome: 'refused', message: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The mode switch, then the retry the option names, both as the user: the retry keeps every check the Retry button has. */
  private async switchModeAndRetry(escalation: Escalation, taskId: string, user: UserActor): Promise<CommandOutcome> {
    const label = `task ${escalation.task?.ref} "${escalation.task?.title}"`;
    let switched: { label: string; count: number } | null;
    try {
      switched = await this.host.switchMode(taskId);
    } catch (err) {
      return { ok: false, outcome: 'refused', message: err instanceof Error ? err.message : String(err) };
    }
    if (!switched) return { ok: false, outcome: 'refused', message: `${capitalize(label)} has no mode left to switch: it did not fail on its mode, or that mode is gone. Nothing was changed.` };
    const retried = await this.run({ command: 'retry_task', task: taskId, from: 'fresh' }, user);
    const what = switched.count === 1 ? `${capitalize(label)}` : `${switched.count} tasks`;
    return { ...retried, message: `Switched ${what} to ${switched.label}. ${retried.message}` };
  }

  /** A valid, consented call, from the user's answer where one is needed to the act and its record. */
  private async carryOut(command: ExecutionCommand, actor: ExecutionActor, located: Located | undefined, consent: Consent, first: Extract<Prepared, { act: unknown }>, admission: StartAdmission | null, left: readonly LeftByRun[] = []): Promise<CommandOutcome> {
    const stopped = () => admission !== null && !admission.current();
    let prepared = first;
    if (consent.kind === 'ask' || first.asks) {
      const plan = this.host.tasks();
      const allowed = await this.deps.consent.request(this.question(command, actor, located, first.approves));
      // A Stop clears the card as it withdraws the start: a no it answered for the user is not theirs.
      if (stopped()) return this.refuse(command, actor, located, STOPPED_BEFORE_START);
      if (!allowed) {
        this.keep(command, actor, located, 'declined');
        return { ok: false, outcome: 'declined', message: `The user did not approve: ${this.intent(command, located)}. Do not ask again unless they say so.` };
      }
      // Answering took time: the plan, or the task's state, may have moved on.
      if (this.host.tasks() !== plan) return this.refuse(command, actor, located, 'The plan changed while the user was asked, so nothing was done.');
      const again = this.prepare(command, actor, located);
      if ('refusal' in again) return this.refuse(command, actor, located, again.refusal);
      if ('confirm' in again) return { ok: false, outcome: 'refused', message: again.confirm, payload: again.payload };
      if ('nothing' in again) return { ok: true, message: again.nothing };
      prepared = again;
    }

    // Taken at the last check, before the start awaits anything: a planner edit landing while the spawn is
    // under way changes the plan, and the user consented to the plan as it was checked, not as it becomes.
    // Recorded before it acts too because the scheduler starts only approved tasks (ADR-0035), and a retry
    // or run it hands over is started by the scheduler.
    this.approvals.approve(this.consented(command, actor, located, prepared.approves));
    if (STARTS.has(command.command) && this.startsUnattended(actor)) this.approvals.approvePlan();
    if (STARTS.has(command.command)) this.host.startAsked(actor);
    let acted: Acted;
    try {
      acted = await prepared.act(stopped, new Set(left.map(({ target }) => target.task.id)));
    } catch (err) {
      const refused = this.refuse(command, actor, located, err instanceof Error ? err.message : String(err), err instanceof Stopped ? err.said : undefined);
      return err instanceof Stopped ? { ...refused, payload: err.payload } : refused;
    }
    // A Stop while the act awaited withdrew the start it reports, whichever verb it was: the claim under way
    // ended its attempt quietly, so only the seam's admission sees that the Stop came.
    if (stopped()) return this.refuse(command, actor, located, STOPPED_BEFORE_START);
    if (!acted.startedNothing) this.keep(command, actor, located, 'done', doneDetail(command), {}, acted.said);
    return { ok: true, message: [acted.message, ...left.map(({ target, trip }) => `Left as it is: ${describe(target)}. ${trip.refusal}`)].join(' '), ...(acted.payload ? { payload: acted.payload } : {}) };
  }

  /**
   * `run_script` (ADR-0035): a script task the planner adds and starts in one
   * step, on the plan as committed, the turn's own edits included (ADR-0022
   * P2). Who may is ADR-0035's table ({@link scriptConsent}). A
   * card unanswered or denied leaves the task in the plan, unapproved, for the
   * user to start or remove: absence is denial (ADR-0008, T5). It takes the
   * merge gate and the Merge-all exclusion an ops task takes as it starts,
   * unless it works outside the checkout (ADR-0020), and
   * answers with the task's result, or after a minute that it is still
   * running, when its end is owed to the planner as a report (ADR-0037, R2).
   */
  private async runScript(command: RunScript, actor: ExecutionActor, signal?: AbortSignal): Promise<CommandOutcome> {
    if (!this.host.tasks()) return this.refuse(command, actor, undefined, `${NO_PLAN_FOR_SCRIPT} ${this.startsUnattended(actor) ? 'It starts when your reply ends.' : 'It starts when the user runs the plan.'}`);
    const spec: HeldFields = { type: 'script', commands: command.commands, script: command.script, timeoutMs: command.timeoutMs };
    const consent = this.scriptConsent(actor, scriptBodyOf(spec), this.held(spec));
    if (consent.kind === 'refuse') return this.refuse(command, actor, undefined, consent.reason);
    const draft = this.host.draftScript(command, actor);
    if (!draft.ok) return this.refuse(command, actor, undefined, `The script task was not added: ${draft.errors.join('; ')}`);
    // A mandate answers for a sealed run alone: anything else needs a rule that covers it (ADR-0056 M9).
    if (actor.kind === 'subplanner' && consent.kind === 'allow' && consent.how.by === 'mandate' && !draft.task.readOnly) {
      return this.refuse(command, actor, undefined, `Level ${actor.depth} refused Task "${command.title}": ${SCRIPT_PAST_THE_RULES}.`);
    }
    const unready = this.scriptUnready(draft.task);
    if (unready) return this.refuse(command, actor, undefined, unready);
    if (this.overriding.size > 0) return this.refuse(command, actor, undefined, OVERRIDE_LANDING);
    const tripped = this.tripped(command, actor, undefined);
    if (tripped) return tripped;

    // Live work for Stop while the user is asked; the start takes its own admission as it claims.
    const admission = this.orchestrator.admitStart();
    let how: ScriptConsent | CommandOutcome;
    try {
      this.host.addScript(draft.task, actor);
      how = consent.kind === 'ask' ? await this.askForScript(command, actor, draft.task, admission) : consent.how;
      if ('by' in how) {
        this.approvals.approve([draft.task.id]);
        if (this.startsUnattended(actor)) this.approvals.approvePlan();
      }
    } finally {
      admission.release();
    }
    return 'by' in how ? this.startScript(command, actor, draft.task.id, how, signal) : how;
  }

  /** The card for a script task in the plan, unapproved: the consent it gives, or what the call comes to without it. */
  private async askForScript(command: RunScript, actor: ExecutionActor, draft: Readonly<Task>, admission: StartAdmission): Promise<ScriptConsent | CommandOutcome> {
    const added = this.located(draft.id);
    if (!added) return this.refuse(command, actor, undefined, 'The script task left the plan as it was added, so nothing ran.');
    let allowed: boolean;
    this.carded.add(draft.id);
    try {
      allowed = await this.deps.consent.request(this.question(command, actor, added));
    } finally {
      this.carded.delete(draft.id);
    }
    // The user's Stop withdrew the start; the task stays, as a card left unanswered leaves it.
    if (!admission.current()) return this.refuse(command, actor, added, STOPPED_BEFORE_START);
    if (!allowed) {
      this.keep(command, actor, added, 'declined');
      return { ok: false, outcome: 'declined', message: `The user did not approve running script ${describe(added)}: it stays in the plan, not approved, for them to start or remove. Do not ask again unless they say so.` };
    }
    // The yes was to the body on the card: one changed meanwhile is not what was consented to.
    const now = this.located(draft.id);
    if (!now || !withinScriptConsent(draft, now.task) || (now.task.status !== 'pending' && now.task.status !== 'approved')) {
      return this.refuse(command, actor, now ?? added, `Script ${describe(added)} changed while the user was asked, so it was not started.`);
    }
    return { by: 'card' };
  }

  /**
   * The approved script task's start, and the answer: its result, or that it
   * waits at its merge gate or still runs, which owes the planner its end.
   */
  private async startScript(command: RunScript, actor: ExecutionActor, taskId: string, consent: ScriptConsent, signal: AbortSignal | undefined): Promise<CommandOutcome> {
    const to = reportTo(actor, consent);
    this.host.startAsked(actor);
    const started = this.located(taskId)!;
    const label = `script ${describe(started)}`;
    const answered = (result: ScriptResult, message: string, located: Located = started): CommandOutcome => {
      this.keep(command, actor, located, 'done', undefined, { consent, result });
      return { ok: true, message };
    };
    // Answering took time: what holds it now is read afresh.
    const waits = this.orchestrator.startWaits(started.task);
    const gate = (waitOf(waits, 'merge-gate')?.unmerged ?? []).flatMap((id) => this.located(id) ?? []);
    if (gate.length > 0) {
      this.orchestrator.startAtGate(taskId);
      this.host.owe(taskId, to);
      return answered('gated', `Added ${label}, approved to run, but it waits at its merge gate: the work of ${named(gate)} is not merged into the user's branch yet. ${this.orchestrator.gatesMergeByThemselves ? 'It starts once automatic merging merges that work, by itself' : `It starts once the user merges it (${this.host.userControls().merge})`}, and its result reaches you in a run update when it ends. Tell the user.`);
    }
    const unready = this.scriptUnready(started.task);
    if (unready) return this.refuse(command, actor, started, `Approved ${label}, but it did not start: ${unready} It stays in the plan, approved: start it with run_task once that clears.`);
    try {
      await this.host.startTask(taskId, actor);
    } catch (err) {
      return this.refuse(command, actor, started, `Approved ${label}, but it did not start: ${err instanceof Error ? err.message : String(err)} It stays in the plan, approved: start it with run_task once that clears.`);
    }
    if (this.host.runBlocked()) {
      this.host.owe(taskId, to);
      return answered('running', `${this.voiceOf({ kind: 'planner-turn' }).blockedRun(this.lastCommitOffered)} ${capitalize(label)} is approved and starts once they do; its result reaches you in a run update when it ends.`);
    }
    await this.host.awaitEnd(taskId, this.scriptWaitMs, signal);
    // Read as the wait ends, not as it was told: an end that came since is answered here, never owed as well.
    const now = this.located(taskId);
    if (!now) return answered('stopped', `${capitalize(label)} was removed from the plan before it ended, so it has no result.`);
    if (reportEnded(now.task) || (!this.running(taskId) && now.task.status !== 'in_progress')) {
      return answered(scriptResultOf(now.task), `Ran ${label}. ${taskReport(now.task, this.host.reportTail(taskId))}`, now);
    }
    this.host.owe(taskId, to);
    return answered('running', `${capitalize(label)} is still running after a minute. Its result reaches you in a run update when it ends: tell the user so. Read its output meanwhile with task_output "${now.ref}".`, now);
  }

  /**
   * Why a script task cannot start as `run_script` would start it, but for its
   * merge gate, at which it waits: another host holding the session, a
   * dependency that failed or has not finished, a Merge all under way, every
   * slot taken. Null when it can.
   */
  private scriptUnready(task: Readonly<Task>): string | null {
    const held = this.host.heldRefusal();
    if (held) return held;
    const waits = this.orchestrator.startWaits(task);
    const one = (n: number, a: string, b: string) => (n === 1 ? a : b);
    const failed = (waitOf(waits, 'blocked')?.failed ?? []).flatMap((id) => this.located(id) ?? []);
    if (failed.length > 0) return `Script task "${task.title}" would depend on ${named(failed)}, which failed. Retry ${one(failed.length, 'it', 'them')} first, or leave the dependency out.`;
    const unmet = (waitOf(waits, 'dependencies')?.waiting ?? []).flatMap((id) => this.located(id) ?? []);
    if (unmet.length > 0) {
      return `Script task "${task.title}" would depend on ${unmet.map((dep) => `${describe(dep)} (${depState(dep.task)})`).join(', ')}, which ${one(unmet.length, 'has', 'have')} not finished. Call run_script once ${one(unmet.length, 'it has', 'they have')}, or add the script task with edit_plan to run after ${one(unmet.length, 'it', 'them')}.`;
    }
    if (waitOf(waits, 'merging')) return 'A Merge all is under way, and a script task never runs alongside one. Call run_script again once it has finished.';
    if (waitOf(waits, 'merge-gate')) return null;
    return this.slotRefusal(task);
  }

  /** Why a start of `task` has no slot in this session, or null. A script that only waits outside the checkout takes none and has a bound of its own (ADR-0059 L1), and a child plan's opening takes none (ADR-0055 D18). */
  private slotRefusal(task: Readonly<Task>, tasks?: readonly Task[]): string | null {
    const running = this.all(tasks).flatMap(({ task: t }) => {
      const attempt = this.attempts.liveAttempt(t.id);
      return attempt ? [{ task: t, holdsSlot: attempt.holdsSlot }] : [];
    });
    if (worksOutsideCheckout(task)) return waitsRefusal(running.filter((r) => worksOutsideCheckout(r.task)).length);
    if (this.orchestrator.startsChildPlan(task)) return null;
    const live = running.filter((r) => r.holdsSlot).length;
    return live >= this.host.maxParallel() ? slotsFullRefusal(live, 'session') : null;
  }

  /**
   * Who may run a script, as ADR-0035's table says. An effect the user's
   * allowlist covers runs in every row but one, and is recorded by its rule.
   * In the user's turn: otherwise autorun in Full runs it, on a first plan as
   * on an approved one (ADR-0030), and failing that they are asked on the
   * card. The supervisor's level decides for it first: at Watch it is refused,
   * to suggest it instead, covered or not; at Act it runs, the task it adds
   * being approved (ADR-0029). A subplanner's is its grants alone (ADR-0056 M6).
   */
  private scriptConsent(actor: ExecutionActor, body: ScriptBody | null, held: string | undefined): { kind: 'allow'; how: ScriptConsent } | { kind: 'ask' } | { kind: 'refuse'; reason: string } {
    // A rule the user wrote covers the whole of a `commands` body, or nothing does.
    const covered = (): ScriptConsent | undefined => {
      const rule = body && 'commands' in body ? this.effects(body) : null;
      return rule ? { by: 'allowlist', rule } : undefined;
    };
    switch (actor.kind) {
      case 'user':
      case 'autorun': return { kind: 'refuse', reason: SCRIPTS_ARE_THE_PLANNERS };
      case 'supervisor': {
        const level = this.supervisorConsent(actor.level, 'run_script');
        if (level.kind !== 'allow') return level;
        return held ? { kind: 'refuse', reason: heldScriptRefusal(held) } : { kind: 'allow', how: covered() ?? { by: 'act' } };
      }
      case 'subplanner': {
        const held = this.grantConsent(actor, 'run_script');
        if (held.kind !== 'allow') return held;
        const mandate = this.mandateOf(actor);
        // As the root's would under the same settings, unless what it holds seals this body (ADR-0056 M9).
        const asRoot = mandate.unattended && body !== null && !runsSealed(mandate, body);
        return { kind: 'allow', how: covered() ?? { by: asRoot ? 'autorun' : 'mandate' } };
      }
      case 'planner-turn': {
        if (held) return this.nobodyAsked(actor) ? { kind: 'refuse', reason: heldScriptRefusal(held) } : { kind: 'ask' };
        const how: ScriptConsent | undefined = covered() ?? (this.startsUnattended(actor) ? { by: 'autorun' } : undefined);
        return how ? { kind: 'allow', how } : { kind: 'ask' };
      }
    }
  }

  /**
   * Of the tasks a planner edit wrote, the ones autorun approves as the edit
   * commits. Under Full every one of them, a rewritten script's new body
   * included, for the user's turn and a supervisor at Act alike. Otherwise only
   * in the user's turn, and all but a script task, which runs unasked only
   * where `run_script` would run it unasked (ADR-0035), so under Guarded it
   * waits for the user unless their effect allowlist covers it. Its row shows
   * the body verbatim, and starting it is their consent. Below the root this
   * is the `approve` grant (ADR-0056 M6).
   */
  autorunApproves(actor: ExecutionActor, written: readonly Readonly<Task>[]): string[] {
    if (!this.mandateOf(actor).grants.has('approve')) return [];
    if (this.startsUnattended(actor)) return this.unheld(written.map((t) => t.id), written);
    if (actor.kind !== 'planner-turn') return [];
    return written.filter((t) => t.type !== 'script' || this.scriptConsent(actor, scriptBodyOf(t), this.held(t)).kind === 'allow').map((t) => t.id);
  }

  /** Of `ids`, the tasks no exclusion holds: what an edit may approve with nobody asked. */
  unheld(ids: readonly string[], tasks: readonly Readonly<Task>[] = flattenTasks([...this.host.tasks() ?? []])): string[] {
    const held = new Set(tasks.filter((t) => this.held(t) !== undefined).map((t) => t.id));
    return ids.filter((id) => !held.has(id));
  }

  /**
   * The scripts an edit brought under an exclusion, and those it lifted out of
   * the seal while one holds them: an earlier approval, the user's of a sealed
   * run among them, is no consent to that.
   */
  newlyHeld(before: readonly Task[], after: readonly Task[]): string[] {
    const stood = new Map(flattenTasks([...before]).map((t) => [t.id, t]));
    return flattenTasks([...after]).filter((t) => {
      const was = stood.get(t.id);
      return was !== undefined && this.held(t) !== undefined && (this.held(was) === undefined || (was.readOnly === true && !t.readOnly));
    }).map((t) => t.id);
  }

  /** The root planner's alone: a child's script is held as it is written (ADR-0056 M9). */
  private held(task: HeldFields): string | undefined {
    return this.authority.depth === 0 ? this.deps.holds?.(task) : undefined;
  }

  /** A script only a person can let run now. */
  private waitsOnExclusion({ task }: Located): boolean {
    return !this.approvals.isApproved(task.id) && this.held(task) !== undefined;
  }

  private nobodyAsked(actor: ExecutionActor): boolean {
    return actor.kind === 'supervisor' || (actor.kind === 'planner-turn' && this.host.wakeUp());
  }

  /**
   * A task `run_script` answered for before it ended has ended: its result
   * joins the timeline beside its start, with who asked and how it was
   * consented to (ADR-0035).
   */
  scriptEnded(taskId: string, to: TaskReportTo): void {
    const located = this.located(taskId);
    if (!located) return;
    const actor = reportActor(to);
    this.keep({ command: 'run_script', title: located.task.title }, actor, located, 'done', undefined, { consent: to.consent, result: scriptResultOf(located.task), ended: true });
  }

  private tripped(command: ExecutionCommand, actor: ExecutionActor, located: Located | undefined): CommandOutcome | null {
    for (const guard of this.guards) {
      const trip = guard(actor, command, located);
      if (!trip) continue;
      const refused = this.refuse(command, actor, located, trip.refusal);
      this.host.guardTripped(trip);
      return refused;
    }
    return null;
  }

  /**
   * Which of the tasks a `run_plan` would start the loop guards have it leave,
   * each told as any trip is. The rest start; a call that has nothing else to
   * start, but what waits on a task it leaves, is refused as a retry of one is.
   */
  private leftByRun(command: ExecutionCommand, actor: ExecutionActor, starts: readonly Located[]): LeftByRun[] | CommandOutcome {
    const guard = this.deps.runPlanGuard;
    if (!guard) return [];
    const left = guard.leaves(actor, starts);
    const ids = new Set(left.map(({ target }) => target.task.id));
    const behind = heldBehind(this.host.tasks() ?? [], ids);
    const rest = starts.filter(({ task }) => !ids.has(task.id));
    const refused = left.length > 0 && rest.every(({ task }) => behind.has(task.id))
      ? this.refuse(command, actor, undefined, left.map(({ trip }) => trip.refusal).join(' ')) : null;
    for (const { trip } of left) this.host.guardTripped(trip);
    if (refused) return refused;
    guard.starts(actor, rest);
    return left;
  }

  /** The tasks a `run_plan` of this actor's starts, as the run it opens or joins takes them. */
  private startedByRun(all: readonly Located[], joins: boolean, unattended: boolean): Located[] {
    if (!this.deps.runPlanGuard) return [];
    const ids = new Set(this.orchestrator.startedByRun(joins).map((t) => t.id));
    return all.filter((entry) => ids.has(entry.task.id) && (unattended ? !this.waitsOnExclusion(entry) : this.approvals.isApproved(entry.task.id)));
  }

  /**
   * The tasks a start approves, read from the plan as it stands at the
   * command's last check. Autorun starts a plan as the user's standing
   * instruction, so its start approves what it runs as the user's does; so
   * does a start under Full with autorun. Under Guarded it leaves a script task
   * the commit left unapproved: that waits for the user (ADR-0035). A yes on
   * the card approves the tasks the card named, and no others.
   */
  private consented(command: ExecutionCommand, actor: ExecutionActor, located: Located | undefined, named: readonly Located[] = []): string[] {
    if (!STARTS.has(command.command)) return [];
    if (this.asksToApprove(actor)) return named.flatMap(({ task }) => withSubtasks(task));
    if (actor.kind !== 'user' && actor.kind !== 'autorun' && !this.startsUnattended(actor)) return [];
    const asked = new Set(named.map(({ task }) => task.id));
    const leaves = (entry: Located) => actor.kind !== 'user' && !asked.has(entry.task.id) && (this.waitsOnExclusion(entry)
      || (actor.kind === 'autorun' && !this.host.autonomous() && entry.task.type === 'script' && !this.approvals.isApproved(entry.task.id)));
    if (located) return leaves(located) ? [] : withSubtasks(located.task);
    return this.all().filter((entry) => !leaves(entry)).map(({ task }) => task.id).filter((id) => !this.carded.has(id));
  }

  /** Read at each start, so switching autorun or Full off stops it at once. Below Act the level has refused the call before this is read. See {@link startsUnattended}. */
  private startsUnattended(actor: ExecutionActor): boolean {
    return startsUnattended(actor, this.mandateOf(actor));
  }

  /** The mandate that answers for `actor` now: read at each check, so a change reaches the next one (ADR-0056 M1). */
  private mandateOf(actor: ExecutionActor): Mandate {
    return this.authority.mandate(actor.kind === 'supervisor' ? actor.level : 'off');
  }

  /** The refusals that name what the user does, for the surface and the merging that stand now. */
  private refusals(): ReturnType<typeof userTurnRefusals> {
    return userTurnRefusals(this.host.userControls(), this.host.mergesByThemselves());
  }

  /** How a refusal points `actor` on: the user is told their controls, a model its tools and the user's actions. */
  private voiceOf(actor: ExecutionActor): Voice {
    const controls = this.host.userControls();
    // A gate merges by itself only in an open run: once it has closed, a refused start waits for Merge all whatever the setting says.
    const merges = this.host.mergesByThemselves() && this.orchestrator.gatesMergeByThemselves;
    switch (actor.kind) {
      case 'user': return USER_VOICE;
      case 'supervisor':
      case 'subplanner': return supervisorVoice(controls, merges);
      case 'planner-turn':
      case 'autorun': return modelVoice(controls, merges);
    }
  }

  /** Why a model may not take one of the user's own actions. */
  private usersOnly(action: UserAction): string {
    const control = this.host.userControls()[action];
    // Verdicts come from evidence: a vouch by proxy would land work nobody checked.
    if (action === 'markComplete') return `Marking a task complete is the user's alone: it lands the work as if someone had checked it, and only they vouch for work. If you think it is done, tell them why; they can mark it complete (${control}).`;
    return `Only the user may ${actionPhrase(action)}: they are in this conversation, and do it themselves (${control}). Suggest it to them, with why.`;
  }

  /** Whether this start asks the user on a card: {@link asksToApprove}. */
  private asksToApprove(actor: ExecutionActor): boolean {
    return asksToApprove(actor, () => this.consent(actor, 'run_task'));
  }

  /**
   * Who may do what, in the one place it is decided (ADR-0056 M6): the user's
   * own call needs no consent, and their own controls are theirs alone; a turn
   * the user opened keeps ADR-0029's table, since a person needs no mandate: it
   * may always end or steer work, and starts it only as the autonomy level says.
   * The supervisor's level decides for it through its mandate, and a subplanner
   * has its grants alone, allow or refuse: nobody is there to ask.
   */
  consent(actor: ExecutionActor, command: ExecutionCommandName): Consent {
    const action = USERS_ONLY[command];
    if (action && actor.kind !== 'user') return { kind: 'refuse', reason: this.usersOnly(action) };
    if (actor.kind === 'subplanner') return this.grantConsent(actor, command);
    if (command === 'answer_checkpoint') return this.checkpointConsent(actor);
    switch (actor.kind) {
      case 'user': return { kind: 'allow' };
      case 'autorun': return this.autorunConsent();
      // A merge by proxy would add a route to the user's branch for nothing: they are present, and can press it (ADR-0029).
      case 'planner-turn': if (command === 'merge_all') return { kind: 'refuse', reason: this.refusals().merge };
        // Skip decides that work will not be waited for: the user decides that, or a supervisor they let act.
        if (command === 'skip_task') return { kind: 'refuse', reason: this.refusals().skipIsUsers };
        return !STARTS.has(command) || this.host.autonomous() ? { kind: 'allow' } : { kind: 'ask' };
      case 'supervisor': return this.supervisorConsent(actor.level, command);
    }
  }

  private supervisorConsent(level: SupervisorLevel, command: ExecutionCommandName): Consent {
    return allowsCommand(this.authority.mandate(level), command) ? { kind: 'allow' } : { kind: 'refuse', reason: LEVEL_REFUSAL[level] };
  }

  private grantConsent(actor: Extract<ExecutionActor, { kind: 'subplanner' }>, command: ExecutionCommandName): Consent {
    // It only ends work, and was consented to above: a plan whose grants were withdrawn is one to be able to stop.
    if (command === 'stop_task' && (actor.person || actor.above)) return { kind: 'allow' };
    const mandate = this.mandateOf(actor);
    return allowsCommand(mandate, command) ? { kind: 'allow' } : { kind: 'refuse', reason: missingGrant(actor.depth, mandate, COMMAND_GRANTS[command] ?? command) };
  }

  /**
   * Autorun is the user's standing instruction, so at the root it is not held
   * to a level: Watch has no `control`, and autorun still starts its plan. Below
   * the root there is no user behind it, and `approve` and `control` narrow it
   * (ADR-0056 M6).
   */
  private autorunConsent(): Consent {
    const { depth } = this.authority;
    if (depth === 0) return { kind: 'allow' };
    const mandate = this.authority.mandate('off');
    const lacking = AUTORUN_GRANTS.find((grant) => !mandate.grants.has(grant));
    return lacking ? { kind: 'refuse', reason: missingGrant(depth, mandate, lacking) } : { kind: 'allow' };
  }

  /**
   * A checkpoint asks a person for judgement on the work, so the user answers
   * it from the task's card; the supervisor may only at Act, in a wake-up turn
   * (ADR-0029). A planner turn is in the user's own conversation, and autorun
   * only starts plans.
   */
  private checkpointConsent(actor: Exclude<ExecutionActor, { kind: 'subplanner' }>): Consent {
    switch (actor.kind) {
      case 'user': return { kind: 'allow' };
      case 'supervisor': {
        const consent = this.supervisorConsent(actor.level, 'answer_checkpoint');
        return consent.kind === 'refuse' && !actsForUser(actor.level) ? { kind: 'refuse', reason: this.refusals().checkpointBelowAct[actor.level] } : consent;
      }
      case 'planner-turn':
      case 'autorun': return { kind: 'refuse', reason: this.refusals().checkpointIsUsers };
    }
  }

  /**
   * Whether the command can run now, and how, judged against `tasks`: the
   * plan as committed. Read afresh after a question, since answering takes
   * time.
   */
  private prepare(command: ExecutionCommand, actor: ExecutionActor, located: Located | undefined, tasks: readonly Task[] = this.host.tasks() ?? []): Prepared {
    const held = REFUSED_WHILE_HELD.has(command.command) ? this.host.heldRefusal() : null;
    if (held) return { refusal: held };
    switch (command.command) {
      case 'run_plan': return this.prepareRunPlan(actor, tasks);
      case 'run_task': return this.prepareStart(located!, actor, 'run', tasks);
      case 'retry_task': {
        const refusal = raiseRefusal(command, located!);
        if (refusal) return { refusal };
        return command.from === 'fresh'
        ? this.prepareStart(located!, actor, 'retry', tasks, command.message)
        : located!.paused ? this.prepareResume(located!, actor, command.message)
          : located!.landsKept ? this.prepareLandKept(located!, actor)
          : this.prepareContinue(located!, actor, command.message, command.raiseTokens);
      }
      case 'stop_task': return this.prepareStop(located!, actor);
      case 'stop_run': return this.prepareStopRun(actor);
      case 'message_task': return this.prepareMessage(located!, command, actor);
      case 'answer_approval': return this.prepareAnswer(located!, command, actor);
      case 'merge_all': return this.prepareMergeAll(actor, command);
      case 'skip_task': return this.prepareSkip(located!, actor, command.reason);
      case 'force_start': return this.prepareForceStart(located!);
      case 'mark_complete': return this.prepareMarkComplete(located!, command);
      case 'mark_not_done': return this.prepareMarkNotDone(located!, command);
      case 'revert_task': return this.prepareRevert(located!, command);
      case 'interrupt_task': return this.prepareInterrupt(located!);
      case 'force_send_queued': return this.prepareQueued(located!, command.id, 'force');
      case 'remove_queued': return this.prepareQueued(located!, command.id, 'remove');
      case 'cancel_resume': return this.prepareCancelResume(located!);
      case 'answer_checkpoint': return this.prepareCheckpoint(located!, command, actor);
      case 'approve_review': return this.prepareApproveReview();
      case 'resume_run': return this.prepareResumeRun(actor);
      // Its task is not in the plan until the call adds it, so it has a path of its own: see runScript.
      case 'run_script': return { refusal: 'run_script adds its own task, so it is never judged against one.' };
    }
  }

  /** `start`, and why the run it opens was refused, if it was. */
  private async refusalOf(start: () => Promise<unknown>): Promise<IsolationRefused | null> {
    this.orchestrator.takeRunRefusal();
    await start();
    return this.orchestrator.takeRunRefusal();
  }

  /** `start`, which fails where its run was refused: whoever asked would otherwise follow one that never comes. The user has the notice's words already. */
  private async unrefused(actor: ExecutionActor, start: () => Promise<unknown>): Promise<void> {
    const refusal = await this.refusalOf(start);
    if (refusal) throw new Error(actor.kind === 'user' ? `Nothing started: ${refusal.brief}` : refusal.refused);
  }

  private prepareRunPlan(actor: ExecutionActor, tasks: readonly Task[]): Prepared {
    const all = this.all(tasks);
    const live = all.filter(({ task }) => this.running(task.id));
    const working = this.orchestrator.hasLiveWork;
    // No plan submitted asks to take a hold's run on (ADR-0030): that is the user's Execute.
    if (actor.kind === 'autorun' && !working && this.orchestrator.runHeld) return { refusal: AUTORUN_RESTARTS_NOTHING };
    // A run that is open with nothing live is joined too, one a dirty checkout parked included: a new run would take back its pause and what failed in it (ADR-0018 U1, ADR-0053).
    // A planner joins one that ended on a failure as well: a retry continues that run, and the fresh chance a new one gives is not the planner's to ask for.
    if (working || this.orchestrator.runHeld || this.orchestrator.scheduledRun || (actor.kind === 'planner-turn' && this.orchestrator.awaitsResume)) {
      const waiting = all.filter(({ task }) => this.approvals.waitsForApproval(task.id) && !this.carded.has(task.id));
      // Autorun under Guarded stays out of it: its join would approve a script task the user was never shown (ADR-0035).
      if (actor.kind === 'autorun' && !this.host.autonomous()) return { refusal: AUTORUN_JOINS_NOTHING };
      // The user's Execute, and autorun for them, approves what waits rather than restarting the run under way; counted before the approval it records.
      if (actor.kind === 'user' || actor.kind === 'autorun') {
        const approving = actor.kind === 'user' ? waiting : waiting.filter((entry) => !this.waitsOnExclusion(entry));
        return {
          act: async () => {
            // A scheduled run already has every approved task, and readies no failure: with nothing waiting, the join starts nothing.
            const scheduled = this.orchestrator.scheduledRun;
            // The fresh chance is the user's to ask for: autorun's join leaves a failure as it is (ADR-0053).
            const released = actor.kind === 'user' && this.orchestrator.readyFailed();
            const startedNothing = scheduled && approving.length === 0 && !released;
            const joined = await this.host.joinRun(approving.length, waiting.length - approving.length, actor);
            return { message: this.host.runBlocked() ? this.voiceOf(actor).blockedRun(this.lastCommitOffered) : joined, ...(startedNothing ? { startedNothing } : {}) };
          },
        };
      }
      // Tasks started one by one are no scheduled run, so nothing starts their dependents: this call makes them one.
      // It approves nothing, and the scheduler starts only approved tasks, so it grants what run_task already does (ADR-0035);
      // under Full with autorun it approves what waits, since nobody is asked there.
      const unattended = this.startsUnattended(actor);
      if (!unattended && !this.approvals.planApproved) {
        return { refusal: `${this.refusals().notApprovedYet} Tasks started with run_task are not a scheduled run, so their dependents start only once the user runs the plan.` };
      }
      const excluded = unattended ? waiting.filter((entry) => this.waitsOnExclusion(entry)) : [];
      const asks = excluded.length > 0 && !this.nobodyAsked(actor);
      const left = asks ? [] : excluded;
      return {
        ...(asks ? { approves: excluded, asks } : {}),
        ...(actor.kind === 'supervisor' || actor.kind === 'subplanner' ? { starts: this.startedByRun(all, true, unattended) } : {}),
        act: async (_stopped, leaves) => {
          for (const id of leaves ?? []) this.orchestrator.holdGuarded(id);
          await this.unrefused(actor, () => (unattended ? this.host.joinRun(waiting.length - left.length, left.length, actor) : this.host.joinRun(0, waiting.length, actor)));
          if (this.host.runBlocked()) return { message: this.voiceOf(actor).blockedRun(this.lastCommitOffered) };
          const held = unattended || waiting.length === 0 ? '' : ` ${capitalize(numbered(waiting))} ${waiting.length === 1 ? 'was' : 'were'} added after the user ran the plan, so ${waiting.length === 1 ? 'it waits' : 'they wait'} until they start ${waiting.length === 1 ? 'it' : 'them'} or run the plan again.`;
          const under = live.length === 0 ? '' : `${numbered(live)} ${live.length === 1 ? 'is' : 'are'} already running, and `;
          const limit = this.orchestrator.runHeld ? ' A usage limit holds the run, so nothing starts before its reset.' : '';
          return { message: this.runningLine(actor, `The plan is running: ${under}each task in the run starts as its dependencies finish.${limit}${held}${this.exclusionLines(left)}${this.failuresJoined(actor)}`) };
        },
      };
    }
    // A new run leaves a skipped task skipped, as it leaves a completed one done.
    const toRun = all.filter(({ task }) => task.type !== 'user' && task.status !== 'completed' && task.status !== 'skipped');
    if (toRun.length === 0) return { refusal: nothingLeftToRun(all) };
    let approves: Located[] = [];
    // Autorun is the user's standing instruction: its run is the user's approval, as Execute plan is, and so is a start it lets a planner make in Full.
    if (actor.kind !== 'user' && actor.kind !== 'autorun' && !this.startsUnattended(actor)) {
      // Executing the plan is how the user first takes it as theirs, so no card stands in for it.
      if (!this.approvals.planApproved) {
        return { refusal: this.refusals().notApprovedYet };
      }
      // A planner's run leaves what failed as it is, so no card asks to run it.
      approves = toRun.filter(({ task }) => !this.approvals.isApproved(task.id) && !(actor.kind === 'planner-turn' && task.status === 'failed'));
      if (approves.length > 0 && !this.asksToApprove(actor)) {
        const one = approves.length === 1;
        return { refusal: `${capitalize(named(approves))} ${one ? 'was' : 'were'} added after the user ran the plan, so ${one ? 'it waits' : 'they wait'} for them. Ask the user to run the plan again themselves.` };
      }
    }
    // Where nobody would be asked, what an exclusion holds still is: on the card, or left to wait.
    const excluded = actor.kind !== 'user' && actor.kind !== 'autorun' && this.startsUnattended(actor)
      ? toRun.filter((entry) => this.waitsOnExclusion(entry) && !(actor.kind === 'planner-turn' && entry.task.status === 'failed')) : [];
    const asks = excluded.length > 0 && !this.nobodyAsked(actor);
    if (asks) approves = excluded;
    const left = asks ? [] : excluded;
    return {
      ...(approves.length > 0 ? { approves } : {}),
      ...(asks ? { asks } : {}),
      ...(actor.kind === 'supervisor' || actor.kind === 'subplanner' ? { starts: this.startedByRun(all, false, true) } : {}),
      act: async (_stopped, leaves) => {
        for (const id of leaves ?? []) this.orchestrator.holdGuarded(id);
        await this.unrefused(actor, () => this.host.runPlan(actor, ...(leaves?.size ? [leaves] : [])));
        if (this.host.runBlocked()) return { message: this.voiceOf(actor).blockedRun(this.lastCommitOffered) };
        const started = this.all().filter(({ task }) => this.running(task.id));
        const waits = this.exclusionLines(left);
        if (started.length > 0) return { message: this.runningLine(actor, `The plan is running: ${(actor.kind === 'user' || actor.kind === 'autorun' ? named : numbered)(started)} started, and the rest start as their dependencies finish.${waits}`) };
        return {
          message: this.runningLine(actor, `${this.orchestrator.startsHeld
            ? 'The plan is running: what is ready starts once this reply ends, and the rest as their dependencies finish.'
            : 'The plan is running; nothing could start yet. Read the plan to see what each task waits on.'}${waits}`),
        };
      },
    };
  }

  /** What a `run_plan` leaves waiting for the user over their exclusions, each with its rule. */
  private exclusionLines(left: readonly Located[]): string {
    return left.map((entry) => ` ${capitalize(numbered([entry]))} waits for the user: the planner allowlist ${this.held(entry.task)}. Tell them.`).join('');
  }

  /** What a supervisor's `run_plan` leaves failed in the run it joins, where a new run would have retried it. */
  private failuresJoined(actor: ExecutionActor): string {
    const failed = actor.kind === 'supervisor' || actor.kind === 'subplanner' ? this.all().filter(({ task }) => task.status === 'failed') : [];
    return failed.length === 0 ? '' : ` ${capitalize(numbered(failed))} failed and ${failed.length === 1 ? 'stays' : 'stay'} failed: joining a run retries nothing.`;
  }

  /**
   * What a planner is told of its `run_plan`: it leaves a failure as it is
   * (ADR-0053), so the line says so, and where nothing was left to start the
   * run has ended again and the line does not say it runs.
   */
  private runningLine(actor: ExecutionActor, running: string): string {
    const failed = actor.kind === 'planner-turn' ? this.all().filter(({ task }) => task.status === 'failed') : [];
    if (failed.length === 0) return running;
    const left = `${capitalize(numbered(failed))} failed and ${failed.length === 1 ? 'stays' : 'stay'} failed, and run_plan gives no fresh chance. ${this.voiceOf({ kind: 'planner-turn' }).retry}`;
    return this.orchestrator.isScheduling || this.orchestrator.hasLiveWork || this.orchestrator.runHeld ? `${running} ${left}` : `Nothing could start. ${left}`;
  }

  /**
   * A start of one task: `run_task`, or a fresh `retry_task`, which also takes
   * a task that failed or waits on the user. A model's fresh retry may carry
   * `message`, its note for the new attempt (ADR-0029); the user's own retry
   * takes none.
   */
  private prepareStart(located: Located, actor: ExecutionActor, how: 'run' | 'retry', tasks: readonly Task[], message?: string): Prepared {
    const { task } = located;
    const label = describe(located);
    const voice = this.voiceOf(actor);
    if (task.type === 'user') return { refusal: `${capitalize(label)} is a user task: ${voice.byHand}` };
    const completing = this.completingRefusal(located);
    if (completing) return { refusal: completing };
    if (this.running(task.id) || task.status === 'in_progress') {
      return { refusal: how === 'run' ? `${capitalize(label)} is already running.` : `${capitalize(label)} is running: ${voice.stopOrSteer}` };
    }
    if (task.status === 'completed') return { refusal: `${capitalize(label)} has already completed. ${voice.completed}` };
    const skipped = this.skippedRefusal(located, actor);
    if (skipped) return { refusal: skipped };
    // Only the user's retry starts a check's rounds over (ADR-0045 L7).
    const keepsRounds = how === 'run' || actor.kind !== 'user';
    const start = keepsRounds ? this.checkStart(task) : OWN_START;
    const repeating = this.betweenRounds(located, start, tasks);
    if (repeating) return { refusal: repeating };
    // Past that refusal, nothing else will run a check between rounds: this start is its next round.
    const nextRound = start.kind === 'own' ? undefined : start.wait;
    const settled = !nextRound && (task.status === 'failed' || task.status === 'awaiting_user' || task.status === 'skipped');
    const note = noteOf(actor, message);
    // A stop leaves its task pending on hold, not failed: its next start is the attempt the note is for.
    const stoppedAttempt = !settled && !nextRound && !!waitOf(this.orchestrator.startWaits(task), 'on-hold');
    if (note) {
      const unread = task.type === 'script' || task.type === 'delegated'
        ? `${capitalize(label)} is a ${task.type === 'script' ? 'script' : 'delegated task'}, which reads no note: change it with edit_plan, then retry it without a message.`
        : !settled && !stoppedAttempt ? `${capitalize(label)} has not failed or stopped, so there is no attempt to retry with a note: change its prompt with edit_plan instead.` : null;
      if (unread) return { refusal: unread };
    }
    if (how === 'run' && settled) {
      const next = task.status === 'awaiting_user' && task.awaitingReason === 'input'
        ? voice.answerOrRetry
        : located.paused ? voice.resume : located.landsKept ? landKeptOf(task, voice.landKept) : voice.retry;
      return { refusal: `${capitalize(label)} ${statusWords(task)}. ${next}` };
    }
    const waits = this.orchestrator.startWaits(task);
    // The start rule's `no-prompt`: a task with nothing to run is never started.
    if (waitOf(waits, 'no-prompt')) return { refusal: noPromptRefusal(label, task) };
    const failed = (waitOf(waits, 'blocked')?.failed ?? []).flatMap((id) => this.located(id, tasks) ?? []);
    if (failed.length > 0) {
      return { refusal: `${capitalize(label)} is blocked: ${named(failed)} failed. Retry ${failed.length === 1 ? 'it' : 'them'} first.` };
    }
    const approval = this.unapproved(located, actor);
    if (approval && 'refusal' in approval) return approval;

    const behind = this.heldBehind(located, waits, voice, tasks);
    // A first start of a task held back by nothing but its gate, and the approval this start records: approved, it waits there as any approved task does.
    if (behind && how === 'run' && !settled && onlyAtGate(waits, ['unapproved', 'start-hold'])) return this.startAtGate(located, actor, waits, approval, behind);
    if (behind) return { refusal: behind };
    // A retry under a running scheduler is left to it, as the Retry button leaves it, so only a start of our own takes a slot.
    const noSlot = settled && this.orchestrator.isScheduling ? null : this.slotRefusal(task, tasks);
    if (noSlot) return { refusal: noSlot };

    return {
      ...approval,
      act: async (stopped) => {
        const before = how === 'retry' ? this.orchestrator.freshStartOf(task.id) : null;
        // The Retry button's own path: it continues a run that ended on a failure, and hands the task to a scheduler that runs.
        if (settled) await this.controls.retryTask(task.id, runOrigin(actor), note);
        // A Stop while the retry let go of the old worktree withdrew the start that would follow it.
        if (stopped()) throw new Error(STOPPED_BEFORE_START);
        if (!this.running(task.id) && !(settled && this.orchestrator.isScheduling)) await this.host.startTask(task.id, actor, ...(note && !settled ? [note] : []));
        if (this.host.runBlocked()) return { message: voice.blockedRun(this.lastCommitOffered) };
        const verb = how === 'run' || nextRound ? 'Started' : 'Retrying';
        const started = this.running(task.id);
        const now = before && this.orchestrator.freshStartOf(task.id);
        const where = before && now ? ` ${freshStartLine(before, now, started)}` : '';
        return {
          message: started
            ? `${verb} ${label}${nextRound ? `, as round ${nextRound.round} of ${nextRound.maxRounds}` : ''}.${where}`
            : `${capitalize(label)} is back in the run and starts when a slot is free.${where}`,
        };
      },
    };
  }

  /**
   * A start of a task held back by nothing but its merge gate and its
   * approval, which this start records. With automatic merging on, the gate
   * merges by itself and the task starts then: it waits there, a queued start
   * where nothing schedules the run. Otherwise the user's Start still approves
   * it, and is refused with what gets it past the gate.
   */
  private startAtGate(located: Located, actor: ExecutionActor, waits: readonly StartWait[], approval: { approves: Located[] } | null, behind: string): Prepared {
    const { task } = located;
    if (this.orchestrator.gatesMergeByThemselves) {
      const gate = (waitOf(waits, 'merge-gate')?.unmerged ?? []).flatMap((id) => this.located(id) ?? []);
      return {
        ...approval,
        act: async () => {
          this.orchestrator.startAtGate(task.id);
          return { message: `${capitalize(describe(located))} is approved and waits at its merge gate: the work of ${named(gate)} is not merged into the user's branch yet. Automatic merging merges that work by itself, and it starts then.` };
        },
      };
    }
    // Only the user's own Start approves a task it then cannot start: a model's would ask the user for a start that does not come.
    if (actor.kind !== 'user' || !waitOf(waits, 'unapproved')) return { refusal: behind };
    return { act: async () => { throw new Error(behind); } };
  }

  /** Why the work this task builds on keeps a start of it, a fresh one or a continue, from running now; null when it does not. */
  private heldBehind(located: Located, waits: readonly StartWait[], voice: Voice, tasks?: readonly Task[]): string | null {
    const { task } = located;
    const label = describe(located);
    const check = this.located(waitOf(waits, 'loop-check')?.check ?? '', tasks);
    if (check) return `${capitalize(label)} is in the body of the loop of ${describe(check)}: it runs only if that check fails, and the loop starts it then.`;
    const unmet = (waitOf(waits, 'dependencies') ?? waitOf(waits, 'queued'))?.waiting.flatMap((id) => this.located(id, tasks) ?? []) ?? [];
    if (unmet.length > 0) {
      const one = unmet.length === 1;
      // A subtask is held to its ancestors' dependencies (ADR-0034), which the caller sees on the ancestor, not on it.
      const holders = new Map(heldDependencies(tasks ?? this.host.tasks() ?? [])(task).map((dep) => [dep.id, dep.holder]));
      const through = (dep: Located): string => {
        const holder = holders.get(dep.task.id);
        const ancestor = holder === undefined || holder === task.id ? undefined : this.located(holder, tasks);
        return ancestor ? `; ${describe(ancestor)} depends on it` : '';
      };
      // Work reached through a skip is not a dependency the caller can see on the task or its ancestors.
      const behindSkip = unmet.some((dep) => !holders.has(dep.task.id)) ? ': skipping a task does not skip the work behind it' : '';
      return `${capitalize(label)} depends on ${unmet.map((dep) => `${describe(dep)} (${depState(dep.task)}${through(dep)})`).join(', ')}, which ${one ? 'has' : 'have'} not finished${behindSkip}. It can start once ${one ? 'it has' : 'they have'}.`;
    }
    // Judged whatever the task's status: a retry of a failed ops task acts on the checkout as a first start does.
    const gate = (waitOf(waits, 'merge-gate')?.unmerged ?? []).flatMap((id) => this.located(id, tasks) ?? []);
    if (gate.length > 0) return `${capitalize(label)} waits at its merge gate: the work of ${named(gate)} is not merged into the user's branch yet. ${voice.passGate}`;
    return null;
  }

  /**
   * The user's force start goes past what the scheduler waits for, so only
   * what no start could get past is refused here; the start rule decides the
   * rest at the claim, and a dependency still under way queues it.
   */
  private prepareForceStart(located: Located): Prepared {
    const { task } = located;
    const label = describe(located);
    if (task.type === 'user') return { refusal: `${capitalize(label)} is a user task: ${USER_VOICE.byHand}` };
    if (this.running(task.id) || task.status === 'in_progress') return { refusal: `${capitalize(label)} is already running.` };
    if (task.status === 'completed') return { refusal: `${capitalize(label)} has already completed. ${USER_VOICE.completed}` };
    // A force start goes past a hold, a failure and a gate, but not the fact
    // that there is nothing to run (ADR-0034).
    if (waitOf(this.orchestrator.startWaits(task), 'no-prompt')) return { refusal: noPromptRefusal(label, task) };
    return {
      act: async () => {
        const queued = await this.controls.forceStartTask(task.id, 'person');
        if (queued) return { message: queued, payload: { kind: 'queued', line: queued } };
        if (this.host.runBlocked()) return { message: USER_VOICE.blockedRun(this.lastCommitOffered) };
        return { message: this.running(task.id) ? `Started ${label}.` : `${capitalize(label)} is back in the run and starts when a slot is free.` };
      },
    };
  }

  /** Signing off the review approves every task in the plan, as executing it does: the seam records that before it acts. */
  private prepareApproveReview(): Prepared {
    return {
      act: async () => {
        // The plan's own mark beside the record the seam keeps: planner starts read it (ADR-0029).
        this.approvals.approvePlan();
        await this.controls.approveReview('person');
        return { message: this.host.runBlocked() ? USER_VOICE.blockedRun(this.lastCommitOffered) : 'The plan runs: each task starts once its dependencies finish.' };
      },
    };
  }

  /**
   * Resume run (ADR-0081), through the paths each wait already has: an owed
   * landing lands as `retry_task` from `session` lands it, before any run, so
   * what waited on it can start in the run; then each task the restart cut with
   * a saved session goes on in it, ahead of the rest, which starts as Execute
   * starts it. One past the slots goes on as the next one frees. With a run under way, it
   * starts nothing more: that run has its tasks. So a second call finds each
   * landing landed and each continue live, and does nothing again.
   */
  private prepareResumeRun(actor: ExecutionActor): Prepared {
    return {
      act: async (stopped) => {
        const planned = ++this.resumeClock;
        this.resumeRuns++;
        try {
          return await this.resumeRun(actor, stopped, planned);
        } finally {
          if (--this.resumeRuns === 0) this.resumeLandings.clear();
        }
      },
    };
  }

  /** One Resume run's act, `planned` its reading of the Resume run clock as it read the plan. */
  private async resumeRun(actor: ExecutionActor, stopped: () => boolean, planned: number): Promise<Acted> {
    const tasks = this.host.tasks() ?? [];
    // A landing under way (another Resume run's, or a Mark complete's) is that act's own, as a running task is its run's.
    const landing = new Set(flattenTasks([...tasks]).filter((t) => waitOf(this.orchestrator.startWaits(t), 'completing')).map((t) => t.id));
    const owed = resumePlan(tasks, (id) => this.running(id) || landing.has(id) || (this.orchestrator.startQueued(id) && !this.host.runBlocked()));
    const result: ResumeRunResult = { landed: [], continued: [], started: [], left: [...owed.left, ...owed.theirs] };
    // A run starts what is not started, so what the user stopped is held as their Stop held it, before anything here can begin one.
    this.orchestrator.holdStopped(owed.theirs.filter((t) => t.kind === 'stopped').map((t) => t.id));
    for (const task of owed.land) {
      if (stopped()) break;
      // While this act landed the ones before it, another may have landed this one, or begun to, or had git refuse it: that act reports it.
      const before = this.located(task.id)?.task;
      if (before?.status === 'completed') continue;
      if ((this.resumeLandings.get(task.id) ?? 0) > planned || (before && waitOf(this.orchestrator.startWaits(before), 'completing'))) {
        landing.add(task.id);
        continue;
      }
      this.resumeLandings.set(task.id, ++this.resumeClock);
      let refused: string | undefined;
      try {
        await this.controls.landKeptWork(task.id);
      } catch (err) {
        refused = err instanceof Error ? err.message : String(err);
      }
      const now = this.located(task.id)?.task;
      const why = notLandedWhy(now, USER_VOICE.landKept);
      if (now?.status === 'completed') result.landed.push(task);
      else result.left.push({ ...task, kind: 'landing', reason: refused ?? (why ? `Its kept work still did not land: ${why.reason}` : 'Its kept work still did not land: git refused it again. Open it to see why, then land it again or retry it.'), ...(refused === undefined && why?.retryOnly ? { retryOnly: true as const } : {}) });
    }
    const underWay = this.orchestrator.isScheduling || this.orchestrator.hasLiveWork || this.orchestrator.runHeld || this.orchestrator.scheduledRun;
    let began = false;
    if (!stopped() && !underWay) {
      const keep = new Set([...result.left, ...owed.resume].map((t) => t.id).concat([...landing]));
      // What waits on a landing another act had git refuse cannot start, as what waits on one this run left cannot.
      const refusedElsewhere = [...landing].filter((id) => { const t = this.located(id)?.task; return t !== undefined && landingRefused(t); });
      const held = heldBehind(this.host.tasks() ?? [], new Set(result.left.map((t) => t.id).concat(refusedElsewhere)));
      const rest = this.all().filter(({ task }) => task.type !== 'user' && task.status !== 'completed' && task.status !== 'skipped' && !keep.has(task.id) && !held.has(task.id) && !this.running(task.id));
      if (rest.length > 0) {
        // Owed before the run begins, so its first tick continues them before it starts anything new.
        this.orchestrator.oweContinues(owed.resume.map(({ id }) => ({ id, message: this.resumeMessage(id) })), runOrigin(actor));
        const refusal = await this.refusalOf(() => this.host.runPlan(actor, keep));
        if (refusal) {
          this.orchestrator.dropContinues(owed.resume.map(({ id }) => id));
          result.blocked = `Nothing started: ${refusal.brief}`;
        } else {
          began = true;
          if (!this.host.runBlocked()) result.started = rest.map(({ task, ref }) => ({ id: task.id, ref, title: task.title }));
        }
      }
    }
    const queued: ResumedTask[] = [];
    for (const task of owed.resume) {
      // A dirty checkout holds the run: a continue waits in it as well, for the user's answer or the next Resume run.
      if (stopped() || result.blocked || this.host.runBlocked()) break;
      try {
        // Not one the run it began, or another Resume run, has taken up.
        if (!began && !this.running(task.id) && !this.orchestrator.startQueued(task.id)) {
          if (this.orchestrator.slotFree(task.id)) await this.controls.continueTask(task.id, this.resumeMessage(task.id), runOrigin(actor));
          else this.orchestrator.oweContinues([{ id: task.id, message: this.resumeMessage(task.id) }], runOrigin(actor));
        }
        const live = this.attempts.liveAttempt(task.id);
        const now = this.located(task.id)?.task;
        // A start that fails is reported, not thrown: only what runs, or has already ended well, went on.
        if (live || now?.status === 'completed') (live?.startedAfresh ? result.started : result.continued).push(task);
        else if (this.orchestrator.startQueued(task.id)) queued.push(task);
        else result.left.push({ ...task, kind: 'continue', reason: this.orchestrator.holdReason(task.id) ?? (now?.outputSummary?.reviewReason || 'It did not start.') });
      } catch (err) {
        result.left.push({ ...task, kind: 'continue', reason: err instanceof Error ? err.message : String(err) });
      }
    }
    if (queued.length > 0) result.queued = queued;
    if (this.host.runBlocked()) {
      result.started = [];
      result.continued = [];
      result.blocked = USER_VOICE.blockedRun(this.lastCommitOffered);
    }
    const acted = result.landed.length + result.continued.length + result.started.length + queued.length > 0;
    return {
      message: result.blocked ?? resumeLine(result),
      payload: { kind: 'resume', result },
      ...(acted ? {} : { startedNothing: true }),
    };
  }

  private resumeMessage(taskId: string): string {
    const cut = this.located(taskId)?.task;
    return cut ? reopenMessage(cut, RESUME_MESSAGE) : RESUME_MESSAGE;
  }

  /**
   * Mark complete's landing owns the task until it settles: a stop, retry or
   * skip under it would end the attempt whose worktree it is merging, and the
   * landing would complete the task anyway.
   */
  private completingRefusal(located: Located): string | null {
    if (!waitOf(this.orchestrator.startWaits(located.task), 'completing')) return null;
    return `${capitalize(describe(located))} is being marked complete: its work is landing.`;
  }

  /**
   * Why an AI or script task is not the user's to override now, or null
   * (ADR-0029). Read here in the core, so a stale click, the CLI and the API
   * meet the same refusal; a manual task is the user's own sign-off and waits
   * for no run. Checked before anything about the task itself: a completed
   * task is held to it too.
   */
  private overrideBusy(located: Located, direction: OverrideDirection): string | null {
    if (located.task.type === 'user') return null;
    if (this.orchestrator.advancesOnItsOwn) return manualOverrideStopFirst(direction, describe(located));
    return this.overriding.size > 0 ? OVERRIDE_LANDING : null;
  }

  /** For the words on a run a dirty checkout turned away: which answers it has. */
  private get lastCommitOffered(): boolean {
    return this.host.offersLastCommit?.() ?? false;
  }

  /**
   * Whether the user's yes to this override is on the call, and about the task
   * as it is: a task that moved on since they were asked is another question.
   */
  private overrideUnconfirmed(located: Located, command: Extract<ExecutionCommand, { command: 'mark_complete' | 'mark_not_done' }>): string | null {
    const { task } = located;
    if (task.type === 'user') return null;
    const label = describe(located);
    if (command.seen !== undefined && command.seen !== task.status) {
      return `${capitalize(label)} has changed since you were asked: it ${statusWords(task)}. Nothing was changed; look at it again before deciding.`;
    }
    if (command.confirmed === true) return null;
    return `${manualOverrideConfirmation(command.command === 'mark_complete' ? 'complete' : 'uncomplete', label)} Nothing was changed: it needs the user's explicit yes, so ask them and send the command again with "confirmed": true.`;
  }

  /** The act of an override: the one landing while it awaits, so a start or a second override sees it. */
  private async overriddenBy(located: Located, act: () => Promise<void>): Promise<void> {
    if (located.task.type === 'user') return act();
    this.overriding.add(located.task.id);
    try {
      await act();
    } finally {
      this.overriding.delete(located.task.id);
    }
  }

  private prepareMarkComplete(located: Located, command: Extract<ExecutionCommand, { command: 'mark_complete' }>): Prepared {
    const { task } = located;
    const label = describe(located);
    const busy = this.overrideBusy(located, 'complete');
    if (busy) return { refusal: busy };
    if (task.status === 'completed') return { refusal: `${capitalize(label)} has already completed.` };
    if (this.completingRefusal(located)) return { refusal: `${capitalize(label)} is already being marked complete: its work is landing.` };
    const unconfirmed = this.overrideUnconfirmed(located, command);
    if (unconfirmed) return { refusal: unconfirmed };
    return {
      act: async () => {
        await this.overriddenBy(located, () => this.controls.markTaskComplete(task.id));
        // A landing that conflicts leaves the task for the user to resolve, and its row says so.
        return { message: this.located(task.id)?.task.status === 'completed' ? `Marked ${label} complete.` : `Marked ${label} complete, but its work could not land yet: its row says why.` };
      },
    };
  }

  private prepareMarkNotDone(located: Located, command: Extract<ExecutionCommand, { command: 'mark_not_done' }>): Prepared {
    const label = describe(located);
    const busy = this.overrideBusy(located, 'uncomplete');
    if (busy) return { refusal: busy };
    if (located.task.status !== 'completed') return { refusal: `${capitalize(label)} has not completed, so there is nothing to mark not done.` };
    const unconfirmed = this.overrideUnconfirmed(located, command);
    if (unconfirmed) return { refusal: unconfirmed };
    return {
      act: async () => {
        await this.overriddenBy(located, () => this.controls.markTaskIncomplete(located.task.id));
        return { message: `Marked ${label} not done: it waits until you retry or start it.` };
      },
    };
  }

  /**
   * A revert asks nothing of the run, so unlike an override it waits for no
   * task that does not depend on the work (ADR-0054). What only git can say —
   * that it is in the user's branch, that it conflicts — it says as it runs,
   * in its turn on the queue.
   */
  private prepareRevert(located: Located, command: Extract<ExecutionCommand, { command: 'revert_task' }>): Prepared {
    const scope = this.orchestrator.revertScope(located.task.id);
    if (scope.refusal) return { refusal: scope.refusal.message };
    const takes = named(scope.taskIds.flatMap((id) => this.located(id) ?? []));
    if (command.seen && !sameIds(command.seen, scope.taskIds)) {
      return { refusal: `What reverting ${describe(located)} takes has changed since you were asked: it would revert ${takes}. Nothing was changed; look at it again before deciding.` };
    }
    if (command.confirmed !== true) {
      return { refusal: `Reverting ${describe(located)} would revert ${takes} on the integration branch. Nothing was changed: it needs the user's explicit yes, so ask them and send the command again with "confirmed": true.` };
    }
    return {
      act: async () => {
        let result: IsolationRevertResult | undefined;
        await this.overriddenBy(located, async () => { result = await this.controls.revertTask(located.task.id); });
        // Set by the act just awaited.
        const ended = result!;
        if (ended.outcome !== 'reverted') throw new Stopped(revertStopped(ended), { kind: 'revert', result: ended });
        const one = ended.tasks.length === 1;
        return {
          message: `Reverted ${takes} on the integration branch: ${one ? 'it is' : 'they are'} back to not started and held until retried, ${one ? 'its' : 'their'} attempts and logs kept. A retry starts from the current tip, without this work.`,
          payload: { kind: 'revert', result: ended },
        };
      },
    };
  }

  private prepareInterrupt(located: Located): Prepared {
    const { task } = located;
    const label = describe(located);
    if (task.type === 'script') return { refusal: scriptHasNoTurn(label, 'interrupt') };
    if (!this.running(task.id)) return { refusal: `${capitalize(label)} is not running (it ${statusWords(task)}): there is no turn to interrupt.` };
    return {
      act: async () => {
        await this.controls.interruptTask(task.id);
        return { message: `Interrupted ${label}: it waits for your message.` };
      },
    };
  }

  private prepareCancelResume(located: Located): Prepared {
    const label = describe(located);
    if (!resumesOnItsOwn(located.task)) return { refusal: `${capitalize(label)} has no resume scheduled.` };
    const when = waitsOnFailedTurn(located.task) ? 'after its failed turn' : 'at its usage limit\'s reset';
    return {
      act: async () => {
        if (!(await this.controls.cancelScheduledResume(located.task.id))) throw new Error(`${capitalize(label)} has no resume scheduled.`);
        return { message: `${capitalize(label)} no longer resumes on its own ${when}: resume it when you choose.` };
      },
    };
  }

  private prepareCheckpoint(located: Located, command: Extract<ExecutionCommand, { command: 'answer_checkpoint' }>, actor: ExecutionActor): Prepared {
    const label = describe(located);
    if (located.task.atLimit) return this.prepareLimitAnswer(located, command);
    if (!this.attempts.liveAttempt(located.task.id)?.awaitsCheckpoint) {
      return { refusal: checkpointNotWaiting(capitalize(label)) };
    }
    const waits = this.host.waitAsked(located.task.id);
    if (command.question !== undefined && waits && command.question.trim() !== waits.words) return { refusal: `${capitalize(label)} no longer asks what you answered, so nothing was done. It now asks: ${waits.words}` };
    const unread = waits && this.unread(label, waits, actor);
    if (unread) return unread;
    const approve = command.answer === 'approve';
    const reason = command.reason?.trim() || undefined;
    const person = actor.kind === 'user' || (actor.kind === 'subplanner' && actor.person === true);
    const reply = command.reply === true;
    // Never read as the yes, or the no, it would otherwise come with.
    if (reply && (approve || !person)) return { refusal: person ? REPLY_IS_NO_YES : 'Only a person answers in words of their own: approve it, or reject it with a reason.' };
    if (reply && !reason) return { refusal: 'An answer needs words: type them, or approve or reject it.' };
    if (!approve && !reason && actor.kind !== 'user') return { refusal: 'A rejection needs a reason: the runner is told it, and acts on it. Say what it should do instead.' };
    const raise = command.raiseTokens;
    if (raise !== undefined && located.task.type !== 'delegated') return { refusal: `${capitalize(label)} holds no budget: only a delegated task's child can be raised.` };
    if (raise !== undefined && !approve) return { refusal: 'A raise goes with an approval: a child refused goes on with what it has.' };
    return {
      act: async () => {
        // At the call: one that cannot be given leaves the question waiting, and says so.
        const refused = raise === undefined ? null : await this.host.raiseChild(located.task, raise, actor.kind === 'user');
        if (refused) throw new Error(refused);
        if (raise !== undefined && this.host.waitAsked(located.task.id)?.asked !== waits?.asked) throw new Error(`The budget was raised, but ${label} no longer asks what you answered, so nothing was approved.`);
        // A planner's approval is a bare yes to a runner, as its tool says: only a rejection of its carries words there.
        const said = person || located.task.type === 'delegated' ? reason : undefined;
        const note = [said, raise === undefined ? undefined : 'You were given more room, so go on with what was left.'].filter(Boolean).join(' ') || undefined;
        // The runner is told who answered (ADR-0025): a person's control on a child's task runs under a subplanner's authority but is still a person's word.
        const by = person ? 'user' : actorAuthority(actor.kind);
        if (reply && reason) {
          this.controls.replyToCheckpoint(located.task.id, reason);
          return { message: `Answered the checkpoint of ${label}: the runner is told your words.` };
        }
        if (approve) this.controls.approveCheckpoint(located.task.id, note, by);
        else this.controls.rejectCheckpoint(located.task.id, reason, by);
        const told = actor.kind === 'user' ? 'your reason' : 'the reason';
        return { message: approve ? `Approved the checkpoint of ${label}: it goes on${raise === undefined ? '' : `, with ${raise} more tokens`}.` : `Rejected the checkpoint of ${label}: the runner is told${reason ? ` ${told}` : ''}.` };
      },
    };
  }

  /**
   * The person's answer at their own token limit (ADR-0056 M5), the only one
   * there is. The ledger has it first, so what the answer lets go on finds the
   * room it gave. With no attempt left to hear it, after a restart, the task goes
   * on in its child as a Continue does, and reports or works as it was told.
   */
  private prepareLimitAnswer(located: Located, command: Extract<ExecutionCommand, { command: 'answer_checkpoint' }>): Prepared {
    const { task } = located;
    const label = describe(located);
    if (command.reply) return { refusal: `${capitalize(label)} is at your token limit, which takes no words: let it go on, or stop it here.` };
    const words = this.host.waitAsked(task.id)?.words;
    if (command.question !== undefined && words && command.question.trim() !== words) return { refusal: `${capitalize(label)} no longer asks what you answered, so nothing was done. It now asks: ${words}` };
    const go = command.answer === 'approve';
    return {
      act: async () => {
        // Two surfaces may answer at once, and the first word stands: the other would stop what was just let go on.
        if (this.answeringLimit.has(task.id) || !this.located(task.id)?.task.atLimit) throw new Error(`${capitalize(label)} has its answer already, so nothing was done.`);
        this.answeringLimit.add(task.id);
        try {
          const refused = await this.host.answerLimit(task.id, go ? { go, ...(command.raiseTokens !== undefined ? { tokens: command.raiseTokens } : {}) } : { go });
          if (refused) throw new Error(refused);
          if (!this.attempts.liveAttempt(task.id)) await this.controls.continueTask(task.id, PAST_THE_LIMIT, 'person');
          else if (go) this.controls.approveCheckpoint(task.id, undefined, 'user');
          else this.controls.rejectCheckpoint(task.id, undefined, 'user');
        } finally {
          this.answeringLimit.delete(task.id);
        }
        return { message: go ? `${capitalize(label)} goes on, with more to spend.` : `${capitalize(label)} stops here, and reports what is done.` };
      },
    };
  }

  /** The tasks whose answer at the person's limit is being carried out. */
  private readonly answeringLimit = new Set<string>();

  /**
   * Why a planner's answer to what a task waits with is not given: it was not
   * shown those words whole, and is here (ADR-0029). The words are what it
   * answers, whoever decided the question before them. A person's own answer is
   * held to the words they sent with it.
   */
  private unread(label: string, { asked, words }: { asked: string; words: string }, actor: ExecutionActor): Extract<Prepared, { refusal: string }> | null {
    if (actor.kind === 'user' || actor.kind === 'autorun' || (actor.kind === 'subplanner' && actor.person)) return null;
    if (!this.host.unread(asked, actor)) return null;
    return {
      refusal: `Your answer was not given: ${label} waits with something you had not been shown whole. Read it, then answer again if you still would. ${words ? `It says: ${words}` : 'It said nothing with it.'}`,
      kept: `it had not been shown whole what ${label} asks now, and was told it.`,
      shows: [asked],
    };
  }

  private prepareContinue(located: Located, actor: ExecutionActor, message: string | undefined, raise?: number): Prepared {
    const { task } = located;
    const label = describe(located);
    const voice = this.voiceOf(actor);
    if (this.running(task.id) || task.status === 'in_progress') {
      return { refusal: `${capitalize(label)} is running: ${voice.stopOrSteer}` };
    }
    const skipped = this.skippedRefusal(located, actor);
    if (skipped) return { refusal: skipped };
    if (actor.kind !== 'user') {
      const start = this.checkStart(task);
      const repeating = this.betweenRounds(located, start);
      if (repeating) return { refusal: repeating };
      if (start.kind !== 'own') return { refusal: `${capitalize(label)} is between rounds of its loop, and nothing runs it on its own now, so a continue would start its rounds over: start it with run_task, which runs round ${start.wait.round} of ${start.wait.maxRounds}.` };
    }
    const eligible = continuability(task);
    if (!eligible.ok) return { refusal: `${eligible.reason} ${voice.startOver}` };
    if (!message?.trim()) return { refusal: `Continuing ${label} in its saved session needs a message: what the runner should do next.` };
    const approval = this.unapproved(located, actor);
    if (approval && 'refusal' in approval) return approval;
    // A continue is a retry whose first turn is the message (ADR-0018 K1), so what holds a retry holds it.
    const behind = this.heldBehind(located, this.orchestrator.startWaits(task), voice);
    if (behind) return { refusal: behind };
    return {
      ...approval,
      act: async () => {
        const refused = raise === undefined ? null : await this.host.raiseEndedChild(task, raise, actor.kind === 'user');
        if (refused) throw new Error(refused);
        await this.controls.continueTask(task.id, message, runOrigin(actor));
        if (this.host.runBlocked()) return { message: voice.blockedRun(this.lastCommitOffered) };
        return { message: `Continuing ${label} in its saved session with your message${raise === undefined ? '' : ` and ${raise} more tokens`}.` };
      },
    };
  }

  /**
   * Its verdict passed and only its landing did not: what it kept lands, as
   * the pass already owed, and nothing runs again. A message has nothing to
   * go to, so none is needed (ADR-0013).
   */
  private prepareLandKept(located: Located, actor: ExecutionActor): Prepared {
    const { task } = located;
    const label = describe(located);
    const voice = this.voiceOf(actor);
    const completing = this.completingRefusal(located);
    if (completing) return { refusal: completing };
    return {
      act: async () => {
        await this.controls.landKeptWork(task.id);
        const now = this.located(task.id)?.task;
        const why = notLandedWhy(now, voice.landKept);
        if (why) return { message: `${capitalize(label)}'s kept work still did not land: ${why.reason}` };
        if (now?.status !== 'completed') return { message: `${capitalize(label)}'s kept work still did not land: git refused it again. ${voice.landKept}` };
        return { message: `Landed the kept work of ${label}, without running it again.` };
      },
    };
  }

  /**
   * A pause is not a failure: the attempt stopped on its account's limit, so
   * its saved session goes on where it was, told the limit has reset. The
   * message is what to add to that; none is needed.
   */
  private prepareResume(located: Located, actor: ExecutionActor, message: string | undefined): Prepared {
    const { task } = located;
    const label = describe(located);
    const voice = this.voiceOf(actor);
    const eligible = continuability(task);
    if (!eligible.ok) return { refusal: `${eligible.reason} ${voice.startOver}` };
    const approval = this.unapproved(located, actor);
    if (approval && 'refusal' in approval) return approval;
    const text = message?.trim();
    return {
      ...approval,
      act: async () => {
        await this.controls.resumeNow(task.id, runOrigin(actor), text || undefined);
        if (this.host.runBlocked()) return { message: voice.blockedRun(this.lastCommitOffered) };
        return { message: `Resumed ${label} in its saved session${text ? ' with your message' : ''}.` };
      },
    };
  }

  private prepareStop(located: Located, actor: ExecutionActor): Prepared {
    const { task } = located;
    const label = describe(located);
    const completing = this.completingRefusal(located);
    if (completing) return { refusal: completing };
    const parked = this.orchestrator.parkedNow(task);
    if (this.orchestrator.repairWait(task.id) === null && !this.running(task.id) && task.status !== 'in_progress' && !parked) {
      return { refusal: `${capitalize(label)} is not running (it ${statusWords(task)}): there is nothing to stop.${this.conflictNext(task)}` };
    }
    return {
      act: async () => {
        await this.host.stopTask(task.id, actor);
        const now = this.located(task.id)?.task;
        if (now?.status === 'awaiting_user' && now.awaitingReason === 'conflict') return { message: `Stopped the repair of ${label}: its merge conflict waits for you, and its work is kept. ${CONFLICT_ANSWERS}` };
        if (parked) return { message: `Stopped ${label}: it waited for other tasks' work and no longer goes on once that lands. It is held until it is retried or force started; a force start goes on in its session.` };
        if (task.type === 'script') return { message: `Stopped ${label}: what it was running was ended, and it is back to not started and held until it is retried. A retry runs its body again from the first step.` };
        // A person in a child plan reads this, and the command it would name is its subplanner's.
        const byPerson = actor.kind === 'subplanner' && actor.person === true;
        const goesOn = now && !byPerson && continuability(now).ok ? ` ${this.voiceOf(actor).goOnStopped}` : '';
        return { message: `Stopped ${label}: it is back to not started and held until it is retried, and its open approvals were denied.${task.ops ? ' A retry is told what this attempt did.' : ''}${goesOn}` };
      },
    };
  }

  /** What a refused Stop of a conflicted task can do instead: nothing runs it, so there is something else to press. */
  private conflictNext(task: Readonly<Task>): string {
    const resolver = this.located(waitOf(this.orchestrator.startWaits(task), 'resolver')?.resolver ?? '');
    if (resolver) return ` Its conflict is with ${describe(resolver)}: stop that task, or let it finish.`;
    return task.status === 'awaiting_user' && task.awaitingReason === 'conflict' ? ` ${CONFLICT_ANSWERS}` : '';
  }

  private prepareStopRun(actor: ExecutionActor): Prepared {
    // It would end that wait with nobody asked, as a stop of the task alone would.
    const theirs = actor.kind === 'user' ? undefined : this.all().find(({ task }) => task.atLimit);
    if (theirs) return { refusal: `${limitIsTheirs(capitalize(describe(theirs)))} Stop them one at a time if they must end.` };
    const live = this.all().filter(({ task }) => this.running(task.id));
    // Execute is a fresh attempt, which discards a child (ADR-0055 D15), so the usual advice would lose what it landed.
    const children = live.filter(({ task }) => task.type === 'delegated');
    // A start admitted but not yet claimed would begin after a refused Stop, so it is a run to stop too, as is the one a submitted plan waits on (ADR-0030).
    const pending = this.orchestrator.startsPending || this.host.submittedStartWaits();
    // A loop a body task stopped starts nothing, but the retry that passes would resume it unless a Stop ends it first (ADR-0045 L7).
    const carried = this.orchestrator.loopCarried;
    if (!this.orchestrator.hasLiveWork && !this.orchestrator.isScheduling && !pending && !carried) {
      if (actor.kind !== 'user') return { refusal: 'Nothing is running: there is no run to stop.' };
      // The user's Stop pressed after the run ended is no request to refuse: the surface already shows it stopped. It still stands against what was admitted before it.
      this.host.stopAsked();
      return { nothing: 'Nothing is running: there is nothing to stop.' };
    }
    return {
      act: async () => {
        this.host.stopRun(actor);
        return {
          message: live.length > 0
            ? `Stopped the run: ${named(live)} ${live.length === 1 ? 'is' : 'are'} back to not started, and the plan is kept. ${children.length > 0 ? `Continue ${named(children)} to keep what its child landed: running the plan starts its child over.` : this.voiceOf(actor).startAgain}`
            : pending
              ? 'Stopped the run before anything more started: nothing was running, and what was about to start will not. The plan is kept.'
              : carried
                ? 'Stopped the loop carried on: nothing was running, and a retry that passes no longer resumes it. The plan is kept.'
                : 'Stopped the run; nothing was running. The plan is kept.',
        };
      },
    };
  }

  private prepareMessage(located: Located, command: Extract<ExecutionCommand, { command: 'message_task' }>, actor: ExecutionActor): Prepared {
    const label = describe(located);
    if (located.task.type === 'script') return { refusal: scriptHasNoTurn(label, 'message') };
    if (command.force && actor.kind !== 'user') return { refusal: this.usersOnly('forceSend') };
    const asks = this.attempts.liveAttempt(located.task.id)?.awaitsCheckpoint === true;
    if (asks && located.task.type !== 'delegated') {
      return { refusal: `${capitalize(label)} is at a checkpoint${actor.kind === 'user' ? ':' : ', which a message does not answer:'} ${this.voiceOf(actor).atCheckpoint}` };
    }
    // Its next turn reads the message as the answer to what it stopped on.
    const waits = !asks && located.task.awaitingReason === 'input' ? this.host.waitAsked(located.task.id) : undefined;
    const unread = waits && this.unread(label, waits, actor);
    if (unread) return unread;
    // A session's queue starts with its attempt, so a message sent just after a retry would be lost: the note is how to reach that attempt.
    const { status } = located.task;
    if (actor.kind !== 'user' && located.task.attempted && (status === 'pending' || status === 'approved') && !this.running(located.task.id)) {
      // Only a stopped attempt's is still to be retried: one already retried refuses a second note, as retry_task does.
      const advice = waitOf(this.orchestrator.startWaits(located.task), 'on-hold')
        ? 'Its runner reads retry_task\'s message with its brief: give a note there, in the retry.'
        : 'It is already retried, and its runner reads its prompt with its brief: change the prompt with edit_plan before it starts.';
      return { refusal: `${capitalize(label)} has not started its next attempt yet, so there is no turn to message. ${advice}` };
    }
    return {
      act: async () => {
        if (command.force) {
          const id = this.controls.forceSendTaskMessage(located.task.id, command.text);
          return { message: `Sent to ${label} now: its turn is interrupted, and the runner reads it next.`, payload: { kind: 'message', id } };
        }
        const id = this.controls.sendTaskMessage(located.task.id, command.text);
        if (asks) return { message: `Sent to ${label}: its subplanner reads it in a turn of its own. Its question still waits for its answer.`, payload: { kind: 'message', id } };
        return { message: `Sent to ${label}. The runner reads it at its next step, or when its turn ends.`, payload: { kind: 'message', id } };
      },
    };
  }

  /** A message queued behind the running turn, sent now or taken back; one delivered meanwhile is past either. */
  private prepareQueued(located: Located, id: string, how: 'force' | 'remove'): Prepared {
    const label = describe(located);
    return {
      act: async () => {
        const done = how === 'force' ? this.controls.forceSendQueuedTaskMessage(located.task.id, id) : this.controls.removeQueuedTaskMessage(located.task.id, id);
        if (!done) throw new Error(`That message to ${label} was already delivered${how === 'remove' ? ' or taken back' : ''}.`);
        return {
          message: how === 'force'
            ? `Sent your queued message to ${label} now: its turn is interrupted, and the runner reads it next.`
            : `Took back your queued message to ${label}.`,
        };
      },
    };
  }

  /**
   * The user answers a runner's request as its card does. The supervisor at
   * Act acts for them: it may allow one request, but only one the request
   * classifier allows for the task's real worktree, and it judges that the
   * request fits the user's request and the task's brief; its escalate denies,
   * since nobody is there to hand it to. Anyone else only narrows or hands it
   * on: allowing would widen the mode the plan gave the task (ADR-0029).
   */
  private prepareAnswer(located: Located, command: Extract<ExecutionCommand, { command: 'answer_approval' }>, actor: ExecutionActor): Prepared {
    const label = describe(located);
    const answer = command.answer.trim().toLowerCase();
    const note = command.note?.trim() || undefined;
    const acts = actor.kind === 'supervisor' && actsForUser(actor.level);
    let decision: ApprovalDecision | 'escalate';
    if (actor.kind === 'user') {
      if (answer === 'allow') decision = { decision: 'allow' };
      else if (answer === 'allowfortask') decision = { decision: 'allowForTask' };
      else if (answer === 'deny') decision = { decision: 'deny', ...(note ? { note } : {}) };
      else return { refusal: `"${command.answer}" is not an answer: use "allow", "allowForTask" or "deny".` };
    } else if (acts) {
      if (answer === 'allowfortask') return { refusal: ALLOWS_ONLY_THIS };
      if (answer === 'allow') decision = { decision: 'allow' };
      else if (answer === 'deny' || answer === 'escalate') decision = { decision: 'deny', ...(note ? { note } : {}) };
      else return { refusal: `"${command.answer}" is not an answer: use "allow" or "deny".` };
    } else {
      if (answer === 'allow' || answer === 'allowfortask') return { refusal: NEVER_ALLOWS };
      if (answer === 'deny') decision = { decision: 'deny', ...(note ? { note } : {}) };
      else if (answer === 'escalate') decision = 'escalate';
      else return { refusal: `"${command.answer}" is not an answer: use "deny" or "escalate".` };
    }
    const waiting = this.host.waitingRequests(located.task.id);
    const listed = waiting.map((r) => `${r.id} (${r.words})`).join('; ');
    if (waiting.length === 0) return { refusal: `${capitalize(label)} has no request waiting for an answer.` };
    const request = command.approval === undefined && waiting.length === 1 ? waiting[0] : waiting.find((r) => r.id === command.approval);
    if (!request) {
      return {
        refusal: command.approval === undefined
          ? `${capitalize(label)} has ${waiting.length} requests waiting: ${listed}. Name one with "approval".`
          : `No request "${command.approval}" waits on ${label}. Its requests: ${listed}.`,
        shows: waiting.map((r) => r.id),
      };
    }
    const unread = this.unread(label, { asked: request.id, words: `${request.id} (${request.words})` }, actor);
    if (unread) return unread;
    if (acts && decision !== 'escalate') {
      const shape = this.host.requestShape(request.id);
      if (decision.decision === 'allow' && shape?.verdict !== 'allow') return { refusal: classifierRefused(shape?.hint ?? 'it is no longer waiting') };
      // The runner is told what it can do instead, whatever the supervisor's own note says.
      if (decision.decision === 'deny' && shape?.verdict === 'deny') decision = { decision: 'deny', note: note ? `${note} (${shape.hint})` : shape.hint };
    }
    const escalated = acts && answer === 'escalate';
    return {
      act: async () => {
        if (decision === 'escalate') return { message: `Left ${label}'s request (${request.subject}) for the user to answer. Tell them why in your reply.` };
        if (!this.host.answerRequest(request.id, decision)) throw new Error(`The request ${request.id} was answered meanwhile.`);
        // Their own words only: the classifier's hint is about this one request.
        if (decision.decision === 'deny' && note) this.host.noteDenial(located.task.id, request.subject, note);
        if (decision.decision !== 'deny') return { message: `Allowed ${label}'s request (${request.subject})${decision.decision === 'allowForTask' ? ' for the rest of the task' : ''}.` };
        const given = note ? ' The runner is given your note.' : decision.note ? ' The runner is given the classifier\'s hint.' : '';
        if (escalated) return { message: `Denied ${label}'s request (${request.subject}): at Act nobody is there to escalate to, so an escalate denies.${given}` };
        return { message: `Denied ${label}'s request (${request.subject}).${given}` };
      },
    };
  }

  private prepareMergeAll(actor: ExecutionActor, command: Extract<ExecutionCommand, { command: 'merge_all' }>): Prepared {
    const users = actor.kind === 'user';
    // A Merge all asked for after the run's own merged everything and closed it
    // — at its end, or as the run settled mid-turn — is a request with nothing
    // left to do, not a fault for the timeline (ADR-0029). A plan that never
    // isolated is still refused, by Merge all itself.
    if (this.host.runMerged()) {
      return { nothing: `Nothing to merge: everything the run landed is in ${users ? 'your' : 'the user\'s'} branch already, and the run is closed.` };
    }
    const held = this.host.mergeHold();
    if (held.length > 0 && !users) return { refusal: `Merge all waits on ${held.join(', ')}: work a delegated task landed merges once its check has passed, or the user has skipped it.` };
    // The user may merge past a check, and is asked first, the checks named: every surface's Merge all asks the same way, and the yes is the command's own.
    if (held.length > 0 && !command.pastChecks) return { confirm: mergePastChecksConfirmation(held), payload: { kind: 'merge_hold', checks: [...held] } };
    // Only a person who knows where the ops task works can say a merge leaves it be: no model merges beside one, and no automatic merge does (ADR-0020).
    const ops = this.host.opsInCheckout();
    if (ops.length > 0 && !users) return { refusal: `Merge all waits for ops task${ops.length === 1 ? '' : 's'} ${ops.join(', ')}, which ${ops.length === 1 ? 'runs' : 'run'} in the user's checkout: only the user merges beside one. Merge once ${ops.length === 1 ? 'it has' : 'they have'} finished, or leave it to the user.` };
    if (ops.length > 0 && !command.besideOps) return { confirm: mergeBesideOpsConfirmation(ops), payload: { kind: 'merge_beside_ops', tasks: [...ops] } };
    // Nobody looked at it, so no model carries it into the branch the user's own sessions load, as no automatic merge does.
    const config = users ? [] : this.host.unaskedLandedConfig();
    if (config.length > 0) return { refusal: `Merge all is the user's: the run's integration branch holds runner configuration no brief of this run names (${quotedList(config)}), which a runner loads as it starts. Tell the user, who looks at it first, or revert the task that landed it.` };
    const besideOps = users && command.besideOps === true;
    return {
      act: async () => {
        const words = this.orchestrator.mergeWords();
        const result = await this.host.mergeAll(besideOps);
        // Only the user's surface draws the card; a model acts on the line.
        const payload: CommandPayload | undefined = users ? { kind: 'merge', result } : undefined;
        if (result.outcome !== 'merged') {
          const said = words.stopped(result);
          if (users) throw new Stopped(said, payload, said);
          const voice = this.voiceOf(actor);
          const changes = result.outcome === 'blocked' && result.blocked.some((b) => b.reason === 'uncommitted-changes');
          const after = result.repairedBy
            ? `${landedNotice(result.landed ?? [])} "${result.repairedBy.title}" repairs it in the run: merge again once it has landed.`
            : voice.afterMergeStop(result.landed ?? [], changes);
          throw new Stopped(`Merge all stopped: ${mergeStopped(result)}. ${after}`, payload, said);
        }
        if (result.nothing) {
          return { message: `Nothing was merged: no landed work is waiting for ${users ? 'your' : 'the user\'s'} branch.`, startedNothing: true, ...(payload ? { payload } : {}) };
        }
        return {
          message: `Merged the run's landed work into ${users ? 'your' : 'the user\'s'} branch. Tasks waiting at a merge gate for it can start.`,
          said: words.repaired,
          ...(payload ? { payload } : {}),
        };
      },
    };
  }

  /**
   * A skip is a decision not to wait for the task. Running it again undoes
   * that decision, so the supervisor leaves it to the user rather than going
   * round between the two.
   */
  private skippedRefusal(located: Located, actor: ExecutionActor): string | null {
    if (located.task.status !== 'skipped' || actor.kind !== 'supervisor') return null;
    return `${capitalize(describe(located))} was skipped: whether it runs again is the user's to decide. Tell them if it should.`;
  }

  /**
   * Why a loop's check between rounds is not started from the seam: something
   * will run it, once its body has landed, or nothing will and its body has
   * yet to land (ADR-0045 L5). Each says only what is true of it. Null for any
   * other start, and for a check whose fix has landed that nothing else will
   * run, which a start runs as its next round rather than leave it stranded.
   */
  private betweenRounds(located: Located, start: CheckStart, tasks?: readonly Task[]): string | null {
    if (start.kind !== 'loop-runs-it' && start.kind !== 'fix-unlanded') return null;
    const fix = start.wait.waiting.flatMap((id) => this.located(id, tasks) ?? []);
    const round = `round ${start.wait.round} of ${start.wait.maxRounds}`;
    const landed = `once ${named(fix)} ${fix.length === 1 ? 'has' : 'have'} passed and landed`;
    const between = `${capitalize(describe(located))} is between rounds of its loop`;
    if (start.kind === 'loop-runs-it') return `${between}: it runs again on its own, as ${round}, ${fix.length > 0 ? landed : 'next'}. Leave it to the loop.`;
    return fix.length > 0 ? `${between}, and nothing runs it on its own now: it can start as ${round} ${landed}.` : null;
  }

  /** What a start of the task does to its loop's rounds; see {@link checkStart}. */
  private checkStart(task: Readonly<Task>): CheckStart {
    const wait = waitOf(this.orchestrator.startWaits(task), 'repeating');
    return checkStart(wait, !!wait && this.orchestrator.loopRunsOn(task.id));
  }

  /**
   * A skip ends a task without a verdict and lands nothing, so it never
   * vouches for work. Anyone but the user names why, and the supervisor only
   * gives up on a task that already needs someone: failed, blocked, or
   * waiting for input.
   */
  private prepareSkip(located: Located, actor: ExecutionActor, reason: string | undefined): Prepared {
    const { task } = located;
    const label = describe(located);
    const why = reason?.trim() || undefined;
    const completing = this.completingRefusal(located);
    if (completing) return { refusal: completing };
    if (task.status === 'in_progress') return { refusal: `${capitalize(label)} is running: ${this.voiceOf(actor).stopOrWait}` };
    if (task.status === 'completed') return { refusal: `${capitalize(label)} has completed: its work landed, so there is nothing to skip.` };
    if (task.status === 'skipped') return { refusal: `${capitalize(label)} is already skipped.` };
    if (actor.kind !== 'user') {
      // That would let the work past its only check (ADR-0055 D8); the user's Skip stands.
      if (this.host.checksDelegatedTask(task.id)) return { refusal: `${capitalize(label)} is a delegated task's check, so a model does not skip it: that would let the work past its only check. Fix what it found, or leave it for the user.` };
      if (!why) return { refusal: `Skipping ${label} needs a reason: it is shown to the user and told to the tasks that depend on it.` };
      const waits = this.orchestrator.startWaits(task);
      // A check between rounds needs no one while something runs it on (ADR-0045 L3); stranded, it is failed like any task.
      if (this.checkStart(task).kind === 'loop-runs-it') return { refusal: `${capitalize(label)} is between rounds of its loop, which goes on by itself: it needs no one, so the supervisor does not skip it.` };
      const needsSomeone = task.status === 'failed' || task.status === 'awaiting_user' || waitOf(waits, 'blocked') !== undefined;
      if (!needsSomeone) return { refusal: `${capitalize(label)} has not started and nothing blocks it: the supervisor skips only a task that failed, is blocked or is waiting for input.` };
    }
    return {
      act: async () => {
        await this.controls.skipTask(task.id, why, runOrigin(actor));
        return { message: `Skipped ${label}: none of its work lands, and the tasks that depend on it go ahead without it once the work it waited on is done, told why.` };
      },
    };
  }

  /**
   * Why a start is not the user's to have made, or the task it asks them to
   * approve, or null: the user's own call is its own approval.
   */
  private unapproved(located: Located, actor: ExecutionActor): { refusal: string } | { approves: Located[]; asks?: true } | null {
    if (actor.kind === 'user' || actor.kind === 'autorun' || this.approvals.isApproved(located.task.id)) return null;
    const held = this.held(located.task);
    const unattended = this.startsUnattended(actor);
    if (unattended && !held) return null;
    const label = describe(located);
    if (held) {
      if (this.nobodyAsked(actor)) return { refusal: `${capitalize(label)} does not start: the planner allowlist ${held}, so it does not run unasked, and nobody is asked in a wake-up turn. Tell the user: they can start it themselves (${this.host.userControls().forceStart}).` };
      if (unattended) return { approves: [located], asks: true };
    }
    if (!this.approvals.planApproved) {
      return { refusal: `The user has not run this plan yet, so ${label} does not start: they start it by running the plan themselves (${this.host.userControls().runPlan}), or by starting the task (${this.host.userControls().forceStart}). Ask them to.` };
    }
    if (this.asksToApprove(actor)) return { approves: [located] };
    return { refusal: `${capitalize(label)} was added after the user ran the plan, so it waits for them. Ask the user to start it, or to run the plan again.` };
  }

  /**
   * The Guarded question, on the card the user answers other planner requests
   * on. It names every task a yes approves, since a yes is the user's
   * approval of them as Execute plan would be. A script task's body is on the
   * card whole (ADR-0035): the consent is to what will run, not to a
   * description of it.
   */
  private question(command: ExecutionCommand, actor: ExecutionActor, located: Located | undefined, approves: readonly Located[] = []): ApprovalRequest {
    const subject = capitalize(this.intent(command, located));
    const script = located?.task.type === 'script' ? scriptBodyOf(located.task) : null;
    const how = located?.task.type === 'ai'
      ? ` It runs on ${located.task.assignedRunner}${located.task.taskMode ? ` in ${located.task.taskMode} mode` : ''}, as the plan set it.`
      : script
        ? located && worksOutsideCheckout(located.task)
          ? ' Ordewell runs exactly what is shown, in order, with no model, from a scratch folder outside your checkout, so a relative path does not reach your files. It waits at no merge gate and runs beside every merge, yours included.'
          : ' Ordewell runs exactly what is shown, in order, at the workspace root, with no model.'
        : ' Each task runs on its runner, in the mode the plan set.';
    const one = approves.length === 1;
    const approving = command.command === 'run_script'
      ? ' Allowing approves it to run as shown; otherwise it stays in the plan, not approved, for you to start or remove.'
      : approves.length === 0 ? '' : command.command === 'run_plan'
        ? ` Allowing approves ${named(approves)}, added since you ran the plan, and starts ${one ? 'it' : 'them'} with the rest.`
        : ` Allowing approves ${named(approves)}, added since you ran the plan.`;
    const wants = script ? 'wants to run a script task' : 'wants to start work';
    const body = script ? scriptBodyText(script) : scriptsShown(approves);
    return {
      kind: 'task_start',
      perInvocation: true,
      subject,
      scope: subject,
      detail: `${actor.kind === 'supervisor' ? 'The supervisor' : 'The planner'} ${wants}.${approving}${how}${this.exclusionNotes(located, approves)}`,
      ...(body ? { body } : {}),
    };
  }

  /** The rule behind each script the card asks about that would otherwise have run unasked. */
  private exclusionNotes(located: Located | undefined, approves: readonly Located[]): string {
    const scripts = new Map([...(located ? [located] : []), ...approves].map((entry) => [entry.task.id, entry]));
    return [...scripts.values()].flatMap((entry) => {
      const held = this.held(entry.task);
      if (!held) return [];
      return [entry === located ? ` Your planner allowlist ${held}.` : ` ${capitalize(describe(entry))}: your planner allowlist ${held}.`];
    }).join('');
  }

  /** What was asked, as "start task #4 "Title"". */
  private intent(command: ExecutionCommand, located: Located | undefined): string {
    const label = located ? describe(located) : 'task' in command ? `"${command.task}"` : '';
    switch (command.command) {
      case 'run_plan': return 'run the plan';
      case 'run_task': return `start ${label}`;
      case 'retry_task': return command.from === 'fresh' ? `retry ${label}`
        : located?.landsKept ? `land the kept work of ${label}`
        : `${located?.paused ? 'resume' : 'continue'} ${label} in its saved session`;
      case 'stop_task': return `stop ${label}`;
      case 'stop_run': return 'stop the run';
      case 'message_task': return `message ${label}`;
      case 'answer_approval': return `answer ${label}'s request`;
      case 'merge_all': return 'merge all';
      case 'skip_task': return `skip ${label}`;
      case 'force_start': return `force start ${label}`;
      case 'mark_complete': return `mark ${label} complete`;
      case 'mark_not_done': return `mark ${label} not done`;
      case 'revert_task': return `revert ${label}`;
      case 'interrupt_task': return `interrupt ${label}`;
      case 'force_send_queued': return `force send a queued message to ${label}`;
      case 'remove_queued': return `take back a queued message to ${label}`;
      case 'cancel_resume': return `cancel the scheduled resume of ${label}`;
      case 'answer_checkpoint': return `answer the checkpoint of ${label}`;
      case 'approve_review': return 'run the plan';
      case 'resume_run': return 'resume the run';
      case 'run_script': return located ? `run script ${label}` : `run a script task "${command.title}"`;
    }
  }

  private refuse(command: ExecutionCommand, actor: ExecutionActor, located: Located | undefined, reason: string, said?: string): CommandOutcome {
    const answered = actor.kind === 'user' && said === undefined && ANSWERED_IN_REPLY.has(command.command);
    this.keep(command, actor, located, 'refused', reason, answered ? { answered } : {}, said);
    return { ok: false, outcome: 'refused', message: reason };
  }

  private keep(command: ExecutionCommand, actor: ExecutionActor, located: Located | undefined, outcome: ExecutionRecord['outcome'], detail?: string, more: Pick<ExecutionRecord, 'consent' | 'result' | 'ended' | 'answered'> = {}, said?: string): void {
    const record: ExecutionRecord = {
      command: command.command,
      actor: actor.kind,
      ...(actor.kind === 'supervisor' ? { level: actor.level } : {}),
      ...(actor.kind === 'subplanner' ? { depth: actor.depth } : {}),
      ...(actor.kind === 'subplanner' && actor.person ? { person: true } : {}),
      ...(actor.kind === 'subplanner' && actor.above ? { above: true } : {}),
      ...(actor.kind === 'user' && actor.from ? { from: actor.from } : {}),
      ...(located ? { task: { id: located.task.id, ref: located.ref, title: located.task.title } } : {}),
      outcome,
      ...(detail ? { detail } : {}),
      ...more,
      at: this.now(),
    };
    this.host.record(record, describeExecution(record, command, located?.paused ? 'resume' : located?.landsKept ? 'land' : 'continue', said));
  }

  /** The task's attempt is live: starting, running or landing. */
  private running(taskId: string): boolean {
    return this.attempts.liveAttempt(taskId) !== undefined;
  }

  private all(tasks: readonly Task[] = this.host.tasks() ?? []): Located[] {
    return flattenTasksWithParents(tasks).map(({ task, ref }) => ({ task, ref, paused: pausedOnLimit(task) || waitsOnFailedTurn(task), landsKept: landingRefused(task) }));
  }

  private located(id: string, tasks?: readonly Task[]): Located | undefined {
    return this.all(tasks).find(({ task }) => task.id === id);
  }

  /**
   * A reference as a caller writes one — see {@link resolveTaskRef}; the
   * user's as they type one ({@link resolveUserTaskRef}). A planner's may be
   * the handle an edit it committed in its turn gave the task (ADR-0022 P2).
   */
  private locate(ref: string, actor?: ExecutionActor, tasks: readonly Task[] = this.host.tasks() ?? []): Located | undefined {
    if (actor?.kind === 'user') {
      const task = resolveUserTaskRef(tasks, ref, this.host.numbers?.());
      return task && this.located(task.id, tasks);
    }
    const handled = actor ? this.host.turnHandle(ref.trim()) : undefined;
    const task = handled !== undefined ? flattenTasks(tasks).find((t) => t.id === handled) : resolveTaskRef(tasks, ref);
    return task && this.located(task.id, tasks);
  }
}

/** Whose turn a `run_script` task's result is owed to, and how it was consented to (ADR-0037, R3). */
function reportTo(actor: ExecutionActor, consent: ScriptConsent): TaskReportTo {
  switch (actor.kind) {
    case 'supervisor': return { actor: 'supervisor', level: actor.level, consent };
    case 'subplanner': return { actor: 'subplanner', depth: actor.depth, consent };
    default: return { actor: 'planner-turn', consent };
  }
}

/** Who a report's turn acts as: the actor its task's start was consented under. */
function reportActor(to: TaskReportTo): ExecutionActor {
  switch (to.actor) {
    case 'supervisor': return { kind: 'supervisor', level: to.level };
    case 'subplanner': return { kind: 'subplanner', depth: to.depth };
    case 'planner-turn': return { kind: 'planner-turn' };
  }
}


/**
 * How a refusal, or a line about what follows, points the caller on: a model
 * is told the tools it calls and what to tell the user; the user is told the
 * controls they press. Chosen by who asked, in {@link ExecutionCommands.voiceOf}, and nowhere
 * else.
 */
interface Voice {
  /** Why a user task is not started by anyone. */
  byHand: string;
  /** What to do with a task that runs instead of starting it again. */
  stopOrSteer: string;
  /** What to do with a running task instead of skipping it. */
  stopOrWait: string;
  /** What to do with a completed task instead of starting it. */
  completed: string;
  /** What to do with a task waiting for input instead of running it. */
  answerOrRetry: string;
  /** What to do with a task paused on its runner's usage limit instead of running it. */
  resume: string;
  /** What to do with a failed or skipped task instead of running it. */
  retry: string;
  /** What lands a passed task's work git refused, once git can. */
  landKept: string;
  /** What gets a task past its merge gate. */
  passGate: string;
  /** What starts a task over that cannot go on in its saved session. */
  startOver: string;
  /** The two ways on from a Stop of a task that saved its session: a fresh attempt starts from the integration tip, not from what the stopped one kept. */
  goOnStopped: string;
  /** How a stopped run starts again. */
  startAgain: string;
  /** What merged before Merge all stopped, and who can clear the stop. */
  afterMergeStop(landed: string[], changesInTheWay: boolean): string;
  /** A start a dirty checkout held back. */
  /** `lastCommit`: starting from the last commit is one of the answers. */
  blockedRun: (lastCommit: boolean) => string;
  /** What answers a task waiting at a checkpoint, which a message does not. */
  atCheckpoint: string;
}

/** A model's voice: what it calls, and the user's actions named as their surface takes them (ADR-0030). */
function modelVoice(controls: SurfaceControls, mergesByThemselves: boolean): Voice {
  return {
    byHand: 'the user does it by hand, and no runner starts it.',
    stopOrSteer: 'stop it first with stop_task, or steer it with message_task.',
    stopOrWait: 'stop it first with stop_task, or let it finish.',
    completed: `Continue it with retry_task from "session" and a message, or ask the user to mark it not done (${controls.markNotDone}).`,
    answerOrRetry: 'Answer it with message_task, or start a new attempt with retry_task.',
    resume: 'Resume it in its saved session with retry_task from "session".',
    retry: 'Start a new attempt with retry_task.',
    landKept: 'Once git can commit, land its kept work with retry_task from "session"; it runs nothing again.',
    // A start the gate alone holds is not refused when automatic merging merges for it, so a refusal here is a merge that does not come by itself.
    passGate: mergesByThemselves
      ? `Automatic merging does not merge for this start: it merges at a gate only for a task that waits on nothing else to start. Ask the user to merge (${controls.merge}), or to force start it (${controls.forceStart}).`
      : `Ask the user to merge (${controls.merge}), or to force start it (${controls.forceStart}).`,
    startOver: 'A fresh retry (from "fresh") starts it over from its prompt.',
    goOnStopped: 'retry_task from "session" goes on in its saved session with the work it kept; from "fresh" starts it over from its prompt.',
    startAgain: 'Start again with run_plan or run_task.',
    afterMergeStop(landed, changesInTheWay) {
      // The user's files are theirs: a model that commits them to free a merge puts its words in their history.
      const next = changesInTheWay
        ? `the user clears their changes (${controls.clearMergeBlock}). Never commit, stash or discard the user's changes yourself.`
        : 'tell the user, who resolves it.';
      if (landed.length > 0) return `${landedNotice(landed)} ${capitalize(next)}`;
      return `Nothing was merged${changesInTheWay ? ':' : ';'} ${next}`;
    },
    blockedRun: (lastCommit) => `Nothing started: the user's checkout has uncommitted changes, and the run waits for them to ${lastCommit ? 'start it from their last commit' : 'commit or stash them and run again'}, or run without isolation. Tell them.`,
    atCheckpoint: `the user answers it themselves (${controls.answerCheckpoint}). Tell them what the runner asks and what you would answer, with why.`,
  };
}

/** The supervisor at Act answers checkpoints itself (ADR-0029); the planner's turn is the user's, and they answer. */
function supervisorVoice(controls: SurfaceControls, mergesByThemselves: boolean): Voice {
  return {
    ...modelVoice(controls, mergesByThemselves),
    atCheckpoint: 'answer it with answer_checkpoint (approve, or reject with a reason), or leave it to the user and tell them why.',
  };
}

const CONTINUED_RUN: Record<BlockedRunAnswer, string> = {
  'last-commit': 'The run starts from your last commit. Your edits stay as they are.',
  shared: 'The run goes on without isolation, this once.',
};

const USER_VOICE: Voice = {
  byHand: 'you do it by hand, and no runner starts it.',
  stopOrSteer: 'stop it first, or send it a message.',
  stopOrWait: 'stop it first, or let it finish.',
  completed: 'Continue it with a message, or Mark it not done to run it again.',
  answerOrRetry: 'Answer it with a message, or Retry it.',
  resume: 'Resume it now in its saved session, or wait for its reset.',
  retry: 'Retry it to start a new attempt.',
  landKept: 'Once git can commit, land its work: it runs nothing again.',
  passGate: 'Merge all first, or force start it.',
  startOver: 'Retry starts it over from its prompt.',
  goOnStopped: 'Continue goes on in its saved session with the work it kept; Retry starts it over from its prompt.',
  startAgain: 'Run the plan or a task to start again.',
  afterMergeStop: landedNotice,
  blockedRun: (lastCommit) => `Nothing started: your checkout has uncommitted changes. ${lastCommit ? 'Start from your last commit' : 'Commit or stash them and run again'}, or run without isolation.`,
  atCheckpoint: 'approve or reject it instead.',
};


function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const seen = new Set(a);
  return seen.size === new Set(b).size && b.every((id) => seen.has(id));
}

function withSubtasks(task: Readonly<Task>): string[] {
  return [task.id, ...task.subtasks.flatMap(withSubtasks)];
}

function describe({ task, ref }: GuardTarget): string {
  return `task ${ref} "${task.title}"`;
}

function named(tasks: readonly Located[]): string {
  const labels = tasks.map(describe);
  return labels.length < 2 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/** Tasks by reference alone, for a planner that asked to run a plan it is shown: the plan holds their titles. */
function numbered(tasks: readonly Located[]): string {
  const refs = tasks.map(({ ref }) => ref);
  return refs.length < 2 ? `task ${refs.join('')}` : `tasks ${refs.slice(0, -1).join(', ')} and ${refs[refs.length - 1]}`;
}

/**
 * Why a run_plan finds nothing to start, which can be a plan whose AI and
 * script tasks are done and whose manual tasks are not: no run starts a
 * manual task, so a plan that still holds one has not "completed".
 */
function nothingLeftToRun(all: readonly Located[]): string {
  const manual = all.filter(({ task }) => task.type === 'user' && task.status !== 'completed' && task.status !== 'skipped');
  const agentTasks = all.filter(({ task }) => task.type !== 'user');
  const skipped = (tasks: readonly Located[]) => tasks.some(({ task }) => task.status === 'skipped');
  if (manual.length === 0) return `Every task has ${skipped(all) ? 'completed or was skipped' : 'already completed'}: there is nothing left to run.`;
  const one = manual.length === 1;
  const waits = `${named(manual)} ${one ? 'is a manual task' : 'are manual tasks'}: a person does ${one ? 'it' : 'them'} and marks ${one ? 'it' : 'them'} complete, and no run starts ${one ? 'it' : 'them'}.`;
  return agentTasks.length === 0
    ? `Nothing is left for a run to start: ${waits}`
    : `Nothing is left for a run to start: every AI and script task has ${skipped(agentTasks) ? 'completed or was skipped' : 'completed'}. ${capitalize(waits)}`;
}

/** What a task's landing stopped on last: a stop after the one Ordewell cut short is the news here. */
function lastLandingStop(task: Readonly<Task>): LandingStop | undefined {
  const stop = landingStop(task);
  return stop?.cause === 'cut-short' ? stop.later ?? stop : stop;
}

/** `landKept` for `task`, which waits on git only where git refused its landing (ADR-0081). */
function landKeptOf(task: Readonly<Task>, landKept: string): string {
  return lastLandingStop(task)?.cause === 'cut-short' ? capitalize(withoutGitLead(landKept)) : landKept;
}

const withoutGitLead = (landKept: string): string => landKept.replace(/^Once git can commit, /, '');

/**
 * Why a landing of kept work left it waiting when git did not refuse it: it
 * wrote repos it did not declare, or a read-only snapshot it read was written,
 * as its landing marked it. Null for anything else, git's refusal included.
 * After a lost write landing again would complete the task without it, so
 * only a fresh retry is offered (`retryOnly`).
 */
function notLandedWhy(now: Readonly<Task> | undefined, landKept: string): { reason: string; retryOnly?: true } | null {
  const stop = now && lastLandingStop(now);
  if (!stop) return null;
  switch (stop.cause) {
    case 'undeclared': return { reason: `${undeclaredWritesWords(stop.repos)}. Once its repos include ${stop.repos.join(', ')}, ${withoutGitLead(landKept)}` };
    case 'lost-write': return { reason: `${snapshotWrittenWords(stop.repos)}. That write is gone, and landing again brings none of it back: retry it fresh.`, retryOnly: true };
    case 'cut-short':
    case 'git-refused': return null;
  }
}

/** What Resume run did, in one answer: each part it did, then what it left for the user, with why. */
function resumeLine(result: ResumeRunResult): string {
  const list = (tasks: readonly ResumedTask[]) => {
    const labels = tasks.map(({ ref, title }) => `task ${ref} "${title}"`);
    return labels.length < 2 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
  };
  const done = [
    result.landed.length > 0 ? `Landed the kept work of ${list(result.landed)}, without running ${result.landed.length === 1 ? 'it' : 'them'} again.` : '',
    result.started.length > 0 ? `The run started: ${list(result.started)} ${result.started.length === 1 ? 'starts' : 'start'} as ${result.started.length === 1 ? 'its' : 'their'} dependencies finish.` : '',
    result.continued.length > 0 ? `Continuing ${list(result.continued)} in ${result.continued.length === 1 ? 'its' : 'their'} saved session${result.continued.length === 1 ? '' : 's'}.` : '',
    result.queued ? `As many tasks as the limit allows are running: ${list(result.queued)} ${result.queued.length === 1 ? 'continues' : 'continue'} next, once one ends.` : '',
  ].filter(Boolean);
  const left = result.left.map((task) => `Task ${task.ref} "${task.title}": ${task.reason}`);
  if (done.length === 0) return [left.length > 0 ? 'Nothing was left to resume by itself.' : 'Nothing was left to resume.', ...left].join(' ');
  return [...done, ...(left.length > 0 ? ['Left for you:', ...left] : [])].join(' ');
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A start of an AI task the plan gives no prompt: the start rule's `no-prompt`, in one wording (ADR-0034). */
/** A script task runs its body with no model (ADR-0035): nothing reads a message, and no turn can be interrupted. */
function scriptHasNoTurn(label: string, what: 'message' | 'interrupt'): string {
  return `${capitalize(label)} is a script task: it runs no model, so there is ${what === 'message' ? 'nothing to read a message' : 'no turn to interrupt'}. Stop it, or change its body with edit_plan and retry it.`;
}

/** The bodies of the script tasks a yes would approve, each under its task, for the card (ADR-0035). */
function scriptsShown(approves: readonly Located[]): string {
  return approves.flatMap((located) => {
    const body = located.task.type === 'script' ? scriptBodyOf(located.task) : null;
    return body ? [`${capitalize(describe(located))}:\n${scriptBodyText(body)}`] : [];
  }).join('\n\n');
}

type FreshStart = NonNullable<ReturnType<RunReads['freshStartOf']>>;

/**
 * Where a fresh retry's attempt starts, for its caller: a supervisor once told a
 * fresh attempt to build on "the work already committed in its worktree",
 * which was on a preserved branch instead, and the attempt redid it unseen.
 * `before` is read before the retry let go of anything, so only work this
 * retry kept is named as the earlier attempt's.
 */
function freshStartLine(before: FreshStart, now: FreshStart, started: boolean): string {
  const from = `It starts from the integration tip, branch \`${now.integrationBranch}\`, not from the earlier attempt's worktree`;
  if (now.kept && now.kept !== before.kept) {
    const branches = now.kept.map((kept) => `\`${kept.branch}\`${kept.repo === SELF_REPO ? '' : ` in repository \`${kept.repo}\``}`);
    const one = branches.length === 1;
    return `${from}: the work that attempt had not landed is on branch${one ? '' : 'es'} ${branches.join(', ')}, not in the new worktree. `
      + `If it should build on that work, tell it with message_task to merge ${one ? 'that branch' : 'those branches'}.`;
  }
  if (!started && before.keptWorktree) return `${from}: as it starts, the work that attempt had not landed is kept on a branch under \`ordewell-preserved/\`, which a notice names.`;
  return `${from}.`;
}

function noPromptRefusal(label: string, task: Pick<Task, 'type'>): string {
  if (task.type === 'script') return `${capitalize(label)} has no body to run. Give it "commands" or a "script" first.`;
  return `${capitalize(label)} has no prompt, so there is nothing to run. Write one first.`;
}

const STATUS_WORDS: Record<TaskStatus, string> = {
  pending: 'has not started',
  approved: 'has not started',
  in_progress: 'is running',
  completed: 'has completed',
  failed: 'failed',
  awaiting_user: 'is waiting for the user',
  skipped: 'was skipped',
};

function landingWords(stop: LandingStop): string {
  switch (stop.cause) {
    case 'undeclared': return `passed, and waits to land its kept work: ${undeclaredWritesWords(stop.repos)}`;
    case 'lost-write': return `passed, and waits on a retry, none of its work landed: ${snapshotWrittenWords(stop.repos)}`;
    case 'cut-short': return 'passed, and waits to land its kept work: Ordewell stopped before its work landed';
    case 'git-refused': return 'passed, and waits to land the work git refused';
  }
}

function statusWords(task: Readonly<Task>): string {
  if (isInterrupted(task)) return 'was interrupted';
  if (task.status === 'awaiting_user' && task.awaitingReason === 'input') return 'is waiting for input';
  if (task.status === 'awaiting_user' && task.awaitingReason === 'checkpoint') return 'is waiting at a checkpoint for the user';
  if (task.status === 'awaiting_user' && task.awaitingReason === 'conflict') return 'is waiting on a merge conflict';
  const stop = lastLandingStop(task);
  if (stop) return landingWords(stop);
  if (pausedOnLimit(task)) return 'is paused on its runner\'s usage limit';
  if (waitsOnFailedTurn(task)) return task.resumeAt ? 'is waiting to retry a failed turn' : 'is waiting after a failed turn';
  return STATUS_WORDS[task.status];
}

/** Why a dependency does not count as finished yet; a completed one is done but its work has not landed. */
function depState(task: Readonly<Task>): string {
  return task.status === 'completed' ? 'done, not landed yet' : statusWords(task).replace(/^(is|has) /, '');
}

/** What a retry from its session did, by the task as the call arrived. */
type FromSession = 'continue' | 'resume' | 'land';

function landingRefused(task: Readonly<Task>): boolean {
  return task.status === 'awaiting_user' && task.awaitingReason === 'landing-failed';
}

/** The extra a record keeps for a call that went through: the message it sent, or the note a denial carried. */
/** A wake-up turn's `run_script` of a body the user's exclusions hold: the planner tells them, since nobody is there to ask. */
function heldScriptRefusal(held: string): string {
  return `Refused: the planner allowlist ${held}, so it does not run unasked, and nobody is asked in a wake-up turn. Tell the user what you meant to run: in their own turn run_script asks them on a card.`;
}

function doneDetail(command: ExecutionCommand): string | undefined {
  if (command.command === 'message_task') return command.text;
  if (command.command === 'retry_task' && command.from === 'session') return command.message;
  if (command.command === 'answer_approval') return command.note?.trim() || undefined;
  if (command.command === 'skip_task' || command.command === 'answer_checkpoint') return command.reason?.trim() || undefined;
  return undefined;
}

const WHO: Record<ExecutionActor['kind'], string> = {
  user: 'You',
  'planner-turn': 'The planner',
  supervisor: 'The supervisor',
  autorun: 'Autorun',
  subplanner: 'The subplanner',
};

/** A title inside a line's quotes: on one line, and with no quote of its own, or a planner's title could end the quote and go on as Ordewell's words. */
function titleInLine(title: string): string {
  return title.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').replace(/["\u201c\u201d]/g, '\'').trim();
}

/** The timeline's line for one call: who asked, what, and how it ended. */
function describeExecution(record: ExecutionRecord, command: ExecutionCommand, fromSession: FromSession = 'continue', said?: string): string {
  const line = executionLine(record, command, fromSession, said);
  // Only a machine other than the one doing the work is named (ADR-0084 M9).
  const elsewhere = shownMachine(record.from);
  return elsewhere ? `${line} (from ${elsewhere})` : line;
}

function executionLine(record: ExecutionRecord, command: ExecutionCommand, fromSession: FromSession, said = ''): string {
  const who = record.person ? 'A person' : record.above ? 'A plan above' : WHO[record.actor];
  // A refusal for a task the plan does not have names it as the caller did.
  const label = record.task ? `task ${record.task.ref} "${titleInLine(record.task.title)}"` : 'task' in command ? `"${titleInLine(command.task)}"` : '';
  const continued = command.command === 'retry_task' && command.from === 'session' ? fromSession : null;
  if (record.ended) return `Script ${label}, which ${WHO[record.actor].toLowerCase()} ran, ${SCRIPT_ENDED[record.result ?? 'stopped']}`;
  if (record.outcome !== 'done') {
    const asked = {
      run_plan: 'run the plan',
      run_task: `start ${label}`,
      retry_task: continued === 'land' ? `land the kept work of ${label}` : continued ? `${continued} ${label}` : `retry ${label}`,
      stop_task: `stop ${label}`,
      stop_run: 'stop the run',
      message_task: `message ${label}`,
      answer_approval: `answer a request of ${label}`,
      merge_all: 'merge all',
      skip_task: `skip ${label}`,
      force_start: `force start ${label}`,
      mark_complete: `mark ${label} complete`,
      mark_not_done: `mark ${label} not done`,
      revert_task: `revert ${label}`,
      interrupt_task: `interrupt ${label}`,
      force_send_queued: `force send a queued message to ${label}`,
      remove_queued: `take back a queued message to ${label}`,
      cancel_resume: `cancel the scheduled resume of ${label}`,
      answer_checkpoint: `answer the checkpoint of ${label}`,
      approve_review: 'run the plan',
      resume_run: 'resume the run',
      run_script: record.task ? `run script ${label}` : `run a script task${command.command === 'run_script' ? ` "${titleInLine(command.title)}"` : ''}`,
    }[record.command];
    return record.outcome === 'declined'
      ? `${who} asked to ${asked}; you declined.${record.command === 'run_script' ? ' It stays in the plan, not approved.' : ''}`
      : said ? `${who} asked to ${asked}. ${said}` : `${who} asked to ${asked}; refused: ${record.detail ?? 'no reason given'}`;
  }
  const { action, tail } = doneWords(record, command, label, continued);
  // The supervisor and autorun act unattended, so their line reads as the action itself — the button press — and then who pressed it.
  return record.actor === 'supervisor' || record.actor === 'autorun'
    ? `${capitalize(action)}: by ${record.actor}${tail.startsWith(' ') ? `,${tail}` : tail}${said}`
    : `${who} ${action}${tail}${said}`;
}

/** What a call that went through did, and what follows it in the line: a full stop, the quoted message, or the note. */
function doneWords(record: ExecutionRecord, command: ExecutionCommand, label: string, continued: FromSession | null): { action: string; tail: string } {
  const quoted = record.detail ? `: "${record.detail}"` : '.';
  switch (command.command) {
    case 'run_plan': return { action: 'started the plan', tail: '.' };
    case 'run_task': return { action: `started ${label}`, tail: '.' };
    case 'retry_task':
      if (continued === 'land') return { action: `landed the kept work of ${label}`, tail: '.' };
      return continued ? { action: `${continued}d ${label} in its saved session`, tail: quoted } : { action: `retried ${label}`, tail: '.' };
    case 'stop_task': return { action: `stopped ${label}`, tail: '.' };
    case 'stop_run': return { action: 'stopped the run', tail: '.' };
    case 'message_task': return { action: `${command.force ? 'force sent' : 'sent'} ${label} a message`, tail: quoted };
    // At Act an escalate is a denial (ADR-0029), and its line the default's.
    case 'answer_approval': switch (record.level === 'act' && command.answer.trim().toLowerCase() === 'escalate' ? 'deny' : command.answer.trim().toLowerCase()) {
      case 'escalate': return { action: `left a request of ${label} for you to answer`, tail: '.' };
      case 'allow': return { action: `allowed a request of ${label}`, tail: '.' };
      case 'allowfortask': return { action: `allowed a request of ${label} for the rest of the task`, tail: '.' };
      default: return { action: `denied a request of ${label}`, tail: record.detail ? ` with the note "${record.detail}".` : '.' };
    }
    case 'merge_all': return { action: 'merged the run\'s work into your branch', tail: '.' };
    case 'skip_task': return { action: `skipped ${label}`, tail: quoted };
    case 'force_start': return { action: `force started ${label}`, tail: '.' };
    case 'mark_complete': return { action: `marked ${label} complete`, tail: '.' };
    case 'mark_not_done': return { action: `marked ${label} not done`, tail: '.' };
    case 'revert_task': return { action: `reverted ${label}`, tail: '.' };
    case 'interrupt_task': return { action: `interrupted ${label}`, tail: '.' };
    case 'force_send_queued': return { action: `force sent a queued message to ${label}`, tail: '.' };
    case 'remove_queued': return { action: `took back a queued message to ${label}`, tail: '.' };
    case 'cancel_resume': return { action: `cancelled the scheduled resume of ${label}`, tail: '.' };
    case 'approve_review': return { action: 'started the plan', tail: '.' };
    case 'resume_run': return { action: 'resumed the run', tail: '.' };
    case 'answer_checkpoint': return command.reply ? { action: `answered the checkpoint of ${label}`, tail: quoted } : command.answer === 'reject' ? { action: `rejected the checkpoint of ${label}`, tail: quoted } : { action: `approved the checkpoint of ${label}${command.raiseTokens === undefined ? '' : `, raising its budget by ${command.raiseTokens} tokens`}`, tail: '.' };
    case 'run_script': return record.result === 'gated'
      ? { action: `added script ${label}, to run once its merge gate opens`, tail: `${consentWords(record)}.` }
      : { action: `ran script ${label}`, tail: `${consentWords(record)}${SCRIPT_RESULT[record.result ?? 'running']}` };
  }
}

/** How a script was consented to, as the timeline says it (ADR-0035). */
function consentWords({ consent, depth }: ExecutionRecord): string {
  switch (consent?.by) {
    case 'card': return ', which you approved on the card';
    case 'allowlist': return `, which your effect allowlist rule "${consent.rule}" covers`;
    case 'autorun': return depth === undefined ? ', under autorun in Full' : `, ${depth} below the main plan, under your autorun in Full`;
    case 'act': return ', at Act';
    case 'mandate': return ', under its mandate';
    case undefined: return '';
  }
}

const SCRIPT_RESULT: Record<ScriptResult, string> = {
  passed: ': it passed.',
  failed: ': it failed.',
  'changed-files': ': it passed, but changed tracked files and waits for you.',
  stopped: ': it was stopped before it ended.',
  running: ': it is still running.',
  gated: '.',
};

const SCRIPT_ENDED: Record<ScriptResult, string> = {
  passed: 'passed.',
  failed: 'failed.',
  'changed-files': 'passed, but changed tracked files and waits for you.',
  stopped: 'was stopped before it ended.',
  running: 'is still running.',
  gated: 'waits at its merge gate.',
};

const stoppedIn = (repo: string): string => (repo === SELF_REPO ? 'the user\'s checkout' : repo);

/** How a Merge all ended, in a clause: why it stopped, for a model or a run update to read. */
export function mergeStopped(result: IsolationMergeResult): string {
  switch (result.outcome) {
    case 'merged': return 'it merged';
    case 'blocked': {
      const off = result.blocked.filter((b) => b.reason === 'wrong-branch');
      if (off.length > 0) return off.map((b) => `${b.repo === '.' ? 'the checkout' : b.repo} is ${b.actual ? `on ${b.actual}` : b.rebasing ? 'in the middle of a rebase' : 'on a detached HEAD'}, not ${b.expected}, which the run started on`).join('; ');
      // Only edits in the checkout overlap what it would merge; an index lock or a merge in progress is said as what it is.
      const overlap = 'the user\'s checkout has changes that overlap what it would merge';
      // The return type makes a reason with no case here fail to compile.
      const clauses = result.blocked.map((b): string => {
        const where = b.repo === SELF_REPO ? 'the user\'s checkout' : b.repo;
        switch (b.reason) {
          case 'conflict': return `${where} would conflict in ${b.files.join(', ')}`;
          case 'uncommitted-changes': return result.landed?.length ? `${where} has uncommitted changes` : overlap;
          case 'index-locked': return `another git process held the index lock (.git/index.lock) of ${where}`;
          case 'merge-in-progress': return `${where} has a merge in progress`;
          case 'partial-landing': return `${where} holds part of a task whose landing could not be rolled back`;
          case 'integration-gone': return integrationGoneNotice(b.repo, b.branch);
          case 'dropped-commits': return droppedCommitsNotice(b.repo, b.branch, b.commits);
          case 'git-setting': return gitSettingNotice(b.repo, b.setting, b.effect);
          case 'git-error': return `git could not check ${where}`;
          // Never reached: a repo off its branch is said above, alone.
          case 'wrong-branch': return overlap;
        }
      });
      return [...new Set(clauses)].join('; ') || overlap;
    }
    // A workspace that is one repo has it at ".", which no user calls it.
    case 'conflict': return `it conflicts in ${stoppedIn(result.repo)}${result.files?.length ? `: ${result.files.slice(0, 5).join(', ')}` : ''}`;
    case 'failed': return `it failed in ${stoppedIn(result.repo)}`;
  }
}

/**
 * The note a fresh retry gives its new attempt (ADR-0029): a model's message,
 * marked as whose turn wrote it. The user's own retry, and the autorun that
 * stands for them, carry none.
 */
function noteOf(actor: ExecutionActor, message: string | undefined): RetryNote | undefined {
  const text = message?.trim();
  if (!text) return undefined;
  if (actor.kind === 'supervisor') return { by: 'supervisor', text };
  if (actor.kind === 'planner-turn' || actor.kind === 'subplanner') return { by: 'planner', text };
  return undefined;
}

/** What a child plan reads as it is opened again past the person's limit, a restart having ended the attempt that waited there. */
const PAST_THE_LIMIT = 'Ordewell stopped while this plan waited for the user, and they have answered: it goes on now. Carry on from where you stopped.';

/** Why a retry may not carry this raise: only a Continue of a delegated task has a child to go on with it. */
function raiseRefusal({ from, raiseTokens }: Extract<ExecutionCommand, { command: 'retry_task' }>, { task, paused, landsKept }: Located): string | null {
  if (raiseTokens === undefined) return null;
  if (task.type !== 'delegated') return 'Only a delegated task has a budget to raise.';
  if (from === 'fresh') return 'A raise goes with "session", which goes on with what its child plan finished. For a fresh attempt, change the budget its task states.';
  return paused || landsKept ? 'Nothing here waits on its budget: continue it without a raise.' : null;
}
