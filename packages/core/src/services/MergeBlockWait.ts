import type { IsolationMergeBlock, IsolationMergeBlockReason, IsolationMergeResult } from '../interfaces/IWorktreeIsolation';

/**
 * What the user's own checkout puts in a merge's way and takes out again
 * without Ordewell: a repo the merge lands in is off the branch the run
 * started on, mid-rebase, mid-merge, or holds uncommitted edits to a file the
 * merge changes, or has its index locked by another git process, such as an
 * editor's background status. A conflict stays until someone resolves it, and
 * a partial landing or a git error until someone looks, so those wait for the
 * user.
 */
const CLEARS_BY_ITSELF: ReadonlySet<IsolationMergeBlockReason> = new Set(['wrong-branch', 'merge-in-progress', 'uncommitted-changes', 'index-locked']);

/** A Merge all that did not merge everything. */
export type StoppedMerge = Exclude<IsolationMergeResult, { outcome: 'merged' }>;

/** Whether every block is one the user's checkout clears in time; false for none. */
export function clearsByItself(blocked: readonly IsolationMergeBlock[]): boolean {
  return blocked.length > 0 && blocked.every((b) => CLEARS_BY_ITSELF.has(b.reason));
}

/** The blocks of a merge that stopped on nothing but the user's checkout; null for any other result. */
export function blocksThatClear(result: IsolationMergeResult): IsolationMergeBlock[] | null {
  return result.outcome === 'blocked' && clearsByItself(result.blocked) ? result.blocked : null;
}

/** The repos a stopped merge names: where the user acts on what stopped it. */
export function stoppedIn(stop: StoppedMerge): string[] {
  return stop.outcome === 'blocked' ? [...new Set(stop.blocked.map((b) => b.repo))] : [stop.repo];
}

/**
 * What tells one stop from another, so a merge that stops again on the same
 * thing is not news: the same repos, reasons, files and branches.
 */
export function stopKey(stop: StoppedMerge): string {
  // While a task repairs it, it is not yet the user's: the same stop with none is news.
  if (stop.repairedBy) return JSON.stringify(['repaired', stop.repairedBy.taskId]);
  const sorted = (files: readonly string[] | undefined) => [...(files ?? [])].sort();
  if (stop.outcome !== 'blocked') return JSON.stringify([stop.outcome, stop.repo, sorted(stop.files), stop.error ?? '']);
  const blocks = stop.blocked.map((b) => JSON.stringify([b.repo, b.reason, sorted(b.files), b.expected ?? '', b.actual ?? '', b.rebasing ?? false, b.setting ?? ''])).sort();
  return JSON.stringify(['blocked', blocks]);
}

export const FIRST_RECHECK_MS = 60_000;
export const LONGEST_RECHECK_MS = 30 * 60_000;

/** The wait before look `n` (from 0): a minute, doubling, never past half an hour. */
export function recheckDelay(n: number): number {
  return Math.min(FIRST_RECHECK_MS * 2 ** Math.min(n, 16), LONGEST_RECHECK_MS);
}

export interface MergeBlockWaitDeps {
  /** What keeps the merge back now, read without merging; null when that cannot be told. */
  blocks: () => Promise<IsolationMergeBlock[] | null>;
  /** The commit each repo has checked out, by path, read without changing anything; null when that cannot be told. */
  heads: () => Promise<Record<string, string> | null>;
  /** The blocks are gone, or are no longer the kind that go by themselves, or the user moved a HEAD: merge, and let that merge say how it went. */
  cleared: () => Promise<void>;
  /** A look that threw; the wait goes on. */
  failed: (err: unknown) => void;
}

/** What the merge waits on, and when it is next looked at. `byItself`: the user's checkout clears it; otherwise the user acts, which moves a HEAD. */
export interface MergeWaiting {
  stop: StoppedMerge;
  byItself: boolean;
  /** What keeps it back now, for a stop the checkout clears; empty for one that waits for the user. */
  blocked: readonly IsolationMergeBlock[];
  nextLookAt: number;
}

/**
 * An automatic merge that stopped, looked at again on a growing schedule
 * until it can go ahead. One the user's checkout stopped goes ahead once that
 * clears. One that stopped for the user (a conflict, a partial landing, a git
 * error) goes ahead once the checked-out HEAD moves in a repo it stopped in,
 * the trace of the user acting on it. Each look only reads git: nothing here
 * switches a branch, stashes or resets, since the checkout is the user's.
 * Timers are the platform's, so a fake clock moves them.
 */
