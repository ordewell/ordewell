import { flattenTasks, resumesOnItsOwn, type AwaitingReason, type ConversationMessage, type Task } from '../models/Task';
import type { ExecutionCommandName, ExecutionRecord } from '../models/Execution';
import { repeatingChecks } from './blocking';
import { afterAllReader } from './AfterAll';
import { STARTS_A_TASK } from './LoopGuards';
import type { StartWait } from './readiness';
import { isCheckoutConfigHold, isChildPlanConfigHold, isConfigHold, isFolderConfigHold } from './taskStartConfig';
import { snapshotWrittenWords, undeclaredWritesWords } from './plannerModes';

/**
 * What a supervisor is told of a start held for configuration in a
 * worktree's tree (ADR-0028): what the user's start does, and what its own
 * starts do, as the enumeration of who replaces a run shows
 * (heldConfigStart.enumeration).
 */
const CONFIG_RELEASE = 'Leave this hold to the user: once their branch holds everything this run landed, merged and not squashed or rebased, and nothing of this run is left (no task running, no work that never landed, the held task\'s own included, no kept attempt and no delegated task\'s child plan), their own start of a task that works in a worktree begins a new run from their branch, whose base holds the configuration. A retry_task or run_task of yours starts it in this run, where it is held again. Tell the user what it is held for.';

/** Of one held for configuration in the checkout, or linked into a worktree from it, whose release is the next run's: leave it to the user. */
const CHECKOUT_RELEASE = 'Leave this hold to the user, who can remove the configuration or start a new run once their branch holds it. Tell the user what it is held for.';

/** Of one held in a folder that is no repository (ADR-0071): no branch releases it there, and a new run takes the folder as it then is. */
const FOLDER_RELEASE = 'Leave this hold to the user, who can remove the configuration or put back what it held, or stop the run and start a new one, which takes the folder as it then is. Tell the user what it is held for.';

/**
 * In a child plan the subplanner starts the tasks (ADR-0055 D20), and a
 * read-only task loads no project configuration (ADR-0046), so the task can
 * run as one, or go.
 */
const CHILD_CONFIG_RELEASE = 'If its work allows, make it read-only with edit_plan, which loads no project configuration, and start it with run_task; otherwise take it out with edit_plan and say why in your report.';

/** What releases a hold for configuration, where it was held and by what. */
const configRelease = (reason: string | undefined): string => (isChildPlanConfigHold(reason) ? CHILD_CONFIG_RELEASE
  : isFolderConfigHold(reason) ? FOLDER_RELEASE
  : isCheckoutConfigHold(reason) ? CHECKOUT_RELEASE
  : CONFIG_RELEASE);

/**
 * A task that holds a run idle (ADR-0057 R4): pulled out of the scheduler, or
 * waiting on a person, with nothing running and nothing able to start.
 */
export interface RunHold {
  taskId: string;
  /** On hold with why, or waiting on a person for what: `cutShort` a landing Ordewell stopped before, which git never refused (ADR-0081); `undeclared` the repos it wrote that its task does not declare, which its landing stopped on (ADR-0014); `snapshotWritten` the repos whose run snapshot its landing stopped on for being written, which keep nothing to land. */
  hold: { kind: 'on-hold'; reason?: string } | { kind: 'waiting'; reason?: AwaitingReason; cutShort?: true; undeclared?: string[]; snapshotWritten?: string[] };
  /** The tasks not yet done that need it, however far down. */
  holdsBack: number;
}

/**
 * What holds the plan's remaining tasks back from a person: each task on hold
 * and each waiting on a person, in plan order. A task paused on its runner's
 * usage limit is not one: the reset resumes it with nobody asked.
 */
export function runHolds(plan: readonly Task[], waits: ReadonlyMap<string, readonly StartWait[]>): RunHold[] {
  const tasks = flattenTasks([...plan]);
  const holdsBack = holdsBackIn(tasks);
  return tasks.flatMap((task) => {
    const hold = holdOf(task, waits);
    return hold ? [{ taskId: task.id, hold, holdsBack: holdsBack(task.id) }] : [];
  });
}

