import { mergeBesideOpsConfirmation, mergePastChecksConfirmation } from './mergeWording';
import { createHash } from 'crypto';
import { isRunnerApproval } from '../interfaces/IApproval';
import { landingStop, type LandingStop } from '../models/LandingStop';
import { betweenRounds, loopRoundOf, outOfRounds } from '../models/Loop';
import { flattenTasksWithParents, runsAsOps, type Task, type TaskWithParent } from '../models/Task';
import { taskRowActions } from '../taskRow/actions';
import { manualOverrideConfirmation, pastGateConfirmation } from '../taskRow/texts';
import { holdLabel } from '../taskRow/status';
import { canContinue } from './continuation';
import { checkStart, type CheckStart } from './LoopRounds';
import { waitOf, type StartWait, type StartWaitKind } from './readiness';
import type { ExecutionCommand } from './ExecutionCommands';
import type { BlockedRunAnswer } from './IsolationRunController';
import type { PendingApproval } from './PendingApprovals';
import type { RunMergeView } from './SessionMessage';
import { redactAgentText } from '../utils/redactSecrets';
import { andList, heldBehindRefusal, type ModeRefusal } from './modeRefusal';
import { blockNotices, branchWords, checkoutWords, retriesWhen, stoppedForYou } from './mergeResultNotice';
import type { MergeWaiting } from './MergeBlockWait';
import type { IsolationMergeBlock } from '../interfaces/IWorktreeIsolation';
import { hiddenTargets } from './Replaces';
import { snapshotWrittenWords, undeclaredWritesWords } from './plannerModes';
import { checkpointCommand } from './checkpointAnswer';
import { escalationGuide, exclusionWords, type EscalationGuide, type StartHeld } from './escalationGuide';
import type { HeldByExclusion } from './effectAllowlist';
import { scriptBodyOf, scriptLines } from '../models/ScriptTask';
import { firstStepOf, type EscalationQuestion } from './escalationQuestion';
import { textHead } from '../utils/textCut';
import { LIMIT_OPTIONS } from './limitQuestion';

/**
 * What an escalation waits on (ADR-0053). `approval`, `checkpoint`, `input`,
 * `conflict`, `landing-failed`, `files-changed` and `usage-limit` are a task's wait; `failed` and
 * `out-of-rounds` its end; `merge-gate`, `unapproved`, `on-hold`, `no-prompt`
 * and `by-hand` what alone keeps a task from starting; `merge-all`,
 * `blocked-run` and `planner` are the run's own.
 */
export type EscalationKind =
  | 'approval'
  | 'checkpoint'
  | 'input'
  | 'conflict'
  | 'landing-failed'
  | 'files-changed'
  | 'usage-limit'
  | 'failed'
  | 'out-of-rounds'
  | 'merge-gate'
  | 'unapproved'
  | 'on-hold'
  | 'no-prompt'
  | 'by-hand'
  | 'merge-all'
  | 'blocked-run'
  | 'planner';

export type EscalationOptionId =
  | 'allow'
  | 'allow-for-task'
  | 'deny'
  | 'approve'
  | 'reject'
  | 'reply'
  | 'resume'
  | 'continue'
  | 'land'
  | 'retry'
  | 'run'
  | 'force-start'
  | 'skip'
  | 'complete'
  | 'merge-all'
  | 'resolve-conflict'
  | 'start-resolver'
  | 'from-last-commit'
  | 'run-without-isolation'
  | 'switch-mode'
  | 'move-change';

/** One answer the user may give: what the wait's own card or command offers. */
export interface EscalationOption {
  id: EscalationOptionId;
  label: string;
  /** What this answer does with a note; absent when it takes none. */
  note?: 'optional' | 'required';
  /** The question a surface asks first, as it does on the card; the answer then carries the user's yes. */
  confirm?: string;
}

/** Where a wait below the root is. */
export interface EscalationPlan {
  sessionId: string;
  /** As a view writes it, `1/2`. */
  node: string;
  /** The titles that lead to it, the first level's first and its own last. */
  titles: string[];
}

/**
 * One thing the run waits on a person for, derived and never stored
 * (ADR-0053). No deadline and no default answer: answering for the user on a
 * timer is a consent decision, which belongs to the mandate (#23).
 */
export interface Escalation {
  /**
   * Kind, task and attempt, then the approval, what a merge gate waits to have
   * merged, and how many of the attempt's waits ended before it; for Merge all,
   * the run and the attempts it would merge. A later wait is another
   * escalation, so a stale answer is told from a live one.
   */
  id: string;
  kind: EscalationKind;
  /** The task it belongs to, the link to its evidence; absent on the run's own. */
  task?: { id: string; ref: string; title: string };
  /** The plan below the root that holds `task`, where one does: a surface opens it there, never as a task of the root's plan. */
  plan?: EscalationPlan;
  /** The attempt it was raised in; absent before any ran. */
  attempt?: number;
  /** The runner request it answers, for `approval`. */
  approval?: string;
  /** The task out to resolve it, for a `conflict` nothing is starting that task for. */
  resolver?: string;
  /**
   * For `blocked-run`, the repositories whose tracked changes turned the run
   * away, `.` for the workspace's own, so a card can list each one's changes
   * (ADR-0062 G9).
   */
  repos?: string[];
  /**
   * For `merge-gate` and `merge-all`, what the user's checkout holds an
   * automatic merge back with while Ordewell waits it out: a surface that can
   * clear it on the user's click (Desktop's Stash and merge, ADR-0062 G8)
   * offers to. Absent when nothing in the checkout holds it.
   */
  heldBy?: IsolationMergeBlock[];
  /**
   * On a failure, that the planner's wake-up turn at Act that was told of it is
   * under way: a surface says so and asks for nothing. The options still hold,
   * and the wait is the person's again, under the same id, as that turn ends.
   */
  withPlanner?: true;
  reason: string;
  /**
   * What a runner that waits for a reply asks, or the step a person's own task
   * starts with, which a surface shows in place of `reason`. Never in a
   * notification: a locked screen may show one (ADR-0088). Absent when nothing
   * was said, and from an older daemon.
   */
  question?: EscalationQuestion;
  /**
   * What a script the user has not approved runs, as written: shown whole
   * above the answers that would start it (ADR-0035). Never in a notification,
   * as `question` is not. Absent from an older daemon.
   */
  script?: string;
  /**
   * A `checkpoint` of Ordewell's own, for the person whose token limit a
   * subplanner reached (ADR-0056 M5): its two answers are all there is to give,
   * with no words and no amount. A client from before it draws a checkpoint.
   */
  atLimit?: true;
  options: EscalationOption[];
  /**
   * The same wait in plain words for a first-time user (#505): why, what to
   * pick, what each option does, whether the run goes on. Optional, since a
   * daemon older than it sends none and a surface draws `reason` without it.
   */
  guide?: EscalationGuide;
}

