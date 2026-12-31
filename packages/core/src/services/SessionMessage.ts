import type { MachineLabel } from '../models/Machine';
import type { Attachment } from '../models/Attachment';
import type { AccountLimitSnapshot } from '../models/AccountLimits';
import type { RunnerSignIn } from './signInHint';
import { rejoinPlanTree, resumesOnItsOwn, type AwaitingReason, type ConversationMessage, type DecisionRecordEntry, type LegacyPlanState, type PlacedTask, type PlanState, type PendingPlanTurn, type PlannerCompaction, type PlanSender, type ReplyRun, type ResearchStep, type RunnerId, type RunSettings, type SkillLoadNotice, type SubagentOutcome, type Task, type TaskSkillNotice, type TaskSnapshot, type Verdict } from '../models/Task';
import type { CheckpointAnswerKind } from './checkpointAnswer';
import { planRevision } from './planRevision';
import type { SessionBilling, AttemptUsage, ContextFill, ModelUsage, PlanUsage, UsageTotals } from '../models/Usage';
import type { ExecutionRecord } from '../models/Execution';
import type { TaskLoop } from '../models/Loop';
import type { HandoffDigest } from '../models/Handoff';
import type { TaskLogEvent } from '../models/TaskLog';
import type { ApprovalKind } from '../interfaces/IApproval';
import type { ApprovalSource } from './ApprovalPolicy';
import type { Escalation } from './escalations';
import type { DelegatedRow } from '../models/Delegation';
import type { TreePlanRow } from '../models/TreeOverview';
import type { AutoMergeTrigger } from './TaskOrchestrator';
import type { IsolationHandoff, IsolationMergeResult, TaskIsolation } from '../interfaces/IWorktreeIsolation';
import type { QueuedTaskMessage } from '../interfaces/IRunner';
import { canContinue } from './continuation';
import { skillLoadNotice, surfaceStep } from '../conversation/records';
import type { AttachedName } from '../conversation/blocks';
import { blockingFailures, type BlockingSubject } from './blocking';
import type { SkipOrigin } from '../models/SkipOrigin';
import type { RunningLongEvent } from './RunningLong';
import type { LiveAttemptFacts } from './Attempts';
import type { RoomWait } from '../taskRow/status';

export type SerializedTaskStatus = {
  id: string;
  /** The task's type, so a status-only surface can tag a script task (ADR-0035); absent from an older daemon. */
  type?: Task['type'];
  status: Task['status'];
  /** `reported` tells a loop's check between rounds from one that failed (ADR-0045 L2). */
  verdict: { outcome: 'pass' | 'fail'; reason: string; checks: Verdict['checks']; reported?: Verdict['reported'] } | null;
  /** Advisory silence timestamp from VerdictEngine — not part of task status semantics. */
  idleSince?: string | null;
  /**
   * What the runner reported through `task_complete`, received while its
   * attempt winds down (ADR-0018, L1): a receipt, not the verdict, which
   * `verdict` and `status` carry once it is decided. Absent once the attempt
   * ends or a new turn voids the report, and never saved.
   */
  completionReceived?: NonNullable<Verdict['reported']>;
  /**
   * Which spawn of a starting runner waits for Ordewell's tools to connect
   * (ADR-0025): 1, then 2 after its one respawn. Nothing was sent to the
   * runner yet. Absent once they connect, and when the attempt ends; a second
   * miss holds the task, which `holdReason` says.
   */
  attaching?: 1 | 2;
  /**
   * The live attempt's latest running-long flag (ADR-0018 W1): advisory, as
   * `idleSince` is. Absent until it runs long or compacts on its own, and once
   * the attempt ends.
   */
  runningLong?: RunningLongEvent;
  /** Absent unless the plan has an isolation run, so a shared-root plan's updates are unchanged. */
  isolation?: TaskIsolation;
  /** What an `awaiting_user` task waits on, when it was saved (ADR-0018, W1). */
  awaitingReason?: AwaitingReason;
  /** When a task paused on a usage limit, or on a failed turn, resumes on its own (ISO time); absent when it waits for a manual retry. */
  resumeAt?: string;
  /** Why a `skipped` task was skipped; absent when no reason was given, and on any other status. */
  skipReason?: string;
  /** Who skipped a `skipped` task (ADR-0045 L7), which a surface's loop rules read; absent on any other status and on a skip saved before origins, unless it was the loop's. */
  skipOrigin?: SkipOrigin;
  /** The whole question of the checkpoint the task waits at; absent when it waits at none. */
  checkpoint?: string;
  /** That question is Ordewell's own, at the token limit the person set for a subplanner (ADR-0056 M5): Continue or Stop here, with no words and no amount. Absent from an older daemon. */
  atLimit?: true;
  /** Messages waiting for a structured task's turn to end, oldest first; absent when there are none. */
  queued?: QueuedTaskMessage[];
  /** Set when the task can be continued in its saved runner session (ADR-0018, K1); the id itself stays in the daemon. */
  continuable?: true;
  /**
   * How many of a structured task's runner requests wait for an answer
   * (ADR-0018, A1) — "waiting for approval", which leaves `status` alone.
   * Absent when none do.
   */
  awaitingApproval?: number;
  /**
   * The ancestors an ops or user task waits on at its merge gate: their
   * work has landed but is not merged into the user's branch (ADR-0020).
   * Absent when it waits for no Merge all.
   */
  mergeGate?: string[];
  /** The ancestors, by title, a force start went past the merge gate of (ADR-0020). */
  forcedPastGate?: string[];
  /**
   * Added after the user approved the plan and not approved since, so the
   * scheduler leaves it for them (ADR-0035). Absent for any other task.
   */
  waitsForApproval?: true;
  /** Why a task is held out of auto-scheduling, in the user's words; absent when it is not held. */
  holdReason?: string;
  /** What a ready task of a tree waits for, with nothing else holding it: its plan's budget, or a place among the tree's sessions (ADR-0056 M5). */
  roomWait?: RoomWait;
  /** A loop's check between rounds that nothing will run, after a Stop or a reload (ADR-0045 L5). Absent for any other task. */
  loopStranded?: true;
  /** Set only on a research task, so a stream of statuses alone can say which task is one (ADR-0037). */
  research?: true;
  /** The latest attempt's handoff, as the plan keeps it (ADR-0047); absent when the attempt left none. */
  handoff?: HandoffDigest;
  /** An attempt has started: its chat exists from then on. Absent on a task never run. */
  attempted?: true;
  attemptUsage?: AttemptUsage[];
  /** Set only on a loop's check, so a stream of statuses alone can say which task is one (ADR-0045). */
  loop?: TaskLoop;
  /** The round a loop's check is in, past its first (ADR-0045 L5); absent on round 1 and on any other task. */
  loopRound?: number;
  /** A delegated task's row: its child's tasks, what it used, a Stop still winding down (ADR-0055 D20); absent on any other task and when it has nothing to say. */
  delegation?: DelegatedRow;
};

