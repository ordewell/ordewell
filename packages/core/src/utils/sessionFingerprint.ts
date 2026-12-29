import { createHash } from 'crypto';
import * as fs from 'fs';
import { flattenTasks, type LegacyPlanState, type Task } from '../models/Task';
import type { SessionData } from '../models/Session';
import { withoutSeal } from './sessionSeal';
import { sessionFileOf } from './sessionStore';

/**
 * What a session would run, in one line a person can approve on one machine
 * and have checked on another (ADR-0092).
 *
 * It covers the whole session but for {@link LEFT_OUT}, so a field added to a
 * plan later is covered without anyone thinking of it. What is left out is
 * dropped by a take-over, never carried: nothing the approval did not cover
 * comes in with the file.
 */

/** Rewritten with no change to the plan, or an account of what planning cost; {@link coveredSession} drops them. */
const LEFT_OUT: ReadonlySet<string> = new Set<keyof LegacyPlanState>(['lastUpdated', 'plannerUsage', 'contextWindows', 'researchLog']);

/** Names the rules below: a build that covers something else must not match a fingerprint made by this one. */
const VERSION = 'ow1';

const FINGERPRINT = new RegExp(`^${VERSION}-[0-9a-f]{64}$`);

/** A session's fingerprint, and the digest of each part it is made of, by the part's name, to say which one differs. */
export interface SessionFingerprint {
  fingerprint: string;
  parts: Record<string, string>;
}

/** What of a session its fingerprint covers: all that a take-over brings in. */
export interface CoveredSession {
  id: string;
  goal: string;
  plan: LegacyPlanState;
}

/** A session no fingerprint can be given for, because its parts cannot be told apart. */
export class UnreadableSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnreadableSessionError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** JSON with every object's keys in one order, so the same content always gives the same text. No character is changed: a hidden one counts. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item ?? null)).join(',')}]`;
  if (!isRecord(value)) return JSON.stringify(value) ?? 'null';
  const fields = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${fields.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

const digest = (text: string): string => createHash('sha256').update(text, 'utf-8').digest('hex');

/** Two tasks of one id would share their parts' names, and one could then hide behind the other. */
function assertDistinctTasks(tasks: unknown, seen = new Set<string>()): asserts tasks is Task[] {
  if (!Array.isArray(tasks)) throw new UnreadableSessionError('The session has no list of tasks.');
  for (const task of tasks as unknown[]) {
    if (!isRecord(task) || typeof task.id !== 'string' || task.id === '') throw new UnreadableSessionError('The session holds a task with no id.');
    if (seen.has(task.id)) throw new UnreadableSessionError(`The session holds two tasks with the id ${JSON.stringify(task.id)}.`);
    seen.add(task.id);
    if (task.subtasks !== undefined) assertDistinctTasks(task.subtasks, seen);
  }
}

/**
 * What of `session` its fingerprint covers. Its approval is spelled out as a
 * load reads one a plan does not state, so opening a session changes nothing
 * here, and a plan's status cannot approve it unseen.
 */
export function coveredSession(session: SessionData): CoveredSession {
  const { meta, plan } = (session ?? {}) as Partial<SessionData>;
  if (!isRecord(meta) || typeof meta.id !== 'string' || typeof meta.goal !== 'string' || !isRecord(plan)) {
    throw new UnreadableSessionError('This is not a session: it has no id, goal and plan.');
  }
  assertDistinctTasks(plan.tasks);
  // What a person is told of these is how many there are, and only a list says that truly.
  for (const list of ['conversationHistory', 'pendingTurns', 'queuedMessages', 'decisionRecord'] as const) {
    if (plan[list] !== undefined && !Array.isArray(plan[list])) throw new UnreadableSessionError(`The session's ${list} is not a list.`);
  }
  const kept = Object.fromEntries(Object.entries(plan).filter(([field]) => !LEFT_OUT.has(field))) as unknown as LegacyPlanState;
  kept.approved ??= kept.status !== 'draft' && kept.status !== 'rejected';
  kept.approvedTasks ??= kept.approved ? flattenTasks(kept.tasks).map((task) => task.id) : [];
  return { id: meta.id, goal: meta.goal, plan: kept };
}

/** Where each task stands: a task moved, added or taken out changes this, whatever its own fields say. */
const outline = (tasks: readonly Task[]): unknown[] => tasks.map((task) => [task.id, outline(task.subtasks ?? [])]);

/** One name per part, plain enough to read; an id or a field is a stranger's text, so nothing in it can pass for a separator. */
function partName(...names: string[]): string {
  try {
    return names.map(encodeURIComponent).join('/');
  } catch {
    throw new UnreadableSessionError('The session holds a name that is not valid text.');
  }
}

/**
 * The fingerprint of `session` as its file holds it, not as the daemon sends
 * it: the wire leaves out the planner choice and the runner list. The one
 * place a fingerprint is made.
 */
export function sessionFingerprint(session: SessionData): SessionFingerprint {
  const { id, goal, plan } = coveredSession(session);
  const { tasks, ...rest } = plan;
  const parts: Record<string, string> = {};
  const add = (name: string, value: unknown): void => { parts[name] = digest(canonical(value)); };
  add(partName('id'), id);
  add(partName('goal'), goal);
  add(partName('tasks'), outline(tasks));
  for (const [field, value] of Object.entries(rest)) if (value !== undefined) add(partName('plan', field), value);
  for (const task of flattenTasks(tasks)) {
    for (const [field, value] of Object.entries(task)) if (field !== 'subtasks' && value !== undefined) add(partName('task', task.id, field), value);
  }
  return { fingerprint: fingerprintOfParts(parts), parts };
}

/** The fingerprint the parts give: how a list of parts from anywhere is held to the fingerprint a person approved. */
export function fingerprintOfParts(parts: Readonly<Record<string, string>>): string {
  return `${VERSION}-${digest(canonical(parts))}`;
}

/** Whether `text` is a fingerprint this build can compare. */
export function isSessionFingerprint(text: string): boolean {
  return FINGERPRINT.test(text);
}

/** The fingerprint of a saved session, read from its file as it is; null when no file holds it. */
export function savedSessionFingerprint(sessionId: string, baseDir?: string): SessionFingerprint | null {
  const file = sessionFileOf(sessionId, baseDir);
  return file === null ? null : sessionFingerprint(readSessionFile(file));
}

/** A session file as it is, whoever wrote it: read to compare or show, never to open. */
export function readSessionFile(file: string): SessionData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err: unknown) {
    throw new UnreadableSessionError(`${file} cannot be read as a session: ${(err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ')}`);
  }
  if (!isRecord(parsed)) throw new UnreadableSessionError(`${file} is not a session file.`);
  return withoutSeal(parsed) as unknown as SessionData;
}