/** What the list reads of the run. */
export interface EscalationRun {
  /** A full-plan run is scheduling, held, or ended on a failure a retry continues: only then, or in a carried loop, does a task that has not started wait on anyone, a reverted one apart. */
  open: boolean;
  /** Something could move a task on unasked, so the seam refuses a Mark complete (ADR-0029). */
  advancing: boolean;
  /** A Merge all is under way. */
  merging: boolean;
  /** Ordewell merges at the gate of every approved task by itself, whether or not anything schedules the run: the setting is on, and no merge has stopped it. While {@link opsInCheckout} names a task, it waits for that task first. */
  autoMerges: boolean;
  /** The run's close merges what landed by itself, so nobody has to; a Stop or a merge that stopped ends this, and the wait is real. */
  mergesAtClose: boolean;
  /**
   * What an automatic merge stopped on, which Ordewell looks at again by
   * itself: `byItself` when the user's checkout holds it back until it
   * clears, otherwise until the user acts, which moves a checked-out HEAD.
   * Null (or absent) when no stopped merge is waited on.
   */
  mergeWait?: MergeWaiting | null;
  /** This is a child plan's run, which merges into its delegated task's branch (ADR-0055 D12). */
  inChildPlan?: boolean;
  /** What Merge all would merge now. */
  merge: RunMergeView | null;
  /** The checks that have not passed work Merge all would merge (ADR-0055 D9): the user's is not held, and its confirmation names them. */
  mergeHold: readonly string[];
  /** The ops tasks running in the user's checkout: only the user's Merge all goes beside them, and its confirmation names them (ADR-0020). */
  opsInCheckout: readonly string[];
  /** The isolated run's id. */
  id: string | null;
  /**
   * Which of the session's starts a dirty checkout turned away, and the dirty
   * repositories (`.` for the workspace's own), when one waits on it; null when none does.
   */
  blocked: { start: number; repos: readonly string[]; fromLastCommit?: boolean } | null;
  /**
   * When the planner's latest reply, written for a wake-up below Act, waits on
   * the user: its timestamp. Absent when the user spoke last, a wake is owed or
   * the planner is at work, since then the reply is not the last word (ADR-0029).
   */
  plannerWaits?: string;
}

/** What the list is derived from: nothing here is kept for it. */
export interface EscalationInput {
  /** The plan tree. */
  tasks: readonly Task[];
  /** Every task's start waits; see `planStartWaits`. */
  waits: ReadonlyMap<string, readonly StartWait[]>;
  approvals: readonly PendingApproval[];
  /** The task's latest attempt, 0 before any ran. */
  attempt: (task: Readonly<Task>) => number;
  /** An attempt of the task is live, so a runner is there to hear an answer. */
  live: (taskId: string) => boolean;
  /** What the task's waiting checkpoint asks, whole. */
  checkpoint: (taskId: string) => string | undefined;
  /** The planner above the child plan that asks answers its question, or will: it is no person's until that planner read it and left it. */
  plannerAnswers?: (taskId: string) => boolean;
  /** The planner's wake-up turn at Act that was told of this task's failure is under way. */
  withPlanner?: (taskId: string) => boolean;
  /** Why the task's live attempt's last turn failed, in its runner's words: what a wait for input follows from (ADR-0018 E1). */
  turnFailure: (taskId: string) => string | undefined;
  /** What the task's live attempt asks in what it said last: see `questionOf`. */
  question?: (taskId: string) => EscalationQuestion | undefined;
  /** Added since the user approved the plan, and left for them (ADR-0035). */
  waitsForApproval: (taskId: string) => boolean;
  /** What of the user's exclusions holds this script, read afresh (ADR-0035). */
  exclusion?: (task: Readonly<Task>) => HeldByExclusion | undefined;
  /** Queued to start with no scheduler, once what holds it clears. */
  startQueued: (taskId: string) => boolean;
  /**
   * A resolver task could be added to this task's conflict now: its landing is
   * in conflict, and no repair or resolver has it (ADR-0015). A landing git
   * refused waits like a conflict but holds none to resolve.
   */
  resolvable: (taskId: string) => boolean;
  /** Why the task is on hold. */
  holdReason: (taskId: string) => string | null | undefined;
  /** Something will run this check between rounds without being asked (ADR-0045 L5). */
  loopRunsOn: (taskId: string) => boolean;
  /** A loop or a delegated task's check carried on with no scheduler starts this task, so the run is open for it alone (ADR-0045 L5, ADR-0055 D8). */
  carried: (taskId: string) => boolean;
  run: EscalationRun;
}

/**
 * Whether a person alone can lift this start wait. Written out so that a new
 * wait fails to compile until someone decides. A task with any `false` wait is
 * left out: that wait clears by itself, or the task's cause is listed in its
 * place, and the task's turn comes after. A reverted task's hold alone outlasts
 * its dependencies (see {@link unstarted}). `start-hold` is not decided here: a
 * planner turn's hold leaves every task's wait as it found it, so the list does
 * not read it.
 */
const ONLY_A_PERSON: Record<Exclude<StartWaitKind, 'start-hold'>, boolean> = {
  started: false,
  repeating: false,
  completing: false,
  resolver: false,
  blocked: false,
  'loop-check': false,
  dependencies: false,
  queued: false,
  merging: false,
  'usage-limit': false,
  'check-running': false,
  'no-prompt': true,
  unapproved: true,
  'on-hold': true,
  'merge-gate': true,
  'by-hand': true,
};

/** The plan's rows by task id, in plan order: the list is derived on every status update, so nothing here scans it per task. */
type Rows = ReadonlyMap<string, TaskWithParent>;