/**
 * Landed work not yet in the user's branch. `paused` means the running plan
 * waits at a merge gate with no attempts active.
 */
export interface RunMergeView {
  waitingAtGate: boolean;
  paused: boolean;
  repos: IsolationHandoff['repos'];
  landed: IsolationHandoff['landed'];
}

export type SerializedTask = {
  id: string;
  order: number;
  title: string;
  type: string;
  /** Without it a plan broadcast after a run reads as every task pending. */
  status: Task['status'];
  description: string;
  dependencies: string[];
  assignedRunner: RunnerId;
  assignedModel: Task['assignedModel'] | null;
  taskMode: string;
  prompt: string | null;
  subtasks: SerializedTask[];
  userSteps: Task['userSteps'];
  autonomy: Task['autonomy'];
  sliceType: Task['sliceType'];
  userStoriesCovered: Task['userStoriesCovered'];
  /** As on {@link SerializedTaskStatus}: only while the task is `awaiting_user`. */
  awaitingReason?: AwaitingReason;
  resumeAt?: string;
  /** As on {@link SerializedTaskStatus}: only while the task is `skipped`. */
  skipReason?: string;
  skipOrigin?: SkipOrigin;
  /** Set only on an ops task (ADR-0020). */
  ops?: true;
  research?: boolean;
  /** The latest attempt's handoff, as the plan keeps it (ADR-0047); absent when the attempt left none. */
  handoff?: HandoffDigest;
  /** Task skills attached by name; absent when none. */
  skills?: string[];
  /** Set only on a task an Act supervisor added (ADR-0029). */
  addedBy?: 'supervisor';
  /** An attempt has started: its chat exists from then on. Absent on a task never run. */
  attempted?: true;
  attemptUsage?: AttemptUsage[];
  /** A script task's body and time limit (ADR-0035); absent on any other task. */
  commands?: string[][];
  script?: string;
  timeoutMs?: number;
  /** Set only on a script task that works outside the checkout (ADR-0020). */
  outsideCheckout?: true;
  /** Set only on a loop's check (ADR-0045). */
  loop?: TaskLoop;
  /** As on {@link SerializedTaskStatus}: only on a loop's check past its first round. */
  loopRound?: number;
  /** What a delegated task's child plan must achieve (ADR-0055 D1); absent on any other task. */
  goal?: string;
  /**
   * The ids of the tasks it redoes (ADR-0053): while it is running or ready to start,
   * each is out of Needs you; while it is still to pass its row says it is
   * being redone. Absent when it
   * redoes none; a client that does not read it shows the plan as before.
   */
  replaces?: string[];
  /** Held after the user reverted its landed work (ADR-0054): its row says who redoes it, which a client that does not read this cannot tell. Absent otherwise. */
  reverted?: true;
};

/** Skill loads go out as notices: their bodies are for the planner, and stay in the session. */
export type SerializedConversationMessage = Omit<ConversationMessage, 'skill'> & { skill?: SkillLoadNotice };
export type SerializedPendingTurn = Omit<PendingPlanTurn, 'skills'> & { skills?: SkillLoadNotice[] };

/** A message waiting for the planner, as every client of the session is shown it (ADR-0084 M8). */
export interface QueuedPlannerMessage {
  id: string;
  /** As its sender typed it, so a client that takes it back can edit it. */
  text: string;
  sender?: PlanSender;
  /** The files it was sent with, which go with it. */
  attachments?: Attachment[];
}

/**
 * A task as a surface is sent it: its attempt's skills are notices, whole in
 * the session only, and its runner session id stays there too — no surface shows it,
 * and only a continue reads the runner's own session id.
 */
export type SurfaceTask<T extends Task = Task> = Omit<T, 'attemptSkills' | 'subtasks' | 'runnerSessionId'> & {
  attemptSkills?: TaskSkillNotice[];
  subtasks: SurfaceTask[];
};

/**
 * A plan as the daemon and the VS Code webview are sent it: the session's own
 * state, minus every skill body, and minus its planner choice, which a client
 * reads from the settings it asks for that session (ADR-0085).
 */
export type SurfacePlan = Omit<LegacyPlanState, 'tasks' | 'conversationHistory' | 'pendingTurns' | 'queuedMessages' | 'plannerSession' | 'planner' | 'enabledRunners' | 'landed'> & {
  tasks: SurfaceTask[];
  conversationHistory?: SerializedConversationMessage[];
  pendingTurns?: SerializedPendingTurn[];
  /** Named by a client with an edit it makes on this plan; see {@link planRevision}. */
  revision?: string;
};

/** The phase-tagged shape of {@link SurfacePlan}. */
export type SurfacePlanState = (
  | (Omit<Extract<PlanState, { phase: 'planning' }>, 'pendingTasks'> & { pendingTasks: PlacedTask<SurfaceTask>[] })
  | (Omit<Extract<PlanState, { phase: 'executing' }>, 'pendingTasks' | 'executionLog'> & { pendingTasks: PlacedTask<SurfaceTask>[]; executionLog: PlacedTask<SurfaceTask<TaskSnapshot>>[] })
) & { revision?: string };

export type SerializedPlan = {
  /** As on {@link SurfacePlan}. */
  revision?: string;
  runSettings?: LegacyPlanState['runSettings'];
  /** What waits on the planner's usage limit, and when it goes, so a surface can say so and offer to cancel it. */
  plannerResend?: LegacyPlanState['plannerResend'];
  /** The planner paused on its context, so a surface can say why and offer Retry compaction. */
  plannerContextPause?: LegacyPlanState['plannerContextPause'];
  tasks: SerializedTask[];
  taskNumbers?: LegacyPlanState['taskNumbers'];
  runners: RunnerId[];
  generatedAt: string;
  conversationHistory?: SerializedConversationMessage[];
  prdMarkdown?: string;
  /** The planner's decision record, closed entries included (ADR-0067): `standingRecord()` reads what stands. */
  decisionRecord?: LegacyPlanState['decisionRecord'];
};

