import type { ChildTaskCounts } from '../models/Delegation';
import { spendCount } from '../models/Usage';

/** From this part of its limit on, spending says something of how a plan goes: before it, its first tasks may all still be at work. */
const FAR_AHEAD_FROM = 1 / 2;
/** And it is far ahead where the part of its tasks that finished is under this much of the part it spent. */
const FAR_AHEAD_SHARE = 1 / 2;
/** Close to its limit: its own planner was told that little is left well before, and has not asked for more. */
const CLOSE = 4 / 5;

/**
 * Whether a delegated task's spending points to trouble (ADR-0057 R4): far
 * ahead of the tasks it finished, or close to its limit with work left. Each is
 * told once for one limit, so a raise measures afresh. It only reads the
 * figures the tree keeps (ADR-0056 M5). Held in memory: after a restart it is
 * said once more. One with no limit has nothing to be measured against.
 */
export class SpendWatch {
  private readonly told = new Map<string, { limit: number; close: boolean }>();

  /** What to tell of it, or undefined with nothing new. */
  trouble(id: string, spend: { spent: number; limit: number; estimated: boolean } | undefined, tasks: ChildTaskCounts | undefined): string | undefined {
    if (!spend || !Number.isFinite(spend.limit) || spend.limit <= 0) return undefined;
    const { spent, limit, estimated } = spend;
    const finished = tasks?.completed ?? 0;
    const all = tasks ? finished + tasks.running + tasks.waiting + tasks.pending + tasks.failed : 0;
    if (all > 0 && finished === all) return undefined;
    const share = spent / limit;
    const close = share >= CLOSE;
    if (!close && (share < FAR_AHEAD_FROM || (all > 0 && finished / all >= share * FAR_AHEAD_SHARE))) return undefined;
    const before = this.told.get(id);
    if (before?.limit === limit && (before.close || !close)) return undefined;
    this.told.set(id, { limit, close });
    return `${spendCount(spent, estimated)} of its ${spendCount(limit, false)} tokens are spent ${all > 0 ? `with ${finished} of ${all} tasks finished` : 'and it has no tasks yet'}`;
  }
}
