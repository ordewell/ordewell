import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PairedPhoneEntry, PhonesResponse } from '@ordewell/core';
import type { DaemonStatus } from '../../../../shared/bridge';
import { Banners } from '../../../frame/Banners';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { resetDaemonHosts } from '../../../session/DaemonHost';
import { fakeDaemon, ok } from '../../../session/__tests__/fakeDaemon';
import { registerViews } from '../../index';
import { Phones } from '../Phones';

vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

let serial = 0;
/** A phone no other test has seen: which ones were is kept for the whole app. */
const phone = (name: string): PairedPhoneEntry => ({ id: String((serial += 1)).padStart(22, 'P'), name, pairedAt: '2026-12-23T12:00:00.000Z' });
const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

let state: PhonesResponse;
let setStatus: (status: DaemonStatus) => void;
let offs: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-23T12:00:00.000Z') });
  state = { relay: 'wss://relay.example', link: 'connected', phones: [] };
});
afterEach(() => {
  for (const off of offs) off();
  offs = [];
  resetDaemonHosts();
  vi.useRealTimers();
});

/** A window: the views the app registers, its banners, and Settings' Phones when `settings`. */
async function openWindow({ host, settings = false }: { host?: string; settings?: boolean } = {}) {
  const daemon = fakeDaemon({
    'phones.list': () => ok(structuredClone(state)),
    'phones.pair': () => ok({ id: 'i'.repeat(22), uri: 'ordewell://pair?v=1', expires: 0, link: 'connected' }),
    'phones.endInvite': () => ok({ ended: false }),
    'phones.remove': (params) => { state = { ...state, phones: state.phones.filter(({ id }) => id !== params?.id) }; return ok({ ok: true }); },
  });
  const listeners = new Set<(status: DaemonStatus) => void>();
  Object.assign(window.ordewell.daemon, { onStatus: (cb: (status: DaemonStatus) => void) => { listeners.add(cb); return () => listeners.delete(cb); } });
  setStatus = (status) => { for (const cb of [...listeners]) cb(status); };
  const store = new FrameStore({ workspace: '/work/acme', platform: 'linux', host });
  const off = registerViews(store.api);
  offs.push(off);
  const view = render(<FrameProvider value={store}><Banners />{settings && <Phones host={host} />}</FrameProvider>);
  await pass(0);
  return { daemon, close: () => { view.unmount(); off(); } };
}
const notice = (name: string) => screen.queryByRole('region', { name: new RegExp(`^${name} was paired`) });
const asked = (daemon: ReturnType<typeof fakeDaemon>) => daemon.call.mock.calls.filter(([route]) => route === 'phones.list').length;

describe('the notice of a phone that was paired', () => {
  it('names a phone that took a code nobody was watching any more', async () => {
    await openWindow({ settings: true });
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }));
    await pass(0);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    state = { ...state, phones: [phone('Unknown iPhone')] };
    await pass(10_000);

    expect(notice('Unknown iPhone')).toHaveTextContent('Unknown iPhone was paired with this computer');
    expect(notice('Unknown iPhone')).toHaveTextContent('It has full control of the sessions here. If it is not your phone, remove it.');
  });

  it('stays until it is answered, also over a restart, and then never returns', async () => {
    state.phones = [phone('Late iPhone')];
    const first = await openWindow();
    expect(notice('Late iPhone')).toBeInTheDocument();
    first.close();

    const second = await openWindow();
    fireEvent.click(within(notice('Late iPhone') as HTMLElement).getByRole('button', { name: 'It is mine' }));
    await pass(0);
    expect(notice('Late iPhone')).not.toBeInTheDocument();
    await pass(10_000);
    second.close();

    await openWindow();
    await pass(10_000);
    expect(notice('Late iPhone')).not.toBeInTheDocument();
  });

  it('removes the phone from the notice, once that is confirmed', async () => {
    const stranger = phone('Stranger');
    state.phones = [stranger];
    const { daemon } = await openWindow();
    fireEvent.click(within(notice('Stranger') as HTMLElement).getByRole('button', { name: 'Remove' }));
    await pass(0);
    expect(daemon.call).not.toHaveBeenCalledWith('phones.remove', expect.anything(), undefined);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await pass(0);
    expect(daemon.call).toHaveBeenCalledWith('phones.remove', { id: stranger.id }, undefined);
    expect(notice('Stranger')).not.toBeInTheDocument();
  });

  it('goes with a phone that was removed elsewhere', async () => {
    state.phones = [phone('Gone')];
    await openWindow();
    state.phones = [];
    await pass(10_000);
    expect(notice('Gone')).not.toBeInTheDocument();
  });

  it('says nothing of a phone its own dialog has named', async () => {
    await openWindow({ settings: true });
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }));
    await pass(0);
    state = { ...state, phones: [phone('Watched')] };
    await pass(1_000);
    expect(screen.getByRole('dialog')).toHaveTextContent('Paired Watched');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Done' }));
    await pass(20_000);
    expect(notice('Watched')).not.toBeInTheDocument();
  });

  it('names the machine of a window on another', async () => {
    state.phones = [phone('Other')];
    await openWindow({ host: 'devbox' });
    expect(notice('Other')).toHaveTextContent('Other was paired with devbox');
  });

  it('asks no more while no relay is set, until a daemon is back', async () => {
    state = { relay: null, link: 'off', phones: [] };
    const { daemon } = await openWindow();
    await pass(60_000);
    expect(asked(daemon)).toBe(1);

    state = { relay: 'wss://relay.example', link: 'connected', phones: [phone('After restart')] };
    act(() => setStatus({ state: 'reconnecting', port: 3700, attempt: 1, canStart: false }));
    act(() => setStatus({ state: 'connected', port: 3700, owned: true, daemon: { version: '1', contract: 1 } }));
    await pass(0);
    expect(notice('After restart')).toBeInTheDocument();
  });
});
