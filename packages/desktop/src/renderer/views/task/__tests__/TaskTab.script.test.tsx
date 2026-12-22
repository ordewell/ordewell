import { act, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FrameApi } from '../../../frame/api';
import type { Tab } from '../../../frame/layout';
import { DaemonHost } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { TaskTab } from '../TaskTab';

describe('TaskTab: a script task (ADR-0035)', () => {
  it('shows the commands of one written as a list, under another task', async () => {
    const script = surfaceTask({ id: 'sub', order: 1, title: 'Publish', type: 'script', commands: [['git', 'push', 'origin', 'main']] });
    const plan = surfacePlan([surfaceTask({ id: 'top', order: 2, title: 'Parent', subtasks: [script] })]);
    const daemon = fakeDaemon({ 'sessions.load': ok({ ok: true, plan, goal: 'Ship' }), 'sessions.taskLog': ok({ attempts: [] }) });
    const host = new DaemonHost('/work/acme');
    await act(() => host.open('s1'));
    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
    const tab: Tab = { kind: 'task', id: 'sub', title: 'Publish', key: 'task::sub', preview: false, fixed: false };

    render(<TaskTab tab={tab} host={host} api={{ openTab: vi.fn(), announce: vi.fn() } as unknown as FrameApi} />);

    expect(await screen.findByRole('heading', { name: '#2.1 Publish' })).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Prompt' })).getByText(/git push origin main/)).toBeInTheDocument();
    host.dispose();
  });
});