/** A task's hold, if it has one: on hold, or waiting on a person for anything but a usage limit's reset or a failed turn's try. */
function holdOf(task: Readonly<Task>, waits: ReadonlyMap<string, readonly StartWait[]>): RunHold['hold'] | undefined {
  if (task.status === 'awaiting_user') {
    if (task.awaitingReason === 'usage-limit' || resumesOnItsOwn(task)) return undefined;
    const cutShort = task.awaitingReason === 'landing-failed' && task.verdict?.landingCutShort;
    const undeclared = task.awaitingReason === 'landing-failed' && !cutShort && task.verdict?.undeclaredWrites?.length ? task.verdict.undeclaredWrites : undefined;
    const snapshotWritten = task.awaitingReason === 'landing-failed' && !cutShort && !undeclared && task.verdict?.lostSnapshotWrites?.length ? task.verdict.lostSnapshotWrites : undefined;
    return { kind: 'waiting', ...(task.awaitingReason ? { reason: task.awaitingReason } : {}), ...(cutShort ? { cutShort: true as const } : {}), ...(undeclared ? { undeclared: [...undeclared] } : {}), ...(snapshotWritten ? { snapshotWritten: [...snapshotWritten] } : {}) };
  }
  const onHold = (waits.get(task.id) ?? []).find((w): w is Extract<StartWait, { kind: 'on-hold' }> => w.kind === 'on-hold');
  return onHold ? { kind: 'on-hold', ...(onHold.reason ? { reason: onHold.reason } : {}) } : undefined;
}

/** How many tasks not yet done need each task, however far down. */
function holdsBackIn(tasks: readonly Task[]): (id: string) => number {
  const dependents = new Map<string, string[]>();
  const depsOf = afterAllReader(tasks);
  for (const task of tasks) {
    for (const dep of depsOf(task)) dependents.set(dep, [...(dependents.get(dep) ?? []), task.id]);
  }
  const open = new Set(tasks.filter((t) => t.status !== 'completed' && t.status !== 'skipped').map((t) => t.id));
  return (id) => {
    const seen = new Set<string>();
    const walk = (from: string) => {
      for (const next of dependents.get(from) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        walk(next);
      }
    };
    walk(id);
    return [...seen].filter((t) => open.has(t)).length;
  };
}

/** A task that stops what needs it until someone releases it: failed, or held as {@link RunHold} says. */
export interface StandingBlock {
  taskId: string;
  block: { kind: 'failed' } | RunHold['hold'];
  /** The tasks not yet done that need it, however far down. */
  holdsBack: number;
}

/** Whether a task is failed or held now, and what it holds back; undefined when it is neither. */
export function standingBlock(plan: readonly Task[], waits: ReadonlyMap<string, readonly StartWait[]>, taskId: string): StandingBlock | undefined {
  const tasks = flattenTasks([...plan]);
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return undefined;
  // A loop's check between rounds is stored as failed but is no failure: its loop goes on (ADR-0045 L3).
  const block = task.status !== 'failed' ? holdOf(task, waits) : repeatingChecks(tasks).has(taskId) ? undefined : { kind: 'failed' as const };
  return block ? { taskId, block, holdsBack: holdsBackIn(tasks)(taskId) } : undefined;
}

/** One key per failure or hold of a task: the same task, standing the same way. */
export function standingKey({ taskId, block }: StandingBlock): string {
  return `${taskId}:${block.kind}:${block.kind === 'failed' ? '' : block.reason ?? ''}`;
}

/** How a standing task stands, in words: "failed", "on hold (why)", "waiting for input". */
export function standingWords(block: StandingBlock['block']): string {
  if (block.kind === 'failed') return 'failed';
  if (block.kind === 'on-hold') return `on hold${block.reason ? ` (${block.reason})` : ''}`;
  if (block.undeclared) return undeclaredWaitWords(block.undeclared);
  if (block.snapshotWritten) return snapshotWaitWords(block.snapshotWritten);
  return WAITING_WORDS[block.reason ?? 'input'];
}

/**
 * The supervisor's line for a task its wake-up turn left failed or held with
 * work waiting on it (ADR-0057 R4): what still stands, what waits, and the
 * calls that release it. `ended`: the turn was on the run's end, so nothing
 * runs until the supervisor releases the task.
 */
