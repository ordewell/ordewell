import { describe, it, expect } from 'vitest';
import { OpenTurnRecord, REASONING_CUT } from '../OpenTurnRecord';
import { beforeOpenTurn, type SerializedConversationMessage, type SessionMessage } from '../SessionMessage';
import { EMPTY_CONVERSATION, reduceConversation, type ConversationInput, type ConversationView } from '../../conversation/reduce';
import { followTurn, NO_TURN, type TurnGate } from '../../conversation/turnGate';
import { fromTranscript } from '../../conversation/transcript';

/*
 * A surface that joins while a planner turn runs draws the turn exactly as one
 * attached from its start does (ADR-0017 R1): the same rows in the same order,
 * each once, at the moment it joins and through the rest of the turn.
 */

const T = 't1';
type Entry = SerializedConversationMessage;
const step = (id: string, tool = 'read_file') => ({ id: `r${id}`, tool, args: '{}', result: 'ok', success: true, outcome: 'success', timestamp: '2026-12-14T10:00:01.000Z', toolCallId: id }) as never;
function strip(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(strip);
  if (x && typeof x === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(x)) if (k !== 'id' && k !== 'nextId') o[k] = strip(v);
    return o;
  }
  return x;
}
type State = { view: ConversationView; gate: TurnGate };
const fold = (s: State, m: ConversationInput): State => { const g = followTurn(s.view, s.gate, m); return { view: g.view, gate: g.gate }; };
const start: State = { view: EMPTY_CONVERSATION, gate: NO_TURN };
const shape = (v: ConversationView) => v.blocks.map((b) => (b.type === 'message' ? `${b.role}:${b.text}` : b.type === 'approval' ? `approval:${b.status}` : b.type));

/** Cuts where a joiner (record replay + the rest) differs from a surface attached from the start. */
function badCuts(frames: SessionMessage[]): number[] {
  const full = JSON.stringify(strip(frames.reduce(fold, start).view.blocks));
  const bad: number[] = [];
  for (let cut = 1; cut <= frames.length; cut++) {
    if (frames[cut - 1].type === 'planner_turn_ended') continue;
    const record = new OpenTurnRecord();
    for (const f of frames.slice(0, cut)) record.observe(f);
    let s = start;
    for (const f of record.current()?.frames ?? []) s = fold(s, f);
    for (const f of frames.slice(cut)) s = fold(s, f);
    if (JSON.stringify(strip(s.view.blocks)) !== full) bad.push(cut);
  }
  return bad;
}
const started: SessionMessage = { type: 'planner_turn_started', turnId: T, prompt: 'do it', startedAt: '2026-12-14T10:00:00.000Z' };

/**
 * One step of a session while a turn runs: a broadcast; a write to the
 * transcript (`at`: spliced there, as a landing places what it held), which a
 * landing of the turn's reply (`settles`) makes in the tick the record hears
 * of it; or a plan broadcast carrying the transcript as it stands.
 */
type Step = { frame: SessionMessage } | { write: Entry[]; at?: number; settles?: true } | { plan: true; turnId?: string };

/**
 * Every cut before the reply lands where a surface that read the session then
 * (the transcript as `beforeOpenTurn` cuts it, the record, then every
 * broadcast after) draws otherwise than one attached from the start: at the
 * cut, and once all is played, the turn's landing and end included.
 */
function joinGaps(history: Entry[], steps: Step[]): string[] {
  const play = (from: State, current: Entry[], run: Step[], record?: OpenTurnRecord): { state: State; history: Entry[]; views: string[] } => {
    let state = from;
    let now = current;
    const views: string[] = [];
    for (const s of run) {
      if ('frame' in s) {
        record?.observe(s.frame);
        state = fold(state, s.frame);
      } else if ('write' in s) {
        now = [...now];
        now.splice(s.at ?? now.length, 0, ...s.write);
        if (s.settles) record?.landed(T, true);
      } else {
        const msg: SessionMessage = { type: 'plan_generated', plan: { conversationHistory: [...now] } as never, goal: 'g', runners: [], ...(s.turnId ? { turnId: s.turnId } : {}) };
        record?.observe(msg);
        state = fold(state, msg);
      }
      views.push(JSON.stringify(strip(state.view.blocks)));
    }
    return { state, history: now, views };
  };
  const attachedStart: State = { view: fromTranscript(history, []), gate: NO_TURN };
  const attached = play(attachedStart, history, steps);
  const gaps: string[] = [];
  // Once the reply has landed a read is the saved session's, as any reload is (ADR-0017 R1).
  const settles = steps.findIndex((s) => 'settles' in s);
  for (let cut = 1; cut <= (settles < 0 ? steps.length : settles); cut++) {
    let length = history.length;
    const record = new OpenTurnRecord(undefined, () => length);
    let now = history;
    // The record reads the transcript as the turn starts, as the session's does.
    for (const s of steps.slice(0, cut)) {
      now = play(start, now, [s], record).history;
      length = now.length;
    }
    const turn = record.current();
    if (!turn) continue;
    const saved = beforeOpenTurn({ conversationHistory: now }, turn);
    let joined: State = { view: fromTranscript(saved.conversationHistory, []), gate: NO_TURN };
    for (const frame of turn.frames) joined = fold(joined, frame);
    if (JSON.stringify(strip(joined.view.blocks)) !== attached.views[cut - 1]) gaps.push(`at ${cut}: ${shape(joined.view).join(' | ')}`);
    const rest = play(joined, now, steps.slice(cut));
    if (JSON.stringify(strip(rest.state.view.blocks)) !== JSON.stringify(strip(attached.state.view.blocks))) gaps.push(`after ${cut}: ${shape(rest.state.view).join(' | ')}`);
  }
  return gaps;
}

