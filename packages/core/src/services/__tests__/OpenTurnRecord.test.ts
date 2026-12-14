import { describe, it, expect } from 'vitest';
import { OpenTurnRecord } from '../OpenTurnRecord';
import type { SessionMessage } from '../SessionMessage';
import type { ResearchStep } from '../../models/Task';

const step: ResearchStep = { id: 'r1', tool: 'read_file', args: '{"path":"a.ts"}', result: 'export {}', success: true, outcome: 'success', timestamp: '2026-12-14T10:00:01.000Z', toolCallId: 'c1' };

describe('OpenTurnRecord', () => {
  it('keeps what the open turn has shown, its start first, and nothing once it ends', () => {
    const record = new OpenTurnRecord();
    expect(record.current()).toBeUndefined();

    record.observe({ type: 'planner_turn_started', turnId: 't1', prompt: 'add a parser', startedAt: '2026-12-14T10:00:00.000Z' });
    record.observe({ type: 'research_step', tool: 'read_file', args: '{"path":"a.ts"}', toolCallId: 'c1', turnId: 't1' });
    record.observe({ type: 'research_step_done', step, turnId: 't1' });
    record.observe({ type: 'planner_text_delta', turnId: 't1', segmentId: 's1', text: 'Reading ' });
    record.observe({ type: 'planner_text_delta', turnId: 't1', segmentId: 's1', text: 'the code.' });

    expect(record.current()).toEqual({
      turnId: 't1',
      transcriptFrom: 0,
      frames: [
        { type: 'planner_turn_started', turnId: 't1', prompt: 'add a parser', startedAt: '2026-12-14T10:00:00.000Z' },
        { type: 'research_step', tool: 'read_file', args: '{"path":"a.ts"}', toolCallId: 'c1', turnId: 't1' },
        { type: 'research_step_done', step, turnId: 't1' },
        // Folded: one frame for the run of deltas.
        { type: 'planner_text_delta', turnId: 't1', segmentId: 's1', text: 'Reading the code.' },
      ],
    });

    record.observe({ type: 'planner_turn_ended', turnId: 't1', outcome: 'message' });
    expect(record.current()).toBeUndefined();
  });
});