export function standingDetail({ taskId, block, holdsBack }: StandingBlock, describe: (taskId: string) => string, ended = false): string {
  const waiting = `${holdsBack} ${holdsBack === 1 ? 'task waits' : 'tasks wait'} on it`;
  return `Task ${describe(taskId)} is still ${standingWords(block)} after your turn, and ${waiting}.${endedNote(ended)} ${releaseLine(block)}`;
}

/**
 * The supervisor's line for a task failed or held with work waiting on it
 * that it was never told of (ADR-0030, ADR-0057 R4): it stood while the
 * supervisor was off or had stopped, or from before a reload. `why` is how it
 * failed, `waiting` the tasks that wait on it, named.
 */
export function untoldDetail({ taskId, block, holdsBack }: StandingBlock, describe: (taskId: string) => string, waiting: string, why = '', ended = false): string {
  const count = `${holdsBack} ${holdsBack === 1 ? 'task waits' : 'tasks wait'} on it`;
  return `Task ${describe(taskId)} is ${standingWords(block)}${why ? ` (${why})` : ''}, and you were not told: ${count}${waiting ? `, ${waiting}` : ''}.${endedNote(ended)} ${releaseLine(block)}`;
}

function endedNote(ended: boolean): string {
  return ended ? ' The run has ended, and an edit starts nothing: nothing runs until you release it.' : '';
}

/** The calls that release a task standing this way. */
function releaseLine(block: StandingBlock['block']): string {
  if (block.kind === 'on-hold' && isConfigHold(block.reason)) return configRelease(block.reason);
  const release = block.kind === 'waiting' && block.reason === 'checkpoint'
    ? 'answer it with answer_checkpoint'
    : block.kind === 'waiting'
      ? 'message_task its runner with what to do next, or call retry_task from "fresh" with a message, your note on what to do differently'
      : 'call retry_task from "fresh" with a message, your note on what to do differently, or edit it with edit_plan and call retry_task in the same reply';
  // The supervisor skips only a task that already needs someone, and a hold is not that (ADR-0029): skipping a held one is the user's.
  return block.kind === 'on-hold'
    ? `Release it: ${release}; or tell the user, who can skip it.`
    : `Release it: ${release}; or skip_task it with your reason; or tell the user.`;
}

/** One key per distinct set of holds: the same tasks, held the same way. */
export function runHoldsKey(holds: readonly RunHold[]): string {
  return holds.map((h) => `${h.taskId}:${h.hold.kind}:${h.hold.reason ?? ''}${h.hold.kind === 'waiting' && h.hold.cutShort ? ':cut-short' : ''}${h.hold.kind === 'waiting' && h.hold.undeclared ? `:undeclared=${h.hold.undeclared.join(',')}` : ''}${h.hold.kind === 'waiting' && h.hold.snapshotWritten ? `:snapshot-written=${h.hold.snapshotWritten.join(',')}` : ''}`).sort().join('\n');
}

/** The commands that leave a task on hold, as an execution record names them. */
const HOLDING_COMMANDS: ReadonlySet<ExecutionCommandName> = new Set<ExecutionCommandName>(['stop_task', 'revert_task', 'mark_not_done']);

/** The task a call that went through left on hold, if it was such a call. */
export function heldByCall(record: ExecutionRecord): string | undefined {
  return record.outcome === 'done' && HOLDING_COMMANDS.has(record.command) ? record.task?.id : undefined;
}

const ACTOR_NAMES: Record<ExecutionRecord['actor'], string> = {
  user: 'the user',
  'planner-turn': 'the planner in the user\'s turn',
  supervisor: 'the supervisor',
  autorun: 'autorun',
  subplanner: 'the subplanner',
};

/** The call that last put a task on hold, by the plan's record of calls; undefined once a start of it went through. */
function lastHold(history: readonly ConversationMessage[] | undefined, taskId: string): ExecutionRecord | undefined {
  for (let i = (history?.length ?? 0) - 1; i >= 0; i--) {
    const record = history![i].execution;
    if (record?.outcome !== 'done' || record.task?.id !== taskId) continue;
    if (STARTS_A_TASK.has(record.command)) return undefined;
    if (heldByCall(record)) return record;
  }
  return undefined;
}