const old: Entry[] = [
  { role: 'user', content: 'old', timestamp: '2026-12-14T09:00:00.000Z' },
  { role: 'assistant', content: 'old reply', timestamp: '2026-12-14T09:00:01.000Z' },
];
const prompt: Entry = { role: 'user', content: 'do it', timestamp: '2026-12-14T10:00:00.000Z' };

describe('a surface joining a planner turn, against one attached from its start', () => {
  it('an auto compaction the turn wrote sits where the attached surface has it', () => {
    const comp = (phase: 'started' | 'ended'): SessionMessage => ({ type: 'planner_compaction', turnId: T, compaction: phase === 'started' ? { id: 'k', phase, origin: 'ordewell', trigger: 'auto', at: 'x' } : { id: 'k', phase, origin: 'ordewell', trigger: 'auto', outcome: 'condensed', preTokens: 10, postTokens: 5, at: 'x' } } as never);
    const frames: SessionMessage[] = [started, comp('started'), comp('ended'), { type: 'research_step', tool: 'grep', args: '{}', toolCallId: 'c1', turnId: T }];
    let attached = fromTranscript(old, []);
    for (const f of frames) attached = reduceConversation(attached, f);
    const written: Entry[] = [...old, { role: 'assistant', content: 'summary', timestamp: '2026-12-14T10:00:00.500Z', kind: 'compaction', checkpoint: { id: 'k', keptFrom: 0, trigger: 'auto' } }];
    const plan: SessionMessage = { type: 'plan_generated', plan: { conversationHistory: written } as never, goal: 'g', runners: [] };
    attached = reduceConversation(attached, plan);
    const record = new OpenTurnRecord(undefined, () => old.length);
    for (const f of [...frames, plan]) record.observe(f);
    const turn = record.current()!;
    let joined = fromTranscript(beforeOpenTurn({ conversationHistory: written }, turn).conversationHistory, []);
    for (const f of turn.frames) joined = reduceConversation(joined, f);
    expect(shape(joined)).toEqual(shape(attached));
    expect(strip(joined.blocks)).toEqual(strip(attached.blocks));
  });

  it('a compaction, a tool\'s change, a command and a skill the turn wrote mid-turn, at every cut and after the turn lands', () => {
    const compaction: Entry = { role: 'assistant', content: 'summary', timestamp: '2026-12-14T10:00:00.500Z', kind: 'compaction', checkpoint: { id: 'k', keptFrom: 0, trigger: 'auto' } };
    const skill: Entry = { role: 'assistant', content: 'Loaded skill review-plan', timestamp: '2026-12-14T10:00:01.000Z', kind: 'skill_load', skill: { name: 'review-plan', invokedBy: 'planner', source: 'global' } as never };
    const updated: Entry = { role: 'assistant', content: 'Tasks updated:\n- removed #2', timestamp: '2026-12-14T10:00:02.000Z' };
    const ran: Entry = { role: 'assistant', content: 'You started the plan.', timestamp: '2026-12-14T10:00:03.000Z', kind: 'execution' };
    const reply: Entry = { role: 'assistant', content: 'Removed it.', timestamp: '2026-12-14T10:00:04.000Z', runs: [{ segmentId: 's2', text: 'Removed it.', startedAt: '2026-12-14T10:00:03.500Z' }] };
    const comp = (phase: 'started' | 'ended'): SessionMessage => ({ type: 'planner_compaction', turnId: T, compaction: phase === 'started' ? { id: 'k', phase, origin: 'ordewell', trigger: 'auto', at: 'x' } : { id: 'k', phase, origin: 'ordewell', trigger: 'auto', outcome: 'condensed', preTokens: 10, postTokens: 5, at: 'x' } } as never);
    const steps: Step[] = [
      { frame: started },
      { frame: comp('started') },
      { write: [compaction] },
      { plan: true },
      { frame: comp('ended') },
      { frame: { type: 'planner_text_delta', turnId: T, segmentId: 's1', text: 'Looking.' } },
      { frame: { type: 'planner_skill_loaded', turnId: T, skill: { name: 'review-plan', invokedBy: 'planner', source: 'global' } as never } },
      { frame: { type: 'research_step', tool: 'agent_tool', toolLabel: 'task_ops', args: '{}', toolCallId: 'c1', turnId: T } },
      // The tool's change lands the turn's inputs where they were held, then its own line.
      { write: [prompt, skill], at: old.length },
      { write: [updated] },
      { frame: { type: 'planner_message', content: updated.content, timestamp: updated.timestamp, turnId: T } },
      { plan: true },
      { frame: { type: 'research_step_done', step: step('c1', 'agent_tool'), turnId: T } },
      { write: [ran] },
      { frame: { type: 'execution_action', record: { command: 'run', actor: 'user', outcome: 'done', at: ran.timestamp } as never, text: ran.content } },
      { plan: true },
      { frame: { type: 'planner_thinking_delta', turnId: T, segmentId: 'k1', text: 'so' } },
      { frame: { type: 'planner_text_delta', turnId: T, segmentId: 's2', text: 'Removed it.' } },
      { write: [reply], settles: true },
      { frame: { type: 'planner_message', content: reply.content, timestamp: reply.timestamp, turnId: T, runs: reply.runs } },
      { plan: true },
      { frame: { type: 'planner_turn_ended', turnId: T, outcome: 'message' } },
    ];
    expect(joinGaps(old, steps)).toEqual([]);
  });

  it('a plan the turn committed in mid-turn takes the place its building display had', () => {
    const marker: Entry = { role: 'assistant', content: 'Plan generated with 2 tasks.', timestamp: '2026-12-14T10:00:02.000Z', kind: 'plan_generated' };
    const steps: Step[] = [
      { frame: started },
      { frame: { type: 'plan_token', token: '{"tasks":', turnId: T, segmentId: 's1' } },
      { frame: { type: 'plan_token', token: '[]}', turnId: T, segmentId: 's1' } },
      { frame: { type: 'research_step', tool: 'grep', args: '{}', toolCallId: 'c1', turnId: T } },
      { write: [prompt], at: old.length },
      { write: [marker] },
      { plan: true, turnId: T },
      { frame: { type: 'planner_text_delta', turnId: T, segmentId: 's2', text: 'Done.' } },
    ];
    expect(joinGaps(old, steps)).toEqual([]);
  });

  it('an approval asked and granted mid-turn', () => {
    expect(badCuts([started,
      { type: 'research_step', tool: 'run_shell', args: '{}', toolCallId: 'c1', turnId: T },
      { type: 'approval_request', id: 'ap1', kind: 'shell_command' as never, subject: 'npm test', scope: 'x', turnId: T },
      { type: 'approval_settled', id: 'ap1', granted: true },
      { type: 'research_step_done', step: step('c1', 'run_shell'), turnId: T },
      { type: 'planner_text_delta', turnId: T, segmentId: 's1', text: 'done' }])).toEqual([]);
  });

  it('a grant remembered from earlier in the session', () => {
    expect(badCuts([started,
      { type: 'research_step', tool: 'run_shell', args: '{}', toolCallId: 'c1', turnId: T },
      { type: 'approval_decided', kind: 'shell_command' as never, subject: 'npm test', scope: 'x', granted: true, source: 'remembered' as never },
      { type: 'research_step_done', step: step('c1', 'run_shell'), turnId: T }])).toEqual([]);
  });

  it('thinking split by an approval card', () => {
    expect(badCuts([started,
      { type: 'planner_thinking_delta', turnId: T, segmentId: 'k1', text: 'a' },
      { type: 'approval_request', id: 'ap1', kind: 'shell_command' as never, subject: 'npm test', scope: 'x', turnId: T },
      { type: 'planner_thinking_delta', turnId: T, segmentId: 'k1', text: 'b' }])).toEqual([]);
  });
});

