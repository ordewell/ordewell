import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EMPTY_RUN, type ChildPlanView, type PlannerTurnReplay, type SessionMessage } from '@ordewell/core';
import { ChildView } from '../ChildView';
import { applyConversationPatch, EMPTY_PATCHED_VIEW, patchedBlocks, type HostToWebview, type PatchedView } from '../../protocol';

/** The child pane's conversation, as a webview would draw it from what was posted. */
function pane() {
  let view: PatchedView = EMPTY_PATCHED_VIEW;
  return {
    post: (msg: HostToWebview) => {
      if (msg.type === 'childConversation' && msg.message.type === 'conversationPatch') view = applyConversationPatch(view, msg.message);
    },
    blocks: () => patchedBlocks(view),
  };
}

const TURN = 'ct-1';
const FRAMES: SessionMessage[] = [
  { type: 'planner_turn_started', turnId: TURN, prompt: 'split the parser' },
  { type: 'research_step', tool: 'grep', args: 'parse', toolCallId: 'c1', turnId: TURN },
  { type: 'planner_text_delta', turnId: TURN, segmentId: 's1', text: 'Splitting.' },
  { type: 'research_step', tool: 'bash', args: 'npm test', toolCallId: 'c2', turnId: TURN },
];

function childView(extra: Partial<ChildPlanView>): ChildPlanView {
  return {
    child: { sessionId: 'child', parentSessionId: 'root', taskId: 'd', title: 'Delegated', depth: 1, state: 'working' } as ChildPlanView['child'],
    plan: { conversationHistory: [], researchLog: [] } as unknown as ChildPlanView['plan'],
    run: EMPTY_RUN,
    ...extra,
  };
}

describe('ChildView opened while its planner turn runs', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('draws what the turn has shown so far as a pane open from its start does, and goes on from there', () => {
    const watching = pane();
    const from = new ChildView('child', watching.post, () => childView({}));
    from.open();
    FRAMES.forEach((frame) => from.receive(frame));

    const replay: PlannerTurnReplay = { turnId: TURN, frames: FRAMES as PlannerTurnReplay['frames'] };
    const late = pane();
    const opened = new ChildView('child', late.post, () => childView({ plannerTurnId: TURN, plannerTurn: replay }));
    opened.open();
    vi.runAllTimers();
    expect(late.blocks()).toEqual(watching.blocks());

    const done: SessionMessage = { type: 'research_step_done', step: { id: 'r2', tool: 'bash', args: 'npm test', result: 'ok', success: true, outcome: 'success', timestamp: '2026-12-14T10:00:00.000Z', toolCallId: 'c2' }, turnId: TURN };
    from.receive(done);
    opened.receive(done);
    vi.runAllTimers();
    expect(late.blocks()).toEqual(watching.blocks());
    expect(JSON.stringify(late.blocks()).split('"toolCallId":"c2"')).toHaveLength(2);
  });
});