const label = ({ task, ref }: Pick<TaskWithParent, 'task' | 'ref'>): string => `task ${ref} "${task.title}"`;

const RETRY: EscalationOption = { id: 'retry', label: 'Retry' };
/** Words of the person's own: to a runner that waits for them, or to a checkpoint, where they are neither its yes nor its no. */
export const REPLY: EscalationOption = { id: 'reply', label: 'Reply', note: 'required' };
const SKIP: EscalationOption = { id: 'skip', label: 'Skip', note: 'optional' };
const MERGE_ALL: EscalationOption = { id: 'merge-all', label: 'Merge all' };
/** An ops task's reverted change into a change task it then depends on, and the ops task retried behind it (ADR-0020). */
const MOVE_CHANGE: EscalationOption = { id: 'move-change', label: 'Move the change into a change task' };

const BY_HAND = 'A manual task: it is yours to do, and to mark complete.';

/** Mark complete, as the seam would take it now: an AI or script task's waits until nothing can move it on (ADR-0029). */
function completeOption(row: TaskWithParent, run: EscalationRun): EscalationOption[] {
  if (row.task.type === 'user') return [{ id: 'complete', label: 'Mark complete' }];
  if (run.advancing) return [];
  return [{ id: 'complete', label: 'Mark complete', confirm: manualOverrideConfirmation('complete', label(row)) }];
}

/** A wait of the task, before the id and task every escalation carries; `on` is what its id adds to tell it from a later one. */
type Wait = Pick<Escalation, 'kind' | 'reason' | 'options' | 'resolver' | 'heldBy' | 'question' | 'atLimit'> & { on?: string };

function askedOf(row: TaskWithParent, pending: PendingApproval, attempt: number): Escalation {
  const { task, ref } = row;
  return {
    id: `approval:${task.id}:${attempt}:${pending.id}`,
    kind: 'approval',
    task: { id: task.id, ref, title: task.title },
    ...(attempt > 0 ? { attempt } : {}),
    approval: pending.id,
    reason: `Its runner asks: ${pending.request.subject}`,
    options: [
      { id: 'allow', label: 'Allow' },
      ...(pending.request.allowForTask ? [{ id: 'allow-for-task' as const, label: 'Allow for this task' }] : []),
      { id: 'deny', label: 'Deny', note: 'optional' },
    ],
  };
}

/** What stands in front of any start of this task: the seam refuses a retry and a continue alike until it has moved. */
function inFront(row: TaskWithParent, input: EscalationInput): string[] {
  return [...new Set((input.waits.get(row.task.id) ?? []).flatMap((w) => (w.kind === 'dependencies' || w.kind === 'queued' ? w.waiting : w.kind === 'merge-gate' ? w.unmerged : w.kind === 'loop-check' ? [w.check] : [])))];
}

/** A fresh attempt, offered unless something holds any start of the task, and for a failed one only where its row offers it. */
function retry(row: TaskWithParent, input: EscalationInput): EscalationOption[] {
  if (row.task.status === 'failed' && !taskRowActions(row.task).includes('retry')) return [];
  return inFront(row, input).length === 0 ? [RETRY] : [];
}

/** What starts an ended attempt's task again: a saved session is offered beside a fresh attempt, and neither behind what holds any start. */
function startedOver(row: TaskWithParent, input: EscalationInput): EscalationOption[] {
  const retried = retry(row, input);
  return [
    ...retried,
    ...(retried.length > 0 && canContinue(row.task) ? [{ id: 'continue' as const, label: 'Continue', note: 'required' as const }] : []),
    SKIP,
    ...completeOption(row, input.run),
  ];
}

/** `reason`, naming what holds any start of the task, since no option then says so. */
function naming(row: TaskWithParent, reason: string, input: EscalationInput, rows: Rows): string {
  const behind = inFront(row, input).map((id) => rows.get(id)?.ref ?? id);
  return behind.length > 0 ? `${reason} It waits on ${behind.join(', ')}: nothing can start it again before then.` : reason;
}

/** An ended attempt's wait. */
function ended(row: TaskWithParent, reason: string, input: EscalationInput, rows: Rows): Pick<Wait, 'reason' | 'options'> {
  return { reason: naming(row, reason, input, rows), options: startedOver(row, input) };
}

/**
 * A conflict with a resolver out to it (ADR-0015). The resolver moves it on, or
 * is listed itself, its cause in its place; only a resolver nothing will start
 * leaves the conflict to say so, which a run stopped or reloaded under it does.
 */
function conflictWithResolver(row: TaskWithParent, resolverId: string, input: EscalationInput, rows: Rows): Wait | null {
  const resolver = rows.get(resolverId);
  const waiting = resolver?.task.status === 'pending' || resolver?.task.status === 'approved';
  if (!resolver || !waiting || input.run.open || input.startQueued(resolverId)) return null;
  return {
    kind: 'conflict',
    reason: naming(row, `Its conflict waits on ${label(resolver)}, added to resolve it, and nothing is starting that task.`, input, rows),
    resolver: resolverId,
    options: [{ id: 'start-resolver', label: 'Start its resolver task' }, ...retry(row, input), SKIP, ...completeOption(row, input.run)],
  };
}

/** A passed task whose landing waits. Its work is kept, and landing it starts nothing, so what holds a new start does not hold it. */
function unlanded(row: TaskWithParent, stop: LandingStop, input: EscalationInput, rows: Rows): Wait {
  const again = [...retry(row, input), SKIP, ...completeOption(row, input.run)];
  const kept = (reason: string): Wait => ({ kind: 'landing-failed', reason: naming(row, reason, input, rows), options: [{ id: 'land', label: 'Land its work' }, ...again] });
  switch (stop.cause) {
    case 'cut-short':
      // Landing again would bring back none of a write lost since.
      if (stop.later?.cause === 'lost-write') return unlanded(row, stop.later, input, rows);
      return kept('It passed, but Ordewell stopped before its work landed, and the work is kept. Land it now.');
    case 'undeclared':
      return kept(`It passed, but ${undeclaredWritesWords(stop.repos)}, so none of its work landed. The work is kept: add ${stop.repos.length === 1 ? 'it' : 'them'} to its repos, then land it.`);
    // A written run snapshot holds no kept work, and the write may be another task's: only a retry goes on.
    case 'lost-write':
      return { kind: 'landing-failed', reason: naming(row, `It passed, but ${snapshotWrittenWords(stop.repos)}, so none of its work landed. That write is gone: retry it, and it reads the run's start there.`, input, rows), options: again };
    case 'git-refused':
      return kept('It passed, but git refused to land its work, which is kept. Fix what git said, then land it.');
  }
}

