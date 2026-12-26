import { createHash } from 'node:crypto';
import {
  condensedInto, conversationWithin, entryMoments, entryStart, outlineTask, planProgressCount, planRows, researchMoments, sessionTrimmedAt, surfacePlan, surfaceTask,
  type ConversationPart, type LegacyPlanState, type PlannerTurnFrame, type PlannerTurnReplay, type PlanRow, type ResearchLogEntry, type SerializedConversationMessage, type SessionChatPart, type SessionPlanPart, type SessionTaskPart, type StreamStamp, type SurfaceTask,
} from '@ordewell/core';
import type { OrchestratorPool } from '../pool/orchestratorPool';
import { CONVERSATION_BYTES, WHOLE_BYTES, lightRunTasks, lightTasks, shortStep } from './lightCopy';

/*
 * A session answered in parts (ADR-0090, "Opening a session"), for a client
 * that draws the chat first: `chat` is one screen's worth and small whatever
 * the session's size, and `plan` is every task once, or only those that
 * changed since a reading the client holds.
 */

/** How far back the first picture of a conversation goes, as JSON: half a second at 1 Mbit/s, and some screens of a phone. */
const CHAT_BYTES = 48 * 1024;
/** What is kept of what a tool was asked, and of what it said, in a subagent of very many steps. */
const LINE_CHARS = 80;
/** What a turn under way is told by at most, beside its words. */
const TURN_BYTES = 32 * 1024;
/** Sessions whose last reading of the plan is remembered, by a hash for each task. */
const REMEMBERED = 16;

/** What `sessions.load` was asked with, beyond the session. */
export interface PartQuery {
  since?: string;
  after?: string;
  /** The chat's older page: what is drawn before this moment. */
  before?: string;
  /** The plan as a list draws it (`outlineTask`). */
  light?: boolean;
  /** The task that was opened. */
  task?: string;
  /** Asked for a phone: a very large plan goes as `lightCopy.ts` cuts it. */
  metered: boolean;
}

/** What is told of one session's plan so far: each part by its hash, and the number of the reading it last changed in. */
interface Told {
  /** Its first reading's number: an older one was of a count forgotten since. */
  first: number;
  count: number;
  rows: Map<string, { hash: string; changed: number }>;
  order: { hash: string; changed: number };
  plan: { hash: string; changed: number };
  run: { hash: string; changed: number };
}

export class SessionParts {
  private readonly told = new Map<string, Told>();
  /** One count for every session, so a session forgotten and read again never gives a number twice. */
  private readings = 0;

  constructor(private readonly pool: OrchestratorPool) {}

  /** The chat of a session the pool holds, all of it read in one tick with its position. */
  chat(id: string, workspace: string, plan: LegacyPlanState, { since, after, before }: PartQuery): SessionChatPart {
    const { pool } = this;
    const turn = pool.plannerTurn(id);
    const position = pool.streamPosition(id);
    const head = { ok: true, part: 'chat', goal: pool.getGoal(id), position } as const;
    if (before === undefined && since === stampText(position)) return { ...head, unchanged: true };
    const plannerTurnId = pool.plannerTurnId(id);
    const plannerCompaction = pool.plannerCompaction(id);
    const run = pool.runSnapshot(id);
    const trimmedAt = sessionTrimmedAt(id, workspace);
    // What a turn wrote while it runs is told by its frames: the client would leave it out again (`beforeOpenTurn`).
    const history = turn?.transcriptFrom === undefined ? plan.conversationHistory : plan.conversationHistory?.slice(0, turn.transcriptFrom);
    const { conversationHistory, researchLog, plannerUsage, pendingTurns } = surfacePlan({ ...plan, tasks: [], conversationHistory: history });
    if (before !== undefined) return { ...head, before, ...olderPage({ conversationHistory, researchLog }, before) };
    return {
      ...head,
      ...newestPart({ conversationHistory, researchLog, plannerUsage, pendingTurns }, after),
      ...(plannerTurnId ? { plannerTurnId } : {}),
      ...(plannerCompaction ? { plannerCompaction } : {}),
      ...(turn ? { plannerTurn: lightTurn(turn) } : {}),
      approvals: pool.announcedApprovals(id),
      ...(run ? { run: { ...(run.activity ? { activity: run.activity } : {}), escalations: run.escalations ?? [] }, progress: planProgressCount(run.tasks) } : {}),
      ...(trimmedAt ? { trimmedAt } : {}),
    };
  }

