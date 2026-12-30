import { semaphore, type Semaphore } from '../utils/semaphore';
import { ResetWaits } from './LimitPauses';

/** What a Session hears from the pool of its tree. */
export interface PoolNode {
  /** A slot freed in another Session: tick, as a Session's own events do. */
  tick(): Promise<void>;
  /** There is a place for the planner turn this Session was refused: ask again now, synchronously. */
  openTurn(): void;
  /** Whether something of this Session's plan waits on its planner: a question it asked, or a turn that ended without a report. */
  asked(): boolean;
  /** Another node found `runner`'s usage limit, which resets at `at`. */
  limitFound(runner: string, at: Date): void;
}

/** What a node asks of the pool: only a role tells it what a claim takes. */
export interface SlotRequest {
  role: 'planner' | 'task' | 'script' | 'wait' | 'child-plan' | 'merge';
  taskId?: string;
}

/** What {@link SlotPool.take} granted. */
export interface HeldSlot {
  /** False for a role that reserves no slot. */
  readonly holdsSlot: boolean;
  /** Idempotent: a slot is freed once, and offered on at once. */
  free(): void;
}

/** What holds a node in the tree and no slot of it (ADR-0059 L1). A `wait` holds none either, under a bound of its own. */
const SLOTLESS: ReadonlySet<SlotRequest['role']> = new Set<SlotRequest['role']>(['child-plan', 'merge']);

/**
 * How many subplanners' turns a tree runs at once: a bound on a runaway tree,
 * not a setting, and apart from the slots. A planner's process took 150 to 550
 * MB, idle or thinking alike, over the agents measured on macOS (ADR-0055 D18).
 */
export const MAX_TURNS_AT_ONCE = 8;

/** How long the turns past that wait before one is let in all the same: no turn is held for ever by turns that do not end. */
export const TURN_WAIT_MS = 10 * 60_000;

/** How many commands subplanners run themselves at once across a tree: each is short, but a sealed one may hold 4 GiB (ADR-0036 S1). */
export const MAX_COMMANDS_AT_ONCE = 4;

/** How many `wait` scripts, those that work outside the checkout, a tree runs at once: a bound on a runaway plan, not a setting. */
export const MAX_WAITS_AT_ONCE = 16;

/** Why one more `wait` is refused with `live` of them running, or null. */
export function waitsRefusal(live: number): string | null {
  return live < MAX_WAITS_AT_ONCE ? null : `${live} scripts that only wait outside the checkout are already running, the most at once. Wait for one to finish, or stop one first.`;
}

/** Why a start has no slot: `live` take them all. */
export function slotsFullRefusal(live: number, of: 'tree' | 'session'): string {
  return `${live} ${live === 1 ? 'task is' : 'tasks are'} already running, the most this ${of} runs at once. Wait for one to finish, or stop one first.`;
}

/**
 * One pool of slots across a tree (ADR-0055 D18, ADR-0058 S4), the root's and
 * shared by every Session under it: the Parallel limit over the tree's working
 * tasks. A planner's turn takes none, at any depth. A flat run has a pool of
 * its own, with one node, and it ticks nobody.
 *
 * A claim is synchronous and so is everything here that grants one (ADR-0029);
 * a Session waiting on a slot in another Session is ticked from here, because a
 * scheduler ticks only on its own Session's events.
 */
export class SlotPool {
  private readonly nodes = new Set<PoolNode>();
  private root: PoolNode | null = null;
  /** How many tasks and scripts hold a slot. */
  private slotsTaken = 0;
  /** How many `wait` scripts run. */
  private waits = 0;
  /** How many subplanners' turns run; the root's is the user's conversation, and is not counted. */
  private turns = 0;
  /** Nodes whose turn was refused, oldest first, with when. */
  private readonly keptTurns: { node: PoolNode; since: number }[] = [];
  /** The turn let past {@link MAX_TURNS_AT_ONCE} now, when one last was, and the timer for the next. */
  private overdue: PoolNode | null = null;
  private lastOverdue = 0;
  private overdueTimer: ReturnType<typeof setTimeout> | null = null;
  /** Runs a subplanner's own command once there is room for it across the tree. */
  readonly command: Semaphore = semaphore(MAX_COMMANDS_AT_ONCE);
  /** Sessions a start was refused, oldest first. */
  private readonly keptStarts: PoolNode[] = [];
  /** Sessions a `wait` was refused, oldest first: the end of another is what they wait for, not a slot. */
  private readonly keptWaits: PoolNode[] = [];
  private offering = false;
  /** Wakes the offer in flight once a slot goes: a tick's own spawn can take far longer than its claim. */
  private taken: (() => void) | null = null;
  /** When the tree was held on a usage limit, oldest first and never overlapping. */
  private readonly holds: { from: number; to: number }[] = [];
  private readonly announced = new Map<string, Date>();
  private readonly limits = new ResetWaits(() => {
    for (const node of this.nodes) void node.tick();
  });