/** An `awaiting_user` task, but for one that resumes by itself at its usage limit's reset or its failed turn's try. */
function awaiting(row: TaskWithParent, input: EscalationInput, rows: Rows): Wait | null {
  const { task } = row;
  const live = input.live(task.id);
  switch (task.awaitingReason) {
    case 'usage-limit': {
      if (task.resumeAt) return null;
      const reason = 'Paused on its runner\'s usage limit, with no resume scheduled.';
      // A resume goes on with the attempt the limit cut short, so what holds a new start does not hold it.
      if (canContinue(task)) return { kind: 'usage-limit', reason, options: [{ id: 'resume', label: 'Resume now', note: 'optional' }, SKIP, ...completeOption(row, input.run)] };
      return { kind: 'usage-limit', reason: naming(row, reason, input, rows), options: [...retry(row, input), SKIP, ...completeOption(row, input.run)] };
    }
    case 'turn-failed': {
      // Tried again by itself at Act; one whose try was cancelled is the user's to resume.
      if (task.resumeAt) return null;
      const reason = 'Its turn failed on an error outside the task (its provider, the network, its account or a login), with no retry scheduled.';
      if (canContinue(task)) return { kind: 'input', reason, options: [{ id: 'resume', label: 'Resume now', note: 'optional' }, SKIP, ...completeOption(row, input.run)] };
      return { kind: 'input', reason: naming(row, reason, input, rows), options: [...retry(row, input), SKIP, ...completeOption(row, input.run)] };
    }
    case 'checkpoint': {
      // Before anything of its attempt: a restart ends that and not this, and no planner answers it.
      if (task.atLimit) return { kind: 'checkpoint', atLimit: true, reason: input.checkpoint(task.id) ?? 'It reached the token limit you set for one subplanner.', options: [...LIMIT_OPTIONS] };
      if (!live) return { kind: 'checkpoint', ...ended(row, 'It stopped at a checkpoint, and no runner is left to hear an answer.', input, rows) };
      if (task.type === 'delegated' && input.plannerAnswers?.(task.id)) return null;
      const question = input.checkpoint(task.id);
      return {
        kind: 'checkpoint',
        // A subplanner's question reads as what it is: the ref says which child asks (ADR-0056 M8).
        reason: question ? `${task.type === 'delegated' ? `The child plan of ${row.ref} asks` : 'Checkpoint'}: ${question}` : 'Waiting at a checkpoint.',
        options: [{ id: 'approve', label: 'Approve' }, REPLY, { id: 'reject', label: 'Reject', note: 'optional' }, SKIP],
      };
    }
    case 'question-lost':
      return { kind: 'checkpoint', ...ended(row, `Its child plan asked a question, and Ordewell stopped before anyone answered it, so nothing is left to hear an answer${task.parkedQuestion ? `: "${task.parkedQuestion}"` : ''}. Continue it and its subplanner can ask again.`, input, rows) };
    case 'conflict': {
      const resolver = waitOf(input.waits.get(task.id) ?? [], 'resolver');
      if (resolver) return conflictWithResolver(row, resolver.resolver, input, rows);
      return {
        kind: 'conflict',
        reason: naming(row, 'Its work could not land: it conflicts with what landed before it.', input, rows),
        options: [...(input.resolvable(task.id) ? [{ id: 'resolve-conflict' as const, label: 'Add a resolver task' }] : []), ...retry(row, input), SKIP, ...completeOption(row, input.run)],
      };
    }
    case 'landing-failed': {
      const stop = landingStop(task);
      return stop ? unlanded(row, stop, input, rows) : null;
    }
    case 'files-changed':
      // At Act what its brief did not name was put back, and that change is work for a change task (ADR-0020).
      if (task.opsReverted) {
        const reverted = task.opsReverted;
        return {
          kind: 'files-changed',
          reason: naming(row, `It changed tracked files its brief does not name (${reverted.files.join(', ')}), which were put back as they were before it; their diff is kept in ${reverted.patch}. That change belongs in a change task this one depends on.`, input, rows),
          options: [MOVE_CHANGE, ...retry(row, input), SKIP, ...completeOption(row, input.run)],
        };
      }
      return { kind: 'files-changed', reason: naming(row, 'It changed tracked files in your checkout, and nothing was committed.', input, rows), options: [...retry(row, input), SKIP, ...completeOption(row, input.run)] };
    case 'input':
    case undefined:
      return live
        ? { kind: 'input', ...inputWords(task.id, input), options: [REPLY, SKIP, ...completeOption(row, input.run)] }
        : { kind: 'input', ...ended(row, 'It was waiting for your input, and no runner is left to read a reply.', input, rows) };
  }
}

/** How much of a turn's error a reason repeats: a provider's can carry a whole response body. */
const TURN_FAILURE_CLIP = 300;

/** A failed turn is what its wait is about, not what its runner said before it. */
function inputWords(taskId: string, input: EscalationInput): Pick<Wait, 'reason' | 'question'> {
  const failure = input.turnFailure(taskId);
  return { reason: inputReason(failure), ...(failure?.trim() ? {} : asking(input.question?.(taskId))) };
}

const asking = (question: EscalationQuestion | undefined): Pick<Wait, 'question'> => (question ? { question } : {});

/** A manual task's wait: the first of what is there to do, where it says more than the title above it. */
function byHand(kind: 'by-hand' | 'on-hold', row: TaskWithParent, input: EscalationInput): Wait {
  const step = firstStepOf(row.task);
  return { kind, reason: BY_HAND, ...asking(step?.ask === row.task.title.trim() && !step.whole ? undefined : step), options: completeOption(row, input.run) };
}

function inputReason(failure: string | undefined): string {
  // The runner's words, so redacted as all its text is, and before the cut, so no key is left half-shown.
  const error = failure === undefined ? undefined : redactAgentText(failure).trim();
  if (!error) return 'Waiting for your input.';
  return `Waiting for your input. Its turn failed: ${error.length > TURN_FAILURE_CLIP ? `${textHead(error, TURN_FAILURE_CLIP)}…` : error}`;
}

