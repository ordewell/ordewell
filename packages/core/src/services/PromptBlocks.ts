import type { DecisionRecordEntry, TaskStatus } from '../models/Task';
import { heldOf, recordBlock, recordChanges, type RecordHeld } from './decisionRecord';

/** A task the plan block does not list, which it can still name by its reference. */
export interface UnlistedRow {
  id: string;
  /** `#order`, or a subtask's dotted label. */
  ref: string;
  title: string;
  status: TaskStatus;
  /** Its line short of what it waits for, which takes a start-rule walk: a change to any of it is a change to the task. */
  fields: string;
}

/** A task as the plan block shows it: its line, under the reference the line names it by. */
export interface PlanRow extends UnlistedRow {
  line: string;
}

/** The plan as the planner is shown it now. */
export interface PlanView {
  /** The tasks the block lists, in plan order: all of them unless the plan is too large (`planWindow`). */
  rows: readonly PlanRow[];
  /** The rest, in plan order: counted in the block, not listed. */
  unlisted: readonly UnlistedRow[];
  /** What the block says of the unlisted tasks; empty when there are none. */
  overflow: string;
  /** The whole block: every listed line, then the read and edit protocol. */
  full: string;
  /** That execution runs and which tasks it locks; empty while nothing runs. */
  running: string;
  /** What a running plan allows: fixed wording, which follows {@link running} in the whole block. */
  rules: string;
  /** Whether the planner reads through Ordewell's tools, which a change block points it to. */
  tools: boolean;
}

/** What the blocks are built from, as it stands now. */
export interface PromptBlocksSource {
  /** The catalog block, or the tools reminder in its place; null without a plan. */
  catalog(): string | null;
  /** Null without a plan; a plan with no tasks is a view with no rows. */
  plan(): PlanView | null;
  /** The compactions the backend has counted (`IAiService.compactions`). */
  compactions(): number;
  /** The decision record as it stands (ADR-0067). */
  record(): readonly DecisionRecordEntry[];
  /** What the summary heading the model context restates of it: what a replayed context holds. */
  seeded(): RecordHeld;
}

/** One turn's blocks, and what makes them held. */
export interface TurnBlocks {
  readonly blocks: readonly string[];
  /** The turn landed normally: the live context holds what it was sent. */
  heard(): void;
}

/** The planner's view of each task, by id: a line for those listed, a count for the rest. */
interface HeldPlan {
  rows: ReadonlyMap<string, PlanRow>;
  unlisted: ReadonlyMap<string, UnlistedRow>;
}

/** The fixed wording about a plan that a context is told whole once: in a line, or not at all, after that. */
interface Told {
  /** The rules of a running plan it was sent, in a whole block or a change block; null before it was sent any. */
  rules: string | null;
  /** Whether it was sent the note a change block ends on, about the tasks it does not list. */
  unlistedNote: boolean;
}

const NOTHING_TOLD: Told = { rules: null, unlistedNote: false };

/** What the live context holds of the blocks. */
interface Held extends Told {
  catalog: string | null;
  /** Null when it holds no whole plan block. */
  plan: HeldPlan | null;
  /** The backend's count as the turn was built: a compaction since may have taken the blocks out. */
  compactions: number;
  /** What the planner holds of the decision record, told or written itself. */
  record: RecordHeld;
}

const NOT_RUNNING = 'Execution is not running.';
const RULES_ABOVE = 'The rules for a running plan, given above, still apply.';
const UNLISTED_AS_SHOWN = 'Unlisted tasks are as last shown.';

/**
 * The per-turn prompt blocks — the catalog block and the plan block — and what
 * the planner's live context already holds of them (ADR-0012 T10).
 *
 * A vendor planner keeps its message list and a harness planner its session,
 * so every block a turn sends stays in the model's context. The plan goes
 * whole once per live context; each later turn sends only the lines that
 * changed since the turn before, and the catalog only when it changed. The
 * fixed wording a change block carries, the rules of a running plan and the
 * note on unlisted tasks, goes whole once per context too.
 * Whenever the live context may not hold an intact copy, the next turn sends
 * the whole block again: a stale plan in the planner's head costs more than a
 * long turn. An emptied plan has no whole block to send, so it is stated
 * plainly, and again until a turn that carried that lands. The decision
 * record rides the same way (ADR-0067): whole into a context that holds none
 * of it, then only what the planner did not write or retire itself.
 */
