import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonHost } from '../DaemonHost';
import { ChatSurface } from '../useSession';
import { fakeDaemon, ok, surfacePlan } from './fakeDaemon';

const WORKSPACE = '/work/acme';
const NOTE = 'Logs removed after a period of inactivity.';
let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

async function opened(answer: Record<string, unknown>): Promise<void> {
  const plan = { ...surfacePlan([]), conversationHistory: [
    { role: 'user', content: 'Make the thing', timestamp: '2026-09-01T00:00:00Z' },
    { role: 'assistant', content: 'Here is how I would make it.', timestamp: '2026-09-01T00:00:01Z' },
  ] };
  const daemon = fakeDaemon({ 'sessions.load': () => ok({ ok: true, plan, goal: 'Make the thing', ...answer }) });
  const host = new DaemonHost(WORKSPACE, (async () => null) as never, {});
  hosts.push(host);
  render(<ChatSurface host={host} layout="conversation" />);
  await act(() => host.open('s1'));
  await act(async () => {
    daemon.push('s1',
      { type: 'connected', sessionId: 's1' },
      { type: 'run_snapshot', sessionId: 's1', view: { tasks: [], runMerge: null, handoff: null, mergeResult: null }, stream: 'd1', seq: 0 });
  });
  expect(await screen.findByText('Here is how I would make it.')).toBeTruthy();
}

describe('a session whose logs the sweep trimmed, reopened in the desktop', () => {
  it('draws its conversation, and says its logs were removed after inactivity', async () => {
    await opened({ trimmedAt: '2026-12-01T00:00:00.000Z' });

    await waitFor(() => expect(screen.getByText(NOTE)).toBeTruthy(), { timeout: 2000 });
  });

  it('says nothing of logs for a session never trimmed', async () => {
    await opened({});

    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