/**
 * A check between rounds nothing will run, after a Stop or a reload: Execute
 * goes on from here, and a start runs its next round once its body has landed
 * (ADR-0045 L5, L7), which a retry would not, starting its rounds over. What
 * holds any start of it holds a retry and a continue too, so it is named and
 * none of them is offered.
 */
function stranded(row: TaskWithParent, start: Extract<CheckStart, { kind: 'fix-unlanded' | 'next-round' }>, input: EscalationInput, rows: Rows): Wait {
  const repeating = start.wait;
  const round = `round ${repeating.round} of ${repeating.maxRounds}`;
  const refOf = (id: string) => rows.get(id)?.ref ?? id;
  const behind = inFront(row, input);
  const waitsOn = behind.map(refOf).join(', ');
  const options = startedOver(row, input);
  if (start.kind === 'next-round') {
    if (behind.length > 0) return { kind: 'failed', reason: `Its fix has landed, and its ${round} waits on ${waitsOn}: nothing runs it now. Execute the plan and the loop goes on.`, options };
    return { kind: 'failed', reason: `Its fix has landed, and nothing runs its ${round}.`, options: [{ id: 'run', label: `Start ${round}` }, ...options] };
  }
  const fix = repeating.waiting.map(refOf);
  const unlanded = `${fix.join(', ')} ${fix.length === 1 ? 'has' : 'have'} not landed`;
  const left = behind.length > 0 ? `${unlanded}, and it waits on ${waitsOn}` : `and ${unlanded}`;
  return { kind: 'failed', reason: `Its loop stopped between rounds: nothing runs it again, ${left}. Execute the plan and the loop goes on.`, options };
}

/**
 * Why a task failed: its verdict's reason, or where it never reached one (a
 * start the agent refused) the reason its attempt recorded, which is the
 * runner's words and so redacted as all its text is.
 */
function failedReason(task: Task): string {
  return task.verdict?.reason || redactAgentText(task.outputSummary?.reviewReason ?? '').trim() || 'It failed.';
}

/**
 * A failed task, but for a loop's check that is no failure yet because its
 * loop goes on (ADR-0045 L3), and one stopped by a body task that is listed in
 * its place: retrying that task is what lets the loop go on (L7), so the check
 * would be the same wait twice.
 */
function failed(row: TaskWithParent, input: EscalationInput, rows: Rows): Wait | null {
  const { task } = row;
  if (outOfRounds(task)) return { kind: 'out-of-rounds', ...ended(row, `Its loop ran out of rounds: it failed round ${loopRoundOf(task)} of ${task.loop?.maxRounds}.`, input, rows) };
  if (!betweenRounds(task)) {
    const wait: Wait = { kind: 'failed', ...ended(row, failedReason(task), input, rows) };
    return task.verdict?.modeRefusal ? withModeSwitch(row, wait, task.verdict.modeRefusal, input, rows) : wait;
  }
  const repeating = waitOf(input.waits.get(task.id) ?? [], 'repeating');
  const start = checkStart(repeating, !!repeating && input.loopRunsOn(task.id));
  if (start.kind === 'loop-runs-it') return null;
  if (start.kind !== 'own') return stranded(row, start, input, rows);
  const body = [...rows.values()].filter((r) => task.loop?.body.includes(r.task.id));
  if (body.some((r) => r.task.status === 'failed' || waitOf(input.waits.get(r.task.id) ?? [], 'blocked'))) return null;
  // A retry of the check would run it against the tree that stopped the loop and fail again at once, and a body task that did not run is no wait of its own to retry from.
  const stopped = ended(row, `Its loop stopped: ${body.map((r) => r.ref).join(', ')} did not run.`, input, rows);
  return { kind: 'failed', ...stopped, options: stopped.options.filter((o) => o.id !== 'retry' && o.id !== 'continue') };
}

/** The rows held behind `failed`'s mode refusal (ADR-0018 B2). */
function heldBehind(failed: TaskWithParent, refusal: ModeRefusal, input: EscalationInput, rows: Rows): TaskWithParent[] {
  return heldBehindRefusal({ ...failed.task, refusal }, failed.ref, [...rows.values()].map((r) => r.task), input.holdReason).map((t) => rows.get(t.id)!);
}

/**
 * A task its runner started in another mode: the mode it did start in is
 * offered first, as the user's own switch (ADR-0001), and it takes the tasks
 * held behind the same refusal along, which are listed here once rather than
 * each on its own. Only where a retry is offered, since the switch is one.
 */
function withModeSwitch(row: TaskWithParent, wait: Wait, refusal: ModeRefusal, input: EscalationInput, rows: Rows): Wait {
  const held = heldBehind(row, refusal, input, rows).map((r) => r.ref);
  const reason = held.length === 0 ? wait.reason
    : `${wait.reason} ${andList(held)} ${held.length === 1 ? 'uses' : 'use'} ${refusal.asked.label} on ${refusal.runnerLabel} too, and ${held.length === 1 ? 'waits' : 'wait'} on hold.`;
  if (!refusal.offered || !wait.options.some((o) => o.id === 'retry')) return { ...wait, reason };
  const label = held.length === 0 ? `Use ${refusal.offered.label} and retry` : `Use ${refusal.offered.label} for all ${held.length + 1} and retry`;
  return { ...wait, reason, options: [{ id: 'switch-mode', label }, ...wait.options] };
}

/** A task held behind a failed task's mode refusal, which that task's own entry lists. */
function heldForRefusal(row: TaskWithParent, input: EscalationInput, rows: Rows): boolean {
  for (const failed of rows.values()) {
    const refusal = failed.task.status === 'failed' ? failed.task.verdict?.modeRefusal : undefined;
    if (refusal && heldBehind(failed, refusal, input, rows).some((r) => r.task.id === row.task.id)) return true;
  }
  return false;
}

/** Merge all as the user is offered it: with what it would carry past its check (ADR-0055 D9) and the ops tasks it would go beside (ADR-0020) named, when there are any. */
function mergeOption({ run }: EscalationInput): EscalationOption {
  const asks = [
    ...(run.mergeHold.length > 0 ? [mergePastChecksConfirmation(run.mergeHold)] : []),
    ...(run.opsInCheckout.length > 0 ? [mergeBesideOpsConfirmation(run.opsInCheckout)] : []),
  ];
  return asks.length === 0 ? MERGE_ALL : { ...MERGE_ALL, confirm: asks.join(' ') };
}