/** How a planner turn ended: the reply kind it settled on, a user stop, or a failure. */
export type PlannerTurnOutcome = 'message' | 'plan' | 'task_ops' | 'stopped' | 'error';

/**
 * Everything a session tells its surfaces, over one broadcast seam.
 *
 * A planner turn (#47) streams between `planner_turn_started` and
 * `planner_turn_ended` with the same `turnId`; every turn-scoped message in
 * between carries it. The stream is provisional and the settled messages are
 * authoritative:
 * - `planner_message` settles the streamed text of each run it carries in that
 *   run's segment, where it streamed — a surface drops what it accumulated
 *   there and shows the run's text instead.
 * - A reply that is a JSON envelope (plan, taskOps, taskQuery) never arrives
 *   as `planner_text_delta`; it streams as `plan_token`, the "building plan"
 *   display.
 * - A subagent's own text never appears in the reply; its activity arrives
 *   tagged with its `subagentId`.
 */
export type SessionMessage =
  /**
   * The plan, whole. `turnId` names the planner turn whose commit this
   * broadcast carries, so the turn's building plan becomes the marker; it is
   * absent on every other broadcast of the plan.
   */
  | { type: 'plan_generated'; plan: SerializedPlan; goal: string; runners: RunnerId[]; turnId?: string }
  /**
   * The settled reply of a planner turn, emitted by the session once the turn
   * is classified. `turnId` is absent for replies sent outside a streamed turn.
   * `supervisor`: the supervisor said it in a wake-up turn (ADR-0029).
   * `runs`: what the reply shows, run by run, each authoritative over its
   * segment's `planner_text_delta`s; `content` stays the whole reply. Without
   * runs (a note the conversation wrote, an older daemon) the message is
   * authoritative over the turn's final segment.
   */
  | { type: 'planner_message'; content: string; timestamp: string; turnId?: string; supervisor?: true; runs?: ReplyRun[]; signIn?: RunnerSignIn }
  /**
   * A planner turn began. Emitted once per turn by whoever runs the turn,
   * before any other message carrying its `turnId`. `prompt` is the user's
   * message, as typed, when the turn answers one; `skills` are what its
   * `/name` tokens loaded, absent when none did. `wakeUps` are the wake-up
   * digests the turn delivers, shown ahead of the prompt; `supervisor` marks a
   * wake-up turn, which no user message opened (ADR-0029). `forced`: the
   * prompt was force sent, and this turn replaces the one it stopped.
   * `startedAt` (ISO) is when it began, which a surface counts its elapsed
   * time from (#81); an older daemon sends none. `attachments` names the
   * files the prompt was sent with, every message of its batch's in order,
   * absent when none: a surface that drew no line for the prompt names them.
   */
  | { type: 'planner_turn_started'; turnId: string; prompt?: string; skills?: SkillLoadNotice[]; wakeUps?: string[]; supervisor?: true; forced?: true; queued?: true; startedAt?: string; from?: MachineLabel; attachments?: AttachedName[] }
  | { type: 'planner_skill_loaded'; turnId: string; skill: SkillLoadNotice }
  /**
   * A planner turn is over; nothing more carries its `turnId`. Emitted exactly
   * once per `planner_turn_started`, stop and failure included, after the
   * turn's `planner_message` when it has one. `forceSent`: a force send
   * stopped it, and the forced turn follows — the user did not stop the
   * conversation, so a surface keeps the prompts it holds (ADR-0023, F2).
   */
  | { type: 'planner_turn_ended'; turnId: string; outcome: PlannerTurnOutcome; forceSent?: true }
  /**
   * Reply prose as it streams, appended in order within its segment. A segment
   * is one continuous run of model text; text before a tool call is its own
   * segment, and a later segment never rewrites an earlier one. Never carries
   * a JSON envelope or a subagent's text (see the union's invariants).
   */
  | { type: 'planner_text_delta'; turnId: string; segmentId: string; text: string }
  /**
   * Exposed reasoning as it streams, from the planner or — tagged with
   * `subagentId` — from one of its subagents. Never part of the reply. The one
   * thinking message for every backend: `segmentId` is set only where the
   * backend streams thinking in segments (the API loops; harness planners do
   * not), and `turnId` is absent for thinking outside a turn (one-shot plans).
   */
  | { type: 'planner_thinking_delta'; turnId?: string; segmentId?: string; subagentId?: string; text: string }
  /**
   * Text streamed for an attempt the turn discarded (a corrective retry) is
   * taken back: a surface removes it. With `segmentId`, only that segment;
   * without, all of the turn's text not yet settled by a `planner_message`.
   * A segment that streamed to the plan display (`plan_token`) takes the
   * turn's building plan with it.
   */
  | { type: 'planner_text_retracted'; turnId: string; segmentId?: string }
  /**
   * The planner's running usage for the session, subagents included, emitted
   * after a model call reports usage. `totals` already contains every
   * `bySubagent` entry. `contextFill` is the context the main model's last
   * call left, with its window when known; omitted before a call was measured.
   * Cost appears only as reported by a provider or runner (see `UsageRecord`).
   */
  | {
      type: 'planner_usage';
      sessionBilling?: SessionBilling;
      byModel?: ModelUsage[];
      model?: string;
      turnId?: string;
      totals: UsageTotals;
      bySubagent?: Record<string, UsageTotals>;
      contextFill?: ContextFill;
    }
  /**
   * A subagent began work on `brief`. Emitted by the planner backend that
   * spawned it (ADR-0005 research agents, or a harness planner's own), before
   * any message tagged with its `subagentId`.
   */
  | { type: 'subagent_started'; turnId?: string; subagentId: string; brief: string; model?: string }
  /**
   * A subagent is done; nothing more is tagged with its `subagentId`. Emitted
   * once per `subagent_started`. `digest` is what it handed back to the
   * planner; `usage` is its own share, already counted in `planner_usage`.
   */
  | { type: 'subagent_finished'; turnId?: string; subagentId: string; outcome: SubagentOutcome; digest: string; usage?: UsageTotals }
  /**
   * One phase of a planner compaction (see {@link PlannerCompaction}); never a
   * subagent's, nor a task runner's. A surface folds both phases into one
   * block by `compaction.id`, and a repeat of either changes nothing. A
   * condensed one's summary arrives in the transcript, its checkpoint carrying
   * the same id. `turnId`: the turn it happened in; absent for a `/compact`,
   * which is no user turn. A fact, not a turn's stream: a stop never cuts it off.
   */
  | { type: 'planner_compaction'; compaction: PlannerCompaction; turnId?: string }
  /**
   * A planner turn waits for the probe of installed coding agents (ADR-0009),
   * or nothing does any longer. While `waiting`, no planner has heard of that
   * turn, so a surface says so rather than that it is planning. It ends with
   * the probe, whatever became of the turn: one stopped at the gate leaves it
   * `true` for the next to wait under.
   */
  | { type: 'planner_detection'; waiting: boolean }
  /**
   * `tasks` holds the tasks that moved, each whole, and a task left out is as
   * it was; `RunSnapshotFrame` gives a joining surface the rest. Now and then
   * it holds every task again, a settled one only for a minute after it last
   * moved. The run-wide fields are whole on every update.
   * `escalations`: what waits on a person now (ADR-0053); absent from an older daemon.
   * `nextGoal`, `whatNext`: see {@link RunView}; absent when there is none.
   * `limited`: see {@link RunView.limited}; absent when it stands on no limit.
   */
  | { type: 'status_update'; tasks: SerializedTaskStatus[]; runMerge?: RunMergeView; usage?: PlanUsage; activity?: RunActivity; escalations?: Escalation[]; nextGoal?: string; whatNext?: true; limited?: RunLimit }
  | { type: 'review_needed'; tasks: SerializedTask[] }
  | { type: 'review_approved' }
  /** `atLimit`: see {@link SerializedTaskStatus.atLimit}. */
  | { type: 'checkpoint'; taskId: string; taskTitle: string; summary: string; atLimit?: true }
  | { type: 'execution_complete'; summary: ExecutionSummary }
  /**
   * The run's end stands for a follower that cannot answer it (ADR-0029):
   * after `execution_complete`, once no supervisor's turn can continue the
   * run. At Act that is when its closing turn is over; below Act it follows at
   * once. A run the closing turn continued sends none until its next end.
   * `supervisorHeld` says why a closing turn that was owed could not run: the
   * planner waits on its usage limit or its context, and the end stands
   * without it. `feedbackDue`: this end is one to show the first-run feedback
   * notice at (ADR-0075); absent from an older daemon.
   */
  | { type: 'run_concluded'; summary: ExecutionSummary; supervisorHeld?: string; feedbackDue?: boolean }
  | { type: 'execution_stopped' }
  // A call at the command seam (ADR-0029), with who made it: `text` is the
  // line the transcript keeps for it, so a reload shows what was shown live.
  | { type: 'execution_action'; record: ExecutionRecord; text: string }
  /** A plan edit or an answer to the planner, with the machine it came from (ADR-0084 M9). */
  | { type: 'machine_action'; text: string; from: MachineLabel }
  | { type: 'task_updated'; taskId: string; changes: Record<string, unknown>; revision?: string }
  | { type: 'task_started'; taskId: string; order: number; title: string; runner: RunnerId; modelId?: string }
  | { type: 'task_output'; taskId: string; text: string }
  /**
   * A structured task's log as it happens (ADR-0018, P1): the next events of
   * the task's attempt `attempt`, in order — the same ones appended to that
   * attempt's file, so a surface folding these and one replaying the file
   * draw the same blocks.
   */
  | { type: 'task_log'; taskId: string; attempt: number; events: TaskLogEvent[] }
  // A run did not start because tracked files are modified. It waits for the
  // user to start it from their last commit (`continueFromLastCommit`) or to run without isolation this once
  // (`continueWithoutIsolation`); nothing is spawned until then. `repos` names
  // the dirty repos of a group; a group of one names none. `fromLastCommit` is
  // absent where a repo shared live has work in no commit, and from an older
  // daemon: a surface then offers only the other.
  | { type: 'isolation_blocked'; reason: 'dirty'; repos?: string[]; fromLastCommit?: true; message: string }
  // An isolated run settled: for each repo, the branch its work landed on and
  // the commit that branch forked from; and what landed, in plan order. Sent
  // before `execution_complete`, which surfaces treat as the end of the stream.
  // `deferredTo`: an Act supervisor handles it first; the unmarked handoff
  // that follows its wake-up turn, if the run is still unmerged, comes after.
  | { type: 'isolation_handoff'; repos: IsolationHandoff['repos']; landed: IsolationHandoff['landed']; deferredTo?: IsolationHandoff['deferredTo'] }
  // What "Merge all" did, for every surface watching rather than only the one
  // that asked: merged, blocked with each repo and why, or stopped part-way
  // with the repos that stay merged. `trigger`: Ordewell ran it by itself,
  // at a merge gate or at the run's end, with merge at gates automatically on.
  // `feedbackDue`: the run was over already, and this merge is the moment to
  // show the first-run feedback notice at (ADR-0075).
  | { type: 'isolation_merge'; result: IsolationMergeResult; trigger?: AutoMergeTrigger; feedbackDue?: true }
  // The Session cleared the isolated run up and forgot it: a Merge all that
  // left nothing to hand over, or a discard. Sent after the `isolation_merge`
  // that caused it, and never for a merge that leaves the run going. The one
  // word on it: a surface folds this rather than guessing from a merge result.
  | { type: 'run_closed' }
  // Carries no content — see `ResearchProgress['liveness']`. Exists only so a
  // surface's idle watchdog sees the harness process working even during a
  // stretch that produces nothing visible.
  | { type: 'planner_liveness' }
  // `toolLabel` carries a harness planner's own name for the tool (ADR-0009) —
  // always set when `tool` is `agent_tool`, so no surface has to render the
  // catch-all member name at the user.
  | { type: 'research_step'; tool: string; toolLabel?: string; args: string; subagentId?: string; toolCallId?: string; turnId?: string }
  // The "building plan" display only: a JSON envelope as it streams, never
  // reply prose. `turnId` is absent for a one-shot plan, which has no turn.
  // `segmentId` names the segment the envelope streams in; a turn's next
  // envelope is a new segment, and the display starts over with it.
  | { type: 'plan_token'; token: string; turnId?: string; segmentId?: string }
  | { type: 'research_step_done'; step: ResearchStep; subagentId?: string; turnId?: string }
  // Planner research wants something outside its default envelope and is
  // blocked until a human answers. Broadcast rather than returned, because the
  // human may be on any surface (or several at once) and the request outlives
  // whichever HTTP call triggered it.
  | { type: 'approval_request'; id: string; kind: ApprovalKind; subject: string; scope: string; detail?: string; body?: string; turnId?: string }
  | { type: 'approval_settled'; id: string; granted: boolean; reason?: 'cancelled' | 'timeout' }
  // A decision reached with no round-trip prompt: pre-approved via config,
  // remembered from earlier in this session, or the operator's mode floor
  // (allow/deny skipping the human entirely). The interactive path above
  // already has full visibility via approval_request/approval_settled; this
  // is the one that previously had none — a model silently auto-running
  // `npm test` because the scope was already granted looked identical, from
  // every UI, to it never having been asked in the first place.
  | {
      type: 'approval_decided';
      kind: ApprovalKind;
      subject: string;
      scope: string;
      detail?: string;
      granted: boolean;
      source: Exclude<ApprovalSource, 'asked'>;
    };

