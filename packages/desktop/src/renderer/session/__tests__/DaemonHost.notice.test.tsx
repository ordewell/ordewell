import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonHost } from '../DaemonHost';
import { ChatSurface } from '../useSession';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from './fakeDaemon';

const WORKSPACE = '/work/acme';
const PLAN = surfacePlan([surfaceTask({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code' })]);
let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

describe('a run\'s notice in the desktop conversation (ADR-0013)', () => {
  it('shows the warning that the shared install is incomplete, as the daemon sends it', async () => {
    const daemon = fakeDaemon({ 'sessions.load': () => ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }) });
    const host = new DaemonHost(WORKSPACE, (async () => null) as never, {});
    hosts.push(host);
    render(<ChatSurface host={host} layout="conversation" />);
    await act(() => host.open('s1'));
    const warning = '`/work/acme/node_modules` is incomplete: 1 of 3 declared packages are missing (vitest). Tasks build and test against this install, so theirs will fail. Run `npm ci` in `/work/acme` (it uses the network) when no task is running. Ordewell does not install it for you.';

    await act(async () => {
      daemon.push('s1',
        { type: 'connected', sessionId: 's1' },
        { type: 'run_snapshot', sessionId: 's1', view: { tasks: PLAN.tasks, runMerge: null, handoff: null, mergeResult: null }, stream: 'd1', seq: 0 },
        { type: 'notice', level: 'warn', message: warning });
    });

    await waitFor(() => expect(screen.getByText(warning)).toBeTruthy(), { timeout: 2000 });
  });
});