/** Who stopped a child plan's task from above it, which its record keeps under its subplanner (ADR-0055 D20). */
const fromAbove = (record: ExecutionRecord): string | undefined => (record.person ? 'a person' : record.above ? 'a plan above' : undefined);

/** Who last put a task on hold; Ordewell when no call did (a start that could not reach its runner). */
export function heldBy(history: readonly ConversationMessage[] | undefined, taskId: string): string {
  const record = lastHold(history, taskId);
  return record ? fromAbove(record) ?? ACTOR_NAMES[record.actor] : 'Ordewell';
}

/** Who stopped this task from above its plan and left it so; undefined for a task that is not held, or that its own plan holds. */
export function stoppedFromAbove(history: readonly ConversationMessage[] | undefined, task: Readonly<Task>): string | undefined {
  const record = task.status === 'pending' ? lastHold(history, task.id) : undefined;
  return record && fromAbove(record);
}

/** Whether a person stopped this child plan's task and nobody has spoken to its subplanner since `askedAt` (ADR-0055 D20). */
export function personHolds(history: readonly ConversationMessage[] | undefined, taskId: string, askedAt: number): boolean {
  const record = lastHold(history, taskId);
  return record?.person === true && Date.parse(record.at) > askedAt;
}

const WAITING_WORDS: Record<AwaitingReason, string> = {
  input: 'waiting for input',
  checkpoint: 'waiting at a checkpoint',
  'question-lost': 'waiting for input',
  conflict: 'waiting on its conflict, which could not land',
  'landing-failed': 'waiting on a landing git refused',
  'files-changed': 'waiting on the user, having changed tracked files in their checkout',
  'usage-limit': 'waiting on its runner\'s usage limit',
  'turn-failed': 'waiting after a failed turn, with no retry scheduled',
};

/** A landing owed after Ordewell stopped, said as what it is: git refused nothing (ADR-0081). */
const CUT_SHORT_WORDS = 'waiting on a landing Ordewell stopped before, its work kept';

/** A landing stopped on repos its task does not declare, said as what it is: git refused nothing (ADR-0014). */
const undeclaredWaitWords = (undeclared: readonly string[]): string => `waiting on its kept work, which did not land: ${undeclaredWritesWords(undeclared)}`;

/** A landing stopped on a written run snapshot, said as what it is: git refused nothing, and the write is gone (ADR-0014). */
const snapshotWaitWords = (written: readonly string[]): string => `waiting on a retry, none of its work landed: ${snapshotWrittenWords(written)}`;

/**
 * The supervisor's line for a run idle behind its holds (ADR-0057 R4): one
 * sentence a hold, saying what holds it, who put it on hold, and how many
 * tasks it holds back.
 */
export function runHeldDetail(holds: readonly RunHold[], describe: (taskId: string) => string, by: (taskId: string) => string): string {
  const sentences = holds.map(({ taskId, hold, holdsBack }) => {
    const back = holdsBack === 0 ? 'holds back no other task' : `holds back ${holdsBack} ${holdsBack === 1 ? 'task' : 'tasks'}`;
    const what = hold.kind === 'on-hold'
      ? `is on hold${hold.reason ? ` (${hold.reason})` : ''}, put there by ${by(taskId)},`
      : `is ${hold.cutShort ? CUT_SHORT_WORDS : hold.undeclared ? undeclaredWaitWords(hold.undeclared) : hold.snapshotWritten ? snapshotWaitWords(hold.snapshotWritten) : WAITING_WORDS[hold.reason ?? 'input']},`;
    return `Task ${describe(taskId)} ${what} and ${back}.`;
  });
  const onHold = holds.filter((h) => h.hold.kind === 'on-hold');
  const forConfig = onHold.filter((h) => isConfigHold(h.hold.reason));
  const release = [
    ...(onHold.length > forConfig.length ? [' A task on hold starts again once it is retried or force started; the user can also skip it, which releases what needs it.'] : []),
    ...[...new Set(forConfig.map((h) => configRelease(h.hold.reason)))].map((line) => ` ${line}`),
  ].join('');
  return `the run is idle: nothing is running and nothing can start. ${sentences.join(' ')}${release}`;
}
