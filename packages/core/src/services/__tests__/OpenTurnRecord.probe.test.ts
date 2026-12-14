import { describe, it, expect } from 'vitest';
import { OpenTurnRecord } from '../OpenTurnRecord';
import type { PlannerTurnFrame, SerializedConversationMessage, SessionMessage } from '../SessionMessage';

const T = 't1';
const plan = (history: SerializedConversationMessage[]): SessionMessage =>
  ({ type: 'plan_generated', plan: { conversationHistory: history } as never, goal: 'g', runners: [], turnId: T });
const written = (frames: readonly PlannerTurnFrame[]) => frames.flatMap((f) => (f.type === 'transcript_written' ? [f.entries] : []));

describe('a turn whose planner tool commits many changes', () => {
  it('keeps the replay linear in what the turn wrote', () => {
    let history: SerializedConversationMessage[] = [{ role: 'user', content: 'old', timestamp: '2026-12-14T09:00:00.000Z' }];
    const record = new OpenTurnRecord(undefined, () => history.length);
    record.observe({ type: 'planner_turn_started', turnId: T, prompt: 'p'.repeat(8192), startedAt: '2026-12-14T10:00:00.000Z' });
    const prompt: SerializedConversationMessage = { role: 'user', content: 'p'.repeat(8192), timestamp: '2026-12-14T10:00:00.000Z' };
    for (let i = 0; i < 200; i++) {
      record.observe({ type: 'research_step', tool: 'task_ops', args: '{}', toolCallId: `c${i}`, turnId: T });
      const line: SerializedConversationMessage = { role: 'assistant', content: `Tasks updated:\n- edited #${i} ${'x'.repeat(80)}`, timestamp: `2026-12-14T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.500Z` };
      history = i === 0 ? [...history, prompt, line] : [...history, line];
      record.observe({ type: 'planner_message', content: line.content, timestamp: line.timestamp, turnId: T });
      record.observe(plan(history));
      record.observe({ type: 'research_step_done', step: { id: `r${i}`, tool: 'task_ops', args: '{}', result: 'ok', success: true, outcome: 'success', timestamp: line.timestamp, toolCallId: `c${i}` } as never, turnId: T });
    }
    const wrote = JSON.stringify(history.slice(1)).length;
    expect(JSON.stringify(record.current()).length).toBeLessThan(10 * wrote);
    // Each entry the turn wrote is carried once, in the broadcast that first held it.
    expect(written(record.current()!.frames).flat()).toEqual(history.slice(1));
  });

  it('carries an entry spliced in mid-slice, and one rewritten in place, in the broadcast that held them', () => {
    const old: SerializedConversationMessage = { role: 'user', content: 'old', timestamp: '2026-12-14T09:00:00.000Z' };
    const a: SerializedConversationMessage = { role: 'assistant', content: 'Tasks updated: #1', timestamp: '2026-12-14T10:00:01.000Z' };
    const b: SerializedConversationMessage = { role: 'assistant', content: 'Tasks updated: #2', timestamp: '2026-12-14T10:00:03.000Z' };
    const held: SerializedConversationMessage = { role: 'user', content: 'also this', timestamp: '2026-12-14T10:00:02.000Z' };
    const condensing: SerializedConversationMessage = { role: 'assistant', content: 'Condensing', timestamp: '2026-12-14T10:00:04.000Z', kind: 'compaction' };
    const condensed: SerializedConversationMessage = { ...condensing, content: 'Summary' };
    let history = [old];
    const record = new OpenTurnRecord(undefined, () => history.length);
    record.observe({ type: 'planner_turn_started', turnId: T, prompt: 'p', startedAt: '2026-12-14T10:00:00.000Z' });

    history = [old, a, b];
    record.observe(plan(history));
    history = [old, a, held, b];
    record.observe(plan(history));
    history = [old, a, held, b, condensing];
    record.observe(plan(history));
    history = [old, a, held, b, condensed];
    record.observe(plan(history));
    record.observe(plan(history));

    expect(written(record.current()!.frames)).toEqual([[a, b], [held], [condensing], [condensed]]);
  });
});
