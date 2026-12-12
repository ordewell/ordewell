import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonHost } from '../DaemonHost';
import { ChatSurface } from '../useSession';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from './fakeDaemon';

const WORKSPACE = '/work/acme';
const PLAN = surfacePlan([surfaceTask({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code' })]);
const HINT = 'Share this run: `ordewell report` writes a summary and an optional README badge.';
let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

/** A window on session s1, with main's side of the bridge: `claimShareHint` stands for core's per-workspace record. */
async function mount(bridge: { feedback?: object } = {}) {
  const daemon = fakeDaemon({ 'sessions.load': () => ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }) });
  const owed = new Set([WORKSPACE]);
  const claimShareHint = vi.fn(async (workspace: string) => owed.delete(workspace));
  Object.assign(window.ordewell, { feedback: { claim: vi.fn(async () => false), claimShareHint }, ...bridge });
  const host = new DaemonHost(WORKSPACE, (async () => null) as never, {});
  hosts.push(host);
  render(<ChatSurface host={host} layout="conversation" />);
  await act(() => host.open('s1'));
  let seq = 0;
  await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
  const hear = (frame: Record<string, unknown>): Promise<void> => act(async () => { daemon.push('s1', { ...frame, stream: 'd1', seq: ++seq }); });
  return { claimShareHint, hear };
}

describe('the one-time hint to `ordewell report` after a merge, in the desktop conversation', () => {
  it('is a line of the conversation, as copyable text with no button, once a run\'s work was merged', async () => {
    const { claimShareHint, hear } = await mount();
    await hear({ type: 'isolation_merge', result: { outcome: 'merged' } });
    await waitFor(() => expect(screen.getByText(HINT)).toBeTruthy(), { timeout: 2000 });
    expect(claimShareHint).toHaveBeenCalledWith(WORKSPACE);
    expect(screen.queryByRole('button', { name: /report|share/i })).toBeNull();
  });

  it('is said once in a workspace, not at the next merge', async () => {
    const { claimShareHint, hear } = await mount();
    await hear({ type: 'isolation_merge', result: { outcome: 'merged' } });
    await waitFor(() => expect(screen.getByText(HINT)).toBeTruthy(), { timeout: 2000 });
    await hear({ type: 'isolation_merge', result: { outcome: 'merged' } });
    await waitFor(() => expect(claimShareHint).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText(HINT)).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a merge that conflicted', { type: 'isolation_merge', result: { outcome: 'conflict', repo: '.' } }],
    ['a merge that was blocked', { type: 'isolation_merge', result: { outcome: 'blocked', blocked: [] } }],
  ])('says nothing, and main is not asked, for %s', async (_, frame) => {
    const { claimShareHint, hear } = await mount();
    await hear(frame);
    expect(claimShareHint).not.toHaveBeenCalled();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('says nothing where the bridge has no such channel (an older preload)', async () => {
    const { hear } = await mount({ feedback: { claim: vi.fn(async () => false) } });
    await hear({ type: 'isolation_merge', result: { outcome: 'merged' } });
    expect(screen.queryByText(HINT)).toBeNull();
  });
});