describe('OpenTurnRecord across turns and landings', () => {
  const started = (turnId: string, extra: Partial<Extract<SessionMessage, { type: 'planner_turn_started' }>> = {}): SessionMessage => ({ type: 'planner_turn_started', turnId, ...extra });

  it('follows a force-sent turn: the stopped one ends, the next starts afresh, and a late end of the old one changes nothing', () => {
    const record = new OpenTurnRecord();
    record.observe(started('t1', { prompt: 'first' }));
    record.observe({ type: 'research_step', tool: 'grep', args: 'x', toolCallId: 'c1', turnId: 't1' });
    record.observe({ type: 'planner_turn_ended', turnId: 't1', outcome: 'stopped', forceSent: true });
    record.observe(started('t2', { prompt: 'second', forced: true }));
    record.observe({ type: 'research_step', tool: 'grep', args: 'y', toolCallId: 'c2', turnId: 't2' });
    // A frame of the stopped turn that was still on its way.
    record.observe({ type: 'research_step', tool: 'grep', args: 'z', toolCallId: 'c3', turnId: 't1' });
    record.observe({ type: 'planner_turn_ended', turnId: 't1', outcome: 'stopped' });

    expect(record.current()).toEqual({
      turnId: 't2',
      transcriptFrom: 0,
      frames: [started('t2', { prompt: 'second', forced: true }), { type: 'research_step', tool: 'grep', args: 'y', toolCallId: 'c2', turnId: 't2' }],
    });
  });

  it('keeps all a landing in mid-turn wrote, prompt and plan display included, since a read draws the transcript only to where the turn started', () => {
    let length = 3;
    const record = new OpenTurnRecord(undefined, () => length);
    const begun = started('t1', { prompt: 'plan it', skills: [{ name: 'tdd', invokedBy: 'user' } as never], wakeUps: ['w'], startedAt: '2026-12-14T10:00:00.000Z', attachments: [{ name: 'a.png', kind: 'image' }] });
    record.observe(begun);
    length = 9;
    record.observe({ type: 'planner_text_delta', turnId: 't1', segmentId: 's1', text: 'Looking.' });
    record.observe({ type: 'research_step', tool: 'agent_tool', toolLabel: 'commit_plan', args: '{}', toolCallId: 'c1', turnId: 't1' });
    record.observe({ type: 'plan_token', token: '{"tasks":', turnId: 't1', segmentId: 's2' });
    record.observe({ type: 'plan_token', token: '[]}', turnId: 't1', segmentId: 's2' });

    record.landed('t1', false);
    const old = { role: 'user', content: 'before', timestamp: '2026-12-14T09:00:00.000Z' } as const;
    const marker = { role: 'assistant', content: 'Plan generated with 2 tasks.', timestamp: '2026-12-14T10:00:05.000Z', kind: 'plan_generated' } as const;
    const plan = (history: object[]): SessionMessage => ({ type: 'plan_generated', plan: { conversationHistory: history } as never, goal: 'g', runners: [], turnId: 't1' });
    record.observe(plan([old, old, old, { role: 'user', content: 'plan it', timestamp: '2026-12-14T10:00:00.000Z' }, marker]));
    // The same transcript again draws nothing more, and one with nothing past the turn's start nothing at all.
    record.observe(plan([old, old, old, { role: 'user', content: 'plan it', timestamp: '2026-12-14T10:00:00.000Z' }, marker]));
    record.observe(plan([old]));
    record.observe({ type: 'research_step_done', step: { ...step, tool: 'agent_tool', toolLabel: 'commit_plan', toolCallId: 'c1' }, turnId: 't1' });

    expect(record.current()).toEqual({
      turnId: 't1',
      transcriptFrom: 3,
      frames: [
        begun,
        { type: 'planner_text_delta', turnId: 't1', segmentId: 's1', text: 'Looking.' },
        { type: 'research_step', tool: 'agent_tool', toolLabel: 'commit_plan', args: '{}', toolCallId: 'c1', turnId: 't1' },
        { type: 'plan_token', token: '{"tasks":[]}', turnId: 't1', segmentId: 's2' },
        { type: 'transcript_written', entries: [{ role: 'user', content: 'plan it', timestamp: '2026-12-14T10:00:00.000Z' }, marker], turnId: 't1' },
        { type: 'research_step_done', step: { ...step, tool: 'agent_tool', toolLabel: 'commit_plan', toolCallId: 'c1' }, turnId: 't1' },
      ],
    });
  });

  it('keeps only the start once the turn\'s reply has landed, since the transcript holds the rest until the turn ends', () => {
    const record = new OpenTurnRecord();
    record.observe(started('t1', { prompt: 'hi', startedAt: '2026-12-14T10:00:00.000Z' }));
    record.observe({ type: 'research_step', tool: 'grep', args: 'x', toolCallId: 'c1', turnId: 't1' });
    record.observe({ type: 'planner_thinking_delta', turnId: 't1', text: 'hmm' });

    record.landed('t1', true);
    record.landed('other', true);

    // The transcript holds the rest now: what goes out before the turn's end is in it too.
    record.observe({ type: 'planner_message', content: 'Found it.', timestamp: '2026-12-14T10:00:09.000Z', turnId: 't1' });
    record.observe({ type: 'research_step', tool: 'grep', args: 'y', toolCallId: 'c2', turnId: 't1' });
    expect(record.current()).toEqual({ turnId: 't1', frames: [{ type: 'planner_turn_started', turnId: 't1', startedAt: '2026-12-14T10:00:00.000Z' }] });
  });
});

