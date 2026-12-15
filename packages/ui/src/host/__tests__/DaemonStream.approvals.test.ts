import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EMPTY_RUN, type ApprovalRequestMessage, type DaemonFrame, type RunSnapshotFrame, type SessionMessage } from '@ordewell/core';
import { DaemonSessionStream, type DaemonSessionState } from '../DaemonStream';
import { SessionView } from '../SessionView';
import { applyConversationPatch, EMPTY_PATCHED_VIEW, patchedBlocks, type HostToWebview, type PatchedView } from '../../protocol';

function webview() {
  let view: PatchedView = EMPTY_PATCHED_VIEW;
  return { post: (msg: HostToWebview) => { if (msg.type === 'conversationPatch') view = applyConversationPatch(view, msg); }, blocks: () => patchedBlocks(view) };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const RUN = 't-9';
const request = { type: 'approval_request', id: 'ap1', kind: 'shell_command', subject: 'npm test', scope: 'once', turnId: RUN } as ApprovalRequestMessage;
const frames: SessionMessage[] = [{ type: 'planner_turn_started', turnId: RUN, prompt: 'test it' }, { type: 'research_step', tool: 'bash', args: '{}', toolCallId: 'c1', turnId: RUN }, request];

/** A window that joins as the socket greets it with the waiting approvals, its load covering that greeting. */
async function join(load: DaemonSessionState) {
  const screen = webview();
  const stream = new DaemonSessionStream(new SessionView(screen.post), screen.post, { load: () => Promise.resolve(load), cue: () => {}, notice: () => {}, failed: () => {} });
  const greeting: RunSnapshotFrame = { type: 'run_snapshot', sessionId: 'root', view: EMPTY_RUN, approvals: [request], stream: 'd1', seq: 3 };
  for (const f of [{ type: 'connected', sessionId: 'root' }, greeting] as DaemonFrame[]) stream.receive(f);
  await settle();
  vi.runAllTimers();
  return screen.blocks();
}

describe('an approval the turn waits on when a window joins', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  function attached(upTo = frames.length) {
    const screen = webview();
    const view = new SessionView(screen.post);
    view.reload({ conversationHistory: [], researchLog: [] });
    for (const f of frames.slice(0, upTo)) view.receive(f);
    vi.runAllTimers();
    return screen.blocks();
  }

  it('shows the waiting card, as a window attached from the start does', async () => {
    const blocks = await join({ conversation: { conversationHistory: [], researchLog: [] }, plannerTurnId: RUN, plannerTurn: { turnId: RUN, frames: frames.slice(0, 2) as never }, position: { stream: 'd1', seq: 3 } });
    expect(blocks.map((b) => b.type)).toEqual(attached().map((b) => b.type));
  });

  it('draws it once when the turn\'s record already holds it', async () => {
    const blocks = await join({ conversation: { conversationHistory: [], researchLog: [] }, plannerTurnId: RUN, plannerTurn: { turnId: RUN, transcriptFrom: 0, frames: frames as never }, position: { stream: 'd1', seq: 3 } });
    expect(blocks).toEqual(attached());
  });

  it('shows it with no turn running too', async () => {
    const blocks = await join({ conversation: { conversationHistory: [], researchLog: [] }, position: { stream: 'd1', seq: 3 } });
    expect(blocks.map((b) => (b.type === 'approval' ? `${b.type}:${b.status}` : b.type))).toEqual(['approval:pending']);
  });
});

describe('an approval asked between the greeting and the load', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** The greeting says nothing waits at seq 2; `after` arrive behind it while the load, at `position`, is out. */
  async function rejoin(load: DaemonSessionState, after: DaemonFrame[]) {
    const screen = webview();
    let answer!: (state: DaemonSessionState) => void;
    const stream = new DaemonSessionStream(new SessionView(screen.post), screen.post, { load: () => new Promise((resolve) => { answer = resolve; }), cue: () => {}, notice: () => {}, failed: () => {} });
    const greeting: RunSnapshotFrame = { type: 'run_snapshot', sessionId: 'root', view: EMPTY_RUN, approvals: [], stream: 'd1', seq: 2 };
    for (const f of [{ type: 'connected', sessionId: 'root' }, greeting, ...after] as DaemonFrame[]) stream.receive(f);
    answer(load);
    await settle();
    vi.runAllTimers();
    return screen.blocks().flatMap((b) => (b.type === 'approval' ? [b.status] : []));
  }
  const turn = (upTo: DaemonFrame[]): DaemonSessionState => ({ conversation: { conversationHistory: [], researchLog: [] }, plannerTurnId: RUN, plannerTurn: { turnId: RUN, frames: upTo as never }, position: { stream: 'd1', seq: 3 } });

  it('keeps the card the load replays, as the load read it waiting', async () => {
    expect(await rejoin(turn([frames[0]!, request]), [{ ...request, stream: 'd1', seq: 3 } as DaemonFrame])).toEqual(['pending']);
  });

  it('draws no card for one settled before the load read', async () => {
    const settled = { type: 'approval_settled', id: 'ap1', granted: true, stream: 'd1', seq: 3 } as DaemonFrame;
    expect(await rejoin({ ...turn([frames[0]!]), position: { stream: 'd1', seq: 3 } }, [settled])).toEqual([]);
  });

  it('leaves one asked past the load to its own frame', async () => {
    expect(await rejoin({ ...turn([frames[0]!]), position: { stream: 'd1', seq: 2 } }, [{ ...request, stream: 'd1', seq: 3 } as DaemonFrame])).toEqual(['pending']);
  });
});