  /** One task of the plan whole, for the list that has it without its long fields; of a subtask, the plan's task that holds it. */
  task(id: string, _workspace: string, plan: LegacyPlanState, { task: taskId }: PartQuery): SessionTaskPart {
    const read = { ok: true, part: 'task', position: this.pool.streamPosition(id) } as const;
    const within = (tasks: LegacyPlanState['tasks']): boolean => tasks.some((task) => task.id === taskId || within(task.subtasks ?? []));
    const found = plan.tasks.find((task) => within([task]));
    if (!found) return read;
    const task = surfaceTask(found);
    const { left } = outlineTask(task);
    return { ...read, task, ...(left === undefined ? {} : { long: wordFor(left) }) };
  }

  /** The plan of a session the pool holds with its run, or what changed since the reading `since` names. */
  plan(id: string, workspace: string, plan: LegacyPlanState, { since, metered, light = false }: PartQuery): SessionPlanPart {
    const { tasks: allRun, ...run } = this.pool.runSnapshot(id) ?? { tasks: [], runMerge: null, handoff: null, mergeResult: null };
    const position = this.pool.streamPosition(id);
    const { tasks: whole, ...rest } = surfacePlan({ ...plan, conversationHistory: undefined, researchLog: undefined, plannerUsage: undefined, pendingTurns: undefined });
    const cut = !light && metered && JSON.stringify(whole).length > WHOLE_BYTES;
    const long = new Map<string, string>();
    const listed = (task: SurfaceTask): SurfaceTask => {
      const { task: outline, left } = outlineTask(task);
      if (left !== undefined) long.set(task.id, wordFor(left));
      return outline;
    };
    const tasks = light ? whole.map(listed) : cut ? lightTasks(whole) : whole;
    const shortened = new Set(tasks.filter((task, i) => task !== whole[i]));
    const partsOf = (task: SurfaceTask): ReadonlySet<string> => (!shortened.has(task) ? NONE : light ? OUTLINED : SHORTENED);
    const paired = planRows(tasks, allRun, partsOf, light ? partsOf : undefined);
    const runTasks = cut && !paired ? lightRunTasks(allRun) : allRun;
    const rows = (paired ?? tasks.map((task): PlanRow => ({ task }))).map((row): PlanRow => { const left = long.get(row.task.id); return left === undefined ? row : { ...row, long: left }; });

    const key = `${workspace}\n${id}\n${light ? 'light' : metered}`;
    const was = this.told.get(key);
    // Taken out and put back: what was read longest ago is what goes when there is no room.
    this.told.delete(key);
    const count = this.readings + 1;
    const now = was ?? { first: count, count: 0, rows: new Map(), order: NEVER, plan: NEVER, run: NEVER };
    const mark = (before: { hash: string; changed: number } | undefined, value: unknown) => {
      const hash = hashOf(value);
      return before?.hash === hash ? before : { hash, changed: count };
    };
    const next: Told = {
      first: now.first,
      count,
      // With whether its run is told in it: once it is again, every row says what none did.
      rows: new Map(rows.map((row) => [row.task.id, mark(now.rows.get(row.task.id), [paired !== null, row])])),
      order: mark(now.order, rows.map(({ task }) => task.id)),
      plan: mark(now.plan, { ...rest, lastUpdated: undefined }),
      run: mark(now.run, paired ? run : { run, runTasks }),
    };
    const changed = [next.order, next.plan, next.run, ...next.rows.values()].some((one) => one.changed === count);
    if (changed) this.readings = count;
    else next.count = now.count;
    this.told.set(key, next);
    if (this.told.size > REMEMBERED) this.told.delete(this.told.keys().next().value!);

    const read = { ok: true, part: 'plan', position, reading: `${position.stream}.${next.count}` } as const;
    const base = was && since?.startsWith(`${position.stream}.`) ? Number(since.slice(position.stream.length + 1)) : NaN;
    // No reading of this daemon's, or one it has not given yet.
    if (!was || !Number.isInteger(base) || base < was.first || base > was.count) {
      return { ...read, order: rows.map(({ task }) => task.id), rows, plan: rest, run, ...(paired ? {} : { runTasks }) };
    }
    const news = (one: { changed: number }): boolean => one.changed > base;
    return {
      ...read,
      since: since!,
      ...(news(next.order) ? { order: rows.map(({ task }) => task.id) } : {}),
      rows: rows.filter(({ task }) => news(next.rows.get(task.id)!)),
      ...(news(next.plan) ? { plan: rest } : {}),
      ...(news(next.run) ? { run } : {}),
      ...(paired ? {} : { runTasks }),
    };
  }
}

