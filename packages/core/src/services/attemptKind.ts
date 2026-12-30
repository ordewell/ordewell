import type { PreviousWork } from '../interfaces/IWorktreeIsolation';
import type { RunnerId, Task, TaskSkillSnapshot } from '../models/Task';
import type { StoredHandoff } from '../models/Handoff';
import { betweenRounds, loopRoundOf } from '../models/Loop';
import type { LeaseWorkspaceIntent } from './executionLease';
import type { RepairAttempt } from './Landing';
import { joinPromptParts, type PromptPart } from '../models/PromptPart';
import { composePromptParts, composeContinuationPrompt, continuedWorkNote, LOOP_VERDICT_REMINDER, READ_ONLY_CONTINUED_NOTE, type LandingBeside } from './promptAugment';
import { isStanding } from './compactionReminder';
import type { InstallGuard } from './sharedInstall';
import type { TurnFile } from './harness/turnFiles';

/** A continue the user asked for: their message, and the runner session it resumes (ADR-0018, K1). */
export interface Continuation {
  message: string;
  resumeSessionId: string;
}

/** A continue that became a fresh start: the runner whose session could not be continued, and what the continue asked. */
interface StartedAfresh {
  readonly from: RunnerId;
  readonly asked: string;
}

/**
 * What one attempt of a task is. Everything that differs between attempts —
 * where it runs, what it is told, whether its tree is checked, whether it
 * keeps Merge all out — is read from this, never from loose flags.
 *
 * - `change`: a change task's attempt, in its worktree when the run isolates.
 * - `readOnly`: a read-only task's attempt (ADR-0046), in a worktree of its
 *   own when the run isolates, which is thrown away whatever it changed:
 *   it lands nothing, and its report is all that comes back.
 * - `ops`: an ops task's attempt, from the workspace root (ADR-0020). A
 *   script task's attempt is one too (ADR-0035), though it is told nothing:
 *   it runs its body, with no runner or prompt.
 * - `outside`: the attempt of a script task that works outside the checkout
 *   (ADR-0020), from a scratch folder of its own: it holds no merge, decides
 *   no isolation and has no tree to check.
 * - `repair`: a conflict repair, in the worktree kept for it (ADR-0015).
 * - `continuation`: the task's saved runner session resumed with the user's
 *   message (ADR-0018), running where the task it continues runs; `work`
 *   is what the task is.
 * - `carryOver`: a change task paused on `from`'s usage limit and moved to
 *   another runner (ADR-0018, U1). A fresh session — none can cross runners —
 *   in a worktree that starts from the paused attempt's work. Also a parked
 *   task whose runner left no session it can resume (ADR-0074): `parked` is
 *   what it is told of the work it waited for. Also a continue whose runner
 *   cannot take the session up ({@link startedAfresh}): `asked` is its
 *   message. And a retry of a task whose
 *   landing stopped on the `undeclared` repos it wrote, once its repos
 *   include them (ADR-0014), or once it is moved to another runner: then
 *   `stillUndeclared` names those its repos still do not include.
 * - `delegated`: a delegated task's attempt, a child plan in its worktree
 *   (ADR-0055 D3). `readOnly` lands nothing, and its worktree goes as a
 *   read-only task's does.
 */
export type AttemptKind =
  | { readonly kind: 'change' }
  | { readonly kind: 'readOnly'; readonly afresh?: StartedAfresh }
  | { readonly kind: 'ops'; readonly afresh?: StartedAfresh }
  | { readonly kind: 'outside'; readonly afresh?: StartedAfresh }
  | { readonly kind: 'repair'; readonly repair: RepairAttempt }
  | ({ readonly kind: 'continuation'; readonly work: TaskWork } & Readonly<Continuation>)
  | { readonly kind: 'carryOver'; readonly from: RunnerId; readonly parked?: string; readonly asked?: string; readonly undeclared?: readonly string[]; readonly stillUndeclared?: readonly string[] }
  | { readonly kind: 'delegated'; readonly readOnly: boolean };

