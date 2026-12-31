import { promises as fsp } from 'fs';
import * as path from 'path';
import type { IsolationMergeResult, IsolationRun, IWorktreeIsolation } from '../interfaces/IWorktreeIsolation';
import { checksHoldingMerge } from '../models/Delegation';
import { flattenTasks, type LegacyPlanState } from '../models/Task';
import { daysSeenSince } from '../utils/deletionClock';
import { lastOpenedTimes } from '../utils/sessionOpened';
import { listPins } from '../utils/sessionPins';
import { forgetSavedRun, listSessions, readSession } from '../utils/sessionStore';
import { bytesUnder, trimDue, trimSession } from '../utils/sessionTrim';
import { savedRunLooksLive } from './landingInterlock';
import { TRIM_AFTER_DAYS } from './leftoverWords';
import { mergePastChecksConfirmation } from './mergeWording';
import type { RunnerModeInfo } from './ModeResolver';
import { refusedRunLine, savedRunFault } from './savedRunCheck';
import { deletable, lastUsedBy, type SessionDeletion } from './sessionDeletion';
import { removableUnder, runRootFor, stateRootOf } from './stateRoot';
import { taskRefOf } from './TaskRefs';

/** A saved session's run that holds work the user's branch lacks: theirs to merge or discard. */
export interface UnmergedLeftover {
  sessionId: string;
  goal: string;
  runId: string;
  /** The tasks whose records did not land, by title. */
  tasks: string[];
  /** The tasks whose work landed on the run's integration branch but is not in the user's branch: what Merge brings in, by title. */
  landed: string[];
  /**
   * The checks of a delegated task with landed work that have neither passed
   * nor been skipped (ADR-0055 D9), as a session's Merge all names them: a
   * Merge asks the user before it merges past them.
   */
  checks: string[];
}

/** A run's folder git can no longer read: removed only when the user says so. */
export interface UnreadableLeftover {
  sessionId: string;
  runId: string;
  path: string;
}

export interface Leftovers {
  unmerged: UnmergedLeftover[];
  unreadable: UnreadableLeftover[];
}

export interface LeftoverSweepResult extends Leftovers {
  /**
   * What the sweep removed: the bytes its runs' folders held, and how many
   * runs went; with `worktrees`, how many landed tasks' worktrees went from
   * runs it kept, their bytes counted in too.
   */
  freed: { bytes: number; runs: number; worktrees?: number };
  /** The sessions unopened for the configured days whose raw logs it removed, and the bytes those held (`sessionTrim`). */
  trimmed: { bytes: number; sessions: number; days?: number };
  /** The whole sessions it deleted, unused for `days` days; absent when none went. */
  deleted?: { sessions: number; days: number };
}

export interface LeftoverSweepDeps {
  workspace: string;
  isolation: IWorktreeIsolation;
  /**
   * Whether a session is open, or held by a live host, here or elsewhere: its
   * run is that session's to clear (ADR-0062 G7), never the sweep's.
   */
  held(sessionId: string, plan: LegacyPlanState): boolean;
  /**
   * Take the session's lease (ADR-0049) while its run is merged or removed,
   * which takes git seconds: another host is refused it until the answer is
   * called. Throws when one may have it. Without it, {@link held} is all that
   * is asked, before and not during.
   */
  hold?(sessionId: string): () => void;
  /**
   * The modes of a runner installed here, for what makes an AI task a check
   * (ADR-0031), as a session reads them from its registry. A runner it cannot
   * name, or no lookup at all, reads as unknown, and any AI task on it that
   * depends on a delegated task counts as that task's check (ADR-0055 D9).
   */
  runnerModes?(runner: string): readonly RunnerModeInfo[] | undefined;
  /** The time a trim or a deletion is judged by; the clock's, unless a test sets it. */
  now?(): Date;
  /** Days an unused session keeps its logs; 0 turns cleanup off. Defaults to 60. */
  trimAfterDays?(): number;
  /** The user's choice to delete unused sessions, read afresh each time, or null for off. Without it, or without {@link remove}, none is deleted. */
  deletion?(): SessionDeletion | null;
  /**
   * Delete a session, or throw to keep it. `assertUnused` throws once the
   * session may no longer be deleted: it is asked again up to the last moment,
   * with nothing awaited between it and the files going.
   */
  remove?(sessionId: string, assertUnused: () => void): Promise<void>;
}

/** A Merge, Discard or Remove the sweep would not do, worded for the user. */
export class LeftoverRefusal extends Error {
  override readonly name = 'LeftoverRefusal';
}