function hashOf(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('base64');
}

/** What names a task's long fields: it is sent with every row, and is only ever compared with one of the same task. */
function wordFor(left: unknown): string {
  return hashOf(left).slice(0, 12);
}

const NEVER = { hash: '', changed: 0 };
const NONE: ReadonlySet<string> = new Set();
/** What `lightTasks` shortens of a task: there the run, which has it whole, says what the task does. */
const SHORTENED: ReadonlySet<string> = new Set(['prompt', 'script', 'commands', 'handoff', 'verdict', 'attemptUsage']);

/** The same of `outlineTask`. */
const OUTLINED: ReadonlySet<string> = new Set([...SHORTENED, 'description']);

/** A position as a client names it back. */
export function stampText({ stream, seq }: StreamStamp): string {
  return `${stream}.${seq}`;
}

/** What a conversation draws, by when: a transcript entry or a run of one, or an entry of the research log. */
interface Piece {
  at: string;
  bytes: number;
  /** The person's own message. */
  question?: boolean;
}

interface Conversation {
  from: ConversationPart;
  /** The entry the transcript was condensed into, which everything after it is read by. */
  condensed: SerializedConversationMessage[];
  /** Newest first. */
  pieces: Piece[];
  /** When its entries begin, and each run of one: a client may hold the end of a reply alone. */
  starts: ReadonlySet<string>;
}

