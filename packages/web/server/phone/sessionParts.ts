import { createHash } from 'node:crypto';
import {
  entryStart, planProgressCount, planRows, sessionTrimmedAt, surfacePlan,
  type ConversationPart, type LegacyPlanState, type PlannerTurnFrame, type PlannerTurnReplay, type PlanRow, type ResearchLogEntry, type SessionChatPart, type SessionPlanPart, type StreamStamp,
} from '@ordewell/core';
import type { OrchestratorPool } from '../pool/orchestratorPool';
import { CONVERSATION_BYTES, WHOLE_BYTES, lightRunTasks, lightTasks, piecesOf, shortStep } from './lightCopy';

/*
 * A session answered in parts (ADR-0090, "Opening a session"), for a client
 * that draws the chat first: `chat` is one screen's worth and small whatever
 * the session's size, and `plan` is every task once, or only those that
 * changed since a reading the client holds.
 */

/** How far back the first picture of a conversation goes, as JSON: half a second at 1 Mbit/s, and some screens of a phone. */
const CHAT_BYTES = 48 * 1024;
/** What a turn under way is told by at most, beside its words. */
const TURN_BYTES = 32 * 1024;
/** Sessions whose last reading of the plan is remembered, by a hash for each task. */
const REMEMBERED = 16;

/** What `sessions.load` was asked with, beyond the session. */
export interface PartQuery {
  since?: string;
  after?: string;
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
  chat(id: string, workspace: string, plan: LegacyPlanState, { since, after }: PartQuery): SessionChatPart {
    const { pool } = this;
    const turn = pool.plannerTurn(id);
    const position = pool.streamPosition(id);
    const head = { ok: true, part: 'chat', goal: pool.getGoal(id), position } as const;
    if (since === stampText(position)) return { ...head, unchanged: true };
    const plannerTurnId = pool.plannerTurnId(id);
    const plannerCompaction = pool.plannerCompaction(id);
    const run = pool.runSnapshot(id);
    const trimmedAt = sessionTrimmedAt(id, workspace);
    // What a turn wrote while it runs is told by its frames: the client would leave it out again (`beforeOpenTurn`).
    const history = turn?.transcriptFrom === undefined ? plan.conversationHistory : plan.conversationHistory?.slice(0, turn.transcriptFrom);
    const { conversationHistory, researchLog, plannerUsage, pendingTurns } = surfacePlan({ ...plan, tasks: [], conversationHistory: history });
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

  /** The plan of a session the pool holds with its run, or what changed since the reading `since` names. */
  plan(id: string, workspace: string, plan: LegacyPlanState, { since, metered }: PartQuery): SessionPlanPart {
    const { tasks: allRun, ...run } = this.pool.runSnapshot(id) ?? { tasks: [], runMerge: null, handoff: null, mergeResult: null };
    const position = this.pool.streamPosition(id);
    const { tasks: whole, ...rest } = surfacePlan({ ...plan, conversationHistory: undefined, researchLog: undefined, plannerUsage: undefined, pendingTurns: undefined });
    const cut = metered && JSON.stringify(whole).length > WHOLE_BYTES;
    const tasks = cut ? lightTasks(whole) : whole;
    const shortened = new Set(tasks.filter((task, i) => task !== whole[i]));
    const paired = planRows(tasks, allRun, (task) => (shortened.has(task) ? SHORTENED : NONE));
    const runTasks = cut && !paired ? lightRunTasks(allRun) : allRun;
    const rows: PlanRow[] = paired ?? tasks.map((task) => ({ task }));

    const key = `${workspace}\n${id}\n${metered}`;
    const was = this.told.get(key);
    // Taken out and put back: what was read longest ago is what goes when there is no room.
    this.told.delete(key);
    const count = this.readings + 1;
    const now = was ?? { first: count, count: 0, rows: new Map(), order: NEVER, plan: NEVER, run: NEVER };
    const mark = (before: { hash: string; changed: number } | undefined, value: unknown) => {
      const hash = createHash('sha1').update(JSON.stringify(value)).digest('base64');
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

const NEVER = { hash: '', changed: 0 };
const NONE: ReadonlySet<string> = new Set();
/** What `lightTasks` shortens of a task: there the run, which has it whole, says what the task does. */
const SHORTENED: ReadonlySet<string> = new Set(['prompt', 'script', 'commands', 'handoff', 'verdict', 'attemptUsage']);

/** A position as a client names it back. */
export function stampText({ stream, seq }: StreamStamp): string {
  return `${stream}.${seq}`;
}

/**
 * The newest of a conversation, messages and research alike, back to one
 * moment: with `after`, everything since then where that is no more than a
 * phone is sent of a conversation, which joins what the client holds; else
 * one picture's worth, and on to the person's own newest message where that is
 * near. A moment is never split, so what is older is what began strictly
 * before `earlier`.
 */
function newestPart(from: ConversationPart, after: string | undefined): Pick<SessionChatPart, 'conversation' | 'joins' | 'earlier'> {
  const history = from.conversationHistory ?? [];
  const research = (from.researchLog ?? []).map(shortStep);
  // One condensed into its first entry is read by it, so it goes with any part.
  const condensed = history[0]?.kind === 'compaction' ? [history[0]] : [];
  const rest = history.slice(condensed.length);
  const { pieces, stepsOf } = piecesOf(rest, research);
  const inside = (entry: ResearchLogEntry | undefined): readonly ResearchLogEntry[] => (entry && 'type' in entry && entry.type === 'subagent' ? stepsOf.get(entry.subagentId) ?? [] : []);
  const sizeOf = (i: number): number => {
    const { first, entry } = pieces[i]!;
    return JSON.stringify(first === undefined ? entry : rest[first]).length + (entry ? JSON.stringify(inside(entry)).length : 0);
  };
  const part = (end: number): ConversationPart => {
    const cut = pieces[end - 1]?.at ?? '';
    const kept = new Set(pieces.slice(0, end).flatMap(({ entry }) => (entry ? [entry, ...inside(entry)] : [])));
    return { ...from, conversationHistory: [...condensed, ...rest.filter((entry) => end > 0 && entryStart(entry) >= cut)], researchLog: research.filter((entry) => kept.has(entry)) };
  };

  if (after !== undefined) {
    let bytes = 0;
    let end = 0;
    while (end < pieces.length && pieces[end]!.at >= after && bytes <= CONVERSATION_BYTES) bytes += sizeOf(end++);
    if (bytes <= CONVERSATION_BYTES) return { conversation: part(end), joins: after };
  }
  const question = pieces.findIndex(({ first }) => first !== undefined && rest[first]!.role === 'user' && !rest[first]!.kind);
  let bytes = 0;
  let end = 0;
  let far = false;
  for (; end < pieces.length; end++) {
    const size = sizeOf(end);
    // The newest goes whatever its size, and with a piece all that began when it did.
    if (end > 0 && bytes + size > CHAT_BYTES && pieces[end]!.at !== pieces[end - 1]!.at) {
      far ||= end > question || bytes + sum(sizeOf, end, question + 1) > 2 * CHAT_BYTES;
      if (far || end > question) break;
    }
    bytes += size;
  }
  return { conversation: part(end), ...(end < pieces.length ? { earlier: pieces[end - 1]!.at } : {}) };
}

function sum(sizeOf: (i: number) => number, from: number, to: number): number {
  let bytes = 0;
  for (let i = from; i < to; i++) bytes += sizeOf(i);
  return bytes;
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