/**
 * A Merge held for work no check has passed (ADR-0055 D9), as every Merge all
 * is: not a refusal of the request, but a question, the checks named, whose
 * yes is the Merge sent again with `pastChecks`.
 */
export class LeftoverMergeHold extends LeftoverRefusal {
  constructor(readonly checks: readonly string[]) {
    super(mergePastChecksConfirmation(checks));
  }
}

interface SavedRun { run: IsolationRun; goal: string; plan: LegacyPlanState; unreadable: string[] }
type Actionable = SavedRun & { kind: 'safe' } | SavedRun & { kind: 'unmerged' };
/** The bytes a freed run's folder held and the branches its unlanded work was kept on, or why it was not freed. */
type Freed = { bytes: number; preserved: string[] } | { refused: string };
const OPENED_MEANWHILE = 'The session was opened meanwhile: act on its run from the session.';
type Judged = { kind: 'none' } | { kind: 'held' } | Actionable | SavedRun & { kind: 'unreadable' };

/**
 * What earlier runs left in a workspace: the runs saved sessions still name
 * whose sessions nobody holds. One whose every worktree and branch the
 * user's branch holds (ADR-0013's rule for a kept worktree: no uncommitted
 * edit, and each tip in HEAD or merging into it as no change) is removed,
 * worktree folders and branches both, and its session forgets it. One holding
 * work the user's branch lacks is listed for them to merge or discard, and a
 * folder git can no longer read for them to remove: neither is ever removed
 * here. A run a session still answers for is left alone: a live or held
 * session's, one with an attempt left active or a child seated in it, or one
 * whose landing never finished.
 *
 * In the same pass, a session nobody holds, unpinned and unopened for the
 * configured number of days, has its raw logs trimmed (`sessionTrim`): what
 * reopening it needs stays. Where the user chose to, one unused for the days
 * they set, with nothing in it unfinished, is deleted whole (`sessionDeletion`).
 *
 * One session at a time, each awaited, so a sweep shares git and the event
 * loop with whatever else the daemon is doing.
 */
export class LeftoverSweep {
  constructor(private readonly deps: LeftoverSweepDeps) {}

  /** Remove what is safe to, and say what is left for the user. */
  async run(): Promise<LeftoverSweepResult> {
    const result: LeftoverSweepResult = { freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: [], unreadable: [] };
    const days = this.deps.trimAfterDays?.() ?? TRIM_AFTER_DAYS;
    const pins = this.pins();
    const deletion = this.deletionDue();
    for (const meta of listSessions(this.deps.workspace)) {
      const { id } = meta;
      const judged = await this.judge(id);
      const freed = judged.kind === 'safe' ? await this.free(id, judged.run, { merged: true }) : undefined;
      if (freed && 'bytes' in freed) {
        result.freed.runs += 1;
        result.freed.bytes += freed.bytes;
      } else {
        if (judged.kind === 'unmerged') await this.freeLanded(id, judged, result);
        this.list(id, judged, result);
      }
      // First, so a session that goes whole is not counted as one whose logs went.
      if (judged.kind !== 'held' && deletion && lastUsedBy(meta, deletion.cutoff) && await this.deleteUnused(id, deletion, result)) continue;
      if (judged.kind !== 'held' && pins && trimDue(meta, pins.has(id), this.now(), days)) await this.trim(id, result, days);
    }
    return result;
  }