/**
 * A plan a surface read whole rather than off the message stream: a route's
 * answer, a loaded session. Folds into a {@link RunView} as a plan refresh.
 */
export type PlanSnapshot = { type: 'plan_snapshot'; plan: SurfacePlan | SurfacePlanState };

/** What only the status stream says about a task; a plan refresh keeps these as they were. */
export type RunTaskStatus = Partial<Pick<
  SerializedTaskStatus,
  'verdict' | 'idleSince' | 'completionReceived' | 'attaching' | 'runningLong' | 'isolation' | 'checkpoint' | 'atLimit' | 'queued' | 'continuable' | 'awaitingApproval' | 'mergeGate' | 'forcedPastGate' | 'waitsForApproval' | 'holdReason' | 'roomWait' | 'loopStranded' | 'handoff' | 'attempted' | 'delegation'
>>;

/** A task in the run view: the plan's fields, then the status stream's. */
export type RunTask = Omit<SerializedTask, 'subtasks'> & RunTaskStatus & { subtasks: RunTask[] };

/**
 * What the scheduler is doing with the plan, independent of any one task:
 * the authoritative word a surface shows a start by, and a guard reads before
 * acting on the plan. Kept apart from a task's status so a start that has not
 * claimed anything yet is never drawn as work in progress.
 */
