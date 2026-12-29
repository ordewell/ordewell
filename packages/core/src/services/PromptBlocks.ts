import type { DecisionRecordEntry, TaskStatus } from '../models/Task';
import { heldOf, recordBlock, recordChanges, type RecordHeld } from './decisionRecord';
import { isOver, type UnlistedSummary } from './planWindow';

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
  /** What the block says of the unlisted tasks; null when there are none. */
  overflow: UnlistedSummary | null;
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
  /** The skills loaded into the conversation, by name. */
  skills(): LoadedSkills;
}

export interface LoadedSkills {
  /** Every one, the open turn's included. */
  loaded: readonly string[];
  /** Those a replay of the transcript carries whole. */
  replayed: readonly string[];
  /** Those the open turn's message carries. */
  message: readonly string[];
  /** Those the planner loaded itself in the open turn. */
  called: readonly string[];
}

/**
 * What a compaction took out of the live context: `all` of it, by an agent
 * that compacted its own; or the history that landed before the open turn, or
 * that turn's older rounds, or both, the turn's own message staying as it is:
 * all that went since the turn opened, not in the newest compaction alone.
 */
export type LostContext = 'all' | { landed: boolean; rounds: boolean };

/** Blocks to say again in the middle of a turn, and what makes them held. */
export interface RestatedBlocks {
  readonly blocks: readonly string[];
  /** Whether they hold what a change to the plan must be judged against: its tasks, or the decision record. */
  readonly binding: boolean;
  /** They reached the planner: said once, not at each call after. */
  sent(): void;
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
  /** The run's state as it was told. */
  running: string;
}

/** The fixed wording about a plan that a context is told whole once: in a line, or not at all, after that. */
interface Told {
  /** The rules of a running plan it was sent, in a whole block or a change block; null before it was sent any. */
  rules: string | null;
  /** Whether it was sent the note a change block ends on, about the tasks it does not list. */
  unlistedNote: boolean;
  /** Whether it was sent the note on what a plan too large to list leaves out. */
  overflowNote: boolean;
}

const NOTHING_TOLD: Told = { rules: null, unlistedNote: false, overflowNote: false };

/** What the live context holds of the blocks. */
interface Held extends Told {
  catalog: string | null;
  /** Null when it holds no whole plan block. */
  plan: HeldPlan | null;
  /** The backend's count as the turn was built: a compaction since may have taken the blocks out. */
  compactions: number;
  /** What the planner holds of the decision record, told or written itself. */
  record: RecordHeld;
  /** The skills it holds the text of, or was told it no longer does. */
  skills: ReadonlySet<string>;
}

/** The newest turn's message, for a compaction in the middle of that turn to be judged against. */
interface OpenBlocks {
  /** What the context held once the message was in it. */
  opening: Held;
  /** What the message holds by itself, whatever went before it. */
  own: Held;
  /** What the context holds now, and whether the turn landed an answer, so the next turn may build on it. */
  now: Held;
  heard: boolean;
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
 * notes on unlisted tasks, goes whole once per context too.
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
  /** The backend's count when a turn last landed, or a context opened: a turn that failed told it nothing for certain. */
  private counted: number | undefined;
  private open: OpenBlocks | null = null;
  /**
   * Every view of the plan the live context may hold, by the backend's count:
   * the last that landed, then one for each turn since that did not, which the
   * model may have read or not. A whole block too large to list every task
   * names what differs from any of them, or the planner goes on believing it.
   */
  private shown: { compactions: number; views: readonly HeldPlan[] } = { compactions: 0, views: [] };
  /** The fixed wording of tool answers the live context was sent, the backend's count as it was said, and whether the turns that said it settled. */
  private answered: { compactions: number; texts: Set<string>; heard: boolean } | null = null;
  /** What the turn's context holds of the record once a cleanup outside it changed the rest; null while none did. */
  private unseenPast: RecordHeld | null = null;

  constructor(private readonly source: PromptBlocksSource) {}

  /** The next turn's blocks. */
  next(): TurnBlocks {
    const compactions = this.source.compactions();
    const held = this.held?.compactions === compactions ? this.held : null;
    if (!held || !this.answered?.heard) this.answered = null;
    const base = held ?? this.unvouched(compactions);
    // Taken, not read: only a turn that lands normally puts it back. One that
    // fails, is stopped or is sent again may have been cut off before the
    // model read what it was sent, while its message stays in the context, so
    // the turn after it cannot say what changed against either view.
    this.held = null;
    this.unseenPast = null;
    const views = this.shown.compactions === compactions ? this.shown.views : [];
    const said = this.say(base, compactions, views);
    this.shown = { compactions, views: withView(views, said.now.plan) };
    return this.opened(said, held?.record ?? base.record);
  }