export class PromptBlocks {
  private held: Held | null = null;
  /**
   * Whether the planner may still hold rows of this plan. A failed, stopped or
   * compacted turn drops `held` while the model's context keeps what it was
   * sent, so an empty plan can only be stated, never diffed.
   */
  private mayHoldTasks = false;
  /** The backend's count as the last turn was built, whether or not that turn landed. */
  private counted: number | undefined;
  /** What the turn's context holds of the record once a cleanup outside it changed the rest; null while none did. */
  private unseenPast: RecordHeld | null = null;

  constructor(private readonly source: PromptBlocksSource) {}

  /** The next turn's blocks. */
  next(): TurnBlocks {
    const compactions = this.source.compactions();
    const held = this.held?.compactions === compactions ? this.held : null;
    const record = this.source.record();
    const recordTold = held ? held.record : this.recordBaseline(compactions, heldOf(record));
    this.counted = compactions;
    // Taken, not read: only a turn that lands normally puts it back. One that
    // fails, is stopped or is sent again may have been cut off before the
    // model read what it was sent, while its message stays in the context, so
    // the turn after it cannot say what changed against either view.
    this.held = null;
    this.unseenPast = null;
    const catalog = this.source.catalog();
    const plan = this.source.plan();
    const rows = plan?.rows ?? [];
    const unlisted = plan?.unlisted ?? [];
    const told = held ?? NOTHING_TOLD;
    const planned = plan ? planBlock(plan, held?.plan ?? null, this.mayHoldTasks, told) : null;
    const blocks = [
      catalog !== null && catalog !== held?.catalog ? catalog : null,
      planned?.text ?? null,
      recordTold.entries === 0 ? recordBlock(record) : recordChanges(record, recordTold),
    ].filter((block): block is string => block !== null);
    if (rows.length > 0) this.mayHoldTasks = true;
    // A plan with no tasks has no line to hold; re-adding one sends the whole
    // block, since the planner never held this plan's protocol.
    const { rules, unlistedNote } = planned?.told ?? told;
    const sent: Held = { catalog, plan: rows.length > 0 ? { rows: byId(rows), unlisted: byId(unlisted) } : null, compactions, record: heldOf(record), rules, unlistedNote };
    return {
      blocks,
      heard: () => {
        // What the planner recorded in the turn so far it was answered with.
        this.held = { ...sent, record: this.recordHeld() };
        // Only a heard no-tasks turn proves the planner now holds the empty
        // plan: any other turn may have been cut off before it read one.
        if (rows.length === 0) this.mayHoldTasks = false;
      },
    };
  }

  /**
   * What a context the turn cannot vouch for holds of the record (ADR-0067).
   * One rebuilt from the transcript holds the seed of its newest checkpoint,
   * which no record change block followed; one the backend compacted itself
   * may hold neither, so it is told the record whole.
   */
  private recordBaseline(compactions: number, now: RecordHeld): RecordHeld {
    const none = { entries: 0, retired: 0 };
    if (this.counted !== undefined && this.counted !== compactions) return none;
    const seeded = this.source.seeded();
    return seeded.entries <= now.entries && seeded.retired <= now.retired ? seeded : none;
  }

  /** The planner changed the record itself, answered with what changed: a context that holds the record holds that too. */
  recorded(): void {
    if (this.held) this.held = { ...this.held, record: this.recordHeld() };
  }

  /**
   * A cleanup outside the live context changed the record from `before`. A
   * context that outlives it, its checkpoint never written, is told so by its
   * next turn, with whatever the planner recorded after it: what is held is a
   * count from the start.
   */
  recordedUnseen(before: readonly DecisionRecordEntry[]): void {
    this.unseenPast ??= heldOf(before);
  }

  private recordHeld(): RecordHeld {
    return this.unseenPast ?? heldOf(this.source.record());
  }

  /** The live context is gone or replaced: it holds none of the blocks. What it was told of a plan with tasks is kept: a replay may still carry that. */
  forget(): void {
    this.held = null;
  }

  /** A fresh plan takes this conversation's place: the model holds none of the blocks and never saw the old plan. */
  restart(): void {
    this.held = null;
    this.mayHoldTasks = false;
  }
}

/** A plan block, and what its context has been told once it holds it. */
interface SaidPlan {
  text: string;
  told: Told;
}

