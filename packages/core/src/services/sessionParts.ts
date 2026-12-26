import type { ConversationPart, PlanRow, RunRow, SessionPlanPart } from '../daemonContract';
import type { ResearchLogEntry } from '../models/Task';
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

function runRow(task: SurfaceTask, run: RunTask, shortened: ReadonlySet<string>): RunRow | null {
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
    const row = runRow(one, subtasks[i]!, NONE);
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
 * run says what the task does.
 */
export function planRows(tasks: readonly SurfaceTask[], run: readonly RunTask[], shortened: (task: SurfaceTask) => ReadonlySet<string> = () => NONE): PlanRow[] | null {
  if (tasks.length !== run.length) return null;
  const rows: PlanRow[] = [];
  for (const [i, task] of tasks.entries()) {
    const row = runRow(task, run[i]!, shortened(task));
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

export function planOfRows(rows: readonly PlanRow[]): SurfaceTask[] {
  return rows.map(({ task }) => task);
}

export function runOfRows(rows: readonly PlanRow[]): RunTask[] {
  return rows.map(({ task, ...row }) => runTask(task, row));
}

/** The plan and its run as a client holds them from one reading, which the next may be the difference from. */
export interface PlanReading {
  reading: string;
  plan: SurfacePlan;
  run: RunView;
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
  for (const { task, ...row } of part.rows) {
    tasks.set(task.id, task);
    runs.set(task.id, runTask(task, row));
  }
  const order = part.order ?? base?.plan.tasks.map(({ id }) => id) ?? [];
  const inOrder = <T>(from: ReadonlyMap<string, T>): T[] => order.flatMap((id) => from.get(id) ?? []);
  return {
    reading: part.reading,
    plan: { ...plan, tasks: inOrder(tasks) },
    run: { ...run, tasks: part.runTasks ?? inOrder(runs) },
  };
}

/** When the first of an entry is drawn: a reply told in runs stands where each began. */
export function entryStart(entry: SerializedConversationMessage): string {
  const [run] = entry.runs ?? [];
  return run && run.startedAt < entry.timestamp ? run.startedAt : entry.timestamp;
}

/**
 * The conversation a client holds with a newer part of it: of what it holds,
 * all that began before `joins` stays, and the part, which has everything from
 * then on, takes the place of the rest. By time and not by counting, since an
 * input that landed late is written in among what was there. A transcript
 * condensed into its first entry has that entry in every part.
 */
export function joinConversation(held: ConversationPart, part: ConversationPart, joins: string): ConversationPart {
  const older = (entry: ResearchLogEntry): boolean => entry.timestamp < joins;
  const newer = part.conversationHistory ?? [];
  const summary = newer[0]?.kind === 'compaction' && entryStart(newer[0]) < joins ? [newer[0]] : [];
  const kept = (held.conversationHistory ?? []).filter((entry, i) => entryStart(entry) < joins && !(i === 0 && summary.length > 0 && entry.kind === 'compaction'));
  return {
    ...part,
    conversationHistory: [...summary, ...kept, ...newer.slice(summary.length)],
    researchLog: [...(held.researchLog ?? []).filter(older), ...(part.researchLog ?? [])],
  };
}