  /** The pinned sessions, or null while they cannot be read: any session may be pinned then, so none is trimmed. */
  private pins(): Set<string> | null {
    try {
      return new Set(listPins(this.deps.workspace));
    } catch (err) {
      console.warn(`The pinned sessions could not be read, so no session's logs were removed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** The days in force and the time they reach back to, judged once per sweep, or null while no session can be due. */
  private deletionDue(): { days: number; cutoff: Date } | null {
    try {
      const chosen = this.deps.deletion?.();
      const cutoff = chosen && daysSeenSince(chosen.clock, this.now(), chosen.days);
      return cutoff ? { days: chosen.days, cutoff } : null;
    } catch (err) {
      console.warn(`The days since a session was used could not be counted, so none was deleted: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** Whether the session went. One used, pinned or opened since the pass began stays, as does every one once the user turns this off or changes the days. */
  private async deleteUnused(sessionId: string, { days, cutoff }: { days: number; cutoff: Date }, into: LeftoverSweepResult): Promise<boolean> {
    const unused = (): boolean => {
      // Not before all the days have passed since the user chose them, either.
      const chosen = this.deps.deletion?.();
      return chosen?.days === days && chosen.since <= cutoff && deletable(sessionId, this.deps.workspace, cutoff, (id, plan) => this.deps.held(id, plan));
    };
    try {
      if (!this.deps.remove || !unused()) return false;
      await this.deps.remove(sessionId, () => { if (!unused()) throw new Error('The session was used meanwhile.'); });
    } catch (err) {
      console.warn(`The unused session ${sessionId} was kept: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    into.deleted = { sessions: (into.deleted?.sessions ?? 0) + 1, days };
    return true;
  }

  /**
   * In a run it keeps for the user, the worktrees of tasks that passed and
   * landed, as `removeLandedWorktrees` judges them: their folders go, and
   * their branches and the run stay for the user's Merge or Discard. Asked
   * again just before, as a free is: a session opened meanwhile is its holder's.
   */
  private async freeLanded(sessionId: string, judged: SavedRun, into: LeftoverSweepResult): Promise<void> {
    const passed = flattenTasks(judged.plan.tasks).filter((t) => t.status === 'completed' && t.verdict?.outcome === 'pass');
    const workspaces = passed.flatMap((t) => judged.run.tasks[t.id]?.workspace ?? []);
    if (workspaces.length === 0) return;
    await this.holding(sessionId, () => this.freeLandedHeld(sessionId, judged, passed.map((t) => t.id), workspaces, into));
  }

  private async freeLandedHeld(sessionId: string, judged: SavedRun, passed: readonly string[], workspaces: readonly string[], into: LeftoverSweepResult): Promise<void> {
    const saved = readSession(sessionId, this.deps.workspace);
    if (!saved || saved.plan.isolation?.run.id !== judged.run.id || this.deps.held(sessionId, saved.plan) || !this.anchored(judged.run)) return;
    const before = await bytesUnderAll(workspaces);
    const removed = await this.deps.isolation.removeLandedWorktrees(judged.run, passed).catch((): string[] => []);
    if (removed.length === 0) return;
    into.freed.worktrees = (into.freed.worktrees ?? 0) + removed.length;
    into.freed.bytes += Math.max(0, before - (await bytesUnderAll(workspaces)));
  }

  /** Asked again just before, as a free is: a session held, opened, saved or pinned since the pass began keeps its logs. */
  private async trim(sessionId: string, into: LeftoverSweepResult, days: number): Promise<void> {
    const saved = readSession(sessionId, this.deps.workspace);
    if (!saved || this.deps.held(sessionId, saved.plan)) return;
    const pins = this.pins();
    const lastOpenedAt = lastOpenedTimes(this.deps.workspace)[sessionId] ?? saved.meta.lastOpenedAt;
    if (!pins || !trimDue({ ...saved.meta, lastOpenedAt }, pins.has(sessionId), this.now(), days)) return;
    const trimmed = await trimSession(sessionId, this.deps.workspace, this.now(), days);
    if (!trimmed) return;
    into.trimmed.days = days;
    into.trimmed.sessions += 1;
    into.trimmed.bytes += trimmed.bytes;
  }

  /**
   * The user's Merge of a listed run: its integration branches into what
   * they have checked out, as Merge all does, refused as it refuses. Work a
   * delegated task landed that a check has not passed is held as Merge all
   * holds it, the checks named, until the user's yes comes as `pastChecks`.
   * Once that leaves nothing of the run their branch lacks, the run is freed.
   */
  async merge(sessionId: string, opts: { pastChecks?: boolean } = {}): Promise<{ result: IsolationMergeResult; freed: boolean }> {
    const merged = await this.holding(sessionId, () => this.mergeHeld(sessionId, opts));
    if (merged) return merged.answer;
    // Why, in the words any act on an open session is refused in, unless it was closed again since.
    await this.listed(sessionId);
    throw new LeftoverRefusal(OPENED_MEANWHILE);
  }

  private async mergeHeld(sessionId: string, opts: { pastChecks?: boolean }): Promise<{ result: IsolationMergeResult; freed: boolean }> {
    const judged = await this.listed(sessionId);
    const checks = checksHolding(judged.run, judged.plan, this.deps);
    if (checks.length > 0 && opts.pastChecks !== true) throw new LeftoverMergeHold(checks);
    const result = await this.deps.isolation.mergeIntoCheckedOut(judged.run);
    if (result.outcome !== 'merged') return { result, freed: false };
    const again = await this.judge(sessionId);
    const freed = again.kind === 'safe' && 'bytes' in (await this.free(sessionId, again.run, { merged: true }));
    return { result, freed };
  }

  /**
   * The user's Discard of a listed run: its worktrees and branches go,
   * integration branches too, and its session forgets it. A task's work that
   * never landed is still kept on a branch first, which the answer names.
   */
  async discard(sessionId: string): Promise<{ preserved: string[] }> {
    const judged = await this.listed(sessionId);
    const freed = await this.free(sessionId, judged.run, { merged: false });
    if ('refused' in freed) throw new LeftoverRefusal(freed.refused);
    return { preserved: freed.preserved };
  }

  /** The user's Remove of a folder git can no longer read, and only of one listed as such now. */
  async removeFolder(folder: string): Promise<void> {
    const { unreadable } = await this.read();
    const listed = unreadable.find((u) => path.resolve(u.path) === path.resolve(folder));
    if (!listed) throw new LeftoverRefusal(`${folder} is not a folder git can no longer read in a run nobody holds, so it was left as it is.`);
    if (!removableUnder(this.deps.workspace, listed.path)) throw new LeftoverRefusal(`${folder} is not inside this workspace's own run folders, so it was left as it is.`);
    await fsp.rm(listed.path, { recursive: true, force: true });
  }

  /** A run the user may act on now: its session's own, held by nobody, with no folder git cannot read. */
  private async listed(sessionId: string): Promise<Actionable> {
    const judged = await this.judge(sessionId);
    if (judged.kind === 'held') throw new LeftoverRefusal('The session is open, or its run is live: act on its run from the session.');
    if (judged.kind === 'none') throw new LeftoverRefusal(`No earlier run of session "${sessionId}" is left in this workspace.`);
    if (judged.kind === 'unreadable') throw new LeftoverRefusal(`Git can no longer read ${judged.unreadable.join(', ')}: remove ${judged.unreadable.length === 1 ? 'that folder' : 'those folders'} first.`);
    return judged;
  }

  /** What is left for the user, read with nothing removed. */
  async read(): Promise<Leftovers> {
    const left: Leftovers = { unmerged: [], unreadable: [] };
    for (const { id } of listSessions(this.deps.workspace)) this.list(id, await this.judge(id), left);
    return left;
  }

  private list(sessionId: string, judged: Judged, into: Leftovers): void {
    if (judged.kind === 'none' || judged.kind === 'held') return;
    const { run } = judged;
    for (const folder of judged.unreadable) into.unreadable.push({ sessionId, runId: run.id, path: folder });
    if (judged.kind !== 'unmerged') return;
    const titles = new Map(flattenTasks(judged.plan.tasks).map((t) => [t.id, t.title]));
    const records = Object.values(run.tasks);
    const named = (r: (typeof records)[number]) => titles.get(r.taskId) ?? r.title;
    const tasks = records.filter((r) => r.status !== 'merged').map(named);
    const landed = records.filter((r) => awaitsMerge(r)).map(named);
    into.unmerged.push({ sessionId, goal: judged.goal, runId: run.id, tasks, landed, checks: checksHolding(run, judged.plan, this.deps) });
  }

  private async judge(sessionId: string): Promise<Judged> {
    const saved = readSession(sessionId, this.deps.workspace);
    const run = saved?.plan.isolation?.run;
    // A run another session made is that one's; a child's run is its root's to settle (ADR-0055 D11).
    if (!saved || !run || run.session !== sessionId || run.stateRoot !== undefined) return { kind: 'none' };
    // A record whose paths are not this workspace's own run folder is no run of the session's either: it is neither swept nor listed.
    const fault = savedRunFault(run, { workspaceRoot: this.deps.workspace });
    if (fault) {
      console.warn(refusedRunLine(run.id, fault));
      return { kind: 'none' };
    }
    if (this.deps.held(sessionId, saved.plan) || answeredFor(run, saved.plan)) return { kind: 'held' };
    const base = { run, goal: saved.meta.goal, plan: saved.plan };
    // Such a folder reads as holding work, so the run is never freed past it; it is listed as the folder, the one thing the user can act on first.
    // Only ever one in the run's own folder: a record is a file anyone can edit, and Remove deletes what it names.
    const own = runFolderOf(run);
    const unreadable = (await this.deps.isolation.unreadableWorktrees(run).catch(() => [])).filter((p) => isBelow(own, p));
    if (unreadable.length > 0) return { kind: 'unreadable', ...base, unreadable };
    const unmerged = await this.deps.isolation.holdsUnmergedWork(run).catch(() => true);
    return { kind: unmerged ? 'unmerged' : 'safe', ...base, unreadable };
  }

  /** Asked again before each removal: the run was judged from a file, which may have changed since. */
  private anchored(run: IsolationRun): boolean {
    return savedRunFault(run, { workspaceRoot: this.deps.workspace }) === null;
  }

  /**
   * Remove the run's worktrees and branches, then the saved record of it:
   * the bytes freed and the branches unlanded work was kept on, or why not,
   * when the session was taken meanwhile or git kept a worktree back.
   */
  private async free(sessionId: string, run: IsolationRun, opts: { merged: boolean }): Promise<Freed> {
    return (await this.holding(sessionId, () => this.freeHeld(sessionId, run, opts)))?.answer ?? { refused: OPENED_MEANWHILE };
  }

  /** What `act` answers, done while no other host can open the session; null, and nothing done, when one has it. */
  private async holding<T>(sessionId: string, act: () => Promise<T>): Promise<{ answer: T } | null> {
    let letGo: (() => void) | undefined;
    try {
      letGo = this.deps.hold?.(sessionId);
    } catch {
      return null;
    }
    try {
      return { answer: await act() };
    } finally {
      letGo?.();
    }
  }

  private async freeHeld(sessionId: string, run: IsolationRun, opts: { merged: boolean }): Promise<Freed> {
    // Asked again just before: a session opened since adopts the run as its own.
    const saved = readSession(sessionId, this.deps.workspace);
    if (!saved || saved.plan.isolation?.run.id !== run.id || this.deps.held(sessionId, saved.plan)) return { refused: OPENED_MEANWHILE };
    if (!this.anchored(run)) return { refused: 'The saved run does not lead to this workspace\'s own run folder, so nothing of it was removed.' };
    const folder = runFolderOf(run);
    const before = await bytesUnder(folder);
    const removal = await this.deps.isolation.discard(run, { integration: 'delete' });
    const preserved = [...new Set(removal.preserved.map((p) => p.branch))];
    // The record stays the one pointer to a worktree git would not let go.
    if (removal.refused.length > 0) return { refused: `Git kept ${removal.refused.map(({ worktree, reason }) => `${worktree} (${reason})`).join(', ')}.` };
    forgetSavedRun(sessionId, run.id, opts, this.deps.workspace);
    return { bytes: Math.max(0, before - (await bytesUnder(folder))), preserved };
  }
}

/** A run its session still answers for, whatever git finds: a landing never finished, a held start, a seated child, work to recover. */
function answeredFor(run: IsolationRun, plan: LegacyPlanState): boolean {
  if (savedRunLooksLive(plan)) return true;
  return Object.values(run.tasks).some((r) => r.status === 'active' || r.childSession !== undefined || (r.continuationWork?.length ?? 0) > 0);
}

/** Landed on the run's integration branch, not yet in the user's: what Merge brings in, and what holds a task at its merge gate. */
function awaitsMerge(record: IsolationRun['tasks'][string] | undefined): boolean {
  return !!record && record.status === 'merged' && !record.inHead;
}

/**
 * The checks holding a merge of the run (ADR-0055 D9), named as a session's
 * Merge all names them. Each runner's modes are read as a session reads them,
 * so a runner whose read-only mode is not `plan` still has its checks; one
 * nothing here can name holds, so the hold fails closed.
 */
function checksHolding(run: IsolationRun, plan: LegacyPlanState, deps: Pick<LeftoverSweepDeps, 'runnerModes'>): string[] {
  const tasks = flattenTasks(plan.tasks);
  if (!tasks.some((t) => t.type === 'delegated')) return [];
  const runnerModes = Object.fromEntries(tasks.map((t) => [t.assignedRunner, deps.runnerModes?.(t.assignedRunner)]));
  return checksHoldingMerge(tasks, (id) => awaitsMerge(run.tasks[id]), { runnerModes }).map((check) => `${taskRefOf(plan.tasks, check.id) ?? `#${check.order}`} "${check.title}"`);
}

async function bytesUnderAll(paths: readonly string[]): Promise<number> {
  let total = 0;
  for (const p of paths) total += await bytesUnder(p);
  return total;
}

/** Where the run keeps its worktrees: `.ordewell/worktrees/<run-id>`. */
function runFolderOf(run: IsolationRun): string {
  return runRootFor(stateRootOf(run), run.id);
}

/** Whether `p` is strictly inside `dir`, as the paths are written. */
function isBelow(dir: string, p: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
