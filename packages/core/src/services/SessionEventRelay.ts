import type { OrchestratorObserver, TaskOrchestrator } from './TaskOrchestrator';
import type { AttemptReads, LiveAttemptFacts } from './Attempts';
import type { PlanStore } from './PlanStore';
import type { PlannerUsageLedger } from './PlannerUsage';
import {
  executionSummary,
  serializePlan,
  serializeTask,
  serializeTaskStatus,
  type RunMergeView,
  type SessionBroadcaster,
  type SessionMessage,
  type SessionNotice,
  type SerializedTaskStatus,
  type TaskStatusFacts,
type RunLimit,
} from './SessionMessage';
import { surfaceStep } from '../conversation/records';
import { planUsage, type UsageRecord } from '../models/Usage';
import type { LegacyPlanState, ResearchProgress, Task } from '../models/Task';
import { dirtyStartReason, type Escalation } from './escalations';
import type { DelegatedRow } from '../models/Delegation';

type PlannerCompactionMessage = Extract<SessionMessage, { type: 'planner_compaction' }>;

/** The facts of a status the session gathers itself: the rest are its live attempt's, there only while one is. */
type SessionFacts = Omit<TaskStatusFacts, keyof LiveAttemptFacts>;

/** The least time between status updates that nothing a person decides on asked for. */
const STATUS_INTERVAL_MS = 1000;
/**
 * How often a status update says every task again. A surface holds what the
 * stream told it, and a snapshot read over HTTP can land on top of a newer
 * update, so what a change alone would leave wrong for good comes right here.
 * A settled task is said again only until two of these have passed since it
 * last moved: a snapshot read before then has landed by then, and its status
 * does not move again by itself, so in a long session most tasks cost nothing.
 */
const WHOLE_STATUS_INTERVAL_MS = 30_000;

const settled = (task: SerializedTaskStatus): boolean => task.status === 'completed' || task.status === 'failed' || task.status === 'skipped';

/**
 * A task's status as it was last built, and what it was built from: built
 * again only when one of those has changed, so a status update costs what
 * moved rather than the plan.
 */
interface BuiltStatus {
  /**
   * A shallow copy of the task as it was read. The store replaces a value it
   * changes and never writes into one (a handoff, a verdict, an attempt's
   * usage), so a task whose every field is the same value has not moved.
   */
  fields: Readonly<Task>;
  /** How many fields {@link fields} has. */
  count: number;
  /** {@link TaskStatusFacts} as JSON: what the session knows of the task beyond its record. */
  facts: string;
  status: SerializedTaskStatus;
  /** {@link status} as JSON, to tell whether it differs from what was sent. */
  json: string;
}

/** `task` has the fields {@link BuiltStatus} was built from, each the same value, and no other. */
function sameFields({ fields, count }: BuiltStatus, task: Readonly<Task>): boolean {
  const was = fields as unknown as Record<string, unknown>;
  const now = task as unknown as Record<string, unknown>;
  let seen = 0;
  for (const key in now) {
    if (was[key] !== now[key]) return false;
    seen++;
  }
  return seen === count;
}

/** Each wait and whose it is now: one the planner takes or leaves keeps its id. */
const waitIds = (list: readonly Escalation[]): string => list.map((e) => (e.withPlanner ? `${e.id} planner` : e.id)).join();
const landedIds = (view: RunMergeView | null | undefined): string => view?.landed.map((t) => t.taskId).join() ?? '';

type StatusUpdate = Extract<SessionMessage, { type: 'status_update' }>;