/**
 * What a task's work is, whichever attempt does it: a change that lands, an
 * ops task's effects from the checkout (ADR-0020) or from outside it, a
 * read-only task's, which lands nothing (ADR-0046), or a child plan's
 * (ADR-0055), which lands unless it is read-only.
 */
export type TaskWork = 'change' | 'ops' | 'outside' | 'readOnly' | 'delegated' | 'delegatedReadOnly';

/**
 * The kind of an attempt about to start, from what its task's work is and
 * what it is owed. Without a repair, a continue or a carry-over it is the
 * kind of a fresh attempt. A repair outranks the ops mark: its work already
 * sits in a kept worktree, waiting to land. An ops task carries nothing over,
 * as its work is never in a worktree, and neither does a read-only task,
 * whose worktree was thrown away.
 */
export function classifyAttempt(
  work: TaskWork,
  owed: { repair?: RepairAttempt | null; continuation?: Continuation | null; carriedFrom?: RunnerId | null; parked?: { from: RunnerId; message: string } | null; undeclared?: readonly string[] | null; stillUndeclared?: readonly string[] | null } = {},
): AttemptKind {
  if (owed.continuation) return { kind: 'continuation', work, ...owed.continuation };
  if (owed.repair) return { kind: 'repair', repair: owed.repair };
  if (work === 'delegated' || work === 'delegatedReadOnly') return { kind: 'delegated', readOnly: work === 'delegatedReadOnly' };
  if (work !== 'change') return { kind: work };
  if (owed.carriedFrom) {
    return { kind: 'carryOver', from: owed.carriedFrom, ...(owed.parked ? { parked: owed.parked.message } : {}), ...(owed.undeclared?.length ? { undeclared: owed.undeclared, ...(owed.stillUndeclared?.length ? { stillUndeclared: owed.stillUndeclared } : {}) } : {}) };
  }
  return owed.parked ? { kind: 'carryOver', from: owed.parked.from, parked: owed.parked.message } : { kind: 'change' };
}

/**
 * What a continue becomes where its runner cannot take the saved session up
 * (ADR-0018 K1): a fresh session given the task's prompt and what the continue
 * asked, and for a change the files the earlier attempt left, restored where
 * it runs as the continue would have had them. Null for a delegated task,
 * whose child is reopened rather than resumed.
 */
export function startedAfresh(kind: AttemptKind, from: RunnerId): AttemptKind | null {
  if (kind.kind !== 'continuation' || kind.work === 'delegated' || kind.work === 'delegatedReadOnly') return null;
  if (kind.work === 'change') return { kind: 'carryOver', from, asked: kind.message };
  return { kind: kind.work, afresh: { from, asked: kind.message } };
}

/**
 * Whether this is the repair of a delegated task (ADR-0055 D14): a plain
 * runner, on a task whose saved session is its child's and whose handoff is its
 * subplanner's report, neither of which that runner's attempt replaces.
 */
export function repairsChild(task: Pick<Task, 'type'> | undefined, kind: AttemptKind): boolean {
  return kind.kind === 'repair' && task?.type === 'delegated';
}

/** What an attempt leaves of the task's last handoff as it writes its own outcome: nothing, unless it {@link repairsChild}. */
export function handoffKept(task: Pick<Task, 'type' | 'handoff'> | undefined, kind: AttemptKind): Task['handoff'] {
  return repairsChild(task, kind) ? task?.handoff : undefined;
}

/** An ops task's attempt, fresh or continued, acts from the user's checkout (ADR-0020). */
function inCheckout(kind: AttemptKind): boolean {
  return kind.kind === 'ops' || (kind.kind === 'continuation' && kind.work === 'ops');
}

/** A script task's attempt that works outside the checkout (ADR-0020), in a scratch folder of its own. */
export function outsideCheckout(kind: AttemptKind): boolean {
  return kind.kind === 'outside' || (kind.kind === 'continuation' && kind.work === 'outside');
}