  /** The turn that opens a conversation: its prompt carries no block, so a compaction in it finds none held. */
  opening(): TurnBlocks {
    const none = this.nothing(this.source.compactions());
    return this.opened({ blocks: [], now: none, own: none, binding: false }, none.record);
  }

  /**
   * Whether a tool answer in the open turn says `text`, fixed wording, for the
   * first time to the live context: false once that holds it. It counts as held
   * by a later turn only where the turn that said it settled, and nothing was
   * compacted since. A call that commits proves its message was read, so the
   * blocks are held from then; it does not prove its own answer was.
   */
  firstInAnswer(text: string): boolean {
    const compactions = this.source.compactions();
    if (this.answered?.compactions !== compactions) this.answered = { compactions, texts: new Set(), heard: false };
    if (this.answered.texts.has(text)) return false;
    this.answered.texts.add(text);
    this.answered.heard = false;
    return true;
  }

  /** The open turn settled with an answer the planner gave, so it read what its calls were answered with. */
  answersHeard(): void {
    if (this.answered) this.answered.heard = true;
  }

  private opened({ blocks, now, own }: Said, toldRecord: RecordHeld): TurnBlocks {
    const wholeRecord = toldRecord.entries === 0;
    const open: OpenBlocks = { opening: now, own: { ...own, record: wholeRecord ? now.record : NO_RECORD }, now, heard: false };
    this.open = open;
    return {
      blocks,
      heard: () => {
        open.heard = true;
        // An opening said no block, so unless one was said since there is none to build on.
        if (blocks.length === 0 && open.now === now && now.plan === null && now.catalog === null) {
          this.counted = now.compactions;
          return;
        }
        this.hold(open);
      },
    };
  }

  private hold(open: OpenBlocks): void {
    // What the planner recorded in the turn so far it was answered with.
    this.held = { ...open.now, record: this.recordHeld(), skills: new Set([...open.now.skills, ...this.source.skills().loaded]) };
    this.counted = open.now.compactions;
    this.shown = { compactions: open.now.compactions, views: withView([], open.now.plan) };
    // Only a heard no-tasks turn proves the planner now holds the empty
    // plan: any other turn may have been cut off before it read one.
    if (open.now.plan === null) this.mayHoldTasks = false;
  }

  /**
   * What the open turn's context lost to a compaction, as it stands now: whole
   * where nothing left in it holds a copy, else what changed since that copy.
   * Null when there is nothing to say, or it was said since that compaction.
   */
  restate(lost: LostContext): RestatedBlocks | null {
    const open = this.open;
    const compactions = this.source.compactions();
    if (!open || (lost === 'all' && open.now.compactions === compactions)) return null;
    const gone = lost === 'all' ? { landed: true, rounds: true } : lost;
    const kept = gone.landed ? { ...open.own, record: most(open.own.record, this.source.seeded()) } : open.opening;
    const called = gone.rounds ? [] : this.source.skills().called;
    const base = lost === 'all' ? this.nothing(compactions) : { ...kept, skills: new Set([...kept.skills, ...called]) };
    const views = gone.landed ? withView([], base.plan) : this.shown.views;
    const { blocks, now, binding } = this.say(base, compactions, views, true);
    return {
      blocks,
      binding,
      sent: () => {
        if (this.open !== open) return;
        open.now = now;
        this.shown = { compactions, views: withView(views, now.plan) };
        this.unseenPast = null;
        if (open.heard) this.hold(open);
      },
    };
  }

