import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectedMachine } from '@ordewell/core';
import { DaemonHost } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { Sessions } from '../../plan/PlanSidebar';
import { PresenceBar } from '../PresenceBar';

// Monaco needs a browser; these views never open a file.
vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

/*
 * Who is connected (ADR-0084 M9), as the app on the machine doing the work
 * shows it, and what a window that was disconnected does.
 */
const TASKS = [surfaceTask({ id: 't1', order: 1, title: 'Parse the config' })];
const laptop: ConnectedMachine = { id: 'laptop-id', name: 'laptop', since: '2026-12-07T10:00:00.000Z' };
const tablet: ConnectedMachine = { id: 'tablet-id', name: 'tablet', since: '2026-12-07T10:05:00.000Z' };

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

async function open(listed: ConnectedMachine[] = []) {
  const daemon = fakeDaemon({
    'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS), goal: 'Ship the parser' }),
    'sessions.list': () => ok([
      { id: 's1', goal: 'Ship the parser', status: 'draft', taskCount: 1, updatedAt: '2026-11-03T09:00:00.000Z' },
      { id: 's2', goal: 'Other work', status: 'draft', taskCount: 1, updatedAt: '2026-11-02T09:00:00.000Z', ...(listed.length ? { connected: listed } : {}) },
    ]),
    'sessions.disconnect': () => ok({ disconnected: 1 }),
  });
  const host = new DaemonHost('/work/acme');
  hosts.push(host);
  await act(() => host.open('s1'));
  const says = (sessionId: string, ...machines: ConnectedMachine[]) =>
    act(async () => { daemon.push('s1', { type: 'presence', sessionId, machines }); });
  await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
  return { daemon, host, says };
}

const row = (goal: RegExp) => screen.findByRole('button', { name: goal });

describe('the Sessions sidebar', () => {
  it('says who is on each session, from the list and then from the socket', async () => {
    const { host, says } = await open([tablet]);
    render(<Sessions host={host} />);

    expect(await row(/Other work/)).toHaveTextContent('Controlled from tablet · 1 connected');
    expect(await row(/Ship the parser/)).not.toHaveTextContent('Controlled from');

    await says('s1', laptop, tablet);
    await says('s2');

    expect(await row(/Ship the parser/)).toHaveTextContent('Controlled from tablet · 2 connected');
    expect(await row(/Other work/)).not.toHaveTextContent('Controlled from');
  });
});

describe('the chat header', () => {
  it('shows nothing while no other machine is connected', async () => {
    const { host, says } = await open();
    const { container } = render(<PresenceBar host={host} />);
    expect(container).toBeEmptyDOMElement();

    await says('s1', laptop);
    expect(screen.getByRole('button', { name: 'Controlled from laptop · 1 connected' })).toBeInTheDocument();
    await says('s1');

    expect(container).toBeEmptyDOMElement();
  });

  it('lists the machines with Disconnect, and says what that does not do', async () => {
    const { daemon, host, says } = await open();
    render(<PresenceBar host={host} />);
    await says('s1', laptop, tablet);

    fireEvent.click(screen.getByRole('button', { name: /Controlled from/ }));
    const list = screen.getByRole('dialog', { name: 'Connected machines' });
    expect(list).toHaveTextContent('Anyone who can SSH in can connect again. To lock a machine out, remove its SSH key.');
    await act(async () => { fireEvent.click(within(list).getByRole('button', { name: 'Disconnect laptop' })); });

    expect(daemon.calls('sessions.disconnect')).toEqual([[{ id: 's1', workspace: '/work/acme' }, { machine: 'laptop-id' }]]);
  });
});

describe('a window that was disconnected', () => {
  it('says so, stays away, and comes back when asked', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { daemon, host } = await open();
      render(<PresenceBar host={host} />);
      const opened = daemon.subscribe.mock.calls.length;

      await act(async () => { daemon.close('s1', 4410, 'Disconnected on studio'); });
      await act(() => vi.advanceTimersByTimeAsync(120_000));

      expect(daemon.subscribe).toHaveBeenCalledTimes(opened);
      expect(screen.getByText('Disconnected on studio')).toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reconnect' })); });

      expect(daemon.subscribe).toHaveBeenCalledTimes(opened + 1);
      expect(screen.queryByText('Disconnected on studio')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  // The connection banners rejoin the socket when the daemon comes back, which no person asked for.
  it('is not brought back by the daemon connection returning', async () => {
    const { daemon, host } = await open();
    const opened = daemon.subscribe.mock.calls.length;
    await act(async () => { daemon.close('s1', 4410, 'Disconnected on studio'); });

    await act(async () => { host.resync(); });

    expect(daemon.subscribe).toHaveBeenCalledTimes(opened);
    expect(host.getSnapshot().disconnected).toBe('Disconnected on studio');
  });

  it('comes back when the person sends a message', async () => {
    const { daemon, host } = await open();
    const opened = daemon.subscribe.mock.calls.length;
    await act(async () => { daemon.close('s1', 4410, 'Disconnected on studio'); });

    await act(async () => { await host.handle({ type: 'sendMessage', text: 'still there?', typed: true }); });

    expect(daemon.subscribe).toHaveBeenCalledTimes(opened + 1);
    expect(host.getSnapshot().disconnected).toBeNull();
  });
});