/**
 * Whether the attempt lands nothing (ADR-0046): a read-only task's, fresh or
 * continued. Its worktree goes whatever it changed, and its report is its result.
 */
export function landsNothing(kind: AttemptKind): boolean {
  if (kind.kind === 'delegated') return kind.readOnly;
  return kind.kind === 'readOnly' || (kind.kind === 'continuation' && (kind.work === 'readOnly' || kind.work === 'delegatedReadOnly'));
}

/**
 * Whether the attempt's runner is told to write the commit message its work
 * lands with (ADR-0047): a change task's, fresh, continued or carried over.
 * Ops and read-only work commits nothing, and a repair resolves a merge.
 */
export function writesCommit(kind: AttemptKind): boolean {
  if (kind.kind === 'delegated') return !kind.readOnly;
  return kind.kind === 'change' || kind.kind === 'carryOver' || (kind.kind === 'continuation' && (kind.work === 'change' || kind.work === 'delegated'));
}

/**
 * Merge all holds for ops work (ADR-0020): the merge rewrites the checkout an
 * ops attempt acts from, and it is the one collision the planner cannot order,
 * because the merge is the user's. Both sides read this: an attempt it holds
 * does not start while a merge is under way, and a merge does not start while
 * one runs, unless the user confirms it, knowing where the task works. Work
 * outside the checkout is not held: a merge does not touch it.
 */
export function mergeExcludes(kind: AttemptKind): boolean {
  return inCheckout(kind);
}

/**
 * Whether starting the attempt makes the run decide whether it isolates
 * (ADR-0020). Work in the checkout needs no worktree, so a run of only ops
 * tasks never asks and is never blocked by a dirty tree. Nor does work
 * outside the checkout.
 */
export function decidesIsolation(kind: AttemptKind): boolean {
  return !inCheckout(kind) && !outsideCheckout(kind);
}

/**
 * Whether the attempt's launch is held for repository configuration that
 * differs from where its run started (ADR-0028). A script has no runner to
 * load any, and a read-only attempt withholds project configuration
 * (ADR-0046), so neither is checked.
 */
export function checksConfig(kind: AttemptKind, script: boolean): boolean {
  return !script && !landsNothing(kind);
}

/**
 * Whether a person's own start of the attempt, as it decides its run, takes
 * on the configuration a run from their branch holds (ADR-0028): one in a
 * worktree whose launch {@link checksConfig}. An ops task's decides nothing,
 * and a script's or a read-only task's would load none, so none of those
 * replaces a run.
 */
export function consentsToConfig(kind: AttemptKind, script: boolean): boolean {
  return decidesIsolation(kind) && checksConfig(kind, script);
}

/**
 * Whether the attempt is given its task's skills: one in a fresh session is.
 * A repair resolves a merge, not the task's work; a continue resumes a
 * session that already holds them.
 */
export function takesSkills(kind: AttemptKind): boolean {
  return kind.kind === 'change' || kind.kind === 'readOnly' || kind.kind === 'ops' || kind.kind === 'carryOver';
}

/**
 * Whether the workspace's tracked files are compared from the attempt's start
 * to its end (ADR-0020). A runner in the checkout cannot be stopped from
 * writing, only caught.
 */
export function checksTree(kind: AttemptKind): boolean {
  return inCheckout(kind);
}

/**
 * Where an attempt runs: the workspace root for work in the checkout, the
 * worktree kept for a repair, a fresh throwaway one for work that lands
 * nothing, else wherever the run puts a change, restoring the previous
 * attempt's work for a continue and a carry-over. What a lease opens
 * (ADR-0059): the kind is resolved here, before a backend sees it.
 */