  constructor(private readonly limit: () => number) {}

  /** Add a Session to the tree; the first is its root. Returns how it leaves. */
  join(node: PoolNode): () => void {
    this.root ??= node;
    this.nodes.add(node);
    return () => {
      this.nodes.delete(node);
      this.dropTurn(node);
      drop(this.keptStarts, node);
      drop(this.keptWaits, node);
      this.offerTurns();
      this.offerSlots();
    };
  }

  /** The tree has a child: there is more than one Session to count across. */
  get shared(): boolean {
    return this.nodes.size > 1;
  }

  private get full(): boolean {
    return this.slotsTaken >= this.limit();
  }

  /** Why `node` may not take this now, or null. Changes nothing: a claim's refusal is also asked with no claim to follow. */
  refusal(node: PoolNode, request: SlotRequest): string | null {
    if (request.role === 'wait') return waitsRefusal(this.waits);
    if (request.role === 'planner') return this.turnRefusal(node);
    if (SLOTLESS.has(request.role) || !this.full) return null;
    return slotsFullRefusal(this.slotsTaken, this.shared ? 'tree' : 'session');
  }

  /**
   * Take a slot, or be refused and kept (ADR-0059 L1): what a refusal changes
   * is that the node is told when one frees. {@link refusal} keeps nobody, so
   * a wait for a slot asks here even when it knows the answer.
   */
  take(node: PoolNode, request: SlotRequest): HeldSlot | { refused: string } {
    const refused = this.refusal(node, request);
    if (refused) {
      if (request.role === 'planner') this.keepTurn(node);
      else keep(request.role === 'wait' ? this.keptWaits : this.keptStarts, node);
      return { refused };
    }
    if (request.role === 'wait') return this.takeWait();
    if (SLOTLESS.has(request.role)) return { holdsSlot: false, free: () => undefined };
    if (request.role === 'planner') return this.takeTurn(node);
    let live = true;
    this.slotsTaken += 1;
    this.taken?.();
    return {
      holdsSlot: true,
      free: () => {
        if (!live) return;
        live = false;
        this.slotsTaken -= 1;
        this.offerSlots();
      },
    };
  }

  private turnRefusal(node: PoolNode): string | null {
    if (node === this.root || this.overdue === node || this.turns < MAX_TURNS_AT_ONCE) return null;
    return 'Its planner cannot open yet: others of this tree are still in their turns. Try again shortly.';
  }

  private takeTurn(node: PoolNode): HeldSlot {
    if (node === this.root) return { holdsSlot: false, free: () => undefined };
    let live = true;
    this.turns += 1;
    this.dropTurn(node);
    return {
      holdsSlot: false,
      free: () => {
        if (!live) return;
        live = false;
        this.turns -= 1;
        this.offerTurns();
        // Nothing says the user raised the limit: each end asks.
        this.offerSlots();
      },
    };
  }

  private keepTurn(node: PoolNode): void {
    if (this.keptTurns.some((kept) => kept.node === node)) return;
    this.keptTurns.push({ node, since: Date.now() });
    this.armOverdue();
  }

  private dropTurn(node: PoolNode): void {
    const at = this.keptTurns.findIndex((kept) => kept.node === node);
    if (at !== -1) this.keptTurns.splice(at, 1);
    this.armOverdue();
  }

  private takeWait(): HeldSlot {
    let live = true;
    this.waits += 1;
    return {
      holdsSlot: false,
      free: () => {
        if (!live) return;
        live = false;
        this.waits -= 1;
        // A flat run's own events already do this (D18).
        if (this.shared) for (const kept of this.keptWaits.splice(0)) void kept.tick().catch(() => undefined);
      },
    };
  }