describe('OpenTurnRecord folding', () => {
  it('takes back retracted text as a surface does, one segment or all the turn\'s, with its plan display', () => {
    const record = new OpenTurnRecord();
    record.observe({ type: 'planner_turn_started', turnId: 't1' });
    record.observe({ type: 'planner_text_delta', turnId: 't1', segmentId: 's1', text: 'keep' });
    record.observe({ type: 'research_step', tool: 'grep', args: 'x', toolCallId: 'c1', turnId: 't1' });
    record.observe({ type: 'planner_text_delta', turnId: 't1', segmentId: 's2', text: 'botched' });
    record.observe({ type: 'plan_token', token: '{', turnId: 't1', segmentId: 's2' });
    record.observe({ type: 'planner_text_retracted', turnId: 't1', segmentId: 's2' });
    expect(record.current()?.frames.map((f) => f.type)).toEqual(['planner_turn_started', 'planner_text_delta', 'research_step']);

    record.observe({ type: 'planner_text_retracted', turnId: 't1' });
    expect(record.current()?.frames.map((f) => f.type)).toEqual(['planner_turn_started', 'research_step']);
  });

  it('folds reasoning per lane, keeps a subagent\'s own, and drops the oldest past its cap, never a tool row', () => {
    const record = new OpenTurnRecord(10);
    record.observe({ type: 'planner_turn_started', turnId: 't1' });
    record.observe({ type: 'planner_thinking_delta', turnId: 't1', segmentId: 'k1', text: 'abc' });
    record.observe({ type: 'planner_thinking_delta', turnId: 't1', segmentId: 'k1', text: 'def' });
    record.observe({ type: 'subagent_started', turnId: 't1', subagentId: 'sa', brief: 'look' });
    record.observe({ type: 'planner_thinking_delta', turnId: 't1', subagentId: 'sa', text: 'x' });
    record.observe({ type: 'planner_thinking_delta', turnId: 't1', text: 'y' });
    record.observe({ type: 'research_step', tool: 'grep', args: 'x', toolCallId: 'c1', turnId: 't1' });
    record.observe({ type: 'subagent_finished', turnId: 't1', subagentId: 'sa', outcome: 'done', digest: 'd' });
    expect(record.current()?.frames.map((f) => (f.type === 'planner_thinking_delta' ? f.text : f.type))).toEqual([
      'planner_turn_started', 'abcdef', 'subagent_started', 'x', 'y', 'research_step', 'subagent_finished',
    ]);

    // 8 kept, 5 more: the oldest goes.
    record.observe({ type: 'planner_thinking_delta', turnId: 't1', segmentId: 'k2', text: '12345' });
    expect(record.current()?.frames.map((f) => (f.type === 'planner_thinking_delta' ? f.text : f.type))).toEqual([
      'planner_turn_started', 'subagent_started', 'x', 'y', 'research_step', 'subagent_finished', '12345',
    ]);
  });

  it('keeps the latest usage line only, and the turn\'s skill loads and compactions where they came', () => {
    const record = new OpenTurnRecord();
    const usage = (input: number): SessionMessage => ({ type: 'planner_usage', turnId: 't1', totals: { input, output: 1 } as never });
    const compaction: SessionMessage = { type: 'planner_compaction', turnId: 't1', compaction: { id: 'k', phase: 'started', origin: 'ordewell', trigger: 'auto' } as never };
    record.observe({ type: 'planner_turn_started', turnId: 't1' });
    record.observe(usage(1));
    record.observe({ type: 'planner_skill_loaded', turnId: 't1', skill: { name: 'tdd' } as never });
    record.observe(compaction);
    record.observe(usage(2));
    // Nothing of the turn's own outside it; what the conversation draws whoever's it is, where it went out.
    record.observe({ type: 'planner_usage', totals: { input: 9, output: 9 } as never });
    record.observe({ type: 'research_step', tool: 'grep', args: 'x', toolCallId: 'c9', turnId: 'other' });
    const ran = { type: 'execution_action', record: {} as never, text: 'ran' } as SessionMessage;
    record.observe(ran);

    expect(record.current()?.frames).toEqual([
      { type: 'planner_turn_started', turnId: 't1' },
      { type: 'planner_skill_loaded', turnId: 't1', skill: { name: 'tdd' } },
      compaction,
      usage(2),
      ran,
    ]);
  });
});