export interface RunActivity {
  /** A start is admitted and has not claimed a task: work is on its way. */
  starting: boolean;
  /** At least one attempt is live. */
  running: boolean;
  /** The scheduler is driving the plan: ready tasks start as slots free. */
  scheduled: boolean;
  /** A run with nothing starting that something still resumes by itself (a usage limit's reset, a retry). */
  resumable: boolean;
  /**
   * Something could still move a task on without being asked: a start on its
   * way, a queued start behind its dependencies, an attempt in any phase, a
   * scheduler driving the plan, or a usage-limit hold. The same fact core
   * refuses a manual override on (ADR-0029), so a surface never asks a
   * question the seam would then refuse. A run that ended on a failure is not
   * here: overriding the failed task is the way out.
   */
  advancesOnItsOwn: boolean;
  /**
   * The run the scheduler drives moves only when a person acts: nothing is at
   * work or on its way, no planner turn or Merge all holds a start back, and
   * nothing can start. What tells a manual task's wait that holds the run from
   * one beside work still going on, for a follower nobody answers
   * (`ordewell run --unattended`). Absent from an older daemon.
   */
  waitsOnUser?: boolean;
}

/** A usage limit that keeps work waiting: whose it is, and when it resets as that runner said it (ISO time), null when it gave no time. */
export interface LimitReset {
  /** The runner's id, or the API planner's name where the planner has no runner. */
  runner: string;
  resetsAt: string | null;
}

/**
 * The usage limits a run stands still on: nothing of it, or of a plan below it,
 * is at work or can start until one of them resets or a person acts. What a
 * follower that pays for the time ends on (`ordewell run --stop-on-limit`).
 */
export interface RunLimit {
  /** When the last of them resets; null when one of them gave no time. */
  resetsAt: string | null;
  /** One for each runner, its latest reset. */
  runners: LimitReset[];
}

/** One word on what `resets` hold up; undefined when there are none. */
export function runLimitOf(resets: readonly LimitReset[]): RunLimit | undefined {
  if (resets.length === 0) return undefined;
  const latest = new Map<string, string | null>();
  for (const { runner, resetsAt } of resets) {
    const known = latest.get(runner);
    // ISO times of one zone sort as the instants they are; a time beats none for the same account.
    latest.set(runner, known && resetsAt ? (known > resetsAt ? known : resetsAt) : known ?? resetsAt);
  }
  const runners = [...latest].map(([runner, resetsAt]) => ({ runner, resetsAt }));
  const times = runners.flatMap(({ resetsAt }) => (resetsAt === null ? [] : [resetsAt]));
  return { resetsAt: times.length < runners.length ? null : times.sort().at(-1) ?? null, runners };
}

/** A run with nothing at work and nothing on its way. */
export const IDLE_ACTIVITY: RunActivity = { starting: false, running: false, scheduled: false, resumable: false, advancesOnItsOwn: false };

/**
 * A session's run as every surface draws it (the [run view](../../../../CONTEXT.md)):
 * folded from {@link SessionMessage}s and plan snapshots by `reduceRun`, or
 * taken whole from `Session.runSnapshot()` by a surface that joins late.
 */