export interface SessionEventRelayDeps {
  broadcast: SessionBroadcaster;
  /** Where isolation notices go, for a host whose notifications are not seen by the user. */
  onNotice?: (notice: SessionNotice) => void;
  store: Pick<PlanStore, 'allTasks' | 'planTasks' | 'snapshot' | 'writeTo' | 'statusMark'>;
  orchestrator: Pick<TaskOrchestrator, 'judgingOnce' | 'getMergeGate' | 'holdReason' | 'roomWait' | 'loopStranded' | 'runMergeView' | 'activity' | 'isolationView'>;
  /** What each live attempt says of itself, which a status carries as it is. */
  attempts: Pick<AttemptReads, 'liveAttempt'>;
  /** Shared with the Session, which snapshots, restores and clears it. */
  usage: PlannerUsageLedger;
  /** What a subplanner's budget hears of each planner call (ADR-0056 M5); absent at the root, which is charged nothing. */
  spent?: (record: UsageRecord) => void;
  /** How many of a task's runner requests wait for an answer (ADR-0018, A1). */
  awaitingApproval?: (taskId: string) => number;
  /** A delegated task's row (ADR-0055 D20). */
  delegation?: (taskId: string) => DelegatedRow | undefined;
  /** The task waits for the user's approval to start (ADR-0035). */
  waitsForApproval?: (taskId: string) => boolean;
  /** What waits on a person now (ADR-0053). */
  escalations?: () => Escalation[];
  /** What the merged run left open, for the person to go on with. */
  nextGoal?: () => string | undefined;
  whatNext?: () => boolean;
  /** The usage limits the run stands still on. */
  limited?: () => RunLimit | undefined;
  /** The list as a status update carried it, for what must see each one with no surface attached. */
  escalationsSent?: (list: readonly Escalation[]) => void;
}

/**
 * Every orchestrator event the relay announces. `onTaskSettled`,
 * `onScriptClaimed` and `onRunnerSessionNoted` are persistence only, so they
 * are the Session's alone.
 * Run settings and automatic merge records change the plan the Session
 * announces, so Session owns those two observers. A wait on a usage limit, and
 * a failed turn's retry, and a task gone idle, reach surfaces as the task's
 * status; `onUsageLimitWait`, `onRetryWait`, `onTaskIdle` and `onTaskQuietOver` themselves are for
 * the supervisor to wake on and the notify command to hear. The end-of-run
 * handoff is marked by supervision and remembered for a surface joining late,
 * so Session announces it too, and the run's end after it
 * ({@link SessionEventRelay.executionComplete}). A model switch is a plan edit,
 * which Session's editor announces as one.
 */
export type RelayObserver = Required<Omit<OrchestratorObserver, 'onAttemptStep' | 'onRunEnded' | 'onTaskSettled' | 'onRunStarted' | 'onAutoMerge' | 'onAutoMergeHeld' | 'onTookIn' | 'onUsageLimitWait' | 'onRetryWait' | 'onModelSwitched' | 'onTaskIdle' | 'onTaskQuietOver' | 'onTaskRunningLong' | 'onIsolationHandoff' | 'onRunClosed' | 'onStartHeld' | 'onWaitingOnUser' | 'onScriptClaimed' | 'onRunnerSessionNoted' | 'onExecutionComplete'>>;

/**
 * Status updates held back until what they announce is saved, and let go
 * after. Only the Session's saves hold them (`SessionSaves`), so whatever
 * holds them is what saves as it ends.
 */
export interface StatusGate {
  holdStatus<T>(op: () => T): T;
  releaseStatus(plan: LegacyPlanState | null): void;
  flushStatus(plan: LegacyPlanState | null): void;
}

/**
 * Turns orchestrator and planner events into {@link SessionMessage}
 * broadcasts — the one place a surface's view of a Session is produced. It
 * writes nothing itself, and holds nothing of a planner turn: a turn keeps
 * what it writes until it lands (`PlannerConversation`). What an event owes
 * the disk is the Session's saves' to make before they hand it on here
 * (`SessionSaves.observe`), so no surface sees state the disk lacks.
 */