/** A task not started that only a person can start, once a run is there for it to be late for. */
function unstarted(row: TaskWithParent, input: EscalationInput, rows: Rows): Wait | null {
  const { task } = row;
  const waits = input.waits.get(task.id) ?? [];
  const carried = input.carried(task.id);
  // A reverted task's hold outlasts its dependencies and its loop's check: a chain revert leaves each task behind the one before it, and only the user lifts any of those holds (ADR-0054).
  const reverted = task.reverted && waitOf(waits, 'on-hold');
  const check = waitOf(waits, 'loop-check')?.check;
  const behind = reverted ? [...waitOf(waits, 'blocked')?.failed ?? [], ...(check ? [check] : []), ...waitOf(waits, 'dependencies')?.waiting ?? []] : [];
  const exclusion = waitOf(waits, 'unapproved') && input.exclusion?.(task);
  const excluded = exclusion ? exclusionWords(exclusion) : '';
  // A reverted task waits for the user's decision however the run stands: it is reverted before Merge all, usually after the last task landed (ADR-0054).
  if (!(input.run.open || carried || task.reverted) || waits.some((w) => w.kind !== 'start-hold' && !ONLY_A_PERSON[w.kind] && !(reverted && (w.kind === 'blocked' || w.kind === 'loop-check' || w.kind === 'dependencies')))) return null;
  // In a plan nobody has approved yet nothing is theirs to start, but what a loop carried on waits on, and a manual task needs no approval to be done.
  if (waitOf(waits, 'unapproved') && task.type !== 'user' && !carried && !input.waitsForApproval(task.id)) return null;
  if (waitOf(waits, 'no-prompt')) {
    return { kind: 'no-prompt', reason: task.type === 'script' ? 'It has no body to run.' : 'It has no prompt, so there is nothing to run.', options: [SKIP] };
  }
  if (waitOf(waits, 'on-hold')) {
    if (heldForRefusal(row, input, rows)) return null;
    // No runner starts a user task, so its hold is the wait for it to be done.
    if (task.type === 'user') return byHand('on-hold', row, input);
    // The seam refuses a retry until they have finished; a force start goes past a failure, and queues behind what has yet to run.
    if (behind.length > 0) {
      const refs = behind.map((id) => rows.get(id)?.ref ?? id);
      return {
        kind: 'on-hold',
        reason: holdLabel(`reverted, and it depends on ${refs.join(', ')}; force start it, or retry it once ${refs.length === 1 ? 'that has' : 'they have'} finished`),
        options: [{ id: 'force-start', label: 'Force start' }],
      };
    }
    return {
      kind: 'on-hold',
      reason: `${holdLabel(input.holdReason(task.id) ?? 'start it again')}${excluded && `.\n${excluded}`}`,
      options: [RETRY, { id: 'force-start', label: 'Force start' }],
    };
  }
  const gate = waitOf(waits, 'merge-gate');
  // Automatic merging merges only for an approved task: one added since the run waits for the user's Start first.
  const startFirst = input.run.autoMerges && !!waitOf(waits, 'unapproved') && task.type !== 'user';
  if (gate && !startFirst) {
    if (input.run.autoMerges && !heldByOps(input.run)) return null;
    const refs = gate.unmerged.map((id) => rows.get(id)?.ref ?? id);
    return {
      kind: 'merge-gate',
      on: attemptsDigest(gate.unmerged, input, rows),
      reason: `Waits for Merge all: the work of ${refs.join(', ')} is not merged into ${branchWords(input.run.inChildPlan)} yet.${mergeWaitNote(input.run)}${excluded && ` ${excluded}`}`,
      ...heldBy(input.run),
      options: [
        mergeOption(input),
        ...(task.type === 'user' ? completeOption(row, input.run) : [{ id: 'force-start' as const, label: 'Force start', confirm: `${pastGateConfirmation(refs, 'It')}${excluded && ` ${excluded}`}` }]),
      ],
    };
  }
  if (task.type === 'user') return waitOf(waits, 'by-hand') ? byHand('by-hand', row, input) : null;
  if (waitOf(waits, 'unapproved')) {
    const merges = gate ? ' Automatic merging then merges the work it waits on.' : '';
    const held = startHeld(row, input, rows);
    if (excluded) return { kind: 'unapproved', reason: `${excluded}${merges}`, options: [{ id: 'run', label: 'Start' }] };
    if (held.by === 'script') return { kind: 'unapproved', reason: `It is ready, and waits for you to start it.${merges}`, options: [{ id: 'run', label: 'Start' }] };
    return { kind: 'unapproved', reason: held.by === 'added' ? `Added since you ran the plan, so it waits for you to start it.${merges}` : held.by === 'delegated' ? 'Its delegated task has ended, and it waits for you to start it.' : 'Its loop is carried on, and waits for you to start it.', options: [{ id: 'run', label: 'Start' }] };
  }
  return null;
}

/** Why a task outside the approval record waits for the user's Start, where no exclusion of theirs holds it: added since the run, or carried on with no scheduler by its loop or the delegated task it follows. */
function startHeld(row: TaskWithParent, input: EscalationInput, rows: Rows): StartHeld {
  if (input.waitsForApproval(row.task.id)) return { by: row.task.type === 'script' ? 'script' : 'added' };
  const delegated = row.task.dependencies.map((id) => rows.get(id)).find((dep) => dep?.task.type === 'delegated');
  return delegated ? { by: 'delegated', delegated: delegated.ref } : { by: 'loop' };
}

/** What a script nobody approved runs, on any card that could start it. */
function unapprovedScript({ task }: TaskWithParent, input: EscalationInput): Pick<Escalation, 'script'> {
  const body = waitOf(input.waits.get(task.id) ?? [], 'unapproved') ? scriptBodyOf(task) : null;
  return body ? { script: scriptLines(body) } : {};
}

function waitOfTask(row: TaskWithParent, input: EscalationInput, rows: Rows): Wait | null {
  switch (row.task.status) {
    case 'awaiting_user': return awaiting(row, input, rows);
    case 'failed': return failed(row, input, rows);
    case 'pending':
    case 'approved': return unstarted(row, input, rows);
    default: return null;
  }
}

