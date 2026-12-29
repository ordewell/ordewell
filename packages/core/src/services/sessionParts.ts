import type { ConversationPart, PlanRow, RunRow, SessionPlanPart } from '../daemonContract';
import type { ResearchLogEntry } from '../models/Task';
import type { HandoffDigest } from '../models/Handoff';
import { textHead } from '../utils/textCut';
import { condensedInto, spawnCalls } from '../conversation/transcript';
import { serializeTask, serializeTaskStatus, type RunTask, type RunView, type SerializedConversationMessage, type SurfacePlan, type SurfaceTask } from './SessionMessage';

/*
 * A session read in parts (ADR-0090, "Opening a session"): how the plan and its
 * run are told in one row for each task, and how a client puts a part, or the
 * difference from one, back together. Both ends are here, so the daemon writes
 * nothing a client reads another way. Browser-safe.
 */

/** What the run says of a task as far as the task itself tells it. */
function saidByTask(task: SurfaceTask): Record<string, unknown> {
  // Of a surface's task, which is a task but for what the daemon keeps to itself.
  const said: Record<string, unknown> = { ...serializeTask(task), ...serializeTaskStatus(task as unknown as Parameters<typeof serializeTaskStatus>[0]) };
  // Told by the subtasks themselves.
  delete said.subtasks;
  return said;
}

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

