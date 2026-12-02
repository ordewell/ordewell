import type { ScriptExit } from '../interfaces/IRunner';
import type { IsolationTaskRecord } from '../interfaces/IWorktreeIsolation';
import { scriptVerdict } from '../services/VerdictEngine';
import { handoffDigest, type StoredHandoff } from './Handoff';
import { commandLine, DEFAULT_SCRIPT_TIMEOUT_MS } from './ScriptTask';
import { flattenTasks, type LegacyPlanState, type Task, type Verdict } from './Task';
import type { ReachedVerdict, ReportedCompletion, TaskLogEvent, VerdictOwes } from './TaskLog';

/*
 * A task saved in progress whose attempt reached its verdict before the host
 * died is settled by that verdict on reload, from the attempt's log, rather
 * than failed as interrupted (ADR-0081). Nothing is redone: work owed a
 * landing waits for one, and what a person must look at goes to them.
 */

/** One attempt's log: its number, as its file is named, and its events. */
export interface AttemptLog {
  attempt: number;
  events: readonly TaskLogEvent[];
}

/** Why a passed ops attempt goes to its user: the check that it changed nothing tracked never ran. */
export const UNCHECKED_REASON = 'It passed, but Ordewell stopped before it checked what it changed in your checkout: look at the checkout, then mark it complete or retry it.';

/**
 * Settle, in place, each task saved in progress whose latest attempt's log
 * holds a verdict (or, for a script, the exit that decides one). A task it
 * cannot settle is left in progress, for `failInterruptedTasks` to fail.
 */
export function settleReachedVerdicts(plan: LegacyPlanState, latestLog: (taskId: string) => AttemptLog | undefined): void {
  const records = plan.isolation?.run?.tasks ?? {};
  for (const task of flattenTasks(plan.tasks)) {
    if (task.status !== 'in_progress') continue;
    const log = latestLog(task.id);
    if (!log || !ofCurrentAttempt(task, log)) continue;
    const reached = reachedIn(log.events) ?? (task.type === 'script' ? scriptEnd(task, log.events, records[task.id]) : undefined);
    if (reached) settle(task, reached, records[task.id]);
  }
}

/**
 * A log belongs to the attempt the task was saved running only when it is
 * that attempt's: a host that died before the attempt opened its log leaves
 * the one before it latest, whose verdict is no verdict of this attempt. A
 * script's attempt has no ledger: the number saved as it started says, and a
 * script saved with none settles nothing.
 */
function ofCurrentAttempt(task: Task, log: AttemptLog): boolean {
  if (task.type === 'script') return task.scriptAttempt === log.attempt;
  const ledger = task.attemptUsage?.at(-1)?.attempt;
  return ledger === undefined || ledger === log.attempt;
}

interface Reached {
  reached: ReachedVerdict;
  handoff?: StoredHandoff;
}

/**
 * The verdict the log reached, with its handoff; else the accepted report no
 * turn or message has voided since, which reaches its verdict as its turn
 * closes (ADR-0081).
 */
function reachedIn(events: readonly TaskLogEvent[]): Reached | undefined {
  let reached: ReachedVerdict | undefined;
  let handoff: StoredHandoff | undefined;
  let reported: ReportedCompletion | undefined;
  for (const event of events) {
    if (event.type === 'handoff') handoff = event.handoff;
    else if (event.type === 'verdict') reached = event;
    else if (event.type === 'reported') reported = event;
    else if (voidsReport(event)) reported = undefined;
  }
  if (reached) return { reached, ...(handoff ? { handoff } : {}) };
  if (!reported) return undefined;
  const { verdict, owes, summary } = reported;
  return { reached: { type: 'verdict', verdict, owes, ...(summary ? { summary } : {}) }, ...(reported.handoff ? { handoff: reported.handoff } : {}) };
}

/**
 * A turn the runner opens, or a message it reads, after a report: the report
 * no longer stands, as the runner drops it then (ADR-0023 D6). Counted
 * whoever sent it, as the runner counts it. So does a tool it calls after
 * reporting, in the same turn, other than a report of its own: what that call
 * did, no verdict covers, so a reload settles nothing by the report before it.
 */
export function voidsReport(event: TaskLogEvent): boolean {
  if (event.type === 'tool_call') return !REPORT_CALL.test(event.name);
  return event.type === 'turn_start' || event.type === 'command' || event.type === 'message_delivered';
}

/** `task_complete` as a runner names it: bare, or behind its MCP server's prefix. */
const REPORT_CALL = /(?:^|[^A-Za-z0-9])task_complete$/;

/**
 * A script that ended before its verdict was written: the first step that
 * failed decides it, or every step's exiting 0 (ADR-0035). One whose last
 * step never ended decides nothing. What it owes is read from its record,
 * since its log does not say: with none, it ran in the checkout.
 */
function scriptEnd(task: Task, events: readonly TaskLogEvent[], record: IsolationTaskRecord | undefined): Reached | undefined {
  const steps = task.commands ?? [undefined];
  const exits = events.filter((e): e is Extract<TaskLogEvent, { type: 'script_exit' }> => e.type === 'script_exit');
  const failedAt = exits.findIndex((e) => e.timedOut || e.error !== undefined || e.signal || e.code !== 0);
  let exit: ScriptExit;
  if (failedAt >= 0) {
    const { code, signal, error, timedOut } = exits[failedAt];
    const argv = steps[failedAt];
    const named = argv ? { command: commandLine(argv) } : {};
    exit = timedOut
      ? { outcome: 'timed-out', ...named, timeoutMs: task.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS, errorTail: '' }
      : { outcome: 'failed', ...named, status: { code, signal, ...(error !== undefined ? { error } : {}) }, errorTail: '' };
  } else if (exits.length >= steps.length) {
    exit = { outcome: 'passed' };
  } else {
    return undefined;
  }
  const owes: VerdictOwes = record ? (record.readOnly ? 'nothing' : 'landing') : 'check';
  const verdict = scriptVerdict(exit);
  return { reached: { type: 'verdict', verdict, owes, summary: { reviewReason: verdict.reason, logTail: '', capturedAt: verdict.decidedAt } } };
}

function settle(task: Task, { reached, handoff }: Reached, record: IsolationTaskRecord | undefined): void {
  const { verdict, owes, summary } = reached;
  task.outputSummary = summary;
  if (handoff) task.handoff = handoffDigest(handoff);
  else delete task.handoff;
  if (verdict.outcome !== 'pass') return fail(task, verdict);
  switch (owes) {
    case 'nothing':
      task.status = 'completed';
      task.verdict = verdict;
      return;
    case 'landing':
      task.verdict = verdict;
      // Merged and saved as merged before the host died: nothing is owed.
      if (record?.status === 'merged') {
        task.status = 'completed';
        return;
      }
      // Its worktree is kept by the load's sweep; landing it is the user's or
      // the supervisor's call, the same one a landing git refused waits on,
      // said as what it is: Ordewell stopped, git refused nothing.
      task.verdict = { ...verdict, landingCutShort: true };
      task.status = 'awaiting_user';
      task.awaitingReason = 'landing-failed';
      return;
    case 'check':
      // The effects are the user's checkout's: nothing settles them unseen.
      return fail(task, { outcome: 'fail', reason: UNCHECKED_REASON, checks: [], decidedAt: verdict.decidedAt });
  }
}

function fail(task: Task, verdict: Verdict): void {
  task.status = 'failed';
  task.verdict = verdict;
}