export function attemptWorkspace(kind: AttemptKind): LeaseWorkspaceIntent {
  // Work outside the checkout opens it too, for the variables it runs with and a container's copy: on this host it runs from a scratch folder.
  if (inCheckout(kind) || outsideCheckout(kind)) return { kind: 'checkout' };
  if (kind.kind === 'repair') return { kind: 'worktree', intent: 'repair' };
  // A child's code root, which a Continue reopens whether or not it lands (ADR-0055 D17).
  if (kind.kind === 'continuation' && kind.work === 'delegatedReadOnly') return { kind: 'worktree', intent: 'restore' };
  if (landsNothing(kind)) return { kind: 'worktree', intent: 'readOnly' };
  return { kind: 'worktree', intent: kind.kind === 'continuation' || kind.kind === 'carryOver' ? 'restore' : 'fresh' };
}

/** What an attempt's prompt is built from. The callbacks are read only for the kinds that need them. */
export interface AttemptPromptSources {
  task: Task;
  plan: readonly Task[];
  /** What became of the previous attempt's work where this one runs; absent in the checkout. */
  previousWork?: PreviousWork;
  /** The task's skills, resolved where the attempt runs; a repair and a continue are given none. */
  skills: readonly TaskSkillSnapshot[];
  /** What a repair is asked to do; read once its worktree has been reopened. */
  repairPrompt: (task: Task) => string;
  /** What an ops task's last attempt did. */
  previousAttempt: (taskId: string) => string | undefined;
  /** The last attempt's authored handoff, read before this attempt opens its log. */
  previousHandoff: (taskId: string) => StoredHandoff | undefined;
  /** The legacy report captured while the check was between rounds, before repeat cleared it. */
  previousRound?: { round: number; report?: string };
  /** Where work landing beside a change in an isolated run is found, when any may land while it runs. */
  beside?: LandingBeside;
  /** The run is at Act: its runner's requests are decided with nobody asked (ADR-0029). */
  actsForUser?: boolean;
  /** The installed dependencies the attempt can reach, the user's (ADR-0013); a continue was told at its start. */
  installs?: InstallGuard;
  /** The repositories the attempt only reads, as snapshots (ADR-0014). */
  snapshots?: readonly string[];
  /** The files the task was handed, where the session keeps them; a repair and a continue are not told them again. */
  files?: readonly TurnFile[];
  /** Those of them the session no longer holds, told as removed, alike. */
  removedFiles?: readonly TurnFile[];
}

/**
 * The prompt an attempt is spawned with. Every kind goes through the same
 * augmenting; how it ends, through `task_complete`, is the runner's
 * instructions (`TASK_COMPLETION_CONTRACT`) for every kind alike, so the
 * verdict is watched for unchanged.
 */
export function attemptPrompt(kind: AttemptKind, src: AttemptPromptSources): string {
  return composeAttemptPrompt(kind, src).prompt;
}

/**
 * The rules that hold for the whole attempt, whatever it is asked (ADR-0018
 * C2), as text for its runner's instructions. Every attempt with a runner has
 * them, a continue too: its new process is told its instructions afresh. A
 * check's verdict rule is in its first message in full, and here in one line.
 */
export function standingRules(kind: AttemptKind, src: Pick<AttemptPromptSources, 'task' | 'actsForUser' | 'installs' | 'snapshots' | 'beside'>): string {
  if (kind.kind === 'delegated' || kind.kind === 'outside' || (kind.kind === 'continuation' && (kind.work === 'delegated' || kind.work === 'delegatedReadOnly'))) return '';
  const rules = composePromptParts({ ...src.task, prompt: '', loop: undefined, retryNote: undefined, dependencies: [] }, [], {
    ...(src.actsForUser ? { actsForUser: true } : {}),
    ...(src.installs ? { installs: src.installs } : {}),
    ...(src.snapshots?.length ? { snapshots: src.snapshots } : {}),
    ...(src.beside && writesCommit(kind) ? { beside: src.beside } : {}),
    ...(landsNothing(kind) ? { readOnly: true } : {}),
  }).filter(isStanding).map((part) => part.text);
  const check = kind.kind !== 'repair' && src.task.type === 'ai' && src.task.loop !== undefined;
  return [...rules, ...(check ? [LOOP_VERDICT_REMINDER] : [])].join('\n\n');
}

