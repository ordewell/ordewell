import { spendCount } from '../models/Usage';

/** What one budget has spent, as a planner is told of it. */
export interface SpendReading {
  /** The delegated task's id, or '' for the plan's own: a name moves as the plan is edited. */
  id: string;
  /** How the planner reads it named: `yours`, or a delegated task's `#3`. */
  name: string;
  spent: number;
  limit: number;
  estimated?: boolean;
}

/** The part of a budget its spending must move by to be worth a planner's attention again. */
const WORTH_SAYING = 1 / 10;

/**
 * What a planner is told of its budgets as it hears of its tasks (ADR-0056 M5):
 * its own, and each child's. Only those that moved by a tenth since they were
 * last said, so most updates carry nothing. Held in memory: after a restart it
 * is said once more.
 */
export class SpendNews {
  private readonly said = new Map<string, number>();

  /** One line, or undefined with nothing new; what it names counts as said. */
  line(readings: readonly SpendReading[]): string | undefined {
    const moved = readings.filter(({ id, spent, limit }) => limit > 0 && Math.abs(spent - (this.said.get(id) ?? 0)) >= limit * WORTH_SAYING);
    if (moved.length === 0) return undefined;
    for (const { id, spent } of moved) this.said.set(id, spent);
    const words = moved.map(({ name, spent, limit, estimated }) => `${name} ${spendCount(spent, estimated)} of ${spendCount(limit, false)}, ${spendCount(Math.max(0, limit - spent), estimated)} left`);
    return `Tokens spent: ${words.join('; ')}`;
  }
}
