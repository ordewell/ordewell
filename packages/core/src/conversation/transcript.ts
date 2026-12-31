import { repeatsUnansweredOpening, type ResearchLogEntry, type ResearchStep, type SkillLoadNotice, type SubagentLogEntry } from '../models/Task';
import type { SerializedConversationMessage, SerializedPendingTurn } from '../services/SessionMessage';
import { isMeasured, usageLine, type PlannerUsage } from '../models/Usage';
import type { DisplayBlock, MessageRole } from './blocks';
import { compactionBlock, planMarker, settledMessage, signedOutFailure, skillLoadBlock, skillLoadNotice, subagentBlock, toolFromStep, usageBlock, userMessage } from './records';
import type { ConversationView } from './reduce';
import { isCheckpoint } from '../services/conversationSummary';

/** One top-level block before it has an id, and where it falls in time. */
interface Placed {
  at: string;
  /** Breaks a tie in `at`: a user's message, then the research it caused, then what the turn settled on. */
  rank: number;
  build: (nextId: () => string) => DisplayBlock;
}

const USER = 0;
const RESEARCH = 1;
const SETTLED = 2;

/** `loaded`: the skills the entries after a user's message say it loaded. */
function fromEntry(entry: SerializedConversationMessage, loaded: readonly SkillLoadNotice[] = []): Placed['build'] {
  if (entry.kind === 'plan_generated') return (id) => ({ type: 'plan', id: id(), text: '', ...planMarker(entry.content) });
  if (entry.kind === 'skill_load' && entry.skill) {
    const { skill } = entry;
    return (id) => skillLoadBlock(id(), skillLoadNotice(skill));
  }
  if (entry.kind === 'compaction') {
    const checkpoint = isCheckpoint(entry.checkpoint) ? entry.checkpoint : undefined;
    return (id) => compactionBlock(id(), {
      compactionId: checkpoint?.id, origin: 'ordewell', trigger: checkpoint?.trigger ?? 'manual', status: 'condensed', summary: entry.content,
    });
  }
  if (entry.role === 'user' && !entry.kind) return (id) => userMessage(id(), entry.content, loaded.map(skillLoadNotice), { forced: entry.forced, from: entry.from, attachments: entry.attachments });
  const { signIn } = entry;
  if (signIn) return (id) => signedOutFailure(id(), entry.content, signIn);
  return (id) => settledMessage(id(), roleOf(entry), entry.content);
}

/** One run of a saved reply: a signed-out failure is its last, the note written in the reply's place. */
function runBlock(id: string, entry: SerializedConversationMessage, text: string, last: boolean): DisplayBlock {
  return entry.signIn && last ? signedOutFailure(id, text, entry.signIn) : settledMessage(id, roleOf(entry), text);
}

function roleOf(entry: SerializedConversationMessage): MessageRole {
  switch (entry.kind) {
    case 'system': case 'execution': case 'machine_action': return 'system';
    case 'wake_up': return 'wake_up';
    case 'supervisor': return 'supervisor';
    case 'error': return 'error';
    default: return entry.role === 'user' ? 'user' : 'planner';
  }
}

function loadsAfter(entries: readonly SerializedConversationMessage[], index: number): SkillLoadNotice[] {
  const loads: SkillLoadNotice[] = [];
  for (let i = index + 1; i < entries.length && entries[i].kind === 'skill_load'; i++) {
    const { skill } = entries[i];
    if (skill?.invokedBy === 'user') loads.push(skill);
  }
  return loads;
}

// A skill load ranks with the message that caused it: same time, same rank,
// and the stable sort keeps it right under the message. A run update is a
// turn's input too, ahead of the research it caused.
function rankOf(entry: SerializedConversationMessage): number {
  return entry.role === 'user' && (!entry.kind || entry.kind === 'skill_load' || entry.kind === 'wake_up') ? USER : SETTLED;
}

