import * as path from 'path';
import { STATE_DIR } from '../utils/fsHelpers';
import { flattenTasks, flattenTasksWithParents, type LegacyPlanState, type OpsReverted, type RunSettings, type SupervisionSnapshot, type Task, type TaskReportTo, type TurnAuthority } from '../models/Task';
import { actorAuthority, type ExecutionActor, type ExecutionCommandName, type ExecutionRecord, type SupervisorLevel } from '../models/Execution';
import type { IsolationHandoff } from '../interfaces/IWorktreeIsolation';
import type { GlobalRunSettings } from './SettingsService';
import type { RunOrigin } from './TaskOrchestrator';
import type { ExecutionCommand, LoopGuard, RunPlanGuard } from './ExecutionCommands';
import type { WakeUpTurn } from './PlannerConversation';
import { namedFirst, Supervisor, waitingWords, WAKE_DEBOUNCE_MS, type DigestReader, type RunEventInput, type SupervisorHost, type SupervisorOptions } from './Supervisor';
import { cut, endsUnaided, planWakeFacts, type RunEvent, type WakeCacheClock } from './WakePolicy';
import type { StartWait } from './readiness';
import { guarded, stoppedByPerson, SupervisionMemory, type GuardTarget, type GuardTrip } from './LoopGuards';
import { SUPERVISOR_LEVEL_LABEL } from './runSettingsText';
import { executionSummary } from './SessionMessage';
import { blockingFailures, repeatingChecks } from './blocking';
import { landingStop, type LandingStop } from '../models/LandingStop';
import { betweenRounds, loopRoundOf, outOfRounds } from '../models/Loop';
import { SpendNews, type SpendReading } from './SpendNews';
import { reportEnded, researchReport, runUpdateReport } from './taskReport';
import { researchReportTo } from './ResearchTasks';
import { FROM_ABOVE, heldBy, heldByCall, runHeldDetail, runHolds, runHoldsKey, standingBlock, standingDetail, standingKey, untoldDetail, type StandingBlock } from './runHolds';
import { taskRefOf } from './TaskRefs';
import { landedBlockers } from './LandedBlockers';
import { FAN_OUT_ROLE_WORDS, notedRole } from './PlanFanOut';

/**
 * The run settings a run's record holds as well as the session (ADR-0030).
 * The run reads the record, so Settings shows the record's values: a plan
 * adopted takes them, and a change between runs is written to it.
 */
const RECORDED_RUN_SETTINGS = ['supervisorLevel', 'mergeAtGatesAutomatically', 'supervisorRetryLimit', 'wakeUpReadBudget'] as const satisfies readonly (keyof RunSettings & keyof GlobalRunSettings)[];

/** What a run's record says of the user's run settings; an older record's absent level is Off, and its absent counts say nothing. */
export function recordedRunSettings(record: RunSettings): Partial<GlobalRunSettings> {
  const recorded: Partial<GlobalRunSettings> = { supervisorLevel: record.supervisorLevel ?? 'off' };
  for (const key of RECORDED_RUN_SETTINGS) {
    if (record[key] !== undefined) (recorded as Record<typeof key, unknown>)[key] = record[key];
  }
  return recorded;
}

/** Write the user's changes into a run's record; true when one moved it. */
function recordChanges(record: RunSettings, changes: Partial<GlobalRunSettings>): boolean {
  let moved = false;
  for (const key of RECORDED_RUN_SETTINGS) {
    const value = changes[key];
    if (value === undefined || record[key] === value) continue;
    (record as Record<typeof key, unknown>)[key] = value;
    moved = true;
  }
  return moved;
}

