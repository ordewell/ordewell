import { namedFew } from '../models/Board';
import type { TaskScope } from '../models/Delegation';
import { flattenTasksWithParents, type Task } from '../models/Task';
import type { NodeBoard } from './Board';
import type { LostContext } from './PromptBlocks';

/** What a subplanner's context is told of the plans above it, read afresh each time. */
export interface AboveSource {
  /** Its board, which reads the pins of the boards above; null where it holds no tree. */
  board(): Pick<NodeBoard, 'above' | 'heardPins'> | null;
  /** The delegated task it plans, as the plan above holds it now; undefined once that plan has let it go. */
  given(): Pick<Task, 'goal' | 'scope'> | undefined;
  /** The goal it was last told, which its next prompt states. */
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

/** What a native session was told, kept with it for the process that takes it up (ADR-0055 D17). */
export interface AboveHeld {
  pins: string[];
  scope: string;
}

/** What one context holds of what binds it. A turn's news brings it to how things stand, whatever it held before. */
interface Held {
  /** Its pins as {@link NodeBoard.above} states them: each that stood, and each it knows to have ended. */
  pins: ReadonlySet<string>;
  goal: string;
  scope: string;
  handoffs: boolean;
  /** The backend's count as it was told: a compaction since may have taken out all but its prompt. */
  compactions: number;
}

/** A scope as a subplanner is told it: advisory, and named rather than alluded to (ADR-0056 M7). */
export function scopeText({ paths = [], provides = [], consumes = [] }: Partial<TaskScope> = {}): string {
  const names = (of: readonly string[]) => of.map((name) => JSON.stringify(name)).join(', ');
  return [
    ...(paths.length > 0 ? [`it works on ${names(paths)}`] : []),
    ...(provides.length > 0 ? [`it provides ${names(provides)}`] : []),
    ...(consumes.length > 0 ? [`it uses ${names(consumes)}`] : []),
  ].join('; ');
}

/**
 * What binds a subplanner from above and what of it its live context holds
 * (ADR-0057 R12): the pins of the boards above it, the user's words among them,
 * its goal and its scope. Each goes in the next turn whoever opens it, once to
 * a context, so nothing here wakes a model; a context that lost it, or never
 * had it, is told what stands. {@link unread} is the way in for a turn that is
 * already under way.
 */
export class BoundFromAbove {
  /** What the prompt of the live context states, which no compaction takes out. */
  private prompt: Pick<Held, 'goal' | 'scope'>;
  private held: Held;
  /** What the open turn's own message brings its context to, before that turn lands: null outside one. */
  private sent: Held | null = null;
  /** The newest turn's message, which a compaction of what came before it leaves: what it said itself, and what it left its context holding in all. */
  private message: { own: Held; all: Held } | null = null;
  /** Counts what was read, so a turn that lands does not take back what was told during it. */
  private readings = 0;
  private lastTold = 0;

  constructor(private readonly source: AboveSource, private readonly scope: TaskScope | undefined, private readonly compactions: () => number) {
    this.prompt = { goal: '', scope: scopeText(scope) };
    this.held = { ...this.prompt, pins: new Set(), handoffs: false, compactions: 0 };
  }

  private bare(): Held {
    return { ...this.prompt, pins: new Set(), handoffs: false, compactions: this.compactions() };
  }

  /** A context opened that holds none of it, but for the goal and scope its prompt states. */
  opened(): void {
    this.prompt = { goal: this.source.goal(), scope: scopeText(this.scope) };
    this.held = this.bare();
    this.sent = null;
    this.message = null;
  }

  /** What the live context was told, for a process that takes its session up; undefined where a compaction may have taken it out. */
  keep(): AboveHeld | undefined {
    return this.held.compactions === this.compactions() ? { pins: [...this.held.pins], scope: this.held.scope } : undefined;
  }

  /**
   * What the turn about to open carries, or null: what its context has not been
   * told. `saved` is what a native session was told, for the message that takes
   * it up: whichever of the two messages is sent, the context ends up level.
   */
  news(saved?: AboveHeld): AboveNews | null {
    const before = saved ? { ...this.prompt, scope: saved.scope, pins: new Set(saved.pins), handoffs: true, compactions: this.compactions() } : this.live(this.held);
    const news = this.since(before);
    const { now } = news;
    this.sent = now;
    this.message = {
      all: now,
      own: {
        ...now, handoffs: !before.handoffs, pins: new Set([...now.pins].filter((pin) => !before.pins.has(pin))),
        ...(now.goal === before.goal ? { goal: this.prompt.goal } : {}), ...(now.scope === before.scope ? { scope: this.prompt.scope } : {}),
      },
    };
    return news.text ? { text: news.text, told: news.told } : null;
  }

  /**
   * What a compaction in the middle of the open turn took out of its context
   * (ADR-0002), as it stands now, for the note that says the rest again. Where
   * an agent compacted its own, an answer that turn read since is not said
   * twice. Reading it changes nothing: `sent` is for a note that reached the planner, and `told`
   * for its turn once that lands.
   */
  restate(lost: LostContext): AboveNews & { sent(): void } {
    const kept = lost === 'all' || !this.message ? this.live(this.sent ?? this.held) : lost.landed ? this.message.own : this.message.all;
    const { text, now, told } = this.since(kept);
    return { text, told, sent: () => { this.sent = now; } };
  }

  /** What a turn under way has not read, its own message counted, for the answer to a call it makes: from then on its context holds it. */
  unread(): string | null {
    const { text, told } = this.since(this.live(this.sent ?? this.held));
    if (!text) return null;
    told();
    return text;
  }

  private live(held: Held): Held {
    return held.compactions === this.compactions() ? held : this.bare();
  }

  private since(held: Held): { text: string; now: Held; told(): void } {
    const board = this.source.board();
    const above = board?.above(held.pins);
    const given = this.source.given();
    const now: Held = {
      pins: new Set(above?.state ?? held.pins),
      goal: given?.goal ?? held.goal,
      scope: given ? scopeText(given.scope) : held.scope,
      handoffs: true,
      compactions: this.compactions(),
    };
    const text = [
      held.handoffs ? '' : this.source.handoffs(),
      now.goal.trim() === held.goal.trim() ? '' : `The plan above changed your goal. Whole, it is now:\n${now.goal}\nIt replaces the goal you had: replan what no longer fits it.`,
      now.scope === held.scope ? '' : now.scope === '' ? 'The plan above took your scope away: your goal alone says where the work is.' : `The plan above changed your scope. Now ${now.scope}.`,
      above?.lines.length ? [...above.lines, ...this.begunWithout(above.unheard, above.endedWithout)].join('\n') : '',
    ].filter(Boolean).join('\n\n');
    const reading = ++this.readings;
    const told = () => {
      if (reading < this.lastTold) return;
      this.lastTold = reading;
      this.held = now;
      this.sent = now;
      board?.heardPins(above?.standing ?? []);
      if (now.goal !== this.source.goal()) this.source.goalTold(now.goal);
    };
    return { text, now, told };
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
    // Beside the line that a plan above stopped one of them, "redo" would read as leave to start it again (ADR-0055 D20).
    const stopped = begun.some(({ task }) => task.status === 'pending' || task.status === 'approved') ? ' One that was stopped has landed nothing: this is no reason to start it again.' : '';
    return [`You were not told this in time: these tasks of your plan started before it was decided, and nobody told them: ${namedFew(names)}. Check what each did or is doing against it, and stop, redo or undo what goes against it.${stopped} Tasks not started yet may need new prompts.`];
  }
}