/** One way a session differs from the approved one: a field of a task (`task` set), a whole task, or a field of the plan. */
export interface SessionDifference {
  kind: 'changed' | 'added' | 'missing';
  /** The task's id; absent for a part of the plan itself. */
  task?: string;
  /** Absent when the whole task was added or is missing. */
  field?: string;
}

/** What differs between the approved parts and those a file gives, whole tasks first said as such. */
export function sessionDifferences(approved: Readonly<Record<string, string>>, found: Readonly<Record<string, string>>): SessionDifference[] {
  const taskOf = (name: string): string | undefined => (name.startsWith('task/') ? name.split('/')[1] : undefined);
  const tasksIn = (parts: Readonly<Record<string, string>>): Set<string> => new Set(Object.keys(parts).map(taskOf).filter((id): id is string => id !== undefined));
  const were = tasksIn(approved);
  const are = tasksIn(found);
  const differences: SessionDifference[] = [
    ...[...are].filter((id) => !were.has(id)).map((id): SessionDifference => ({ kind: 'added', task: decodeURIComponent(id) })),
    ...[...were].filter((id) => !are.has(id)).map((id): SessionDifference => ({ kind: 'missing', task: decodeURIComponent(id) })),
  ];
  const whole = differences.length > 0;
  for (const name of [...new Set([...Object.keys(approved), ...Object.keys(found)])].sort()) {
    if (approved[name] === found[name]) continue;
    const task = taskOf(name);
    if (task !== undefined && !(were.has(task) && are.has(task))) continue;
    // The outline differs with every task added or missing, which is said already.
    if (name === 'tasks' && whole) continue;
    const kind = !Object.hasOwn(approved, name) ? 'added' : !Object.hasOwn(found, name) ? 'missing' : 'changed';
    const field = decodeURIComponent(name.split('/').at(-1)!);
    differences.push({ kind, ...(task !== undefined ? { task: decodeURIComponent(task) } : {}), field: name === 'tasks' ? 'order of tasks' : field });
  }
  return differences;
}