/** The whole block where the planner holds none, else what changed since its last view; nothing when the plan has no tasks and the planner was never sent any. */
function planBlock(plan: PlanView, held: HeldPlan | null, mayHoldTasks: boolean, told: Told): SaidPlan | null {
  // A block that says the plan runs leaves the rules said, whole in it or above it.
  const rules = plan.running ? plan.rules : told.rules;
  const diff = (changes: PlanChanges): SaidPlan => ({ text: changesBlock(plan, changes, told), told: { rules, unlistedNote: true } });
  if (plan.rows.length === 0) {
    if (held && held.rows.size > 0) return diff({ changed: [], removed: [...held.rows.values()], left: [], unlisted: [] });
    return mayHoldTasks ? { text: noTasksBlock(plan, told), told: { ...told, rules } } : null;
  }
  // The whole block of a settled plan carries no protocol, and so no rules.
  const whole: SaidPlan = { text: plan.full, told: { ...told, rules: plan.full.includes(plan.rules) ? plan.rules : told.rules } };
  const everyRow = [...plan.rows, ...plan.unlisted];
  if (!held || renumbered(everyRow, held)) return whole;
  const listed = new Set(plan.rows.map((row) => row.id));
  const exists = new Set(everyRow.map((row) => row.id));
  const changed = plan.rows.filter((row) => held.rows.get(row.id)?.line !== row.line);
  const removed = [...held.rows.values(), ...held.unlisted.values()].filter((row) => !exists.has(row.id));
  // Still in the plan, but out of the list the planner holds a line of.
  const left = plan.unlisted.filter((row) => held.rows.has(row.id) && !listed.has(row.id));
  const unlisted = plan.unlisted.flatMap((row) => {
    const was = heldUnlisted(row, held);
    return was === 'same' ? [] : [`${was}, not listed: ${row.fields.trim()}`];
  });
  const changes = diff({ changed, removed, left, unlisted });
  return changes.text.length < plan.full.length ? changes : whole;
}

const byId = <T extends UnlistedRow>(rows: readonly T[]): ReadonlyMap<string, T> => new Map(rows.map((row) => [row.id, row]));

/** How a task not listed differs from the planner's view of it; one that held a line says so as it leaves the list. */
function heldUnlisted(row: UnlistedRow, held: HeldPlan): 'same' | 'added' | 'changed' {
  if (held.rows.has(row.id)) return 'same';
  const was = held.unlisted.get(row.id);
  if (!was) return 'added';
  return was.fields === row.fields ? 'same' : 'changed';
}

/**
 * Whether a task goes by another reference than the planner holds, or a new
 * task by one it holds for another: every line it was shown names its
 * dependencies by reference, so a change block would be read against the
 * wrong tasks.
 */
function renumbered(rows: readonly UnlistedRow[], held: HeldPlan): boolean {
  const heldRows = new Map<string, UnlistedRow>([...held.rows, ...held.unlisted]);
  const heldRefs = new Set([...heldRows.values()].map(({ ref }) => ref));
  return rows.some((row) => {
    const was = heldRows.get(row.id);
    return was ? was.ref !== row.ref : heldRefs.has(row.ref);
  });
}

/** What a change block names; `unlisted` is the finished line of each task that moved outside the list. */
interface PlanChanges {
  changed: readonly PlanRow[];
  removed: readonly UnlistedRow[];
  left: readonly UnlistedRow[];
  unlisted: readonly string[];
}

/** The run's state, which every change block says, with the rules of a running plan where the context was not told them. */
function runLine(plan: PlanView, told: Told): string {
  return plan.running ? `${plan.running} ${told.rules === plan.rules ? RULES_ABOVE : plan.rules}` : NOT_RUNNING;
}

function changesBlock(plan: PlanView, { changed, removed, left, unlisted }: PlanChanges, told: Told): string {
  const listed = changed.length === 0 && removed.length === 0 && left.length === 0 && unlisted.length === 0
    ? ['<plan_changes>The plan is unchanged since it was last shown above.</plan_changes>']
    : [
      '<plan_changes>',
      ...changed.map((row) => row.line),
      ...left.map((row) => `no longer listed: ${row.ref} id=${row.id} "${row.title}" [${row.status}]`),
      ...unlisted,
      ...removed.map((row) => `removed: ${row.ref} id=${row.id} "${row.title}"`),
      '</plan_changes>',
    ];
  const reread = plan.tools ? 'call task_query' : 'read the tasks with a taskQuery';
  return [
    ...listed,
    ...(plan.rows.length === 0 ? ['The plan now has no tasks.'] : []),
    ...(plan.overflow ? [plan.overflow] : []),
    runLine(plan, told),
    told.unlistedNote
      ? UNLISTED_AS_SHOWN
      : `Any other task not listed is as last shown, and the protocol sent with the last <current_plan> still applies. If you no longer have that block, ${reread} before editing.`,
  ].join('\n');
}

/** The empty plan stated where its last rows are not in hand to name, so the ones in the planner's context are not read as current. */
function noTasksBlock(plan: PlanView, told: Told): string {
  return [
    'The plan now has no tasks. The task list you were last shown is no longer current.',
    runLine(plan, told),
  ].join('\n');
}