  /** The blocks a context that holds `base` is owed, and what it holds with them. `mid`: said within a turn, where a plan that did not change needs no word. */
  private say(base: Held, compactions: number, views: readonly HeldPlan[], mid = false): Said {
    const record = this.source.record();
    const catalog = this.source.catalog();
    const plan = this.source.plan();
    const rows = plan?.rows ?? [];
    const { loaded, message } = this.source.skills();
    const saidPlan = plan ? planBlock(plan, base.plan, mid ? base.plan !== null : this.mayHoldTasks, base, views) : null;
    const planned = mid && saidPlan?.unchanged ? null : saidPlan;
    const saidCatalog = catalog !== null && catalog !== base.catalog ? catalog : null;
    const saidRecord = base.record.entries === 0 ? recordBlock(record) : recordChanges(record, base.record);
    const gone = loaded.filter((name) => !base.skills.has(name) && (mid || !message.includes(name)));
    const blocks = [saidCatalog, planned?.text ?? null, saidRecord, gone.length > 0 ? skillsGone(gone) : null].filter((block): block is string => block !== null);
    if (rows.length > 0) this.mayHoldTasks = true;
    // A plan with no tasks has no line to hold; re-adding one sends the whole
    // block, since the planner never held this plan's protocol.
    const heldPlan = rows.length > 0 ? { rows: byId(rows), unlisted: byId(plan?.unlisted ?? []), running: plan!.running } : null;
    const told: Told = planned?.told ?? base;
    const now: Held = { catalog, plan: heldPlan, compactions, record: heldOf(record), skills: new Set([...base.skills, ...loaded]), rules: told.rules, unlistedNote: told.unlistedNote, overflowNote: told.overflowNote };
    const own: Held = {
      ...now, ...(saidCatalog === null ? { catalog: null } : {}), ...(planned?.whole ?? { plan: null, ...NOTHING_TOLD }), skills: new Set([...gone, ...message]),
    };
    return { blocks, now, own, binding: (planned !== null && rows.length > 0) || saidRecord !== null };
  }

  private nothing(compactions: number): Held {
    return { ...NOTHING_TOLD, catalog: null, plan: null, compactions, record: NO_RECORD, skills: new Set() };
  }

  /**
   * What a context no landed turn vouches for holds: nothing, but what a
   * replay carries where the backend compacted none of it since.
   */
  private unvouched(compactions: number): Held {
    const lost = this.counted !== undefined && this.counted !== compactions;
    return { ...this.nothing(compactions), record: this.recordBaseline(lost, heldOf(this.source.record())), skills: new Set(lost ? [] : this.source.skills().replayed) };
  }

  /**
   * What a context the turn cannot vouch for holds of the record (ADR-0067).
   * One rebuilt from the transcript holds the seed of its newest checkpoint,
   * which no record change block followed; one the backend compacted itself
   * may hold neither, so it is told the record whole.
   */
  private recordBaseline(lost: boolean, now: RecordHeld): RecordHeld {
    if (lost) return NO_RECORD;
    const seeded = this.source.seeded();
    return seeded.entries <= now.entries && seeded.retired <= now.retired ? seeded : NO_RECORD;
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
    this.shown = { compactions: this.source.compactions(), views: [] };
    this.answered = null;
    this.open = null;
    this.counted = this.source.compactions();
  }

  /** A fresh plan takes this conversation's place: the model holds none of the blocks and never saw the old plan. */
  restart(): void {
    this.forget();
    this.mayHoldTasks = false;
  }
}

/** One message's blocks, and what its context holds with them, and by them alone. */
interface Said {
  blocks: readonly string[];
  now: Held;
  own: Held;
  binding: boolean;
}

const NO_RECORD: RecordHeld = { entries: 0, retired: 0 };

const most = (a: RecordHeld, b: RecordHeld): RecordHeld => (a.entries > b.entries ? a : b);

/** Named, not sent again: a skill's text can be long, and the planner may be done with it. */
function skillsGone(names: readonly string[]): string {
  return `Skills loaded earlier in this conversation whose text is no longer in your context: ${names.join(', ')}. Load one again with load_skill before you go on with work it governs; if it cannot be loaded, ask the user to send it again.`;
}

/** A plan block, and what its context has been told once it holds it. */
interface SaidPlan {
  text: string;
  told: Told;
  /** The whole block, which stands on its own: the fixed wording it says itself. */
  whole?: Told;
  /** It only says that nothing changed. */
  unchanged?: true;
}