function runRow(task: SurfaceTask, run: RunTask, shortened: ReadonlySet<string>, inside: ReadonlySet<string>): RunRow | null {
  const { subtasks, ...said } = run;
  if (run.id !== task.id || subtasks.length !== task.subtasks.length) return null;
  const known = saidByTask(task);
  const differs: Record<string, unknown> = {};
  const gone: string[] = [];
  for (const key of new Set([...Object.keys(known), ...Object.keys(said)])) {
    if (shortened.has(key)) continue;
    const value = (said as Record<string, unknown>)[key];
    if (same(value, known[key])) continue;
    if (value === undefined) gone.push(key);
    else differs[key] = value;
  }
  const below: RunRow[] = [];
  for (const [i, one] of task.subtasks.entries()) {
    const row = runRow(one, subtasks[i]!, inside, inside);
    if (!row) return null;
    below.push(row);
  }
  return {
    ...(Object.keys(differs).length > 0 ? { run: differs } : {}),
    ...(gone.length > 0 ? { gone } : {}),
    ...(below.some((row) => Object.keys(row).length > 0) ? { subtasks: below } : {}),
  };
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The plan's tasks with what its run says beyond them, or null when the run's
 * tasks are not the plan's one for one, in the same order. `shortened` names
 * the parts a task was sent shorter by, which the run has whole: there the
 * run says what the task does; `inside`, the same of its subtasks.
 */
export function planRows(tasks: readonly SurfaceTask[], run: readonly RunTask[], shortened: (task: SurfaceTask) => ReadonlySet<string> = () => NONE, inside: (task: SurfaceTask) => ReadonlySet<string> = () => NONE): PlanRow[] | null {
  if (tasks.length !== run.length) return null;
  const rows: PlanRow[] = [];
  for (const [i, task] of tasks.entries()) {
    const row = runRow(task, run[i]!, shortened(task), inside(task));
    if (!row) return null;
    rows.push({ task, ...row });
  }
  return rows;
}

function runTask(task: SurfaceTask, { run, gone, subtasks }: RunRow): RunTask {
  const said = { ...saidByTask(task), ...run };
  for (const key of gone ?? []) delete said[key];
  // As it would have come over the wire whole: a key with nothing in it is no key.
  for (const key of Object.keys(said)) if (said[key] === undefined) delete said[key];
  return { ...said, subtasks: task.subtasks.map((one, i) => runTask(one, subtasks?.[i] ?? {})) } as unknown as RunTask;
}

/** What of a task is read only once it is opened: the list, its filters and what waits for the person show none of it, or a line. */
const LONG_FIELDS = ['prompt', 'script', 'commands', 'description', 'handoff', 'verdict', 'attemptSkills', 'outputSummary'] as const;
/** Up to here, as JSON, a task's long fields go with it: to ask for them would cost more. */
const SHORT = 240;
const LINE_CHARS = 240;

type LongFields = Pick<SurfaceTask, Extract<keyof SurfaceTask, (typeof LONG_FIELDS)[number]>>;

function longFields(task: SurfaceTask): LongFields {
  return Object.fromEntries(LONG_FIELDS.flatMap((key) => (task[key] === undefined ? [] : [[key, task[key]]]))) as LongFields;
}

/** A task as a list draws it, and what was left out of it and its subtasks, for a daemon to name by; the very task where that is short. */
export function outlineTask(task: SurfaceTask): { task: SurfaceTask; left?: unknown } {
  const left = [...walk(task)].map((one) => [one.id, longFields(one)]);
  return JSON.stringify(left).length <= SHORT ? { task } : { task: outlined(task), left };
}

function* walk(task: SurfaceTask): Iterable<SurfaceTask> {
  yield task;
  for (const one of task.subtasks) yield* walk(one);
}

function outlined({ prompt: _prompt, attemptSkills: _skills, outputSummary: _output, ...task }: SurfaceTask): SurfaceTask {
  const { script, commands, handoff, verdict } = task;
  return {
    ...task,
    description: '',
    ...(script !== undefined ? { script: line(script) } : {}),
    ...(commands ? { commands: commands.slice(0, 1) } : {}),
    ...(handoff ? { handoff: outlinedHandoff(handoff) } : {}),
    // Its first sentence is why a failed task failed, which its row says.
    ...(verdict ? { verdict: { ...verdict, reason: line(/^.*?[.!?](?=\s)/.exec(verdict.reason.trim())?.[0] ?? verdict.reason), checks: [] } } : {}),
    subtasks: task.subtasks.map(outlined),
  };
}

function outlinedHandoff({ commit: _commit, artifacts: _artifacts, subtree, ...handoff }: HandoffDigest): HandoffDigest {
  return { ...handoff, summary: '', findings: [], ...(subtree ? { subtree: { ...subtree, open: [], promoted: [], stillOpen: undefined } } : {}) };
}

function line(text: string): string {
  const [first = ''] = text.trim().split('\n');
  return first.length > LINE_CHARS ? `${textHead(first, LINE_CHARS)}…` : first;
}

/** A task of the list with the long fields of the same task read whole; where it stands, and all else the list shows, is the list's. */
export function fillTask(task: SurfaceTask, whole: SurfaceTask): SurfaceTask {
  const inside = new Map(whole.subtasks.map((one) => [one.id, one]));
  // A row keeps that a task has a handoff and a verdict: one without lost it since `whole` was read.
  const { handoff, verdict, ...long } = longFields(whole);
  return {
    ...task, ...long, ...(task.handoff && handoff ? { handoff } : {}), ...(task.verdict && verdict ? { verdict } : {}),
    subtasks: task.subtasks.map((one) => { const read = inside.get(one.id); return read ? fillTask(one, read) : one; }),
  };
}

export function planOfRows(rows: readonly PlanRow[]): SurfaceTask[] {
  return rows.map(({ task }) => task);
}

export function runOfRows(rows: readonly PlanRow[]): RunTask[] {
  return rows.map(({ task, long: _long, ...row }) => runTask(task, row));
}

/** The plan and its run as a client holds them from one reading, which the next may be the difference from. */
export interface PlanReading {
  reading: string;
  plan: SurfacePlan;
  run: RunView;
  /** The tasks that lack their long fields (`outlineTask`), each with the word for what those are now (`PlanRow.long`). */
  long?: Readonly<Record<string, string>>;
}

/**
 * `part` laid over the reading it is the difference from, or by itself when it
 * is whole; null for a difference from a reading not held. A task the part
 * leaves out stays the very task it was.
 */
export function readPlanPart(held: PlanReading | null, part: SessionPlanPart): PlanReading | null {
  if (part.since !== undefined && part.since !== held?.reading) return null;
  const base = part.since === undefined ? null : held;
  const plan = part.plan ?? base?.plan;
  const run = part.run ?? base?.run;
  if (!plan || !run) return null;
  const tasks = new Map(base?.plan.tasks.map((task) => [task.id, task]));
  const runs = new Map(base?.run.tasks.map((task) => [task.id, task]));
  const long = new Map(Object.entries(base?.long ?? {}));
  for (const { task, long: left, ...row } of part.rows) {
    tasks.set(task.id, task);
    if (left === undefined) long.delete(task.id);
    else long.set(task.id, left);
    runs.set(task.id, runTask(task, row));
  }
  const order = part.order ?? base?.plan.tasks.map(({ id }) => id) ?? [];
  const inOrder = <T>(from: ReadonlyMap<string, T>): T[] => order.flatMap((id) => from.get(id) ?? []);
  return {
    reading: part.reading,
    plan: { ...plan, tasks: inOrder(tasks) },
    run: { ...run, tasks: part.runTasks ?? inOrder(runs) },
    long: Object.fromEntries(order.flatMap((id) => (long.has(id) ? [[id, long.get(id)!]] : []))),
  };
}

/** When the first of an entry is drawn: a reply told in runs stands where each began. */
export function entryStart(entry: SerializedConversationMessage): string {
  const [run] = entry.runs ?? [];
  return run && run.startedAt < entry.timestamp ? run.startedAt : entry.timestamp;
}

/** When each entry of a research log is drawn: a subagent's steps, and the call that started it, inside the subagent where that began. */
export function researchMoments(log: readonly ResearchLogEntry[]): (entry: ResearchLogEntry) => string {
  const began = new Map(log.flatMap((entry) => ('type' in entry && entry.type === 'subagent' ? [[entry.subagentId, entry.timestamp] as const] : [])));
  const calls = spawnCalls(log);
  return (entry) => {
    if ('type' in entry) return entry.timestamp;
    return (entry.subagentId === undefined ? undefined : began.get(entry.subagentId)) ?? calls.get(entry)?.timestamp ?? entry.timestamp;
  };
}

/** The moments an entry is drawn at: a reply told in runs at each of them. */
export function entryMoments({ runs, timestamp }: SerializedConversationMessage): string[] {
  return runs?.length ? runs.map(({ startedAt }) => startedAt) : [timestamp];
}

/**
 * What of a conversation is drawn from the moment `from` on and before
 * `before`. A reply whose runs lie on both sides is in each half with its own,
 * so two halves draw what the whole does. The entry a transcript was
 * {@link condensedInto} is of no moment, and in no part.
 */
export function conversationWithin(whole: ConversationPart, { from = '', before }: { from?: string; before?: string }): Required<Pick<ConversationPart, 'conversationHistory' | 'researchLog'>> {
  const within = (at: string): boolean => at >= from && (before === undefined || at < before);
  const { conversationHistory: history = [], researchLog: research = [] } = whole;
  const momentOf = researchMoments(research);
  return {
    conversationHistory: history.slice(condensedInto(history[0]) ? 1 : 0).flatMap((entry) => {
      const { runs } = entry;
      if (!runs?.length) return within(entry.timestamp) ? [entry] : [];
      const kept = runs.filter(({ startedAt }) => within(startedAt));
      if (kept.length === runs.length) return [entry];
      if (kept.length === 0) return [];
      const half = { ...entry, runs: kept, content: kept.map(({ text }) => text).join('\n\n') };
      // The failure a sign-in is offered for is a reply's last run.
      if (kept.at(-1) !== runs.at(-1)) delete half.signIn;
      return [half];
    }),
    researchLog: research.filter((entry) => within(momentOf(entry))),
  };
}

/**
 * The conversation a client holds with a newer part of it: of what it holds,
 * all that is drawn before `joins` stays, and the part, which has everything
 * from then on, takes the place of the rest. By time and not by counting,
 * since an input that landed late is written in among what was there. A
 * transcript condensed into its first entry has that entry in every part.
 */
export function joinConversation(held: ConversationPart, part: ConversationPart, joins: string): ConversationPart {
  const older = conversationWithin(held, { before: joins });
  const newer = part.conversationHistory ?? [];
  const summary = condensedInto(newer[0]) ? [newer[0]!] : [];
  return {
    ...part,
    conversationHistory: [...summary, ...older.conversationHistory, ...newer.slice(summary.length)],
    researchLog: [...older.researchLog, ...(part.researchLog ?? [])],
  };
}