/**
 * {@link attemptPrompt}, with the parts it is joined from when it is a task's
 * first message. A continue's message and a subplanner's goal are one text,
 * so they have none.
 */
export function composeAttemptPrompt(kind: AttemptKind, src: AttemptPromptSources): { prompt: string; parts?: PromptPart[] } {
  const { task, plan } = src;
  // At spawn the check is already in progress: repeat counted the round on
  // after betweenRounds held, and cleared the previous verdict and report.
  const between = betweenRounds(task);
  const round = loopRoundOf(task) + (between ? 1 : 0);
  // Round 1 is given its number too: the check is told on every round that its status is the verdict (ADR-0045 L2).
  const loop = task.type === 'ai' && task.loop && takesSkills(kind)
    ? round > 1
      ? {
        round,
        previousHandoff: src.previousHandoff(task.id),
        previousReport: between ? task.outputSummary?.report : src.previousRound?.round === round - 1 ? src.previousRound.report : undefined,
      }
      : { round }
    : undefined;
  const composed = (parts: PromptPart[]) => ({ prompt: joinPromptParts(parts), parts });
  // Told to every kind with a first message: what Act allows, whose install it can reach, and which repositories it only reads.
  const every = { ...(src.actsForUser ? { actsForUser: true } : {}), ...(src.installs ? { installs: src.installs } : {}), ...(src.snapshots?.length ? { snapshots: src.snapshots } : {}) };
  // Under the task's own brief, which a repair's merge replaces.
  const files = { ...(src.files?.length ? { files: src.files } : {}), ...(src.removedFiles?.length ? { removedFiles: src.removedFiles } : {}) };
  switch (kind.kind) {
    case 'continuation': {
      const where = kind.work === 'readOnly' ? READ_ONLY_CONTINUED_NOTE : continuedWorkNote(src.previousWork);
      return { prompt: composeContinuationPrompt(task, `${kind.message}\n\n${where}`, { ops: kind.work === 'ops' }) };
    }
    case 'repair':
      // A merge to resolve is not the task's own work, so its skills do not
      // apply, nor a check's verdict rule: the repair confirms no problem.
      return composed(composePromptParts({ ...task, prompt: src.repairPrompt(task), loop: undefined, retryNote: undefined }, plan, every));
    case 'outside':
    case 'ops':
      // Its effects outlive a failed attempt and are never rolled back, so
      // the next one is told what the last one did.
      return composed(composePromptParts(task, plan, { skills: src.skills, previousAttempt: src.previousAttempt(task.id), ...(kind.afresh ? { carriedOver: { ...kind.afresh, noFiles: true } } : {}), loop, ...every, ...files }));
    case 'change':
      return composed(composePromptParts(task, plan, { skills: src.skills, loop, ...(src.beside ? { beside: src.beside } : {}), ...every, ...files }));
    case 'readOnly':
      return composed(composePromptParts(task, plan, { skills: src.skills, ...(kind.afresh ? { carriedOver: { ...kind.afresh, noFiles: true } } : {}), loop, readOnly: true, ...every, ...files }));
    case 'carryOver':
      return composed(composePromptParts(task, plan, { skills: src.skills, carriedOver: { from: kind.from, work: src.previousWork, ...(kind.parked ? { parked: kind.parked } : {}), ...(kind.asked ? { asked: kind.asked } : {}), ...(kind.undeclared ? { undeclared: kind.undeclared } : {}), ...(kind.stillUndeclared ? { stillUndeclared: kind.stillUndeclared } : {}) }, loop, ...(src.beside ? { beside: src.beside } : {}), ...every, ...files }));
    case 'delegated':
      // A subplanner reads its goal, not a runner's brief.
      return { prompt: task.goal ?? '' };
  }
}
