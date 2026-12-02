import type { IsolationMergeBlock, IsolationMergeBlockReason, IsolationMergeResult } from '../interfaces/IWorktreeIsolation';

/**
 * What the user's own checkout puts in a merge's way and takes out again
 * without Ordewell: a repo the merge lands in is off the branch the run
 * started on, mid-rebase, mid-merge, or holds uncommitted edits to a file the
 * merge changes. A conflict stays until someone resolves it, and a partial
 * landing or a git error until someone looks, so neither is waited out.
 */
const CLEARS_BY_ITSELF: ReadonlySet<IsolationMergeBlockReason> = new Set(['wrong-branch', 'merge-in-progress', 'uncommitted-changes']);

/** Whether every block is one the user's checkout clears in time; false for none. */
export function clearsByItself(blocked: readonly IsolationMergeBlock[]): boolean {
  return blocked.length > 0 && blocked.every((b) => CLEARS_BY_ITSELF.has(b.reason));
}

/** The blocks of a merge that stopped on nothing but the user's checkout; null for any other result. */
export function blocksThatClear(result: IsolationMergeResult): IsolationMergeBlock[] | null {
  return result.outcome === 'blocked' && clearsByItself(result.blocked) ? result.blocked : null;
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
  /** The blocks are gone, or are no longer the kind that go by themselves: merge, and let that merge say how it went. */
  cleared: () => Promise<void>;
  /** A look that threw; the wait goes on. */
  failed: (err: unknown) => void;
}

/**
 * An automatic merge that stopped on the user's checkout, looked at again on
 * a growing schedule until it can go ahead. Each look only reads git: nothing
 * here switches a branch, stashes or resets, since the checkout is the
 * user's. Timers are the platform's, so a fake clock moves them.
 */
export class MergeBlockWait {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private looks = 0;
  /** Bumped by every begin and end, so a look in flight when the wait ended or began again does nothing. */
  private generation = 0;
  private blockedNow: readonly IsolationMergeBlock[] = [];
  private dueAt = 0;

  constructor(private readonly deps: MergeBlockWaitDeps) {}

  /** What the merge waits on, and when it is next looked at; null while it waits on nothing. */
  get waiting(): { blocked: readonly IsolationMergeBlock[]; nextLookAt: number } | null {
    return this.timer === undefined && this.blockedNow.length === 0 ? null : { blocked: this.blockedNow, nextLookAt: this.dueAt };
  }

  /** The merge stopped on `blocked`: look again from the first, shortest wait. */
  begin(blocked: readonly IsolationMergeBlock[]): void {
    this.end();
    this.blockedNow = blocked;
    this.arm();
  }

  /** Nothing to wait for any more: the merge went ahead, or something else now decides it. */
  end(): void {
    this.generation += 1;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.looks = 0;
    this.blockedNow = [];
  }

  private arm(): void {
    const delay = recheckDelay(this.looks++);
    const generation = this.generation;
    this.dueAt = Date.now() + delay;
    this.timer = setTimeout(() => void this.look(generation), delay);
    // A host with nothing else to do may exit: the merge waits for the next one.
    this.timer.unref?.();
  }

  private async look(generation: number): Promise<void> {
    this.timer = undefined;
    let blocked: IsolationMergeBlock[] | null;
    try {
      blocked = await this.deps.blocks();
    } catch (err) {
      this.deps.failed(err);
      blocked = null;
    }
    if (generation !== this.generation) return;
    if (blocked === null || clearsByItself(blocked)) {
      if (blocked) this.blockedNow = blocked;
      this.arm();
      return;
    }
    this.end();
    await this.deps.cleared();
  }
}