export class SessionEventRelay implements StatusGate {
  private readonly broadcast: SessionBroadcaster;
  private readonly onNotice?: (notice: SessionNotice) => void;
  private readonly store: SessionEventRelayDeps['store'];
  private readonly orchestrator: SessionEventRelayDeps['orchestrator'];
  private readonly attempts: SessionEventRelayDeps['attempts'];
  private readonly usage: PlannerUsageLedger;
  private readonly spent: (record: UsageRecord) => void;
  private readonly awaitingApproval: (taskId: string) => number;
  private readonly waitsForApproval: (taskId: string) => boolean;
  private readonly delegation: (taskId: string) => DelegatedRow | undefined;
  private readonly escalations: () => Escalation[];
  private readonly nextGoal: () => string | undefined;
  private readonly whatNext: () => boolean;
  private readonly limited: () => RunLimit | undefined;
  private readonly escalationsSent: (list: readonly Escalation[]) => void;
  private statusHeld = false;
  private statusOwed = false;
  /** The second a status update opened: until it ends, one that can wait does. */
  private statusWindow: ReturnType<typeof setTimeout> | undefined;
  /** Something changed that the last status update did not carry, and it can wait for {@link statusWindow} to end. */
  private statusDue = false;
  /** The ids of what waits on a person, as the last status update carried it. */
  private sentWaits = '';
  /** {@link statusWindow} has sent a change to what waits on a person: the next change waits for it to end. */
  private waitsSent = false;
  /** The ids of the work a merge is offered on, as the last status update carried it. */
  private sentLanded = '';
  /** {@link statusWindow} has sent a change to that work: the next change waits for it to end. */
  private landedSent = false;
  /** The run as {@link statusChanged} last read it. */
  private lastMoved: string | undefined;
  /**
   * Each task's status as the last status update left surfaces holding it, so
   * one carries only what moved, and when it last moved.
   */
  private sentTasks = new Map<string, { json: string; movedAt: number }>();
  /** Each task's status as it was last built, by task id. */
  private built = new Map<string, BuiltStatus>();
  private wholeStatusAt: number | undefined;
  private livePlan: () => LegacyPlanState | null = () => null;
  /** The planner's requests announced and not yet settled, as they were announced: a surface joining now is owed them. */
  private readonly announced = new Map<string, Extract<SessionMessage, { type: 'approval_request' }>>();
  /** The planner compaction started and not yet ended, as it was announced: a surface joining now is owed it too. */
  private compacting: PlannerCompactionMessage | undefined;

  constructor(deps: SessionEventRelayDeps) {
    this.broadcast = deps.broadcast;
    this.onNotice = deps.onNotice;
    this.store = deps.store;
    this.orchestrator = deps.orchestrator;
    this.attempts = deps.attempts;
    this.usage = deps.usage;
    this.spent = deps.spent ?? (() => {});
    this.awaitingApproval = deps.awaitingApproval ?? (() => 0);
    this.waitsForApproval = deps.waitsForApproval ?? (() => false);
    this.delegation = deps.delegation ?? (() => undefined);
    this.escalations = deps.escalations ?? (() => []);
    this.nextGoal = deps.nextGoal ?? (() => undefined);
    this.whatNext = deps.whatNext ?? (() => false);
    this.limited = deps.limited ?? (() => undefined);
    this.escalationsSent = deps.escalationsSent ?? (() => {});
  }

  /** `plan` is read per event: a Session with no plan (or mid-reset) announces nothing about tasks. */
  observer(plan: () => LegacyPlanState | null): RelayObserver {
    this.livePlan = plan;
    return {
      onTaskChanged: () => this.statusChanged(plan()),
      onReviewNeeded: () => {
        this.flushStatus(plan());
        this.broadcast({ type: 'review_needed', tasks: this.store.allTasks.map(serializeTask) });
      },
      onReviewApproved: () => this.broadcast({ type: 'review_approved' }),
      onCheckpoint: (data) => {
        // The message itself tells of the checkpoint, so past the first in a second it needs no status of its own.
        if (!this.waitsSent) this.flushStatus(plan());
        this.broadcast({ type: 'checkpoint', taskId: data.taskId, taskTitle: data.taskTitle, summary: data.summary, ...(this.store.allTasks.find(({ id }) => id === data.taskId)?.atLimit ? { atLimit: true as const } : {}) });
      },
      onTick: () => this.statusChanged(plan()),
      onUsageChanged: () => this.statusCanWait(plan()),
      onIsolationChanged: () => this.isolationChanged(plan()),
      onIsolationBlocked: ({ reason, repos, fromLastCommit }) => {
        this.flushStatus(plan());
        this.broadcast({
          type: 'isolation_blocked',
          reason,
          ...(repos.length > 0 ? { repos } : {}),
          ...(fromLastCommit ? { fromLastCommit } : {}),
          message: `${dirtyStartReason(repos, fromLastCommit)}${fromLastCommit ? ' How should this run start?' : ' Commit or stash them and run again, or run this plan without isolation.'}`,
        });
      },
      onIsolationNotice: ({ level, message }) => {
        this.onNotice?.({ type: 'notice', level, message });
      },
    };
  }

