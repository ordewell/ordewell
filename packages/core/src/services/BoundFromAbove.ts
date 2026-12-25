import type { TaskScope } from '../models/Delegation';
import { flattenTasksWithParents, type Task } from '../models/Task';
import { namedFew } from '../models/Board';
import type { NodeBoard } from './Board';

/** What a subplanner's context is told of the plans above it, read afresh each time. */
export interface AboveSource {
  /** Its board, which reads the pins of the boards above; null where it holds no tree. */
  board(): Pick<NodeBoard, 'above' | 'bindingRefs' | 'heardPins'> | null;
  /** The delegated task it plans, as the plan above holds it now; undefined once that plan has let it go. */
  given(): Pick<Task, 'goal' | 'scope'> | undefined;
  /** The goal it was last told. */
  goal(): string;
  goalTold(goal: string): void;
  /** The handoffs of the tasks its delegated task depends on, as one text; empty with none. */
  handoffs(): string;
  /** Its own plan. */
  tasks(): readonly Task[];
}

/** What a turn carries of it, and what makes that told. */
export interface AboveNews {
  text: string;
  told(): void;
}

/** A scope as a subplanner is told it: advisory, and named rather than alluded to (ADR-0056 M7). */
export function scopeText({ paths = [], provides = [], consumes = [] }: Partial<TaskScope>): string {
  const names = (of: readonly string[]) => of.map((name) => JSON.stringify(name)).join(', ');
  return [
    ...(paths.length > 0 ? [`it works on ${names(paths)}`] : []),
    ...(provides.length > 0 ? [`it provides ${names(provides)}`] : []),
    ...(consumes.length > 0 ? [`it uses ${names(consumes)}`] : []),
  ].join('; ');
}

const scopeKey = (scope: TaskScope | undefined) => (scope ? scopeText(scope) : '');

/**
 * What binds a subplanner from above and what of it its live context holds
 * (ADR-0057 R12): the pins of the boards above it, the user's words among them,
 * its goal and its scope. Each goes in the next turn whoever opens it, once to
 * a context, so nothing here wakes a model; a new context is told what stands,
 * whole. {@link unread} is the way in for a turn that is already under way.
 */
export class BoundFromAbove {
  /** The pins the live context holds, and the backend's count as it was told them: a compaction since may have taken them out. */
  private pins: { refs: ReadonlySet<string>; compactions: number } = { refs: new Set(), compactions: 0 };
  private scope: string;
  private handoffsOwed = true;

  constructor(private readonly source: AboveSource, scope: TaskScope | undefined, private readonly compactions: () => number) {
    // Its prompt states this one, on a Continue too.
    this.scope = scopeKey(scope);
  }

  /** A context opened that holds none of it, but for the goal its prompt states. */
  opened(): void {
    this.pins = { refs: new Set(), compactions: this.compactions() };
    this.handoffsOwed = true;
  }

  /** The context just opened is a saved session's, which was told these pins (ADR-0055 D17). */
  resumed(refs: readonly string[]): void {
    this.pins = { refs: new Set(refs), compactions: this.compactions() };
    this.handoffsOwed = false;
  }

  /** The pins the live context holds, for {@link resumed} to take back. */
  held(): string[] {
    return this.pins.compactions === this.compactions() ? [...this.pins.refs] : [];
  }

  /** What it has not been told, or null. */
  news(): AboveNews | null {
    const compactions = this.compactions();
    const board = this.source.board();
    const changed = board?.above(new Set(this.held())) ?? null;
    const given = this.source.given();
    const goal = given?.goal !== undefined && given.goal.trim() !== this.source.goal().trim() ? given.goal : undefined;
    const scope = given && scopeKey(given.scope) !== this.scope ? scopeKey(given.scope) : undefined;
    const handoffs = this.handoffsOwed ? this.source.handoffs() : '';
    const refs = board?.bindingRefs() ?? [];
    const blocks = [
      handoffs,
      goal === undefined ? '' : `The plan above changed your goal. Whole, it is now:\n${goal}\nIt replaces the goal you had: replan what no longer fits it.`,
      scope === undefined ? '' : scope === '' ? 'The plan above took your scope away: your goal alone says where the work is.' : `The plan above changed your scope. Now ${scope}.`,
      changed ? [...changed.lines, ...this.begunWithout(changed.unheard, changed.endedWithout)].join('\n') : '',
    ].filter(Boolean);
    const told = () => {
      this.pins = { refs: new Set(refs), compactions };
      board?.heardPins(refs);
      this.handoffsOwed = false;
      if (scope !== undefined) this.scope = scope;
      if (goal !== undefined) this.source.goalTold(goal);
    };
    return blocks.length === 0 ? null : { text: blocks.join('\n\n'), told };
  }

  /** What a turn under way has not read, for the answer to a call it makes: from then on its context holds it. */
  unread(): string | null {
    const news = this.news();
    news?.told();
    return news?.text ?? null;
  }

  /**
   * The tasks whose work began before the newest pin this planner never heard:
   * they were not told it, so what they did may go against it. A delegated task is
   * one only where its child ended without it: a live one's own planner is told.
   */
  private begunWithout(unheardAt: string | undefined, endedWithout: readonly string[]): string[] {
    if (unheardAt === undefined) return [];
    const begun = flattenTasksWithParents(this.source.tasks()).filter(({ task }) => {
      const started = task.attemptUsage?.[0]?.startedAt;
      const untold = task.type === 'delegated' ? endedWithout.includes(task.id) && task.status !== 'in_progress' : task.type !== 'user';
      return untold && started !== undefined && started < unheardAt;
    });
    if (begun.length === 0) return [];
    const names = begun.map(({ task, label }) => `#${label} ${JSON.stringify(task.title)} (${task.status.replace(/_/g, ' ')})`);
    return [`You were not told this in time: these tasks of your plan started before it was decided, and nobody told them: ${namedFew(names)}. Check what each did or is doing against it, and stop, redo or undo what goes against it. Tasks not started yet may need new prompts.`];
  }
}