  /**
   * `runner` hit its limit and said it resets at `reset`, or gave no time,
   * which leaves one still ahead standing: the account is the same. Kept apart
   * from the waits, which end a margin later or at a guess.
   */
  limitAnnounced(runner: string, reset: Date | null): void {
    if (reset) this.announced.set(runner, reset);
    else if ((this.announced.get(runner)?.getTime() ?? 0) <= Date.now()) this.announced.delete(runner);
  }

  /** When `runner` said its limit resets, in this tree. */
  announcedReset(runner: string): Date | undefined {
    return this.announced.get(runner);
  }

  /**
   * `node` found `runner`'s limit (D18). Returns when it resets, the later of
   * this and any limit a sibling found: a runner is usable only once every
   * limit it hit has reset, and the account is the tree's. A flat run's waits
   * stay its own.
   */
  limitFound(node: PoolNode, runner: string, at: Date): Date {
    if (!this.shared) return at;
    const resets = this.limits.arm(runner, at);
    this.held(resets.getTime());
    for (const other of this.nodes) if (other !== node) other.limitFound(runner, resets);
    return resets;
  }

  /**
   * How long the tree has been held on a usage limit since `since`, up to each
   * limit's reset: what a child's wall clock does not count (ADR-0056 M3). It
   * ends at the reset whatever happens first, so what waits on a slot past it
   * is on the clock, and limits that overlap count once.
   */
  heldSince(since: number): number {
    return this.holds.reduce((total, { from, to }) => total + Math.max(0, to - Math.max(from, since)), 0);
  }

  private held(to: number): void {
    const from = Date.now();
    const last = this.holds.at(-1);
    if (last && last.to >= from) last.to = Math.max(last.to, to);
    else this.holds.push({ from, to });
  }

  /** The runners a usage limit holds across the tree. */
  limited(): ReadonlySet<string> {
    return new Set(this.limits.armed());
  }

  /** A planner something below it asked goes first: a task may hold its slot on the answer. Then the oldest. */
  private offerTurns(): void {
    for (let left = this.keptTurns.length; left > 0 && this.turns < MAX_TURNS_AT_ONCE; left--) {
      const next = this.keptTurns.find(({ node }) => node.asked()) ?? this.keptTurns[0];
      if (!next) return;
      this.dropTurn(next.node);
      next.node.openTurn();
    }
  }

  /**
   * The oldest that waits is let past the ceiling, one each time
   * {@link TURN_WAIT_MS} has gone by: turns that never end, or questions that
   * keep going first, hold nobody for ever, and a runaway tree grows no faster.
   */
  private openOverdue(): void {
    for (let left = this.keptTurns.length; left > 0; left--) {
      const before = this.turns;
      const { node } = this.keptTurns[0];
      this.overdue = node;
      this.dropTurn(node);
      node.openTurn();
      this.overdue = null;
      if (this.turns > before) {
        this.lastOverdue = Date.now();
        break;
      }
    }
    this.armOverdue();
  }

  private armOverdue(): void {
    if (this.overdueTimer) clearTimeout(this.overdueTimer);
    this.overdueTimer = null;
    const oldest = this.keptTurns[0];
    if (!oldest) return;
    this.overdueTimer = setTimeout(() => this.openOverdue(), Math.max(0, Math.max(oldest.since, this.lastOverdue) + TURN_WAIT_MS - Date.now()));
    this.overdueTimer.unref?.();
  }

  private offerSlots(): void {
    // A flat run's own events already do this (D18).
    if (this.shared) void this.offerStarts();
  }

  private async offerStarts(): Promise<void> {
    if (this.offering) return;
    this.offering = true;
    try {
      while (this.keptStarts.length > 0 && !this.full) {
        const node = this.keptStarts.shift()!;
        // One at a time, or every Session kept would be ticked for one slot and all but one kept again.
        await new Promise<void>((resolve) => {
          this.taken = resolve;
          void node.tick().catch(() => undefined).finally(resolve);
        });
        this.taken = null;
      }
    } finally {
      this.offering = false;
    }
  }
}

function keep(kept: PoolNode[], node: PoolNode): void {
  if (!kept.includes(node)) kept.push(node);
}

function drop(kept: PoolNode[], node: PoolNode): void {
  const at = kept.indexOf(node);
  if (at !== -1) kept.splice(at, 1);
}