export interface RunView {
  /** In the plan's own order, which is not their numbers', subtasks nested under their parent. */
  tasks: RunTask[];
  /** What became of each number no task has now; absent from an older daemon. */
  taskNumbers?: LegacyPlanState['taskNumbers'];
  runSettings?: RunSettings;
  runMerge: RunMergeView | null;
  usage?: PlanUsage;
  handoff: IsolationHandoff | null;
  mergeResult: IsolationMergeResult | null;
  /** What the scheduler is doing with the plan, as {@link RunActivity}. */
  activity?: RunActivity;
  /** What will not move without a person (ADR-0053), as the newest status update said; absent from an older daemon's snapshot. */
  escalations?: Escalation[];
  /** The usage limits it stands still on, as the newest status update said; absent when it does not, and from an older daemon. */
  limited?: RunLimit;
  /**
   * What the merged run left open, as a message ready to edit and send
   * (`nextGoal.ts`): a surface offers it in the empty composer and puts it
   * there when asked. Its words are a task's: drawn as text, sent by the person.
   */
  nextGoal?: string;
  /** The merge is the last thing that happened, whether or not it left a next goal: the empty composer asks what is next. */
  whatNext?: true;
  /** The plan these tasks are, as it named itself last: what an edit of them is made on. */
  revision?: string;
}

export type RunInput = SessionMessage | PlanSnapshot;

/**
 * A line a run wants the user to read — how it isolates, what it shares. Not a
 * {@link SessionMessage}: hosts that show notices as toasts already do, and
 * widening the union would break every exhaustive switch over it. A host with
 * no toast channel (the daemon) hands these to its clients by its own means.
 */
export type SessionNotice = { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string };

export type SessionBroadcaster = (msg: SessionMessage) => void;

export function serializeTask(t: SurfaceTask): SerializedTask {
  return {
    id: t.id,
    order: t.order,
    title: t.title,
    type: t.type,
    status: t.status,
    description: t.description,
    dependencies: t.dependencies || [],
    assignedRunner: t.assignedRunner,
    assignedModel: t.assignedModel || null,
    taskMode: t.taskMode || 'build',
    prompt: t.prompt || null,
    subtasks: (t.subtasks || []).map(serializeTask),
    userSteps: t.userSteps || undefined,
    autonomy: t.autonomy || undefined,
    sliceType: t.sliceType || undefined,
    userStoriesCovered: t.userStoriesCovered || undefined,
    ...(t.status === 'awaiting_user' && t.awaitingReason ? { awaitingReason: t.awaitingReason } : {}),
    ...(resumesOnItsOwn(t) && t.resumeAt ? { resumeAt: t.resumeAt } : {}),
    ...(t.status === 'skipped' && t.skipReason ? { skipReason: t.skipReason } : {}),
    ...(t.status === 'skipped' && t.skipOrigin ? { skipOrigin: t.skipOrigin } : {}),
    ...(t.ops ? { ops: true as const } : {}),
    ...(t.research !== undefined ? { research: t.research } : {}),
    ...(t.handoff ? { handoff: structuredClone(t.handoff) } : {}),
    ...(t.attempted ? { attempted: true as const } : {}),
    ...(t.attemptUsage ? { attemptUsage: structuredClone(t.attemptUsage) } : {}),
    ...(t.skills?.length ? { skills: [...t.skills] } : {}),
    ...(t.addedBy ? { addedBy: t.addedBy } : {}),
    ...(t.commands ? { commands: t.commands.map((argv) => [...argv]) } : {}),
    ...(t.script !== undefined ? { script: t.script } : {}),
    ...(t.timeoutMs !== undefined ? { timeoutMs: t.timeoutMs } : {}),
    ...(t.replaces?.length ? { replaces: [...t.replaces] } : {}),
    ...(t.reverted ? { reverted: true as const } : {}),
    ...(t.outsideCheckout === true ? { outsideCheckout: true as const } : {}),
    ...(t.loop ? { loop: { body: [...t.loop.body], maxRounds: t.loop.maxRounds } } : {}),
    ...(t.loop && t.loopRound !== undefined ? { loopRound: t.loopRound } : {}),
    ...(t.goal !== undefined ? { goal: t.goal } : {}),
  };
}

/**
 * What a task's own record cannot say: what its live attempt says of itself,
 * and what else the session gathers when a status goes out. Taken as a
 * `Partial`, so a caller that tracks none of them emits the same status an
 * older surface would.
 */
export interface TaskStatusFacts extends LiveAttemptFacts {
  /** The task's worktree, when the plan isolates; `null` outside an isolation run. */
  isolation: TaskIsolation | null;
  /** How many of the task's runner requests wait for an answer. */
  awaitingApproval: number;
  /** The ancestors whose landed work is not merged into the user's branch. */
  mergeGate: readonly string[];
  /** The task was added and not approved since, so the scheduler leaves it for the user. */
  waitsForApproval: boolean;
  /** Why the task is held out of auto-scheduling, in the user's words. */
  holdReason: string | null;
  /** What it is ready to start but for. */
  roomWait: RoomWait | null;
  /** A loop's check between rounds that nothing will run. */
  loopStranded: boolean;
  /** A delegated task's row: its child's tasks, what it used, a Stop still winding down. */
  delegation: DelegatedRow | undefined;
}

export function serializeTaskStatus(
  t: Task,
  {
    idleSince = null,
    isolation = null,
    queued = [],
    awaitingApproval = 0,
    mergeGate = [],
    checkpoint = '',
    waitsForApproval = false,
    holdReason = null,
    roomWait = null,
    completionReceived = null,
    attaching = null,
    runningLong = null,
    loopStranded = false,
    delegation = undefined,
  }: Partial<TaskStatusFacts> = {},
): SerializedTaskStatus {
  return {
    id: t.id,
    type: t.type,
    status: t.status,
    verdict: t.verdict
      ? { outcome: t.verdict.outcome, reason: t.verdict.reason, checks: t.verdict.checks || [], ...(t.verdict.reported ? { reported: t.verdict.reported } : {}) }
      : null,
    idleSince,
    ...(completionReceived ? { completionReceived } : {}),
    ...(attaching ? { attaching } : {}),
    ...(runningLong ? { runningLong } : {}),
    ...(t.attempted ? { attempted: true as const } : {}),
    ...(t.attemptUsage ? { attemptUsage: structuredClone(t.attemptUsage) } : {}),
    ...(isolation ? { isolation } : {}),
    ...(t.status === 'awaiting_user' && t.awaitingReason ? { awaitingReason: t.awaitingReason } : {}),
    ...(resumesOnItsOwn(t) && t.resumeAt ? { resumeAt: t.resumeAt } : {}),
    ...(t.status === 'awaiting_user' && t.awaitingReason === 'checkpoint' && checkpoint ? { checkpoint, ...(t.atLimit ? { atLimit: true as const } : {}) } : {}),
    ...(t.status === 'skipped' && t.skipReason ? { skipReason: t.skipReason } : {}),
    ...(t.status === 'skipped' && t.skipOrigin ? { skipOrigin: t.skipOrigin } : {}),
    ...(queued.length > 0 ? { queued: queued.map((m) => ({ ...m })) } : {}),
    ...(canContinue(t) ? { continuable: true as const } : {}),
    ...(awaitingApproval > 0 ? { awaitingApproval } : {}),
    ...(mergeGate.length > 0 ? { mergeGate: [...mergeGate] } : {}),
    ...(t.forcedPastGate?.length ? { forcedPastGate: [...t.forcedPastGate] } : {}),
    ...(waitsForApproval ? { waitsForApproval: true as const } : {}),
    ...(holdReason ? { holdReason } : {}),
    ...(roomWait ? { roomWait } : {}),
    ...(loopStranded ? { loopStranded: true as const } : {}),
    ...(t.research ? { research: true as const } : {}),
    ...(t.handoff ? { handoff: structuredClone(t.handoff) } : {}),
    ...(t.loop ? { loop: { body: [...t.loop.body], maxRounds: t.loop.maxRounds } } : {}),
    ...(t.loop && t.loopRound !== undefined ? { loopRound: t.loopRound } : {}),
    ...(delegation ? { delegation: structuredClone(delegation) } : {}),
  };
}