  /** A delegated task's row moved: it can wait for the window, as usage does. */
  rowsMoved(plan: LegacyPlanState | null): void {
    this.statusCanWait(plan);
  }

  /** Send what moved now, however little was sent a moment ago: for what a surface must not wait for. */
  status(plan: LegacyPlanState | null): void {
    if (!plan) return;
    this.statusOwed = this.statusHeld;
    if (this.statusHeld) return;
    this.statusDue = false;
    // Hosts that render from the plan object (VS Code) read statuses off it
    // when a status_update arrives, so it has to be current by then.
    this.store.writeTo(plan);
    const message = this.statusMessage();
    const waits = waitIds(message.escalations ?? []);
    if (waits !== this.sentWaits) this.waitsSent = true;
    this.sentWaits = waits;
    const landed = landedIds(message.runMerge);
    if (landed !== this.sentLanded) this.landedSent = true;
    this.sentLanded = landed;
    this.openStatusWindow();
    this.broadcast(this.changesIn(message));
    this.escalationsSent(message.escalations ?? []);
  }

  /**
   * `message` with only the tasks that moved, told apart by their JSON, since
   * most of what moves in a status is no field of the store. Each task left
   * out is one a surface folds as it was, so a whole update is only a longer
   * list of them.
   */
  private changesIn(message: StatusUpdate): StatusUpdate {
    const now = Date.now();
    const whole = this.wholeStatusAt === undefined || now - this.wholeStatusAt >= WHOLE_STATUS_INTERVAL_MS;
    if (whole) this.wholeStatusAt = now;
    const sent = new Map<string, { json: string; movedAt: number }>();
    const tasks = message.tasks.filter((task) => {
      const json = this.built.get(task.id)?.json ?? JSON.stringify(task);
      const was = this.sentTasks.get(task.id);
      const moved = was?.json !== json;
      const movedAt = moved || !was ? now : was.movedAt;
      sent.set(task.id, { json, movedAt });
      return moved || (whole && (!settled(task) || now - movedAt < 2 * WHOLE_STATUS_INTERVAL_MS));
    });
    this.sentTasks = sent;
    return { ...message, tasks };
  }

  /**
   * Send what is owed before something that assumes it arrived: a surface
   * treats `execution_complete` as the end of the stream, for one, and a
   * status update coming after it is one it may never read. Called from
   * outside any observer too, and a surface that failed fails nothing else.
   */
  flushStatus(plan: LegacyPlanState | null): void {
    if (!this.statusDue) return;
    try {
      this.status(plan);
    } catch (err) {
      console.error('[SessionEventRelay] status update failed:', err);
    }
  }

  /** Nothing goes out for this Session again: what was held back goes now. */
  closeStatus(plan: LegacyPlanState | null): void {
    this.flushStatus(plan);
    clearTimeout(this.statusWindow);
    this.statusWindow = undefined;
    this.statusDue = false;
  }

  /** A run's progress is at most a second late, so a thousand runners reporting cost a surface one update. */
  private statusCanWait(plan: LegacyPlanState | null): void {
    if (this.statusWindow && !this.statusHeld) this.statusDue = !!plan;
    else this.status(plan);
  }

  /**
   * The list of what waits on a person (ADR-0053) is a judgement of the plan,
   * so it is read only when something it reads has moved: a task's status, or
   * whether the run is moving. An ending that leaves nobody anything to do, or
   * a start, moves nothing in it, and a fan-out or a wave of verdicts stays
   * one update a second.
   */
  private statusChanged(plan: LegacyPlanState | null): void {
    const moved = `${Object.values(this.orchestrator.activity).join()}|${this.store.statusMark()}`;
    const unmoved = moved === this.lastMoved;
    this.lastMoved = moved;
    if (unmoved) this.statusCanWait(plan);
    else this.waitsMayHaveChanged(plan);
  }

  /**
   * The first change to what waits on a person goes out at once, and the rest
   * wait for the second to end: every update carries every wait and is judged
   * over the whole plan, so a hundred tasks failing together must not each cost
   * that with all those before them. The notifier reads the list as it goes
   * out, so it is told of them then, each once.
   */
  waitsMayHaveChanged(plan: LegacyPlanState | null): void {
    if (!plan || !this.statusWindow || this.statusHeld || this.waitsSent || waitIds(this.escalations()) === this.sentWaits) this.statusCanWait(plan);
    else this.status(plan);
  }

