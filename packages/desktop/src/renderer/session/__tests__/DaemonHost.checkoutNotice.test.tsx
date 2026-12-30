import { act, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostToWebview } from '@ordewell/ui';
import type { DaemonCallResult } from '../../../shared/bridge';
import { notifyCheckoutChange } from '../../views/checkout/checkoutEvents';
import { DaemonHost } from '../DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from './fakeDaemon';

const WORKSPACE = '/work/acme';
const ROUTE = 'workspaces.isolationPreview';

const at = (commit: string, dirty: boolean) => ({
  status: dirty ? 'dirty' as const : 'ready' as const,
  repos: [{ path: '.', head: { kind: 'branch' as const, branch: 'main', commit }, dirty }],
  shared: [],
});
const EDITED = at('ae063b1', true);
const COMMITTED = at('8039f1a', false);

let host: DaemonHost | undefined;
afterEach(() => { host?.release(); host = undefined; });

/** A window on the first screen, its notice read once, as the folder was opened with an edited file. */
async function opened() {
  let checkout = EDITED;
  const held: Array<(answer: DaemonCallResult) => void> = [];
  let hold = false;
  const daemon = fakeDaemon({
    [ROUTE]: () => (hold ? new Promise<DaemonCallResult>((resolve) => { held.push(resolve); }) : ok({ preview: checkout })),
  });
  host = new DaemonHost(WORKSPACE);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((msg) => { seen.push(msg); });
  const shown = () => seen.flatMap((m) => (m.type === 'isolationPreview' ? [m.preview] : []));
  await act(() => host!.handle({ type: 'ready' }));
  await waitFor(() => expect(shown()).toEqual([EDITED]));
  return {
    daemon, host, shown, held,
    commit: () => { checkout = COMMITTED; },
    holdReads: () => { hold = true; },
    reads: () => daemon.calls(ROUTE).length,
  };
}

const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); });

describe('what the first screen says of the checkout', () => {
  it('is the commit and the changes of now once the window is back in front', async () => {
    const { commit, shown } = await opened();

    commit();
    await focus();

    // Nothing in between: no blank, no "Checking…".
    await waitFor(() => expect(shown()).toEqual([EDITED, COMMITTED]));
  });

  it('is read again when an action of Ordewell\'s own moved the checkout, with the window in front all along', async () => {
    const { commit, shown } = await opened();

    commit();
    act(() => notifyCheckoutChange());

    await waitFor(() => expect(shown()).toEqual([EDITED, COMMITTED]));
  });

  it('brings one more read for any number of changes while one is out, and ends on the newest', async () => {
    const { commit, shown, holdReads, held, reads } = await opened();
    holdReads();
    await focus();
    await waitFor(() => expect(held).toHaveLength(1));

    commit();
    for (let i = 0; i < 5; i++) await focus();
    expect(reads()).toBe(2);
    await act(async () => { held[0]!(ok({ preview: EDITED })); });
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => { held[1]!(ok({ preview: COMMITTED })); });

    await waitFor(() => expect(shown().at(-1)).toEqual(COMMITTED));
    expect(reads()).toBe(3);
  });

  it('is read again after a read that failed while the checkout changed', async () => {
    const { shown, holdReads, held } = await opened();
    holdReads();
    await focus();
    await waitFor(() => expect(held).toHaveLength(1));
    await focus();
    await act(async () => { held[0]!({ ok: false, status: 500, error: 'git is busy' }); });
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => { held[1]!(ok({ preview: COMMITTED })); });

    await waitFor(() => expect(shown().at(-1)).toEqual(COMMITTED));
  });

  it('keeps the last answer drawn while the daemon is away, and is of now once it is back', async () => {
    const { daemon, commit, shown, holdReads, held } = await opened();
    act(() => daemon.setStatus({ state: 'reconnecting', port: 3700, attempt: 1, canStart: false }));
    holdReads();
    await focus();
    await waitFor(() => expect(held).toHaveLength(1));
    await act(async () => { held[0]!({ ok: false, status: 0, error: 'The daemon is not running.' }); });
    expect(shown()).toEqual([EDITED]);

    commit();
    act(() => daemon.setStatus(daemon.connected));
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => { held[1]!(ok({ preview: COMMITTED })); });
    await waitFor(() => expect(shown()).toEqual([EDITED, COMMITTED]));
  });

  const session = (status: 'draft' | 'running') => ok({ ok: true, plan: surfacePlan([surfaceTask({ id: 't1', order: 1, title: 'Limit' })], status), goal: 'Add rate limiting' });

  it('is of now on the card of a plan that comes to wait for its run, and as that run is started', async () => {
    const { daemon, host, commit, shown, reads } = await opened();
    daemon.answers['sessions.load'] = session('draft');
    commit();
    await act(() => host.open('session-1'));

    await waitFor(() => expect(shown().at(-1)).toEqual(COMMITTED));
    const before = reads();
    await act(() => host.handle({ type: 'sendSystemCommand', command: 'executePlan' }));
    expect(reads()).toBe(before + 1);
  });

  it('is of now on the first screen of a new session that a held one\'s goal is offered to', async () => {
    const { daemon, host, commit, shown } = await opened();
    daemon.answers['sessions.load'] = session('running');
    await act(() => host.open('session-1'));
    commit();
    act(() => host.startHere());
    await waitFor(() => expect(shown().at(-1)).toEqual(COMMITTED));
  });

  it('is not read where no notice is drawn: a session whose plan runs', async () => {
    const { daemon, host, reads } = await opened();
    daemon.answers['sessions.load'] = session('running');
    await act(() => host.open('session-1'));
    const before = reads();

    await focus();
    act(() => notifyCheckoutChange());

    expect(reads()).toBe(before);
  });
});
