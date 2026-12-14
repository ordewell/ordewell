import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { LegacyPlanState, ResearchProgress, ResearchStep } from '../../models/Task';
import { removeDir } from '../../testing';
import type { ConversationTurn } from '../AiService';
import type { PlannerTurnReplay, SessionMessage } from '../SessionMessage';
import { closeSessions, makeSession } from './sessionTestKit';

/*
 * What a surface joining a session in mid-turn is owed of the turn so far
 * (ADR-0017 R1), read off a real Session as its broadcasts go out.
 */

const step: ResearchStep = {
  id: 'r1', tool: 'read_file', args: '{"path":"a.ts"}', result: 'export {}', success: true, outcome: 'success',
  timestamp: '2026-12-14T10:00:01.000Z', toolCallId: 'c1',
};

let workspace = '';
afterEach(async () => {
  await closeSessions();
  if (workspace) await removeDir(workspace);
});

/** A planner that reads a file and streams a line, then waits for `release` to reply. */
function open() {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-replay-'));
  fs.mkdirSync(path.join(workspace, '.git'));
  const messages: SessionMessage[] = [];
  let release: () => void = () => {};
  const answer = async (_text: string, progress: (p: ResearchProgress) => void): Promise<ConversationTurn> => {
    progress({ type: 'tool_call', tool: 'read_file', toolArgs: '{"path":"a.ts"}', toolCallId: 'c1' });
    progress({ type: 'tool_result', step });
    progress({ type: 'text_delta', segmentId: 's1', text: 'Read ' });
    progress({ type: 'text_delta', segmentId: 's1', text: 'it.' });
    await new Promise<void>((resolve) => { release = resolve; });
    return { kind: 'message', text: 'Read it.', researchLog: [step], runs: [{ segmentId: 's1', text: 'Read it.' }] } as ConversationTurn;
  };
  // Read as a surface's load would be, in the tick each frame goes out.
  const reads: { type: SessionMessage['type']; turn: PlannerTurnReplay | undefined; logged: number }[] = [];
  const session = makeSession({
    aiService: { hasActiveConversation: () => true, reset() {}, restart() {}, startConversation: answer as never, continueConversation: answer },
    workspaceRoot: () => workspace,
    broadcast: (message) => {
      messages.push(message);
      reads.push({ type: message.type, turn: session.plannerTurn(), logged: (session.planState?.researchLog ?? []).length });
    },
  });
  const at = '2026-12-14T09:00:00.000Z';
  const plan: LegacyPlanState = { tasks: [], generatedAt: at, lastUpdated: at, status: 'draft', runners: ['claude-code'], conversationHistory: [
    { role: 'user', content: 'the goal', timestamp: at },
    { role: 'assistant', content: 'Which file?', timestamp: at },
  ] };
  session.loadPlan(plan, 'the goal', workspace, { sessionId: 'session-replay' });
  return { session, messages, reads, release: () => release() };
}

describe('the open planner turn, as a joining surface reads it', () => {
  it('holds what the turn broadcast, then only its start once its reply has landed, then nothing', async () => {
    const { session, messages, reads, release } = open();
    const turn = session.continueConversation('read a.ts');
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'planner_text_delta')).toBe(true));
    const turnId = session.plannerTurnId!;

    // A joining surface draws the transcript as the turn found it, then these.
    expect(session.plannerTurn()).toEqual({
      turnId,
      transcriptFrom: 2,
      frames: [
        expect.objectContaining({ type: 'planner_turn_started', turnId, prompt: 'read a.ts' }),
        { type: 'research_step', tool: 'read_file', args: '{"path":"a.ts"}', toolCallId: 'c1', turnId },
        expect.objectContaining({ type: 'research_step_done', turnId, step: expect.objectContaining({ toolCallId: 'c1' }) }),
        { type: 'planner_text_delta', turnId, segmentId: 's1', text: 'Read it.' },
      ],
    });

    release();
    await turn;

    // The reply landed, with its research, before its message went out and long before the turn's end.
    const settled = reads.find((r) => r.type === 'planner_message');
    expect(settled?.logged).toBeGreaterThan(0);
    expect(settled?.turn?.frames).toEqual([expect.objectContaining({ type: 'planner_turn_started', turnId })]);
    expect(settled?.turn?.frames[0]).not.toHaveProperty('prompt');
    expect(settled?.turn).not.toHaveProperty('transcriptFrom');
    expect(reads.find((r) => r.type === 'planner_turn_ended')?.turn).toBeUndefined();
    expect(session.plannerTurn()).toBeUndefined();
  });
});