function read(from: ConversationPart): Conversation {
  const history = from.conversationHistory ?? [];
  const condensed = condensedInto(history[0]) ? [history[0]!] : [];
  const rest = history.slice(condensed.length);
  // The steps of the turns that were condensed went with them, though the log still has them.
  const kept = condensed.length > 0 && rest[0] ? entryStart(rest[0]) : '';
  const research = shortSteps((from.researchLog ?? []).filter(({ timestamp }) => timestamp >= kept));
  const momentOf = researchMoments(research);
  const pieces = [
    ...rest.flatMap((entry): Piece[] => {
      const moments = entryMoments(entry);
      const bytes = JSON.stringify(entry).length / moments.length;
      return moments.map((at) => ({ at, bytes, question: entry.role === 'user' && !entry.kind }));
    }),
    ...research.map((entry): Piece => ({ at: momentOf(entry), bytes: JSON.stringify(entry).length })),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return { from: { ...from, conversationHistory: history, researchLog: research }, condensed, pieces, starts: new Set(rest.flatMap((entry) => [entryStart(entry), ...entryMoments(entry)])) };
}

/** Each step cut to what a phone is sent of one; to a line where one subagent, whose steps are never parted from it, took too many. */
function shortSteps(research: readonly ResearchLogEntry[]): ResearchLogEntry[] {
  const inside = new Map<string, number>();
  const short = research.map((entry) => shortStep(entry));
  for (const entry of short) if (!('type' in entry) && entry.subagentId !== undefined) inside.set(entry.subagentId, (inside.get(entry.subagentId) ?? 0) + JSON.stringify(entry).length);
  return short.map((entry) => (!('type' in entry) && entry.subagentId !== undefined && inside.get(entry.subagentId)! > CHAT_BYTES ? shortStep(entry, LINE_CHARS) : entry));
}

/**
 * The newest of a conversation, messages and research alike, back to one
 * moment: with `after`, everything since then where that is no more than a
 * phone is sent of a conversation, which joins what the client holds; else
 * one picture's worth, and on to the person's own newest message where that is
 * near. A moment is never split, so what is older is what is drawn strictly
 * before `earlier`.
 */
function newestPart(whole: ConversationPart, after: string | undefined): Pick<SessionChatPart, 'conversation' | 'joins' | 'earlier'> {
  const { from, condensed, pieces, starts } = read(whole);
  const since = (at: string): ConversationPart => {
    const { conversationHistory, researchLog } = conversationWithin(from, { from: at });
    return { ...from, conversationHistory: [...condensed, ...conversationHistory], researchLog };
  };
  // An entry the client counts from that is there no more was taken back, and so may be others it holds.
  if (after !== undefined && starts.has(after) && sum(pieces.filter(({ at }) => at >= after)) <= CONVERSATION_BYTES) return { conversation: since(after), joins: after };
  const question = pieces.findIndex((piece) => piece.question);
  let end = endOfPage(pieces);
  if (question >= end && sum(pieces.slice(0, question + 1)) <= 2 * CHAT_BYTES) {
    end = question + 1;
    while (end < pieces.length && pieces[end]!.at === pieces[question]!.at) end++;
  }
  return { conversation: pieces.length > 0 ? since(pieces[end - 1]!.at) : { ...from }, ...(end < pieces.length ? { earlier: pieces[end - 1]!.at } : {}) };
}

/** The newest page of what is drawn before a moment: that of a transcript that was condensed ends with what it was condensed into. */
function olderPage(whole: ConversationPart, before: string): Pick<SessionChatPart, 'conversation' | 'earlier'> {
  const { from, condensed, pieces } = read(whole);
  const older = pieces.filter(({ at }) => at < before);
  const end = endOfPage(older);
  const last = end === older.length;
  const { conversationHistory, researchLog } = conversationWithin(from, { from: older[end - 1]?.at, before });
  return { conversation: { conversationHistory: [...(last ? condensed : []), ...conversationHistory], researchLog }, ...(last ? {} : { earlier: older[end - 1]!.at }) };
}

/** How many pieces, newest first, make one picture: the newest whatever its size, and with the last all that is of its moment. */
function endOfPage(pieces: readonly Piece[]): number {
  let bytes = 0;
  let end = 0;
  for (; end < pieces.length; end++) {
    bytes += pieces[end]!.bytes;
    if (end > 0 && bytes > CHAT_BYTES && pieces[end]!.at !== pieces[end - 1]!.at) break;
  }
  return end;
}

function sum(pieces: readonly Piece[]): number {
  return pieces.reduce((bytes, piece) => bytes + piece.bytes, 0);
}

/** What of a turn there may be hundreds of, and no word of the reply nor anything that waits. */
const MANY: ReadonlySet<PlannerTurnFrame['type']> = new Set(['research_step', 'research_step_done', 'planner_thinking_delta', 'approval_decided']);

/** A running turn as a phone joins it: all it said, and the latest of its steps, each cut as a landed one is. */
function lightTurn({ turnId, frames }: PlannerTurnReplay): PlannerTurnReplay {
  let bytes = 0;
  const kept: PlannerTurnFrame[] = [];
  for (const frame of [...frames].reverse()) {
    const light = frame.type === 'research_step_done' ? { ...frame, step: shortStep(frame.step) } : frame;
    if (MANY.has(frame.type)) {
      const size = JSON.stringify(light).length;
      if (bytes + size > TURN_BYTES) { bytes = TURN_BYTES; continue; }
      bytes += size;
    }
    kept.push(light);
  }
  return { turnId, frames: kept.reverse() };
}