function surfaceConversation(history: LegacyPlanState['conversationHistory']): SerializedConversationMessage[] | undefined {
  return history?.map(({ skill, ...m }) => (skill ? { ...m, skill: skillLoadNotice(skill) } : m));
}

function surfacePendingTurns(pending: LegacyPlanState['pendingTurns']): SerializedPendingTurn[] | undefined {
  return pending?.map(({ skills, ...t }) => (skills ? { ...t, skills: skills.map(skillLoadNotice) } : t));
}

export function surfaceTask<T extends Task>({ attemptSkills, subtasks, runnerSessionId: _runnerSessionId, ...task }: T): SurfaceTask<T> {
  return {
    ...task,
    ...(attemptSkills ? { attemptSkills: attemptSkills.map(({ name, source, path }): TaskSkillNotice => ({ name, source, path })) } : {}),
    subtasks: (subtasks ?? []).map(surfaceTask),
  };
}

/** The decision record without the mark of the message each constraint came from, which only the session judges by (ADR-0067). */
function surfaceRecord(record: readonly DecisionRecordEntry[]): DecisionRecordEntry[] {
  return record.map(({ source: _source, ...entry }) => entry);
}

/** The one place a plan's skill bodies come off before it leaves the session: every wire path that carries plan state goes through here. */
export function surfacePlan({ queuedMessages: _carriedOverAtLoad, plannerSession: _hint, planner: _sessionOwn, enabledRunners: _sessionList, landed: _plannersOwn, ...plan }: LegacyPlanState): SurfacePlan {
  return {
    ...plan,
    ...(plan.decisionRecord ? { decisionRecord: surfaceRecord(plan.decisionRecord) } : {}),
    tasks: plan.tasks.map(surfaceTask),
    revision: planRevision(plan.tasks),
    conversationHistory: surfaceConversation(plan.conversationHistory),
    pendingTurns: surfacePendingTurns(plan.pendingTurns),
    researchLog: plan.researchLog?.map((e) => ('type' in e ? e : surfaceStep(e))),
  };
}

export function surfacePlanState(state: PlanState): SurfacePlanState {
  const revision = planRevision(rejoinPlanTree<Task>(state.pendingTasks, state.phase === 'executing' ? state.executionLog : []));
  return state.phase === 'planning'
    ? { ...state, revision, pendingTasks: state.pendingTasks.map(surfaceTask) }
    : { ...state, revision, pendingTasks: state.pendingTasks.map(surfaceTask), executionLog: state.executionLog.map(surfaceTask) };
}

/**
 * A plan below the root as a surface selects it (ADR-0055 D20). `sessionId`
 * holds still across a Continue, which opens a new `node` for the same child;
 * a fresh Retry is a new child with a new id.
 */
export interface ChildPlanEntry {
  sessionId: string;
  /** Its latest opening in the tree. */
  node: string;
  /** The plan above it: the root's id at depth 1. */
  parent: string;
  taskId?: string;
  title: string;
  depth: number;
  /** Its subplanner in a turn, parked between turns, or no longer there: an ended child only reads. */
  state: 'working' | 'parked' | 'ended';
  /** Why a message would be refused now, so a surface can say so before the person types one. */
  refused?: string;
  /** Its tasks waiting at a checkpoint now, so a surface can tell without opening it. */
  checkpoints?: string[];
  /** Those of them its subplanner read and left, so a person answers or nobody does (ADR-0053). Absent from an older daemon. */
  leftToPerson?: string[];
}

/**
 * What a plan broadcast while a planner turn ran added to the transcript past
 * {@link PlannerTurnReplay.transcriptFrom}, less the entries an earlier one of
 * the turn carried, in a replay only: a surface folds
 * it into its conversation as it folded that broadcast's transcript, and
 * nothing else of the plan. Never broadcast.
 */
export interface TranscriptWritten {
  type: 'transcript_written';
  entries: SerializedConversationMessage[];
  /** The turn the broadcast named as committing its plan, as `plan_generated.turnId`. */
  turnId?: string;
}

/** A frame of the planner turn running now that a surface joining it is owed again: see {@link PlannerTurnReplay}. */
export type PlannerTurnFrame = TranscriptWritten | Extract<SessionMessage, {
  type: 'planner_turn_started' | 'planner_skill_loaded' | 'planner_text_delta' | 'planner_thinking_delta' | 'plan_token'
    | 'research_step' | 'research_step_done' | 'subagent_started' | 'subagent_finished' | 'planner_compaction' | 'planner_usage'
    | 'planner_message' | 'execution_action' | 'machine_action' | 'approval_request' | 'approval_settled' | 'approval_decided';
}>;