function spawnBrief(step: ResearchStep): string | undefined {
  try {
    const args: unknown = JSON.parse(step.args);
    const prompt = args && typeof args === 'object' ? (args as Record<string, unknown>).prompt : undefined;
    return typeof prompt === 'string' ? prompt.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which subagent a planner step started, if it did. The log keeps no link: a
 * harness planner's subagent takes its call's id, and an ADR-0005 research
 * agent is briefed with its spawn call's prompt, trimmed.
 */
function spawnedBy(step: ResearchStep, unclaimed: SubagentLogEntry[]): SubagentLogEntry | undefined {
  const byId = unclaimed.find((e) => e.subagentId === step.toolCallId);
  if (byId) return byId;
  if (step.tool !== 'spawn_research_agent') return undefined;
  const brief = spawnBrief(step);
  return brief === undefined ? undefined : unclaimed.find((e) => e.brief === brief);
}

/** The planner's calls that started a subagent of the log, each with it: a call's own record is written only once the subagent is done. */
export function spawnCalls(log: readonly ResearchLogEntry[]): ReadonlyMap<ResearchLogEntry, SubagentLogEntry> {
  const subagents = log.filter((e): e is SubagentLogEntry => 'type' in e && e.type === 'subagent');
  const own = new Set(subagents.map((e) => e.subagentId));
  const unclaimed = [...subagents];
  const calls = new Map<ResearchLogEntry, SubagentLogEntry>();
  for (const entry of unclaimed.length > 0 ? log : []) {
    if ('type' in entry || (entry.subagentId && own.has(entry.subagentId))) continue;
    const spawned = spawnedBy(entry, unclaimed);
    if (!spawned) continue;
    unclaimed.splice(unclaimed.indexOf(spawned), 1);
    calls.set(entry, spawned);
  }
  return calls;
}

/** Whether a transcript was condensed into this entry, its first: a compaction made since stands where it was made, and nothing before it is gone. */
export function condensedInto(first: SerializedConversationMessage | undefined): boolean {
  return first?.kind === 'compaction' && !isCheckpoint(first.checkpoint);
}

function research(log: readonly ResearchLogEntry[]): Placed[] {
  const subagents = log.filter((e): e is SubagentLogEntry => 'type' in e && e.type === 'subagent');
  const ownSubagent = new Set(subagents.map((e) => e.subagentId));
  const calls = spawnCalls(log);
  const spawnCall = new Map([...calls].map(([call, { subagentId }]) => [subagentId, 'type' in call ? undefined : call.toolCallId]));
  const placed: Placed[] = [];

  for (const entry of log) {
    if ('type' in entry) {
      if (entry.type === 'system') placed.push({ at: entry.timestamp, rank: RESEARCH, build: (id) => settledMessage(id(), 'system', entry.content) });
      continue;
    }
    if (entry.subagentId && ownSubagent.has(entry.subagentId)) continue;
    if (calls.has(entry)) continue;
    placed.push({ at: entry.timestamp, rank: RESEARCH, build: (id) => toolFromStep(id(), entry) });
  }

  // A subagent stands where it started, which is where its spawn call was
  // announced; the call's own record is written only once the subagent is done.
  for (const entry of subagents) {
    const toolCallId = spawnCall.get(entry.subagentId);
    const steps = log.filter((e): e is ResearchStep => !('type' in e) && e.subagentId === entry.subagentId);
    placed.push({
      at: entry.timestamp,
      rank: RESEARCH,
      build: (id) => subagentBlock(id(), {
        subagentId: entry.subagentId, brief: entry.brief, status: entry.outcome, digest: entry.digest,
        children: steps.map((step) => toolFromStep(id(), step)),
        toolCallId, model: entry.model, usage: entry.usage,
      }),
    });
  }
  return placed;
}

/**
 * The view a saved session reopens with: what its transcript and research log
 * kept, in the order it happened — messages, each reply run by run where it
 * began, notices and each compaction's block, plan markers, tool calls with
 * each subagent's calls nested under it, and the token line. Reasoning and
 * streamed text that never settled were never saved, so a reload has none.
 *
 * The research log interleaves with the transcript by time, and a compaction
 * stands where it was made: the transcript keeps what it condensed. Only a
 * legacy compaction, which replaced what it condensed and stands first, drops
 * the research older than its first kept message with the turns it took.
 * Pending inputs follow the landed records in arrival order; they are not
 * transcript entries until their turn lands. The one exception is the goal of
 * an opening that went unanswered, sent again: it is drawn once, where it
 * stands.
 *
 * `ids` begins each block's id, for a part drawn beside another of the same
 * conversation.
 */
export function fromTranscript(
  conversationHistory: readonly SerializedConversationMessage[] | undefined,
  researchLog: readonly ResearchLogEntry[] | undefined,
  plannerUsage?: PlannerUsage,
  pendingTurns: readonly SerializedPendingTurn[] = [],
  ids = 'b',
): ConversationView {
  const history = conversationHistory ?? [];
  const compacted = condensedInto(history[0]) ? history[0] : undefined;
  const kept = compacted ? history.slice(1) : history;
  const cutoff = compacted ? (kept[0]?.timestamp ?? compacted.timestamp) : '';

  const placed: Placed[] = [
    // Told in the reply of the call it is about, and kept for the planner.
    ...kept.flatMap((entry, i): Placed[] => (entry.execution?.answered ? [] : entry.runs
      // ADR-0017 A1: each run of a reply where it streamed, among the research.
      ? entry.runs.map((run, n, all) => ({ at: run.startedAt, rank: SETTLED, build: (id) => runBlock(id(), entry, run.text, n === all.length - 1) }))
      : [{ at: entry.timestamp, rank: rankOf(entry), build: fromEntry(entry, loadsAfter(kept, i)) }])),
    ...research(researchLog ?? []).filter((item) => item.at >= cutoff),
  ];
  placed.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.rank - b.rank));
  // The summary stands where the condensed turns were, ahead of everything kept.
  if (compacted) placed.unshift({ at: '', rank: SETTLED, build: fromEntry(compacted) });

  let nextId = 1;
  const id = () => `${ids}${nextId++}`;
  const blocks = placed.map((item) => item.build(id));
  const pendingInputs: NonNullable<ConversationView['pendingInputs']>[number][] = [];

  // The conversation answers it where it stands and never writes it twice
  // (PlannerConversation.replyTurn): its pending input is that line.
  let opening = history;
  // A queued one is drawn by the queue, which every client is told of (ADR-0084 M8).
  for (const input of pendingTurns.filter((p) => !p.queued)) {
    const start = blocks.length;
    if (input.source === 'user' && repeatsUnansweredOpening(opening, input)) {
      opening = [];
      const at = blocks.findIndex((block) => block.type === 'message' && block.role === 'user' && block.text === input.text);
      if (at >= 0) {
        let end = at + 1;
        while (blocks[end]?.type === 'skill_load') end++;
        pendingInputs.push({ input: { ...input, skills: input.skills?.map(skillLoadNotice) }, blockIds: blocks.slice(at, end).map((block) => block.id) });
        continue;
      }
    }
    if (input.source === 'supervisor') {
      blocks.push(settledMessage(id(), 'wake_up', input.text));
    } else {
      const skills = (input.skills ?? []).map(skillLoadNotice);
      blocks.push(userMessage(id(), input.text, skills, { forced: input.forced, from: input.from }));
      blocks.push(...skills.map((skill) => skillLoadBlock(id(), skill)));
    }
    pendingInputs.push({ input: { ...input, skills: input.skills?.map(skillLoadNotice) }, blockIds: blocks.slice(start).map((block) => block.id) });
  }

  if (plannerUsage && isMeasured(plannerUsage.totals)) blocks.push(usageBlock(id(), usageLine(plannerUsage)));

  const transcriptAt = history.reduce<string | undefined>((latest, e) => (latest === undefined || e.timestamp > latest ? e.timestamp : latest), undefined);
  return { blocks, nextId, ...(transcriptAt ? { transcriptAt } : {}), ...(pendingInputs.length > 0 ? { pendingInputs } : {}) };
}