  /**
   * A task in a worktree reports its landing twice and its release once, and
   * every update is judged over the whole plan, so a wide run must not pay that
   * per report. What a person acts on still goes first: new work to merge, like
   * a new wait, goes at once, and the rest waits for the second to end.
   */
  private isolationChanged(plan: LegacyPlanState | null): void {
    if (!plan || !this.statusWindow || this.statusHeld || this.landedSent || landedIds(this.orchestrator.runMergeView()) === this.sentLanded) this.waitsMayHaveChanged(plan);
    else this.status(plan);
  }

  private openStatusWindow(): void {
    if (this.statusWindow) return;
    this.statusWindow = setTimeout(() => {
      this.statusWindow = undefined;
      this.waitsSent = false;
      this.landedSent = false;
      this.flushStatus(this.livePlan());
    }, STATUS_INTERVAL_MS);
    // A second's wait is no reason to keep a process that has finished alive.
    this.statusWindow.unref?.();
  }

  /** Every task's status as it stands: what a joining surface starts from. */
  statusMessage(): StatusUpdate {
    return this.orchestrator.judgingOnce(() => this.judgedStatus());
  }

  private judgedStatus(): StatusUpdate {
    const runMerge = this.orchestrator.runMergeView();
    // Read once for every task: each read derives the whole run's marks.
    const isolation = this.orchestrator.isolationView();
    const built = new Map<string, BuiltStatus>();
    const tasks = this.store.allTasks.map((t) => {
      const facts: SessionFacts & Partial<LiveAttemptFacts> = {
        ...this.attempts.liveAttempt(t.id)?.facts,
        // Its question outlives the attempt that asked it (ADR-0056 M5).
        ...(t.atLimit && t.parkedQuestion ? { checkpoint: t.parkedQuestion } : {}),
        isolation: isolation ? isolation.tasks[t.id] ?? { state: 'none' } : null,
        awaitingApproval: this.awaitingApproval(t.id),
        mergeGate: this.orchestrator.getMergeGate(t.id),
        waitsForApproval: this.waitsForApproval(t.id),
        holdReason: this.orchestrator.holdReason(t.id),
        roomWait: this.orchestrator.roomWait(t.id),
        loopStranded: this.orchestrator.loopStranded(t.id),
        delegation: t.type === 'delegated' ? this.delegation(t.id) : undefined,
      };
      const factsJson = JSON.stringify(facts);
      const was = this.built.get(t.id);
      let entry: BuiltStatus;
      if (was && was.facts === factsJson && sameFields(was, t)) {
        entry = was;
      } else {
        const status = serializeTaskStatus(t, facts);
        const fields = { ...t };
        entry = { fields, count: Object.keys(fields).length, facts: factsJson, status, json: JSON.stringify(status) };
      }
      built.set(t.id, entry);
      return entry.status;
    });
    this.built = built;
    const escalations = this.escalations();
    // What waits on the person comes before anything new.
    const nextGoal = escalations.length === 0 ? this.nextGoal() : undefined;
    const limited = this.limited();
    return {
      type: 'status_update',
      usage: planUsage(this.store.planTasks),
      tasks,
      ...(runMerge ? { runMerge } : {}),
      activity: this.orchestrator.activity,
      escalations,
      ...(nextGoal === undefined ? {} : { nextGoal }),
      ...(escalations.length === 0 && this.whatNext() ? { whatNext: true as const } : {}),
      ...(limited ? { limited } : {}),
    };
  }

  /**
   * Run `op` with status broadcasts held back. Store ops signal the observer
   * as they go, which would put a status_update on the wire before the
   * persist the caller owes — surfaces must never see plan state the disk
   * does not have yet. {@link releaseStatus} sends the one held back.
   */
  holdStatus<T>(op: () => T): T {
    const outer = this.statusHeld;
    this.statusHeld = true;
    try {
      return op();
    } finally {
      this.statusHeld = outer;
    }
  }

  releaseStatus(plan: LegacyPlanState | null): void {
    if (this.statusOwed) this.status(plan);
  }