/** A pause as the user reads it: `30 minutes`, `1 hour`, `4 hours`. */
function pauseWords(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * A run the supervisor or a subplanner opens continues the last; every other
 * actor asks for the user (ADR-0029, ADR-0030, ADR-0056 M6), and only the
 * user's own call is a person's (ADR-0028). A person's control on a child
 * plan's task is its subplanner's call (ADR-0055 D20), so it is not one.
 */
export function runOrigin(actor: ExecutionActor): RunOrigin {
  return actor.kind === 'user' ? 'person' : actorAuthority(actor.kind);
}

/** The tasks that may stand failed or held: what {@link standingBlock} judges, without walking the whole plan once a task. */
function standingCandidates(plan: readonly Task[], waits: ReadonlyMap<string, readonly StartWait[]>): string[] {
  return flattenTasks([...plan])
    .filter((t) => t.status === 'failed' || t.status === 'awaiting_user' || (waits.get(t.id) ?? []).some((w) => w.kind === 'on-hold'))
    .map((t) => t.id);
}

/** The calls that start a task again: a start is no settle, so what a Stop marked told must be forgotten here, for a hold a failed start leaves is Ordewell's. */
/** What the last turn of a node whose tasks spent its budget says itself (ADR-0056 M5): each would open a turn of its own on what is kept for that one. A question, or a result asked for, is told nowhere else. */
const TOLD_BY_LAST_TURN: ReadonlySet<RunEventInput['kind']> = new Set<RunEventInput['kind']>(['task_passed', 'task_failed', 'turn_retry', 'usage_limit', 'run_finished', 'run_held', 'failure_standing']);

/** The calls that answer something or tell somebody something: a wake-up turn that made one is not idle to the wake-up rate guard (ADR-0029). */
const ANSWERING_COMMANDS: ReadonlySet<ExecutionCommandName> = new Set<ExecutionCommandName>(['answer_checkpoint', 'answer_approval', 'message_task']);

const STARTING_COMMANDS: ReadonlySet<ExecutionCommandName> = new Set<ExecutionCommandName>(['run_task', 'retry_task', 'force_start']);

/** How much of why a task failed a catch-up's line carries, as a run update's detail runs: the supervisor reads the rest. */
const WHY_CHARS = 240;

/** Why a task failed, as a run update says it. A task that failed before its runner started has no verdict; its output summary says why, and what to do. */
/** Whether a done child's report holds what its parent must decide on: what it lists as open, a blocker it reports, passes up or left below, and a task it gave up. */
function leftOpen(handoff: Task['handoff']): boolean {
  const { subtree } = handoff ?? {};
  const blocks = ({ severity }: { severity: string }) => severity === 'blocker';
  return (subtree?.open.length ?? 0) > 0 || (subtree?.dropped?.length ?? 0) > 0
    || handoff?.findings.some(blocks) === true || [...subtree?.promoted ?? [], ...subtree?.stillOpen ?? []].some(({ finding }) => blocks(finding));
}

function failureWhy(task: Readonly<Task>): string {
  const why = task.verdict ? task.verdict.reason : task.outputSummary?.reviewReason ?? '';
  return `${outOfRoundsNote(task)} ${why}`.trim();
}

/** One word for a loop's whole run, saying how many rounds it took (ADR-0045 L6); empty for any other failure. */
function outOfRoundsNote(task: Readonly<Task>): string {
  return outOfRounds(task) ? `its loop ran out of rounds: it failed all ${loopRoundOf(task)}.` : '';
}

/**
 * What {@link RunSupervision} reaches outside the run: where its settings are
 * saved, the user's settings, the transcript, and what the supervisor's
 * wake-ups need of the planner.
 */
export interface RunSupervisionHost extends Pick<SupervisorHost, 'deliver' | 'pump' | 'restartPlanner' | 'abandonTurn' | 'notice'> {
  /**
   * The plan the run belongs to: its `runSettings` are the run's own, saved
   * with it, and its waiting inputs and planner waits say whether a closing
   * turn can still come. Null with no plan.
   */
  plan(): Pick<LegacyPlanState, 'runSettings' | 'pendingTurns' | 'plannerResend' | 'plannerContextPause' | 'conversationHistory'> | null;
  /** The user's Stop of the planner's turn left the supervisor's inputs waiting for their next message: no turn opens them by itself (ADR-0029). */
  wakeUpsParked(): boolean;
  /** This plan is a child's, with no user above it (ADR-0055 D4). */
  subplanner(): boolean;
  /** When a person or the plan above last spoke to it, for a child's. */
  askedAt?(): number;
  /** The user's run settings as they stand now (ADR-0030). */
  userSettings(): GlobalRunSettings;
  /** The plan's task tree, as the guards and the run updates read it. */
  tasks(): readonly Task[];
  /** Why each task cannot start now, the plan judged once (ADR-0034). */
  startWaits(): ReadonlyMap<string, readonly StartWait[]>;
  /** What its delegated tasks have spent of the budgets its planner wrote, for a run update to say. */
  spending?(): SpendReading[];
  /** This node's tasks have spent their budget: one turn is left, for its report, and its attempt opens it (ADR-0056 M5). */
  workStopped?(): boolean;
  /** This node waits for the person at their token limit: what is quiet in it is meant to be. */
  paused?(): boolean;
  /** The planner's prompt cache as its provider counts it (ADR-0057 R4). */
  plannerCache(): WakeCacheClock;
  /** What a task waiting at a checkpoint asked, if it said. */
  checkpointQuestion(taskId: string): string | undefined;
  /** The number of the task's latest attempt, by which the loop guards tell a start asked for from one that came; 0 where the host cannot say. */
  latestAttempt?(task: Readonly<Task>): number;
  /** The id of the one wait the task is in now; undefined while it waits on nobody. */
  waitAsked?(taskId: string): string | undefined;
  /**
   * Where the work the run landed stands: merged into the user's branch with
   * the run cleared up, waiting to be merged, or null: the run did not
   * isolate, or landed nothing.
   */
  landedWork(): 'merged' | 'pending' | null;
  /** Where a merge of this run's work goes, as an update names it. */
  mergeTarget?(): string;
  /** What git said when it refused to land a passed task's work, as the run record keeps it. */
  landingError?(taskId: string): string | undefined;
  /** The last few lines a task's runner wrote. */
  recentOutput(taskId: string): string | undefined;
  /** The tail of a task's output a report carries; see {@link taskReport}. */
  reportTail(taskId: string): string | undefined;
  /** A task's result owed to the planner went into a report: it is owed no longer, and its end is kept in the timeline (ADR-0035). */
  reported(taskId: string, to: TaskReportTo): void;
  /** A delegated task's report waits for its checks (ADR-0057 R4): kept on the task as a report owed, so a restart still owes it. */
  reportOwed(taskId: string, to: TaskReportTo): void;
  /** A delegated task's checks, as its scheduler reads them (ADR-0055 D8). */
  checksOf(task: Readonly<Task>): readonly Task[];
  /** A line in the transcript in Ordewell's voice, saved and announced with the run's settings as they are now. */
  systemNote(text: string): void;
  /** A message to the user in the supervisor's voice, saved and announced. */
  supervisorNote(text: string): void;
  /** The wake-up guard's pause is over, and what it held goes out. */
  pauseEnded?(): void;
  /** The run's settings changed with nothing to say: save and announce the plan. */
  changed(): void;
  /** Save the plan, and what supervision remembers with it. */
  save(): void;
  /** Send the end-of-run handoff again, unmarked, unless the run merged meanwhile or a new one opened. */
  resendHandoff(): void;
  /**
   * The run's end stands for a follower that cannot answer it; see
   * {@link RunSupervision.settle}. `held` says why a closing turn that was
   * owed could not run: the planner waits on its usage limit or its context.
   */
  runConcluded(held?: string): void;
  /**
   * The files a landed task's work changed, for a blocker that cites a file
   * rather than the task (LandedBlockers): a recorded run's slices named the
   * broken file and never the task. Rejects where the run cannot say.
   */
  landedPaths?(taskId: string): Promise<readonly string[]>;
  /** Every node this plan has been in its tree, which its tasks' references are pinned to: a Continue opens another. Absent at a root with no tree. */
  nodes?(): readonly string[];
  /** Tell the plan above that this one's planner is paused until `until`, and what waits for it; nothing at the root. */
  tellPaused?(until: string, waits: string): void;
  /** Tell the user's notify command of something the run did that no escalation lists, once for each `id`. */
  notify?(id: string, reason: string): void;
}

/**
 * One plan's run supervision (ADR-0029, ADR-0030): the one owner of the run's
 * settings (`runSettings` on the plan) and of everything that reads or lowers
 * them — whether a run starts afresh or continues the last, the user's change
 * applied at once, a failed supervisor lowering the run, a tripped guard pausing it,
 * the loop guards' memory, and the end-of-run handoff an Act supervisor has
 * first. It feeds the {@link Supervisor}, which decides when the planner
 * wakes. The session's observer forwards run events here and reads nothing
 * back but the level.
 */
export class RunSupervision {
  private readonly supervisor: Supervisor;
  /** The tasks stopped from above this plan and not started again; one reopened starts clear of them, as a Continue asks for them all. */
  private readonly stoppedAbove = new Map<string, { by: keyof typeof FROM_ABOVE; at: number }>();
  /** What the loop guards remember from the user's start of a run to their next. */
  private readonly guards = new SupervisionMemory((task) => this.host.latestAttempt?.(task) ?? 0);
  /** The run's handoff went out marked as an Act supervisor's, and is owed unmarked unless it merges. */
  private handoffDeferred = false;
  /** What the planner was last told of the budgets it watches (ADR-0056 M5). */
  private readonly spendNews = new SpendNews();
  /** A run is under way: only then is there a record for the user's change to reach (ADR-0030). */
  private running = false;
  /** The user changed a run setting after the last run ended: the next supervisor call reads their copy, not the finished run's. */
  private changedAfterRun = false;
  /** The run ended, and a follower has not been told the end stands. */
  private endOwed = false;
  /** The holds the run stood idle behind when the supervisor last had a turn on it (ADR-0057 R4); see {@link runIdle}. */
  private holdsSeen: string | undefined;
  /** Each task the supervisor was woken for again after its turn left it failed or held, by how it stood then (ADR-0057 R4); see {@link failuresStanding}. */
  private readonly standingWoken = new Map<string, string>();
  /** The questions the supervisor was woken for again after its turn left them open: once for each (ADR-0029). Not saved: a question outlives no restart. */
  private readonly reminded = new Set<string>();
  /** This plan's own question waits on the plan above, and with it what its tasks ask (ADR-0056 M8). */
  private questionsHeld = false;
  /** The tasks whose question a turn left open while that held, for their reminder once it no longer does. */
  private readonly leftWhileHeld = new Set<string>();
  /**
   * A closing turn ended, not by the user's Stop, and what it left standing is
   * not judged yet (ADR-0057 R4): judged once its retry is not in flight or
   * owed either, and answered by the user's Stop of that retry; see
   * {@link judgeClosing}.
   */
  private closingOwed = false;
  /** The files each landed task's work changed, by the landing that changed them: a landing's files never change, so each is read once. */
  private readonly landedPathsRead = new Map<string, Promise<readonly string[] | undefined>>();
  /**
   * The tasks an event the supervisor gathered was about, or a call left on
   * hold, since each last settled: it was told of them, or will be with the
   * inputs that wait, and a hold a call left is its caller's, which `run_held`
   * names. What stands failed or held outside it is
   * {@link catchUp}'s. Not saved: after a reload, what stands is told once more.
   */
  private readonly told = new Set<string>();
  /** The tasks whose question went to a turn that is not over, or whose end {@link failuresStanding} has not judged. */
  private readonly unjudged = new Set<string>();
  /** The catch-up a run's start owes, once the start has claimed what it starts. */
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly debounceMs: number;

  constructor(private readonly host: RunSupervisionHost, options: SupervisorOptions = {}) {
    this.debounceMs = options.debounceMs ?? WAKE_DEBOUNCE_MS;
    this.supervisor = new Supervisor({
      run: () => {
        const settings = this.settings();
        return settings ? { level: settings.supervisorLevel ?? 'off', ...(settings.unsupervised ? { unsupervised: settings.unsupervised } : {}) } : null;
      },
      deliver: (digest, report, idle, tasks, asks, shows, reminds) => {
        // A turn on the run as it stands idle has seen its holds, whatever woke it.
        if (!idle) this.holdsSeen = this.idleHolds()?.key ?? this.holdsSeen;
        // A turn told of the run as well is judged for no task, so no reminder follows it.
        if (!idle && tasks) for (const taskId of asks ?? []) this.unjudged.add(taskId);
        return host.deliver(digest, report, idle, tasks, ...(reminds ? [asks, shows, reminds] : shows ? [asks, shows] : asks ? [asks] : []));
      },
      pump: () => host.pump(),
      saveState: () => host.save(),
      stoppedByUser: (tasks) => this.stoppedByUser(tasks),
      digestReader: () => this.digestReader(),
      wakeFacts: () => ({ ...planWakeFacts(this.host.tasks(), this.host.startWaits(), this.running), ...this.host.plannerCache() }),
      readBudget: () => this.settings()?.wakeUpReadBudget ?? host.userSettings().wakeUpReadBudget,
      retryLimit: () => this.retryLimit(),
      subplanner: () => host.subplanner(),
      restartPlanner: () => host.restartPlanner(),
      abandonTurn: () => host.abandonTurn(),
      goUnsupervised: (reason) => this.goUnsupervised(reason),
      wakeUpEnded: (tasks, runEnd, stopped) => {
        // The user's Stop of the closing turn is their answer to it.
        if (runEnd) this.closingOwed = stopped !== true;
        // First: a wake it owes holds the run's end and the handoff.
        this.failuresStanding(tasks ?? [], false);
        for (const taskId of tasks ?? []) this.unjudged.delete(taskId);
        this.judgeClosing();
        if (!this.supervisor.awaitsRunEnd) this.handOver();
        this.settle();
        this.runIdle();
      },
      inputsWait: () => this.inputsWait(),
      paused: (reason, pauseMs, waits, ceiling) => this.paused(reason, pauseMs, waits, ceiling),
      waitsInPause: (question) => this.tellPaused([question]),
      resumed: () => this.resumed(),
      retryDue: () => {
        this.host.pump();
        this.settle();
      },
      notice: (level, message) => host.notice(level, message),
    }, options);
  }

  /** The level the supervisor acts at now: the run's, lowered during it perhaps, and Off once it failed. */
  get level(): SupervisorLevel {
    return this.supervisor.level;
  }

  /** A run ended and its end does not stand yet: a closing turn may still continue it (ADR-0029). */
  get endUnsettled(): boolean {
    return this.endOwed;
  }

  /** When the pause the wake-up rate guard began ends; undefined while none is under way. */
  get pausedUntil(): number | undefined {
    return this.supervisor.pausedUntil;
  }

  /** When a failed wake-up turn is next tried at Act; undefined while no try waits. */
  get retryAt(): number | undefined {
    return this.supervisor.retryAt;
  }

  /**
   * The merging and level that hold now: the run's while one is under way,
   * which the user's changes reach at once, and otherwise the user's, which
   * the next run copies (ADR-0030).
   */
  standing(): { running: boolean; mergeAtGatesAutomatically: boolean; level: SupervisorLevel } {
    const run = this.running ? this.settings() : undefined;
    if (run) return { running: true, mergeAtGatesAutomatically: run.mergeAtGatesAutomatically, level: this.level };
    const user = this.host.userSettings();
    return { running: false, mergeAtGatesAutomatically: user.mergeAtGatesAutomatically, level: user.supervisorLevel };
  }

  /**
   * A run opened. Only the user's starts its supervision afresh, from their
   * settings as they stand. A run the supervisor opens itself, or a
   * usage-limit reset resumes, carries on the one before: its settings, its
   * level as lowered, and what the loop guards remember.
   */
  runStarted(origin: RunOrigin): void {
    const plan = this.host.plan();
    if (!plan) return;
    const byUser = origin === 'person' || origin === 'user';
    const continued = plan.runSettings !== undefined && !byUser;
    if (!continued) {
      const user = this.host.userSettings();
      plan.runSettings = {
        mergeAtGatesAutomatically: user.mergeAtGatesAutomatically,
        supervisorLevel: user.supervisorLevel,
        supervisorRetryLimit: user.supervisorRetryLimit,
        wakeUpReadBudget: user.wakeUpReadBudget,
      };
      this.guards.forget();
    }
    if (byUser) {
      this.supervisor.userStarted();
      this.holdsSeen = undefined;
      this.standingWoken.clear();
      this.reminded.clear();
      this.leftWhileHeld.clear();
    }
    this.running = true;
    this.changedAfterRun = false;
    this.endOwed = false;
    this.closingOwed = false;
    this.supervisor.runStarted(continued);
    // A start claims what it starts after it opens the run, a retried failure included: judged at the merge window's end, that is not named.
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null;
      if (this.running) this.catchUp();
    }, this.debounceMs);
  }

  /**
   * The user changed run settings in this session (ADR-0030), already saved
   * as theirs: the run under way takes them at once, in either direction.
   * Their level lifts what a failure or a guard lowered — a fresh consent —
   * with the guards' memory kept. No run, nothing to apply: the next copies
   * the user's.
   */
  apply(changes: Partial<GlobalRunSettings>): void {
    const settings = this.settings();
    if (!settings) return;
    const level = changes.supervisorLevel;
    if (!this.running) {
      // The run is over: its record takes the user's values, the ones a run
      // that continues it reads, so they are the ones the session shows. A
      // lower level still releases a handoff deferred to the supervisor; a run
      // the user starts copies the session's values (ADR-0030).
      this.changedAfterRun = true;
      if (level !== undefined && settings.unsupervised !== undefined) this.liftStop(settings, level);
      // Announced as well as saved: surfaces show the record.
      if (recordChanges(settings, changes)) this.host.changed();
      // A pause the guard began can outlive the run, and Settings still offers to resume it: any level is the user's answer to it, as during the run, and what it held goes at that level.
      if (level !== undefined && this.pausedUntil !== undefined) this.supervisor.setByUser();
      if (level !== undefined && level !== 'act') this.handOver();
      this.settle();
      return;
    }
    let raised = false;
    // In a pause the guard began, any level the user sets is their answer to it, the one it paused at included.
    if (level !== undefined && (level !== (settings.supervisorLevel ?? 'off') || settings.unsupervised !== undefined || this.pausedUntil !== undefined)) {
      settings.supervisorLevel = level;
      delete settings.unsupervised;
      this.host.systemNote(`You set the supervisor to ${SUPERVISOR_LEVEL_LABEL[level]}.`);
      if (level === 'off') this.supervisor.standDown();
      // At Off too: a report the planner asked for still opens a turn (ADR-0037, R2), and what failed before is behind it.
      this.supervisor.setByUser();
      if (level !== 'act') this.handOver();
      raised = this.catchUp();
    }
    recordChanges(settings, changes);
    this.host.save();
    // What waits on the plan goes now, in one turn with the catch-up's wake, whose delivery opens it.
    if (level !== undefined && level !== 'off' && !raised) this.host.pump();
    this.settle();
  }

  /**
   * The user set a level after the run ended with its supervisor stopped
   * (ADR-0030): the stop the record says is not what they consented to now, so
   * the level they chose replaces it, and a run that continues this one is
   * supervised at it. What was kept for the supervisor goes now, and at Act
   * what it was never told of goes as its closing turn's, which the run's end
   * did not get.
   */
  private liftStop(settings: RunSettings, level: SupervisorLevel): void {
    settings.supervisorLevel = level;
    delete settings.unsupervised;
    this.supervisor.setByUser();
    // Announced as well as saved: surfaces that show the stop drop it.
    this.host.changed();
    if (level !== 'off' && !this.catchUp(true)) this.host.pump();
  }

  /**
   * The user stopped the run, or found nothing to stop (ADR-0029): the
   * supervisor stands down until they start work again, and a handoff deferred
   * to it is theirs now.
   */
  userStopped(): void {
    if (!this.host.plan()) return;
    this.supervisor.userStopped();
    this.handOver();
    this.settle();
  }

  /**
   * The user is stopping the planner's turns, before any of them ends: the
   * retry a failed closing turn owes is among what they stopped, in flight or
   * at the gate, and their Stop is their answer to what it leaves standing
   * (ADR-0029). A closing turn's own Stop is heard as it ends.
   */
  plannerStopping(): void {
    this.closingOwed = false;
  }

  /**
   * The user stopped one task, and the run goes on (ADR-0029). What was
   * gathered about it, and all that comes, waits for them, and the supervisor
   * may not start it again.
   */
  taskStoppedByUser(taskId: string): void {
    this.guards.stopped(taskId);
  }

  /** A person, or a planner over this child plan, stops this task: noted as they do, since the call is on record only once the stop has wound down (ADR-0055 D20). */
  stoppingFromAbove(taskId: string, by: keyof typeof FROM_ABOVE): void {
    this.stoppedAbove.set(taskId, { by, at: Date.now() });
  }

  /** Who stopped this task from above its plan, while no start of it went through since. */
  stopperAbove(taskId: string): string | undefined {
    const stop = this.stoppedAbove.get(taskId);
    return stop && FROM_ABOVE[stop.by];
  }

  /** Whether a person stopped this task and nobody has spoken to its subplanner since. */
  private personHolds(taskId: string): boolean {
    const stop = this.stoppedAbove.get(taskId);
    return stop?.by === 'person' && stop.at > (this.host.askedAt?.() ?? 0);
  }

  /** The user asked for a start, which ends their Stop whatever the run's state: not every start opens a run of its own (ADR-0029). */
  userStarting(): void {
    this.supervisor.userStarted();
    // The user's start asks for the run afresh, a join of one idle behind holds the supervisor already saw included:
    // a follower waits on a turn about them (ADR-0057 R4).
    this.holdsSeen = undefined;
  }

  /** Whether an input about these tasks waits for the user: they stopped every one (ADR-0029). */
  stoppedByUser(tasks: readonly string[] | undefined): boolean {
    return tasks !== undefined && this.guards.allStopped(tasks);
  }

  /** A run event for the supervisor to batch; see {@link Supervisor.observe}. */
  observe(event: RunEventInput): void {
    this.gather(event);
  }

  /** See {@link Supervisor.quietOver}. */
  quietOver(taskId: string): boolean {
    return this.supervisor.quietOver(taskId);
  }

  /** Every event goes to the supervisor through here, so what it gathered is known to have been told (see {@link told}). */
  private gather(event: RunEventInput): void {
    if (TOLD_BY_LAST_TURN.has(event.kind) && this.host.workStopped?.()) return;
    if ((event.kind === 'task_idle' || event.kind === 'running_long') && this.host.paused?.()) return;
    if (!this.supervisor.observe(event)) return;
    for (const taskId of event.taskIds ?? (event.taskId === undefined ? [] : [event.taskId])) this.told.add(taskId);
  }

  /**
   * Catch up on what the supervisor was never told of (ADR-0030, ADR-0057
   * R4): at Act, every task failed or held with work waiting on it that no
   * event it gathered was about since the task last settled — it failed while
   * the supervisor was Off, or the plan was loaded with it — raises one
   * `failure_standing`, all of them in the one wake, and none for a task the
   * user stopped (ADR-0029). Marked told as it is raised, so it is raised once:
   * a turn that leaves it standing is woken for it once more, as for any
   * failure, and never again. `ended`: the run is over, and the wake is its
   * closing turn's. False when there was nothing to raise.
   */
  private catchUp(ended = false): boolean {
    if (this.level !== 'act') return false;
    const plan = this.host.tasks();
    const waits = this.host.startWaits();
    const reader = this.digestReader();
    const byId = new Map(flattenTasks([...plan]).map((t) => [t.id, t]));
    let raised = false;
    for (const taskId of standingCandidates(plan, waits)) {
      if (this.told.has(taskId) || this.guards.allStopped([taskId]) || this.stoppedAbove.has(taskId)) continue;
      const standing = standingBlock(plan, waits, taskId);
      if (!standing || standing.holdsBack === 0) continue;
      const task = byId.get(taskId);
      const why = task?.status === 'failed' ? cut(failureWhy(task), WHY_CHARS) : '';
      const waiting = namedFirst(reader.blockedBy(taskId), reader.describe);
      this.gather({ kind: 'failure_standing', taskId, detail: untoldDetail(standing, reader.describe, waiting, why, ended), ...(ended ? { closing: true as const } : {}) });
      raised = true;
    }
    return raised;
  }

  /**
   * A task settled on its own: the guards remember a failure's shape, and the
   * supervisor hears of it. The end of a task whose result a planner turn
   * asked for is that turn's report instead, which wakes the planner at every
   * level (ADR-0037, R2). A loop's check that failed a round with rounds left
   * is none of these while its loop goes on: no one is asked, so it counts for
   * no guard, wakes no one, and owes its report only once the loop is over
   * (ADR-0045 L3, L7). A body task that fails stops the loop, so the report
   * its check owes goes then.
   */
  taskSettled(task: Readonly<Task>): void {
    const repeating = repeatingChecks([...this.host.tasks()]);
    this.reportStoppedLoops(repeating, task.id);
    if (repeating.has(task.id)) return;
    // Settling again is a new failure, if it failed: its turn may be woken for it once more (ADR-0057 R4), and nobody was told of it yet.
    this.standingWoken.delete(task.id);
    this.told.delete(task.id);
    this.guards.settled(task);
    const to = this.reportAddress(task);
    if (to && reportEnded(task)) {
      if (this.waitsForChecks(task)) this.host.reportOwed(task.id, to);
      else this.report(task, to);
      this.reportChecked();
      return;
    }
    const event = this.settledEvent(task);
    if (event) this.gather(event);
    // After the check's own event, so the report comes in the wake its verdict is in.
    this.reportChecked();
    void this.raiseLandedBlockers(task.id);
  }

  private report(task: Readonly<Task>, to: TaskReportTo): void {
    this.gather({ kind: 'task_report', taskId: task.id, report: this.reportOf(task, to) });
    this.host.reported(task.id, to);
  }

  /**
   * Whether a delegated task's report waits for its checks (ADR-0057 R4). Its
   * check judges the work, not the report, so a wake at a done child's end could
   * only wait for that verdict: the report goes with it, one wake for both. A
   * check that loops gives its verdict as its loop ends, not between rounds
   * (ADR-0045 L3). A child that ended otherwise, left something open, or has no
   * check whose verdict still comes by itself wakes its parent at once: one
   * behind a failure, on hold or waiting on a person may never end while other
   * work goes on.
   */
  private waitsForChecks(task: Readonly<Task>): boolean {
    if (task.type !== 'delegated' || task.status !== 'completed' || leftOpen(task.handoff)) return false;
    const tasks = this.host.tasks();
    const repeating = repeatingChecks(tasks);
    const pending = this.host.checksOf(task).filter((check) => check.status !== 'skipped' && (!reportEnded(check) || repeating.has(check.id)));
    if (pending.length === 0) return false;
    const ends = endsUnaided(tasks, this.host.startWaits(), this.standing().mergeAtGatesAutomatically);
    return pending.some((check) => ends(check.id));
  }

  /** The delegated tasks whose report waits for their checks (see {@link waitsForChecks}). */
  private owedReports(): Task[] {
    return flattenTasks([...this.host.tasks()]).filter((t) => t.type === 'delegated' && t.reportTo !== undefined && reportEnded(t));
  }

  /**
   * Send each report that waited for checks none of which is left to end by itself.
   * `all`: the checks still to end never will, as the run is over or idle
   * with nothing to start, so every report owed goes now: none waits for
   * nothing (ADR-0057 R4).
   */
  private reportChecked(all = false): void {
    for (const task of this.owedReports()) {
      if (all || !this.waitsForChecks(task)) this.report(task, task.reportTo!);
    }
  }

  /** A failed start put a task on hold and settled nothing: it may be the check a report waits for, or one that check waits on. */
  startHeld(taskId: string): void {
    const task = flattenTasks([...this.host.tasks()]).find((t) => t.id === taskId);
    if (task) this.guards.startHeld(task);
    this.reportChecked();
  }

  /**
   * An edit landed on the plan, the user's or a planner's: it settled nothing,
   * and may have taken away the check a report waits for, or left it waiting on
   * a person. Told once the approvals the edit gives or takes are recorded: a
   * check it added and approved still ends by itself.
   */
  planEdited(): void {
    this.reportChecked();
  }

  /**
   * Whatever a task ended as, a blocker it found in another task's landed work
   * is owed a fix while the run can still land one. Its files are matched
   * against what each landing changed only when one of its blockers cites a
   * file, which needs git; a task reference alone is answered at once.
   */
  private async raiseLandedBlockers(reporterId: string): Promise<void> {
    const reporter = flattenTasks([...this.host.tasks()]).find((t) => t.id === reporterId);
    const citesFile = reporter?.handoff?.findings.some((f) => f.severity === 'blocker' && f.evidence?.some((ref) => ref.kind === 'file'));
    const paths = citesFile && this.host.landedPaths ? await this.landedPathsOf() : undefined;
    for (const landedBlocker of landedBlockers(this.host.tasks(), reporterId, paths && ((id) => paths.get(id)), this.host.nodes?.())) {
      this.gather({ kind: 'landed_blocker', taskId: landedBlocker.owner, landedBlocker });
    }
  }

  /** The files every landed task changed, as far as the run can say. */
  private async landedPathsOf(): Promise<Map<string, readonly string[]>> {
    const read = this.host.landedPaths;
    const landed = flattenTasks([...this.host.tasks()]).filter((t) => t.status === 'completed');
    const out = new Map<string, readonly string[]>();
    await Promise.all(landed.map(async (t) => {
      const key = `${t.id}@${t.verdict?.decidedAt ?? ''}`;
      let paths = this.landedPathsRead.get(key);
      if (!paths) {
        // A read that failed is tried again at the next report: the run may say once its record is back.
        paths = read ? read(t.id).catch(() => { this.landedPathsRead.delete(key); return undefined; }) : Promise.resolve(undefined);
        this.landedPathsRead.set(key, paths);
      }
      const got = await paths;
      if (got) out.set(t.id, got);
    }));
    return out;
  }

  /**
   * The reports owed by loops' checks between rounds whose loop has stopped
   * (ADR-0045 L7): the check is the failure it is stored as now, and no
   * further round will settle it. `settling` is the task settling now, whose
   * own report its settling sends.
   */
  private reportStoppedLoops(repeating: ReadonlySet<string>, settling?: string): void {
    for (const check of this.host.tasks()) {
      const to = check.reportTo;
      if (!to || check.id === settling || !betweenRounds(check) || repeating.has(check.id)) continue;
      this.gather({ kind: 'task_report', taskId: check.id, report: this.reportOf(check, to) });
      this.host.reported(check.id, to);
    }
  }

  private reportOf(task: Readonly<Task>, to: TaskReportTo): RunEventInput['report'] {
    // A child has no user's turn: its report wakes it as any event does, under its own wake-up rules (ADR-0056 M6).
    const authority = actorAuthority(to.actor);
    const rounds = outOfRoundsNote(task);
    const tail = this.host.reportTail(task.id);
    const named = (id: string) => taskRefOf([...this.host.tasks()], id);
    const whose = named(task.id) ?? task.id;
    const text = to.research ? researchReport(task, tail, named, whose) : runUpdateReport(task, tail, named, whose);
    return { authority, text: rounds ? `${rounds.charAt(0).toUpperCase()}${rounds.slice(1)} ${text}` : text, passed: task.status === 'completed' };
  }

  private reportAddress(task: Readonly<Task>): TaskReportTo | undefined {
    if (task.reportTo) return task.reportTo;
    // A child plan ending is what its parent decides on, so its report wakes it at once, as research does (ADR-0057 R4).
    if (task.type === 'delegated') return researchReportTo({ kind: 'supervisor', level: this.level });
    if (!task.research) return;
    return task.researchOrigin ?? researchReportTo(task.addedBy === 'supervisor'
      ? { kind: 'supervisor', level: this.level } : { kind: 'planner-turn' });
  }

  /**
   * The run finished; a handoff deferred to the supervisor is resent once its
   * wake-up turn on it is over. The update says whether its landed work is
   * merged already: an automatic Merge all at the run's end comes before it,
   * and a live planner is told of that nowhere else (ADR-0029).
   *
   * The end is concluded for a follower that cannot answer it (`ordewell run`)
   * once no turn of the supervisor's can continue the run: at once below Act,
   * and at Act once its closing turn, retry included, is over, with the wake
   * it owes for a failure it left standing (ADR-0057 R4), unless that turn
   * opened the run again (ADR-0029).
   */
  runFinished(): void {
    this.running = false;
    this.endOwed = true;
    // A skip of a body task stops its loop and settles nothing.
    this.reportStoppedLoops(repeatingChecks([...this.host.tasks()]));
    // A check the run ended before is a verdict that never comes: the report goes with the end.
    this.reportChecked(true);
    const { total, completed, failed, blocked, skipped } = executionSummary(flattenTasks([...this.host.tasks()]));
    const landed = this.host.landedWork();
    const merge = landed === 'merged' ? `; everything it landed is merged into ${this.host.mergeTarget?.() ?? 'the user\'s branch'}, so there is nothing to merge`
      : landed === 'pending' ? '; its landed work is not merged yet' : '';
    this.gather({ kind: 'run_finished', detail: `${completed} of ${total} tasks completed${failed > 0 ? `, ${failed} failed` : ''}${blocked > 0 ? `, ${blocked} blocked` : ''}${skipped > 0 ? `, ${skipped} skipped` : ''}${merge}` });
    if (!this.supervisor.awaitsRunEnd) this.handOver();
    this.settle();
  }

  /**
   * The run waits on a person, or a supervisor's turn ended: if nothing runs,
   * nothing can start, and what holds the rest is a task on hold or one
   * waiting on a person, that is an event, as a task waiting for input is
   * (ADR-0057 R4). It is told once for each distinct set of holds: a turn
   * that leaves the set it saw in place is not woken to it again. Nothing is
   * told while a turn is in flight or a wake is owed: that turn sees the holds.
   * At Act a failure with work waiting that no wake was about joins it, as
   * {@link catchUp} raises it.
   */
  runIdle(): void {
    if (!this.running || this.supervisor.turning || this.supervisor.wakeOwed) return;
    // A line that rides opens no turn, so nothing would see the holds with it.
    if (this.inputsWait()) return;
    // A check that cannot start sends no verdict: a report waiting for it goes now.
    if (this.owedReports().length > 0 && planWakeFacts(this.host.tasks(), this.host.startWaits(), true).nothingCanStart) this.reportChecked(true);
    // The holds below leave a failure out: one no wake was about is raised here, once (ADR-0057 R4).
    this.catchUp();
    const idle = this.idleHolds();
    if (!idle || idle.key === this.holdsSeen) return;
    this.holdsSeen = idle.key;
    // Behind nothing but questions it was reminded of, or takes to the plan above, it would only be told what it knows. Each has its deadline.
    if (idle.holds.every(({ taskId, hold }) => !this.owesReminder(taskId, hold))) return;
    for (const { taskId } of idle.holds) this.remind(taskId);
    const { describe } = this.digestReader();
    const history = this.host.plan()?.conversationHistory;
    this.gather({
      kind: 'run_held',
      taskIds: idle.holds.map((h) => h.taskId),
      detail: runHeldDetail(idle.holds, describe, (taskId) => this.stopperAbove(taskId) ?? heldBy(history, taskId)),
    });
  }

  /**
   * A wake-up turn at Act ended and left a task it was woken for failed or
   * held, with work waiting on it (ADR-0057 R4): the supervisor is woken once
   * more for it now, while other tasks still run, rather than when the run
   * goes idle, which may be never. Once per task for each failure or hold, so
   * a turn that leaves it standing again is not woken a third time; the wake
   * goes through {@link observe}, so the wake-up rate guard counts it. A
   * question left open is told so once however the task stands since, and not
   * while this plan's own question waits above: that is what became of it. A run
   * idle behind its holds is {@link runIdle}'s, the backstop, and a task the
   * user stopped waits for them (ADR-0029).
   *
   * `runEnd`: the closing turn is over, as {@link judgeClosing} judges it.
   * With the run over, no idle backstop follows and nothing else wakes it, so
   * every task failed or held with work waiting is the closing turn's, and the
   * wake holds the run's end until its own turn is over (ADR-0029).
   */
  private failuresStanding(tasks: readonly string[], runEnd: boolean): void {
    const plan = this.host.tasks();
    const waits = this.host.startWaits();
    for (const [taskId, key] of this.standingWoken) {
      const now = standingBlock(plan, waits, taskId);
      if (!now || standingKey(now) !== key) this.standingWoken.delete(taskId);
    }
    const closing = runEnd && !this.running;
    if (this.questionsHeld && this.level === 'act') this.leaveWhileHeld(tasks);
    if (this.level !== 'act' || (!closing && (!this.running || this.idleHolds()))) return;
    // A turn that failed is retried with the same inputs, which see the task as it stands.
    if (this.inputsWait()) return;
    const { describe } = this.digestReader();
    for (const taskId of closing ? standingCandidates(plan, waits) : new Set(tasks)) {
      const standing = standingBlock(plan, waits, taskId);
      if (!standing || standing.holdsBack === 0 || this.guards.allStopped([taskId]) || this.stoppedAbove.has(taskId)) continue;
      const key = standingKey(standing);
      if (this.standingWoken.get(taskId) === key) continue;
      if (!this.owesReminder(taskId, standing.block)) continue;
      this.standingWoken.set(taskId, key);
      this.remind(taskId);
      this.gather({ kind: 'failure_standing', taskId, detail: standingDetail(standing, describe, closing), ...(closing ? { closing: true as const } : {}) });
    }
  }

  /** A run update that may open a turn waits for one, or is in the one under way. */
  private inputsWait(): boolean {
    return (this.host.plan()?.pendingTurns ?? []).some((t) => t.source === 'supervisor' && !t.rides);
  }

  /** Keep which of these wait at a question not told of again yet, for {@link turnEnded}. */
  private leaveWhileHeld(tasks: readonly string[]): void {
    for (const taskId of tasks) {
      const block = standingBlock(this.host.tasks(), this.host.startWaits(), taskId)?.block;
      const asked = block?.kind === 'waiting' && block.reason === 'checkpoint' ? this.host.waitAsked?.(taskId) : undefined;
      if (asked !== undefined && !this.reminded.has(asked)) this.leftWhileHeld.add(taskId);
    }
  }

  /** Whether a task that stands so is still to be told of again: always, but for a question, which is once, and not while it waits higher up. */
  private owesReminder(taskId: string, block: StandingBlock['block']): boolean {
    const asked = block.kind === 'waiting' && block.reason === 'checkpoint' ? this.host.waitAsked?.(taskId) : undefined;
    return asked === undefined || (!this.questionsHeld && !this.reminded.has(asked));
  }

  private remind(taskId: string): void {
    const asked = this.host.waitAsked?.(taskId);
    if (asked !== undefined) this.reminded.add(asked);
  }

  /** What is gathered tells of the task's question, for the first time or once more: a wake-up will carry it. */
  gatheredToTell(taskId: string): boolean {
    return this.supervisor.questionGathered(taskId) || this.supervisor.remindsOf(taskId);
  }

  /**
   * A question is about to be told of once more, so it is still the planner's
   * and no person's yet: the turn that read it is not judged, or the planner's
   * own question above it was just answered. Past that nothing raises one, and
   * another update that waits has {@link failuresStanding} raise none.
   */
  reminderDue(taskId: string): boolean {
    if (!this.unjudged.has(taskId) && !this.leftWhileHeld.has(taskId)) return false;
    if (this.level !== 'act' || !this.running || this.idleHolds() || this.inputsWait()) return false;
    const standing = standingBlock(this.host.tasks(), this.host.startWaits(), taskId);
    return standing !== undefined && standing.holdsBack > 0 && this.host.waitAsked?.(taskId) !== undefined
      && this.owesReminder(taskId, standing.block) && !this.guards.allStopped([taskId]) && !this.stoppedAbove.has(taskId);
  }

  /** A raise took: the wake-up turn that gave it is not idle to the wake-up rate guard. */
  raised(): void {
    this.supervisor.answered();
  }

  /** This plan's planner asked the plan above, or heard from it: see {@link questionsHeld}. */
  questionsWaitAbove(held: boolean): void {
    this.questionsHeld = held;
    // Asking is no idle turn: somebody else has it now.
    if (held) this.supervisor.answered();
  }

  /** A planner turn of any kind ended: what it left open while its own question waited above is told of now that it was answered. */
  turnEnded(): void {
    if (this.questionsHeld || this.leftWhileHeld.size === 0) return;
    const left = [...this.leftWhileHeld];
    this.leftWhileHeld.clear();
    const idle = this.idleHolds();
    if (!idle) {
      this.failuresStanding(left, false);
      return;
    }
    // The run went idle behind it meanwhile, which was not told while the question waited above.
    if (idle.holds.some(({ taskId }) => left.includes(taskId))) this.holdsSeen = undefined;
    this.runIdle();
  }

  /**
   * The closing turn's judgment of what it left standing, made from state
   * rather than where a turn happens to end: once no turn of the
   * supervisor's is in flight, none owes the run's end and no retry is owed,
   * whether the turn that ended it was the first attempt, its retry, or the
   * user's turn that carried the retry. A run the turn opened again, or a
   * supervisor no longer at Act, owes it nothing.
   */
  private judgeClosing(): void {
    if (!this.closingOwed) return;
    if (this.running || this.level !== 'act') {
      this.closingOwed = false;
      return;
    }
    if (this.supervisor.turning || this.supervisor.awaitsRunEnd || this.supervisor.retryOwed) return;
    this.closingOwed = false;
    this.failuresStanding([], true);
    if (!this.supervisor.awaitsRunEnd) this.handOver();
  }

  /** The holds the run stands idle behind now, and their key; undefined when it is not idle behind any. */
  private idleHolds(): { holds: ReturnType<typeof runHolds>; key: string } | undefined {
    const tasks = this.host.tasks();
    const waits = this.host.startWaits();
    if (!planWakeFacts(tasks, waits, true).nothingCanStart) return undefined;
    const holds = runHolds(tasks, waits);
    return holds.length === 0 ? undefined : { holds, key: runHoldsKey(holds) };
  }

  /** The end-of-run handoff as the surfaces get it: marked as the supervisor's first while it is at Act (ADR-0029). */
  handoff(handoff: IsolationHandoff): IsolationHandoff {
    this.handoffDeferred = this.level === 'act';
    return this.handoffDeferred ? { ...handoff, deferredTo: 'supervisor' } : handoff;
  }

  /** Whether a wake-up will open a planner turn by itself. */
  get wakeOwed(): boolean {
    return this.supervisor.wakeOwed;
  }

  /** See {@link Supervisor.questionGathered}. */
  questionGathered(taskId: string): boolean {
    return this.supervisor.questionGathered(taskId);
  }

  /** See {@link Supervisor.gathered}. */
  gathered(taskId: string): boolean {
    return this.supervisor.gathered(taskId);
  }

  /** Whether wake-ups alone may open a planner turn now. */
  mayWake(): boolean {
    return this.supervisor.mayWake();
  }

  /** Whether a report the planner asked for may open a turn now; see {@link Supervisor.mayReport}. */
  mayReport(): boolean {
    return this.supervisor.mayReport();
  }

  /** The planner gate refused the turn that would take the supervisor's inputs; see {@link Supervisor.refused}. */
  wakeUpsRefused(err: unknown): void {
    this.supervisor.refused(err);
    this.settle();
  }

  /**
   * Run one turn opened without the user, held to the run's level or, on a
   * report owed to the user's turn, to that turn's authority (ADR-0037, R3);
   * see {@link Supervisor.turn}.
   */
  wakeUp<T>(reply: (signal: AbortSignal, turn: WakeUpTurn) => Promise<T>, signal?: AbortSignal, authority: TurnAuthority = 'supervisor'): Promise<T> {
    // A retried closing turn has no caller to hear it end: the turn itself says so.
    return this.supervisor.turn(reply, signal, authority).finally(() => this.settle());
  }

  /**
   * A user's turn that carries the supervisor's inputs: once it lands, the
   * retry those inputs were owed is answered, and the run's end may stand.
   * A failure leaves the inputs waiting for a wake-up turn of their own.
   */
  async carry<T>(turn: Promise<T>): Promise<T> {
    const landed = await turn;
    this.supervisor.carried();
    this.settle();
    return landed;
  }

  /** The command seam's loop guard: a supervisor's call checked against what this run remembers, and a subplanner's start against a person's stop. */
  readonly guard: LoopGuard = (actor, command: ExecutionCommand, target: GuardTarget | undefined) => {
    if (actor.kind === 'subplanner' && target && STARTING_COMMANDS.has(command.command) && this.personHolds(target.task.id)) {
      return stoppedByPerson({ id: target.task.id, ref: target.ref, title: target.task.title });
    }
    if (!guarded({ ...actor, actor: actor.kind })) return null;
    // What waits as the run is stopped on it ended short of a pass; what is at work is only put off.
    if (command.command === 'stop_run') this.guards.cutShort(flattenTasks([...this.host.tasks()]).filter((t) => t.status === 'awaiting_user'));
    return this.guards.check(command, target, this.retryLimit(), actor.kind === 'subplanner');
  };

  /**
   * The same guard on what a `run_plan` would start: a supervisor's, or a
   * subplanner's, leaves the retries it refuses and counts the ones it starts.
   */
  readonly runPlanGuard: RunPlanGuard = {
    leaves: (actor, starts) => (guarded({ ...actor, actor: actor.kind }) ? this.guards.leftByRun(starts, this.retryLimit(), actor.kind === 'subplanner') : []),
    starts: (actor, starts) => { if (guarded({ ...actor, actor: actor.kind })) this.guards.startedByRun(starts); },
  };

  /**
   * The plan above continues this child (ADR-0055 D17), which is to it what the
   * user's start is to the root: what the guards remember begins afresh, since
   * the plan above counts the Continue as its own retry. So does the wake-up
   * rate, and a pause the reopened plan came back with is over.
   */
  continuedFromAbove(): void {
    this.guards.forget();
    this.supervisor.setByUser();
    this.showPause();
  }

  /** A call went through the seam: a supervisor's retry is counted, and a hold it left is told. */
  executed(record: ExecutionRecord): void {
    this.guards.done(record, [...this.host.tasks()]);
    if (record.outcome === 'done' && guarded(record) && ANSWERING_COMMANDS.has(record.command)) this.supervisor.answered();
    // Not caught up as untold: a hold a call left is its caller's, and the idle run_held names who (ADR-0057 R4).
    const held = heldByCall(record);
    if (held) this.told.add(held);
    else if (record.outcome === 'done' && record.task && STARTING_COMMANDS.has(record.command)) {
      this.told.delete(record.task.id);
      this.stoppedAbove.delete(record.task.id);
    }
    // A hold or a skip settles no task, and may be the check's a report waits for.
    this.reportChecked();
  }

  /** The guards on a supervisor's or a subplanner's edit taking the plan from `before` to `after`; a trip is told to the user. */
  checkEdit(before: readonly Task[], after: readonly Task[], below = false, countsAgain = true): GuardTrip | null {
    const trip = this.guards.checkEdit(before, after, this.retryLimit(), below, countsAgain);
    if (trip) this.guardTripped(trip);
    return trip;
  }

  /** An edit landed, the supervisor's, a subplanner's or another's. */
  edited(before: readonly Task[], after: readonly Task[], byPlanner = true): void {
    if (byPlanner) this.guards.edited(before, after);
    else this.guards.editedByOthers(before, after);
  }

  /** A loop guard stopped the planner: said once in its transcript, to the user as the supervisor's message; a subplanner's asks nobody. */
  guardTripped(trip: GuardTrip): void {
    if (this.guards.firstReport(trip)) this.host.supervisorNote(trip.escalation);
  }

  /** What supervision remembers, for the plan's save (ADR-0029). */
  snapshot(): SupervisionSnapshot {
    return { guards: this.guards.snapshot(), wake: this.supervisor.snapshot() };
  }

  /** Put back what a save remembered, for a plan adopted off disk. */
  restore(snapshot: SupervisionSnapshot | undefined): void {
    this.guards.restore(snapshot?.guards);
    this.supervisor.restore(snapshot?.wake);
    // The record says what the supervisor kept of a pause: one that ended meanwhile, or an older save's, is gone.
    const settings = this.settings();
    if (settings && this.pausedUntil !== undefined) settings.pausedUntil = this.pausedUntil;
    else delete settings?.pausedUntil;
  }

  /** The plan is gone: nothing supervision gathered, remembered or owes carries over. */
  reset(): void {
    // Its closing turn goes with the plan, so the end of its run stands as it
    // is: a follower waiting on it hears so, here, before the tasks are gone (ADR-0029).
    if (this.endOwed && !this.running) {
      this.endOwed = false;
      this.host.runConcluded();
    }
    this.supervisor.reset();
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    this.told.clear();
    this.handoffDeferred = false;
    this.running = false;
    this.changedAfterRun = false;
    this.endOwed = false;
    this.holdsSeen = undefined;
    this.standingWoken.clear();
    this.reminded.clear();
    this.leftWhileHeld.clear();
    this.unjudged.clear();
    this.questionsHeld = false;
    this.closingOwed = false;
    this.guards.forget();
  }

  private settings(): RunSettings | undefined {
    return this.host.plan()?.runSettings;
  }

  /** Retries an Act supervisor may make of one task (a loop guard), as the run holds them. */
  private retryLimit(): number {
    const fromRun = this.changedAfterRun ? undefined : this.settings()?.supervisorRetryLimit;
    return fromRun ?? this.host.userSettings().supervisorRetryLimit;
  }

  /**
   * The supervisor failed for the rest of the run: the run carries on as Off.
   * At Off, the turns that failed were report turns, and they stop instead.
   * Said in the transcript, where its notes would have been, and as a notice
   * that names how to turn it back on, since nothing else will.
   */
  private goUnsupervised(reason: string): void {
    const settings = this.settings();
    if (!settings || settings.unsupervised) return;
    const text = this.level === 'off'
      ? `Report turns stopped: ${reason}. The reports the planner asked for reach it with your next message.`
      : `The supervisor stopped: ${reason}. Its setting reads Off for the rest of this run, which carries on unsupervised, and what happens meanwhile is kept for it. `
        + 'To turn it back on for this run, set the supervisor level again in /settings in this session: it is then told what it missed.';
    settings.unsupervised = reason;
    this.host.systemNote(text);
    this.host.notice('warn', text);
    this.handOver();
    this.settle();
  }

  /**
   * The wake-up rate guard tripped: the supervisor pauses at the run's level,
   * which stays as the user set it, and acts again by itself once the pause
   * is over. The user is told in the supervisor's voice, and their notify
   * command once, since nobody may be watching. Below the root the plan above
   * is told, with what waits, and no level is set there: a message is what has
   * a paused subplanner act sooner.
   */
  private paused(reason: string, pauseMs: number, waits: readonly RunEvent[], ceiling = false): void {
    const pausing = `Loop guard, wake-up rate: I ${reason}, so I am pausing for ${pauseWords(pauseMs)}`;
    const meanwhile = `${ceiling ? 'One more question from each task' : 'A new question'} still reaches me, and so does a message; what else happens waits for me then.`;
    const text = this.host.subplanner()
      ? `${pausing} and then I go on by myself. ${meanwhile}`
      : `${pausing} and then I am back at Act by myself. ${meanwhile} To take over sooner, set the supervisor level in /settings.`;
    this.host.supervisorNote(text);
    this.host.notice('warn', text);
    this.host.notify?.(`supervisor-paused:${this.pausedUntil ?? ''}`, text);
    this.tellPaused(waits);
    this.settle();
  }

  private tellPaused(waits: readonly RunEvent[]): void {
    if (this.pausedUntil === undefined || waits.length === 0) return;
    this.host.tellPaused?.(new Date(this.pausedUntil).toISOString(), waitingWords(waits, this.digestReader().describe));
  }

  /** The pause is over by itself: the supervisor acts again, on what it held. */
  private resumed(): void {
    // First: what says whose a question is follows.
    this.host.pauseEnded?.();
    // A plan reopened with a pause still under way has nothing to go on with until it runs again.
    if (this.running || this.endOwed || this.supervisor.wakeOwed) this.host.supervisorNote(`Loop guard, wake-up rate: my pause is over, and I ${this.host.subplanner() ? 'go on' : 'am back at Act'}.`);
    this.host.pump();
    this.settle();
  }

  /**
   * Send a handoff deferred to an Act supervisor again, unmarked, once the
   * supervisor no longer has it: its wake-up turn on the run's end is over, it
   * was lowered, or it failed.
   */
  private handOver(): void {
    if (!this.handoffDeferred) return;
    this.handoffDeferred = false;
    this.host.resendHandoff();
  }

  /**
   * The one place the run's end is judged concluded (ADR-0029): no run is
   * under way, and no supervisor at Act can still continue it — none of its
   * turns is in flight, none owes the end, and no failed one owes a retry.
   * A closing turn the planner cannot take now, waiting on its usage limit,
   * its context, or the user's next message after their Stop of the turn it
   * queued behind, does not hold the end: it may be hours off, and the
   * follower is told why the supervisor did not answer.
   *
   * Every input it reads changes in this module, in the {@link Supervisor} it
   * owns, or on the plan's waiting inputs, whose every change the planner
   * turns report here: each such change calls this, and the end is told once.
   */
  settle(): void {
    this.supervisor.settled();
    this.showPause();
    // First: a wake the closing turn owes holds the run's end.
    this.judgeClosing();
    if (!this.endOwed || this.running) return;
    let held: string | undefined;
    if (this.level === 'act') {
      if (this.supervisor.turning) return;
      if (this.supervisor.awaitsRunEnd || this.supervisor.retryOwed) {
        held = this.plannerHeld();
        if (held === undefined) return;
      }
    }
    this.endOwed = false;
    this.host.runConcluded(held);
  }

  /**
   * Keep the record's pause what the supervisor's is, and announce a change,
   * so Settings shows a pause the guard began and drops one that ended.
   */
  private showPause(): void {
    const settings = this.settings();
    const until = this.pausedUntil;
    if (!settings || settings.pausedUntil === until) return;
    if (until === undefined) delete settings.pausedUntil;
    else settings.pausedUntil = until;
    this.host.changed();
  }

  /** Why no planner turn can open by itself now; undefined when one can. */
  private plannerHeld(): string | undefined {
    const plan = this.host.plan();
    if (plan?.plannerContextPause) return 'the planner is paused on its context, and waits for you to retry its compaction or stop it';
    if (plan?.plannerResend?.at) return 'the planner hit its usage limit, and its turn goes again once the limit resets';
    if (plan?.plannerResend) return 'the planner hit its usage limit, and its turn waits for your next message';
    if (this.pausedUntil !== undefined) return `the supervisor paused on its wake-up rate guard, and its turn goes once the pause is over, at ${new Date(this.pausedUntil).toISOString()}`;
    const retryAt = this.supervisor.retryAt;
    if (retryAt !== undefined) return `the supervisor's wake-up turn keeps failing, and it tries again by itself at ${new Date(retryAt).toISOString()}`;
    // A wake still gathering unparks them as it is delivered (a Stop earlier in the run parked them), and its turn takes them along.
    if (this.host.wakeUpsParked() && !this.supervisor.wakeOwed) return 'you stopped the planner\'s turn it waited behind, and it goes with your next message';
    return undefined;
  }

  /** How one run update reads the plan: `#3 "Title"` for a task, and what a task blocks, each walked once. */
  private digestReader(): DigestReader {
    const plan = [...this.host.tasks()];
    let names: Map<string, string> | undefined;
    let blocked: Map<string, string[]> | undefined;
    let byId: Map<string, Task> | undefined;
    return {
      spend: () => this.spendNews.line(this.host.spending?.() ?? []),
      // The role its brief's note told the task, so a wake hands the supervisor no licence the task was not given.
      role: (taskId) => {
        byId ??= new Map(flattenTasks(plan).map((t) => [t.id, t]));
        const task = byId.get(taskId);
        const role = task && notedRole(task);
        return role && FAN_OUT_ROLE_WORDS[role];
      },
      describe: (taskId) => {
        names ??= new Map(flattenTasksWithParents(plan).map(({ task, ref }) => [task.id, `${ref} "${task.title}"`]));
        return names.get(taskId) ?? taskId;
      },
      blockedBy: (id) => {
        if (!blocked) {
          blocked = new Map();
          for (const [taskId, failures] of blockingFailures(plan)) {
            for (const failure of failures) {
              const tasks = blocked.get(failure);
              if (tasks) tasks.push(taskId);
              else blocked.set(failure, [taskId]);
            }
          }
        }
        const found = blocked.get(id);
        if (found) return found;
        // What a task still at work holds back is what the same rule would block were it to fail.
        const failed = (tasks: readonly Task[]): Task[] => tasks.map((t) => t.id === id ? { ...t, status: 'failed' } : t.subtasks ? { ...t, subtasks: failed(t.subtasks) } : t);
        return [...blockingFailures(failed(plan))].flatMap(([taskId, failures]) => failures.includes(id) ? [taskId] : []);
      },
    };
  }

  /** The event a task settling on its own is for the supervisor; null for one it hears of another way. */
  private settledEvent(task: Readonly<Task>): RunEventInput | null {
    const event = this.settledKind(task);
    const asked = event?.kind === 'waiting_input' ? this.host.waitAsked?.(task.id) : undefined;
    return event && asked !== undefined ? { ...event, asked } : event;
  }

  private landingEvent(taskId: string, stop: LandingStop): RunEventInput {
    switch (stop.cause) {
      case 'cut-short': return { kind: 'landing_failed', taskId, cutShort: true };
      case 'undeclared': return { kind: 'landing_failed', taskId, undeclared: [...stop.repos] };
      case 'lost-write': return { kind: 'landing_failed', taskId, snapshotWritten: [...stop.repos] };
      case 'git-refused': {
        const refused = this.host.landingError?.(taskId);
        return { kind: 'landing_failed', taskId, ...(refused ? { detail: refused } : {}) };
      }
    }
  }

  private settledKind(task: Readonly<Task>): RunEventInput | null {
    const taskId = task.id;
    if (task.status === 'completed') return { kind: 'task_passed', taskId };
    if (task.status === 'failed') {
      const detail = failureWhy(task);
      return { kind: 'task_failed', taskId, ...(detail ? { detail } : {}) };
    }
    if (task.status !== 'awaiting_user') return null;
    switch (task.awaitingReason) {
      case 'checkpoint': {
        // The person's question at their own limit: no planner may answer it, so none is woken to (ADR-0056 M5).
        if (task.atLimit) return null;
        const question = this.host.checkpointQuestion(taskId);
        return { kind: 'waiting_input', taskId, detail: `at a checkpoint${question ? `: ${question}` : ''}` };
      }
      case 'conflict': return { kind: 'landing_conflict', taskId };
      case 'landing-failed': {
        const stop = landingStop(task);
        return stop ? this.landingEvent(taskId, stop) : null;
      }
      case 'files-changed':
        return task.opsReverted
          ? { kind: 'waiting_input', taskId, detail: opsRevertedNote(task.opsReverted) }
          : { kind: 'waiting_input', taskId, detail: 'the ops task changed tracked files in the user\'s checkout; nothing was committed, and the user marks it complete or retries it' };
      // Heard from the orchestrator's wait, with the runner and its reset.
      case 'usage-limit': return null;
      // Heard from the orchestrator's retry wait once, as it began (`turn_retry`): each try's end is no news.
      case 'turn-failed': return null;
      default: {
        const said = this.host.recentOutput(taskId);
        return { kind: 'waiting_input', taskId, ...(said ? { detail: said } : {}) };
      }
    }
  }
}

/**
 * What the supervisor is told of an ops task whose unrequested changes were
 * put back (ADR-0020): the change itself was work, so it moves into a change
 * task this one depends on; a retry alone is for a change nobody needed. A
 * digest cuts a detail short, so what to do comes first and the files last,
 * and the diff is named where it sits under the workspace's state folder.
 */
export function opsRevertedNote(reverted: OpsReverted): string {
  const patch = [STATE_DIR, 'reverted', path.basename(reverted.patch)].join('/');
  return `changes outside its brief were put back, diff in ${patch}. In one edit_plan, add an AI change task for them and rearm this task with it as a dependency; retry_task if unneeded. Files: ${reverted.files.join(', ')}`;
}