function ofTask(row: TaskWithParent, input: EscalationInput, rows: Rows, redone: ReadonlySet<string>): Escalation[] {
  const { task, ref } = row;
  const requests = input.approvals.filter(({ request }) => isRunnerApproval(request) && request.taskId === task.id);
  // The planner linked a task to redo it, and that task is running or ready to start: its wait is that task's to end. A live runner's request still asks.
  const wait = redone.has(task.id) ? null : waitOfTask(row, input, rows);
  // After a reload the attempt comes off the task's log directory, so a task nothing waits on does not ask.
  if (!wait && requests.length === 0) return [];
  const attempt = input.attempt(task);
  const asked = requests.map((pending) => askedOf(row, pending, attempt));
  if (!wait) return asked;
  return [...asked, {
    id: [wait.kind, task.id, attempt, ...(wait.on ? [wait.on] : []), ...(task.waitsEnded ? [task.waitsEnded] : [])].join(':'),
    kind: wait.kind,
    task: { id: task.id, ref, title: task.title },
    ...(attempt > 0 ? { attempt } : {}),
    ...(wait.resolver ? { resolver: wait.resolver } : {}),
    ...(wait.heldBy ? { heldBy: wait.heldBy } : {}),
    ...((wait.kind === 'failed' || wait.kind === 'out-of-rounds') && input.withPlanner?.(task.id) ? { withPlanner: true as const } : {}),
    reason: wait.reason,
    ...(wait.atLimit ? { atLimit: true as const } : {}),
    ...asking(wait.question),
    ...unapprovedScript(row, input),
    options: wait.options,
  }];
}

/**
 * A merge's wait is told apart by the attempts it would merge. A digest, because
 * a long run's attempts would not fit the capped id the notify command is handed.
 */
function attemptsDigest(taskIds: readonly string[], input: EscalationInput, rows: Rows): string {
  const attempts = taskIds.map((taskId) => {
    const row = rows.get(taskId);
    return `${taskId}:${row ? input.attempt(row.task) : 0}`;
  });
  return createHash('sha256').update(String(attempts)).digest('hex').slice(0, 12);
}

/** Why a dirty tree turned a start away. `repos` names a group's; with the last commit to start from, uncommitted changes keep no task out of a worktree. */
export function dirtyStartReason(repos: readonly string[], fromLastCommit?: boolean): string {
  const where = repos.length > 0 ? ` in ${repos.join(', ')}` : '';
  return fromLastCommit
    ? `You have uncommitted changes${where}.`
    : `Tracked files have uncommitted changes${where}, so tasks cannot run in isolated worktrees.`;
}

/**
 * Everything that will not move without a person (ADR-0053), in the order of
 * what stops the most first: a run that cannot start, then the plan's tasks in
 * order, then the work waiting to be merged, then a planner reply waiting on
 * its answer. Pure and derived, as `planBlocks` and `startWaits` are: nothing
 * is stored, so nothing has to be cleared, and it survives a reload as the
 * waits it reads do.
 */
export function escalations(input: EscalationInput): Escalation[] {
  const rows: Rows = new Map(flattenTasksWithParents(input.tasks).map((row) => [row.task.id, row]));
  const redone = hiddenTargets([...rows.values()].map((row) => row.task), input.waits);
  const tasks = [...rows.values()].flatMap((row) => ofTask(row, input, rows, redone));
  const { run } = input;
  const named = run.blocked?.repos.filter((repo) => repo !== '.') ?? [];
  const blocked: Escalation[] = run.blocked === null ? [] : [{
    id: `blocked-run:${run.blocked.start}`,
    kind: 'blocked-run',
    reason: dirtyStartReason(named, run.blocked.fromLastCommit),
    repos: [...run.blocked.repos],
    options: [
      ...(run.blocked.fromLastCommit ? [{ id: 'from-last-commit' as const, label: 'Start from my last commit' }] : []),
      { id: 'run-without-isolation', label: 'Run without isolation' },
    ],
  }];
  // A gate's own escalation offers the same Merge all, and work still moving may land more.
  const mergeOwed = run.merge && !run.merging && !run.mergesAtClose && !run.advancing && !tasks.some((e) => e.kind === 'merge-gate');
  const merge: Escalation[] = !mergeOwed ? [] : [{
    id: `merge-all:${run.id ?? ''}:${attemptsDigest(run.merge?.landed.map((t) => t.taskId) ?? [], input, rows)}`,
    kind: 'merge-all',
    reason: `The run's landed work waits for Merge all: ${run.merge?.landed.map((t) => rows.get(t.taskId)?.ref ?? t.taskId).join(', ')}.${mergeWaitNote(run)}`,
    ...heldBy(run),
    options: [mergeOption(input)],
  }];
  // Below Act no one but the user answers the planner, so a run with nothing left to move ends on its reply (ADR-0029).
  const planner: Escalation[] = run.plannerWaits === undefined || run.advancing ? [] : [{
    id: `planner:${run.plannerWaits}`,
    kind: 'planner',
    reason: 'The planner waits on you: its last reply, to a run update, asks what comes next. Reply to the planner to continue.',
    options: [],
  }];
  return withGuides([...blocked, ...tasks, ...merge, ...planner], input, rows);
}