  approvalRequested(request: Extract<SessionMessage, { type: 'approval_request' }>): void {
    this.announced.set(request.id, request);
    this.broadcast(request);
  }

  approvalSettled(id: string, granted: boolean, reason?: 'cancelled' | 'timeout'): void {
    this.announced.delete(id);
    this.broadcast({ type: 'approval_settled', id, granted, ...(reason ? { reason } : {}) });
  }

  /** The planner's approval requests still waiting, in the order they were asked. */
  announcedApprovals(): Extract<SessionMessage, { type: 'approval_request' }>[] {
    return [...this.announced.values()];
  }

  /** The planner compaction running now, as its start was announced; undefined when none is. */
  currentCompaction(): PlannerCompactionMessage | undefined {
    return this.compacting;
  }

  executionComplete(plan: LegacyPlanState | null): void {
    if (!plan) return;
    this.flushStatus(plan);
    this.broadcast({ type: 'execution_complete', summary: executionSummary(this.store.allTasks) });
  }

  runConcluded(feedbackDue: boolean, supervisorHeld?: string): void {
    this.broadcast({ type: 'run_concluded', summary: executionSummary(this.store.allTasks), feedbackDue, ...(supervisorHeld ? { supervisorHeld } : {}) });
  }

  /** `turnId`: the planner turn whose commit this is, when one is. */
  planGenerated(plan: LegacyPlanState | null, goal: string, turnId?: string): void {
    if (!plan) return;
    this.store.writeTo(plan);
    this.broadcast({
      type: 'plan_generated',
      plan: serializePlan(plan),
      goal,
      runners: plan.runners,
      ...(turnId ? { turnId } : {}),
    });
  }

  progress(progress: ResearchProgress): void {
    const { turnId, subagentId, segmentId } = progress;
    switch (progress.type) {
      case 'liveness':
        this.broadcast({ type: 'planner_liveness' });
        return;
      case 'thinking':
        if (!progress.text) return;
        this.broadcast({ type: 'planner_thinking_delta', turnId, segmentId, subagentId, text: progress.text });
        return;
      case 'tool_call':
        if (progress.tool) this.broadcast({ type: 'research_step', tool: progress.tool, toolLabel: progress.toolLabel, args: progress.toolArgs || '', subagentId, toolCallId: progress.toolCallId, turnId });
        return;
      case 'plan_token':
        if (progress.planToken) this.broadcast({ type: 'plan_token', token: progress.planToken, turnId, segmentId });
        return;
      case 'tool_result':
        if (progress.step) {
          this.broadcast({ type: 'research_step_done', step: surfaceStep(progress.step), subagentId, turnId });
        }
        return;
      case 'text_delta':
        if (!progress.text) return;
        // Only the one-shot plan path streams prose outside a turn, and its only
        // surface (`plan --no-chat`) draws steps, not reply text.
        if (turnId && segmentId) this.broadcast({ type: 'planner_text_delta', turnId, segmentId, text: progress.text });
        return;
      case 'text_retracted':
        // Outside a turn there is no streamed text a surface could take back.
        if (turnId) this.broadcast({ type: 'planner_text_retracted', turnId, segmentId });
        return;
      case 'subagent_started':
        if (subagentId) this.broadcast({ type: 'subagent_started', turnId, subagentId, brief: progress.brief ?? '', model: progress.model });
        return;
      case 'subagent_finished':
        if (subagentId) {
          this.broadcast({
            type: 'subagent_finished', turnId, subagentId,
            outcome: progress.outcome ?? 'failed', digest: progress.digest ?? '', usage: progress.usage,
          });
        }
        return;
      case 'usage': {
        if (!progress.record) return;
        this.spent(this.usage.record(progress.record));
        this.broadcast(this.usage.message(turnId));
        return;
      }
      case 'compaction': {
        const { compaction } = progress;
        if (!compaction) return;
        const message: PlannerCompactionMessage = { type: 'planner_compaction', compaction, ...(turnId ? { turnId } : {}) };
        if (compaction.phase === 'started') this.compacting = message;
        else if (this.compacting?.compaction.id === compaction.id) this.compacting = undefined;
        this.broadcast(message);
        return;
      }
      case 'interrupted':
        return;
    }
  }
}