/**
 * What the conversation has shown since the planner turn running now started
 * that a surface drawing the saved transcript up to `transcriptFrom` lacks
 * (ADR-0017 R1): the turn's start, then every frame a surface draws in the
 * order they went out, runs of deltas folded into one frame. Until the turn's
 * reply lands, what the transcript gained while it ran (its held inputs, a
 * mid-turn change's line, a compaction's checkpoint, a command's record) is
 * drawn by these frames where it went out, not by the transcript, so a surface
 * draws the transcript's first `transcriptFrom` entries, then these, then the
 * frames after the read's position, and has each once, in order. Once the
 * reply has landed the transcript holds all of it, `transcriptFrom` is absent,
 * and only the bare start is left.
 */
export interface PlannerTurnReplay {
  turnId: string;
  frames: PlannerTurnFrame[];
  /** How many of the transcript's entries stood when the turn started: absent once its reply has landed. */
  transcriptFrom?: number;
}

/**
 * The saved conversation a surface draws before it replays the open turn
 * `turn`: the transcript as it stood when that turn started, while its reply
 * has not landed (see {@link PlannerTurnReplay}). Unchanged without a replay.
 */
export function beforeOpenTurn<T extends { conversationHistory?: readonly unknown[] }>(saved: T, turn: PlannerTurnReplay | undefined): T {
  const from = turn?.transcriptFrom;
  const history = saved.conversationHistory;
  if (from === undefined || !history || history.length <= from) return saved;
  return { ...saved, conversationHistory: history.slice(0, from) };
}

/** A child plan as a surface opens it: a session's own load, as {@link ChildPlanEntry} places it. */
export interface ChildPlanView {
  child: ChildPlanEntry;
  /** How it is doing, as the tree's own view says it: its spend, what it waits for and its last news. Absent once no task leads to it, and from an older daemon. */
  row?: TreePlanRow;
  goal?: string;
  /** Null while nothing of it has been saved yet. */
  plan: SurfacePlan | null;
  run: RunView;
  plannerTurnId?: string;
  plannerCompaction?: Extract<SessionMessage, { type: 'planner_compaction' }>;
  /** What its open turn has shown so far, as {@link PlannerTurnReplay}: read with the child socket's position. */
  plannerTurn?: PlannerTurnReplay;
}

/**
 * What became of a person's message to a subplanner: `woken` opened its turn
 * at once, and `queued` holds it for the turn in flight or for a slot. A
 * refusal is `view_only` once its attempt is over, or `refused` while what
 * stands over it (a Stop, its budget, a withdrawn grant) lets nothing start.
 */
export type ChildMessageOutcome =
  | { ok: true; status: 'woken' | 'queued' }
  | { ok: false; code: 'view_only' | 'refused'; message: string };

/**
 * What a person may ask of one task of a child plan (ADR-0055 D20). `question`
 * is the one they read, so an answer cannot land on a later one. There is no
 * raise and no force: those stay with the plan above and with the root's user.
 * A stop of a delegated task stops the whole plan below it.
 */
export type ChildTaskControl =
  | { kind: 'message'; text: string }
  | { kind: 'stop' }
  | { kind: 'checkpoint'; answer: CheckpointAnswerKind; question: string; reason?: string };

/**
 * What became of a {@link ChildTaskControl}: `id` is the message's, when it
 * reached a turn rather than resuming a paused task. A refusal adds to
 * {@link ChildMessageOutcome}'s `no_task` for a task this plan does not hold,
 * and `not_waiting` for a checkpoint that is not the one asked about.
 */
export type ChildControlOutcome =
  | { ok: true; message: string; id?: string }
  | { ok: false; code: 'view_only' | 'refused' | 'no_task' | 'not_waiting'; message: string };

export function serializePlan(plan: LegacyPlanState): SerializedPlan {
  return {
    tasks: plan.tasks.map(serializeTask),
    ...(plan.taskNumbers ? { taskNumbers: plan.taskNumbers } : {}),
    revision: planRevision(plan.tasks),
    runners: plan.runners,
    generatedAt: plan.generatedAt,
    runSettings: plan.runSettings,
    ...(plan.plannerResend ? { plannerResend: plan.plannerResend } : {}),
    ...(plan.plannerContextPause ? { plannerContextPause: plan.plannerContextPause } : {}),
    conversationHistory: surfaceConversation(plan.conversationHistory),
    prdMarkdown: plan.prdMarkdown,
    ...(plan.decisionRecord?.length ? { decisionRecord: surfaceRecord(plan.decisionRecord) } : {}),
  };
}

/**
 * What a finished run did, task by task: `blocked` are those a failure kept
 * from starting (ADR-0034); `skipped` ended without a verdict and landed
 * nothing, so they are neither completed nor failed.
 */
export interface ExecutionSummary {
  total: number;
  completed: number;
  failed: number;
  blocked: number;
  skipped: number;
}

// Structural, so a run view's tasks are counted by the same rule as the store's.
export function executionSummary(tasks: readonly BlockingSubject[]): ExecutionSummary {
  const blocked = blockingFailures(tasks);
  return {
    total: tasks.length,
    completed: tasks.filter((t) => t.status === 'completed').length,
    failed: tasks.filter((t) => t.status === 'failed').length,
    blocked: tasks.filter((t) => blocked.has(t.id)).length,
    skipped: tasks.filter((t) => t.status === 'skipped').length,
  };
}

/**
 * The run ended with every task of the plan completed: the end the
 * orchestrator words "All tasks completed" (`PlanStore.isAllComplete`). A
 * skipped task is not a pass, and a plan with no task passed nothing.
 */
export function everyTaskPassed({ total, completed }: ExecutionSummary): boolean {
  return total > 0 && completed === total;
}

export const CHECKPOINT_TRUNCATE_LENGTH = 120;

/** Truncate a checkpoint summary to a single line of at most CHECKPOINT_TRUNCATE_LENGTH chars. */
export function truncateCheckpointSummary(summary: string): string {
  // Take the first line only (checkpoint summaries often contain reasoning across lines)
  const firstLine = summary.split('\n')[0].trim();
  if (firstLine.length <= CHECKPOINT_TRUNCATE_LENGTH) return firstLine;
  return firstLine.slice(0, CHECKPOINT_TRUNCATE_LENGTH - 1) + '…';
}

/** Host-owned live data: never part of a Session's transcript or saved plan. */
export interface AccountLimitsMessage {
  type: 'account_limits';
  limits: readonly AccountLimitSnapshot[];
}