/** Each escalation with its plain-words guide (#505), from the facts the list already holds. */
function withGuides(list: Escalation[], input: EscalationInput, rows: Rows): Escalation[] {
  if (list.length === 0) return list;
  const refOf = (id: string) => rows.get(id)?.ref ?? id;
  // Built once per list, not per entry: the list is derived on every status update.
  const dependents = new Map<string, string[]>();
  const behind = new Map<string, string[]>();
  const heldElsewhere = new Map<string, string[]>();
  const unfinished = (id: string) => { const status = rows.get(id)?.task.status; return status !== 'completed' && status !== 'skipped'; };
  for (const { task, ref } of rows.values()) {
    for (const dep of task.dependencies) {
      dependents.set(dep, [...dependents.get(dep) ?? [], ref]);
      behind.set(dep, [...behind.get(dep) ?? [], task.id]);
      if (task.dependencies.some((other) => other !== dep && unfinished(other))) heldElsewhere.set(dep, [...heldElsewhere.get(dep) ?? [], ref]);
    }
  }
  const waits = (id: string) => { const status = rows.get(id)?.task.status; return status === 'pending' || status === 'approved'; };
  /** Every task behind this one that has not started, each counted once: one forced past it waits on nothing. */
  const waiting = (id: string): number => {
    const found = new Set<string>();
    const walk = (from: string): void => {
      for (const next of behind.get(from) ?? []) {
        if (found.has(next) || !waits(next)) continue;
        found.add(next);
        walk(next);
      }
    };
    walk(id);
    return found.size;
  };
  return list.map((escalation) => {
    const row = escalation.task ? rows.get(escalation.task.id) : undefined;
    const guide = escalationGuide(escalation, {
      run: input.run,
      dependents: row ? dependents.get(row.task.id) ?? [] : [],
      heldElsewhere: row ? heldElsewhere.get(row.task.id) ?? [] : [],
      waiting: row ? waiting(row.task.id) : 0,
      waitsOn: row ? inFront(row, input).map(refOf) : [],
      carried: row ? input.carried(row.task.id) : false,
      ...(row && escalation.kind === 'unapproved' ? { startHeld: startHeld(row, input, rows) } : {}),
      ...(escalation.script !== undefined && row ? { exclusion: input.exclusion?.(row.task) } : {}),
      ...(row ? { ref: row.ref, byHand: row.task.type === 'user', repeatsEffect: row.task.type === 'script' || runsAsOps(row.task), delegated: row.task.type === 'delegated' } : {}),
      ...(escalation.resolver ? { resolver: refOf(escalation.resolver) } : {}),
    });
    return { ...escalation, guide };
  });
}

/** An automatic merge never goes beside work in the user's checkout, so theirs is the only merge until it ends (ADR-0020). */
function heldByOps(run: EscalationRun): boolean {
  return run.autoMerges && run.opsInCheckout.length > 0;
}

/** Why the automatic merge is held back and that it goes ahead by itself, as a sentence to append; empty when nothing holds it. */
function mergeWaitNote(run: EscalationRun): string {
  if (heldByOps(run)) return ` Automatic merging waits for ${andList(run.opsInCheckout)}, which ${run.opsInCheckout.length === 1 ? 'runs' : 'run'} in ${checkoutWords(run.inChildPlan)}.`;
  const wait = run.mergeWait;
  if (!wait) return '';
  if (wait.stop.repairedBy) return ` It met a conflict, which "${wait.stop.repairedBy.title}" repairs: it merges by itself once that has landed.`;
  if (!wait.byItself) return ` Automatic merging stopped: ${stoppedForYou(wait.stop, run.inChildPlan)}. ${retriesWhen(wait.stop, run.inChildPlan)}.`;
  return wait.blocked.length > 0 ? ` It is held back because ${blockNotices(wait.blocked, run.inChildPlan).join('; ')}; Ordewell looks again by itself and merges once that clears.` : '';
}

/** The blocks the user's checkout holds a merge back with, as an escalation's own field; nothing when none does. */
function heldBy(run: EscalationRun): Pick<Escalation, 'heldBy'> {
  const wait = run.mergeWait;
  return wait?.byItself && wait.blocked.length > 0 ? { heldBy: [...wait.blocked] } : {};
}

/** What a chosen option comes to: a command at the seam, or a Session operation that has none. */
export type EscalationAct =
  | { kind: 'command'; command: ExecutionCommand }
  | { kind: 'resolve-conflict'; task: string }
  | { kind: 'continue-run'; how: BlockedRunAnswer }
  | { kind: 'switch-mode'; task: string }
  | { kind: 'move-change'; task: string };

/**
 * The existing command behind an option, so each check it has still applies.
 * A surface offering Mark complete asked first, and the seam only hears of it
 * with the user's yes: `answerEscalation` holds back an option that needs one.
 */
export function escalationAct(escalation: Escalation, option: EscalationOptionId, note?: string, raiseTokens?: number): EscalationAct {
  const task = escalation.task?.id ?? '';
  const command = (issued: ExecutionCommand): EscalationAct => ({ kind: 'command', command: issued });
  const request = { command: 'answer_approval', task, ...(escalation.approval ? { approval: escalation.approval } : {}) } as const;
  const said = note?.trim() ? note : undefined;
  switch (option) {
    case 'allow': return command({ ...request, answer: 'allow' });
    case 'allow-for-task': return command({ ...request, answer: 'allowForTask' });
    case 'deny': return command({ ...request, answer: 'deny', ...(said ? { note: said } : {}) });
    case 'approve': return command(checkpointCommand(task, 'approve', { raiseTokens }));
    case 'reject': return command(checkpointCommand(task, 'reject', { reason: said }));
    case 'reply': return command(escalation.kind === 'checkpoint' ? checkpointCommand(task, 'reply', { reason: said }) : { command: 'message_task', task, text: note ?? '' });
    case 'resume':
    case 'continue': return command({ command: 'retry_task', task, from: 'session', ...(said ? { message: said } : {}) });
    case 'land': return command({ command: 'retry_task', task, from: 'session' });
    case 'retry': return command({ command: 'retry_task', task, from: 'fresh' });
    case 'run': return command({ command: 'run_task', task });
    case 'force-start': return command({ command: 'force_start', task });
    case 'skip': return command({ command: 'skip_task', task, ...(said ? { reason: said } : {}) });
    case 'complete': return command({ command: 'mark_complete', task, confirmed: true });
    // The option carries its checks' and its ops tasks' confirmation, so reaching here is the yes the seam asks for (ADR-0055 D9, ADR-0020).
    case 'merge-all': return command({ command: 'merge_all', pastChecks: true, besideOps: true });
    case 'resolve-conflict': return { kind: 'resolve-conflict', task };
    case 'start-resolver': return command({ command: 'run_task', task: escalation.resolver ?? '' });
    case 'from-last-commit': return { kind: 'continue-run', how: 'last-commit' };
    case 'run-without-isolation': return { kind: 'continue-run', how: 'shared' };
    // A plan edit and retries, with no one command behind them: the Session carries it out as the user's.
    case 'switch-mode': return { kind: 'switch-mode', task };
    case 'move-change': return { kind: 'move-change', task };
  }
}