/** The whole block where the planner holds none, else what changed since its last view; nothing when the plan has no tasks and the planner was never sent any. */
function planBlock(plan: PlanView, held: HeldPlan | null, mayHoldTasks: boolean, told: Told, views: readonly HeldPlan[]): SaidPlan | null {
  // A block that says the plan runs leaves the rules said, whole in it or above it.
  const rules = plan.running ? plan.rules : told.rules;
  const overflowNote = told.overflowNote || plan.overflow !== null;
  const diff = (changes: PlanChanges): SaidPlan => ({ text: changesBlock(plan, changes, told), told: { rules, unlistedNote: true, overflowNote } });
  if (plan.rows.length === 0) {
    if (held && held.rows.size > 0) return diff({ changed: [], removed: [...held.rows.values()], left: [], unlisted: [] });
    return mayHoldTasks ? { text: noTasksBlock(plan, told), told: { ...told, rules } } : null;
  }
  // The whole block of a settled plan carries no protocol, and so no rules.
  const own: Told = { rules: plan.full.includes(plan.rules) ? plan.rules : null, unlistedNote: false, overflowNote: plan.overflow !== null };
  const everyRow = [...plan.rows, ...plan.unlisted];
  const whole: SaidPlan = { whole: own, text: [...unlistedSince(plan, views), plan.full].join('\n'), told: { ...told, overflowNote, rules: own.rules ?? told.rules } };
  if (!held || renumbered(everyRow, held) || moved(plan, held)) return whole;
  const exists = new Set(everyRow.map((row) => row.id));
  const changed = plan.rows.filter((row) => held.rows.get(row.id)?.line !== row.line);
  const removed = [...held.rows.values(), ...held.unlisted.values()].filter((row) => !exists.has(row.id));
  // Still in the plan, but out of the list the planner holds a line of. A
  // finished one it was shown as it stands only made room: that is no news.
  const left = plan.unlisted.filter((row) => {
    const was = held.rows.get(row.id);
    return was !== undefined && !(isOver(row.status) && was.fields === row.fields);
  });
  const unlisted = plan.unlisted.flatMap((row) => {
    const was = heldUnlisted(row, held);
    return was === 'same' ? [] : [`${was}, not listed: ${row.fields.trim()}`];
  });
  const changes = diff({ changed, removed, left, unlisted });
  if (changed.length + removed.length + left.length + unlisted.length === 0 && plan.running === held.running) changes.unchanged = true;
  return changes.text.length < whole.text.length ? changes : whole;
}

const withView = (views: readonly HeldPlan[], plan: HeldPlan | null): readonly HeldPlan[] => (plan ? [...views, plan] : views);

/**
 * What a whole block that does not list every task leaves unsaid of the views
 * the context may hold: each task it only counts that was shown otherwise, and
 * each that left the plan. A list of every task needs none of it.
 */
function unlistedSince(plan: PlanView, views: readonly HeldPlan[]): string[] {
  if (plan.unlisted.length === 0 || views.length === 0) return [];
  const exists = new Set([...plan.rows, ...plan.unlisted].map((row) => row.id));
  // A line that differs only as its task was renumbered is no news: the whole
  // plan may be, and each would then be named.
  const differs = (row: UnlistedRow, was: UnlistedRow | undefined) => !was || was.status !== row.status || was.title !== row.title || (was.ref === row.ref && was.fields !== row.fields);
  const news = plan.unlisted.filter((row) => views.some(({ rows, unlisted }) => differs(row, rows.get(row.id) ?? unlisted.get(row.id))));
  const gone = new Map(views.flatMap(({ rows, unlisted }) => [...rows.values(), ...unlisted.values()]).filter((row) => !exists.has(row.id)).map((row) => [row.id, row]));
  if (news.length + gone.size === 0) return [];
  return ['<plan_changes>', ...news.map((row) => `changed, not listed: ${row.fields.trim()}`), ...[...gone.values()].map(removedLine), '</plan_changes>'];
}

const removedLine = (row: UnlistedRow): string => `removed: ${row.ref} id=${row.id} "${row.title}"`;

const byId = <T extends UnlistedRow>(rows: readonly T[]): ReadonlyMap<string, T> => new Map(rows.map((row) => [row.id, row]));

/** How a task not listed differs from the planner's view of it; one that held a line is judged as it leaves the list. */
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

/**
 * Whether the list stands in another order than the planner would read out of
 * the one it holds and a change block, which names no place: what it held, less
 * what left, then what is new. A task's place says when it starts, and its
 * number does not say its place.
 */
function moved(plan: PlanView, held: HeldPlan): boolean {
  const known = new Map([...held.rows, ...held.unlisted]);
  const lists: [readonly UnlistedRow[], ReadonlyMap<string, UnlistedRow>][] = [[plan.rows, held.rows], [plan.unlisted, held.unlisted]];
  return lists.some(([rows, was]) => {
    const at = rows.findIndex((row) => !known.has(row.id));
    if (at >= 0 && rows.slice(at).some((row) => known.has(row.id))) return true;
    const now = rows.filter((row) => was.has(row.id));
    const still = new Set(now.map((row) => row.id));
    return [...was.keys()].filter((id) => still.has(id)).some((id, i) => id !== now[i].id);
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
      ...removed.map(removedLine),
      '</plan_changes>',
    ];
  const reread = plan.tools ? 'call task_query' : 'read the tasks with a taskQuery';
  return [
    ...listed,
    ...(plan.rows.length === 0 ? ['The plan now has no tasks.'] : []),
    ...(plan.overflow ? [told.overflowNote ? plan.overflow.counts : `${plan.overflow.counts} ${plan.overflow.note}`] : []),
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