export class MergeBlockWait {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private looks = 0;
  /** Bumped by every begin and end, so a look in flight when the wait ended or began again does nothing. */
  private generation = 0;
  private stop: StoppedMerge | null = null;
  private blockedNow: readonly IsolationMergeBlock[] = [];
  /** For a stop that waits for the user: the HEADs it stopped at, read as it began; null until one read could tell. */
  private headsAtStop: Promise<Record<string, string> | null> = Promise.resolve(null);
  private dueAt = 0;
  /** The stop a look just let a merge go past, and how many looks it took: that merge stopping the same way again keeps the schedule. */
  private retried: { key: string; looks: number } | null = null;

  constructor(private readonly deps: MergeBlockWaitDeps) {}

  /** What the merge waits on; null while it waits on nothing. */
  get waiting(): MergeWaiting | null {
    if (!this.stop) return null;
    return { stop: this.stop, byItself: this.byItself, blocked: this.blockedNow, nextLookAt: this.dueAt };
  }

  private get byItself(): boolean {
    return this.stop !== null && blocksThatClear(this.stop) !== null;
  }

  /**
   * The merge stopped on `stop`: look again from the first, shortest wait,
   * unless it is the merge a look of this wait let go, stopped as before.
   * `heads`: the HEADs the merge was tried against, read just before it, so
   * the user acting while it ran counts too; read now when not given.
   */
  begin(stop: StoppedMerge, heads?: Record<string, string> | null): void {
    const looks = this.retried?.key === stopKey(stop) ? this.retried.looks : 0;
    this.end();
    this.looks = looks;
    this.stop = stop;
    this.blockedNow = blocksThatClear(stop) ?? [];
    if (!this.byItself) this.headsAtStop = heads === undefined ? this.readHeads() : Promise.resolve(heads);
    this.arm();
  }

  /** Nothing to wait for any more: the merge went ahead, or something else now decides it. */
  end(): void {
    this.generation += 1;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.looks = 0;
    this.stop = null;
    this.blockedNow = [];
    this.headsAtStop = Promise.resolve(null);
    this.retried = null;
  }

  private arm(): void {
    const delay = recheckDelay(this.looks++);
    const generation = this.generation;
    this.dueAt = Date.now() + delay;
    this.timer = setTimeout(() => void this.look(generation), delay);
    // A host with nothing else to do may exit: the merge waits for the next one.
    this.timer.unref?.();
  }

  private async readHeads(): Promise<Record<string, string> | null> {
    try {
      return await this.deps.heads();
    } catch (err) {
      this.deps.failed(err);
      return null;
    }
  }

  private async look(generation: number): Promise<void> {
    this.timer = undefined;
    const goesAhead = this.byItself ? await this.cleared() : await this.moved();
    if (generation !== this.generation) return;
    if (!goesAhead) {
      this.arm();
      return;
    }
    const retried = this.stop ? { key: stopKey(this.stop), looks: this.looks } : null;
    this.end();
    this.retried = retried;
    try {
      await this.deps.cleared();
    } finally {
      // Only the merge this look let go counts as the same stop again.
      if (this.retried === retried) this.retried = null;
    }
  }

  /** Whether the checkout's blocks are gone, or are no longer the kind that go by themselves. */
  private async cleared(): Promise<boolean> {
    let blocked: IsolationMergeBlock[] | null;
    try {
      blocked = await this.deps.blocks();
    } catch (err) {
      this.deps.failed(err);
      blocked = null;
    }
    if (blocked === null || clearsByItself(blocked)) {
      if (blocked) this.blockedNow = blocked;
      return false;
    }
    return true;
  }

  /** Whether a HEAD moved in a repo the stop names, or in any when it names none the run has. */
  private async moved(): Promise<boolean> {
    const before = await this.headsAtStop;
    const now = await this.readHeads();
    if (now === null) return false;
    if (before === null) {
      // The stop's own HEADs could not be read: this read is what a move is measured from.
      this.headsAtStop = Promise.resolve(now);
      return false;
    }
    const named = this.stop ? stoppedIn(this.stop).filter((repo) => repo in before) : [];
    const watched = named.length > 0 ? named : [...new Set([...Object.keys(before), ...Object.keys(now)])];
    return watched.some((repo) => now[repo] !== before[repo]);
  }
}