describe('a reasoning segment past the cap', () => {
  it('keeps its latest text, and says where it was cut, rather than a fragment that reads whole', () => {
    const record = new OpenTurnRecord(10);
    record.observe(started);
    for (const text of ['abcdef', 'ghijk', 'lm']) record.observe({ type: 'planner_thinking_delta', turnId: T, segmentId: 'k1', text });
    expect(record.current()!.frames.slice(1)).toEqual([{ type: 'planner_thinking_delta', turnId: T, segmentId: 'k1', text: `${REASONING_CUT}efghijklm` }]);
    // Deltas still fold onto it, and the cut moves with them.
    record.observe({ type: 'planner_thinking_delta', turnId: T, segmentId: 'k1', text: 'no' });
    expect(record.current()!.frames.slice(1)).toEqual([{ type: 'planner_thinking_delta', turnId: T, segmentId: 'k1', text: `${REASONING_CUT}ghijklmno` }]);
  });

  it('goes oldest whole frame first before cutting into the newest', () => {
    const record = new OpenTurnRecord(10);
    record.observe(started);
    record.observe({ type: 'planner_thinking_delta', turnId: T, segmentId: 'k1', text: 'abcd' });
    record.observe({ type: 'research_step', tool: 'grep', args: '{}', toolCallId: 'c1', turnId: T });
    record.observe({ type: 'planner_thinking_delta', turnId: T, segmentId: 'k2', text: 'efghijkl' });
    expect(record.current()!.frames.slice(1).map((f) => (f.type === 'planner_thinking_delta' ? f.text : f.type))).toEqual(['research_step', 'efghijkl']);
  });
});
