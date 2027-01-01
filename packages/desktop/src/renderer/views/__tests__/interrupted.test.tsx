import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN, INTERRUPTED_REASON, reduceRun, type Escalation } from '@ordewell/core';
import { registerFrameCommands } from '../../frame/commands';
import { Frame } from '../../frame/Frame';
import type { FrameApi } from '../../frame/api';
import type { Tab } from '../../frame/layout';
import { FrameProvider, FrameStore } from '../../frame/store';
import { DaemonHost, daemonHost, resetDaemonHosts } from '../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../session/__tests__/fakeDaemon';
import { registerViews } from '../index';
import { PlanGraph } from '../graph/PlanGraph';
import { TaskTab } from '../task/TaskTab';
import { resetTaskViews } from '../task/taskView';

// Monaco needs a browser; these views never open a file.
vi.mock('../../monaco', async () => (await import('../../test/monacoMock')).fakeMonacoModule());

// jsdom has no ResizeObserver or matchMedia.
beforeAll(() => {
  class Observer { observe() {} unobserve() {} disconnect() {} }
  Object.assign(globalThis, { ResizeObserver: Observer });
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

/** A session opened again after its run was killed. */
const PLAN = surfacePlan([surfaceTask({
  id: 't1', order: 1, title: 'Read the auth module', prompt: 'Read it.', assignedRunner: 'claude-code', status: 'failed', attempted: true,
  verdict: { outcome: 'fail', reason: INTERRUPTED_REASON, checks: [], decidedAt: '2026-11-03T09:00:00.000Z' },
})], 'running');

const CUT: Escalation = {
  id: 'failed:t1:1', kind: 'failed', task: { id: 't1', ref: '#1', title: 'Read the auth module' }, attempt: 1,
  reason: INTERRUPTED_REASON, options: [{ id: 'retry', label: 'Retry' }, { id: 'skip', label: 'Skip' }],
};

const RUN = { ...reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan: PLAN }), escalations: [CUT] };

let offs: Array<() => void> = [];
let hosts: DaemonHost[] = [];
afterEach(() => {
  cleanup();
  for (const off of offs) off();
  offs = [];
  for (const host of hosts) host.dispose();
  hosts = [];
  resetDaemonHosts();
  resetTaskViews();
});

const daemonOf = () => fakeDaemon({ 'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Add SSO login' }), 'sessions.taskLog': ok({ attempts: [] }) });
const push = (daemon: ReturnType<typeof fakeDaemon>) => act(async () => {
  daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: RUN, stream: 'd1', seq: 0 });
});

async function openedHost(): Promise<DaemonHost> {
  const daemon = daemonOf();
  const host = new DaemonHost('/work/acme');
  hosts.push(host);
  await act(() => host.open('s1'));
  await push(daemon);
  return host;
}

const api = (): FrameApi => ({ openTab: vi.fn(), announce: vi.fn(), showBanner: vi.fn(() => () => undefined), registerCommand: vi.fn(() => () => undefined), setPrimaryAction: vi.fn() }) as unknown as FrameApi;

/** Every word, name and tooltip on screen. */
const said = (): string => [document.body.textContent, ...[...document.querySelectorAll('[title], [aria-label], [aria-description]')].flatMap((el) => [el.getAttribute('title'), el.getAttribute('aria-label'), el.getAttribute('aria-description')])].join(' | ');

describe('the desktop after a killed run (ADR-0081)', () => {
  it('says interrupted on the Needs you card, as a wait and not a failure', async () => {
    const daemon = daemonOf();
    const store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
    offs.push(registerFrameCommands(store), registerViews(store.api));
    const host = daemonHost('/work/acme');
    render(<FrameProvider value={store}><Frame daemon={{ state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } }} /></FrameProvider>);
    await act(() => host.open('s1'));
    await push(daemon);
    act(() => store.api.setNeedsYouCount(1));

    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const item = within(sidebar).getByText('#1 Read the auth module').closest('li') as HTMLElement;
    const kind = item.querySelector('.needs-kind')!;
    expect(kind.textContent).toBe('interrupted');
    expect(kind.getAttribute('data-tone')).toBe('attention');
    expect(within(item).getByRole('button', { name: 'Retry: #1 Read the auth module' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Needs you, 1' }));
    expect(said()).not.toMatch(/failed/i);
  });

  it('says Interrupted at the head of the task\'s tab', async () => {
    const host = await openedHost();
    const tab: Tab = { kind: 'task', id: 't1', title: 'Read the auth module', key: 'task::t1', preview: false, fixed: false };
    render(<TaskTab tab={tab} host={host} api={api()} />);
    await screen.findByRole('heading', { name: '#1 Read the auth module' });
    expect(said()).toContain('Interrupted');
    expect(said()).not.toMatch(/failed/i);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('draws the task\'s node in the graph as interrupted', async () => {
    const host = await openedHost();
    render(<PlanGraph host={host} api={api()} onCannotDraw={vi.fn()} />);
    const face = await screen.findByRole('button', { name: /^#1 Read the auth module, interrupted/ });
    const card = face.closest('.graph-card')!;
    expect(card.getAttribute('data-status')).toBe('interrupted');
    expect(card.querySelector('.graph-card-note')?.textContent).toBe('Interrupted');
    expect(card.querySelector('.graph-card-note')?.getAttribute('data-tone')).toBe('attention');
    expect(said()).not.toMatch(/failed/i);
  });
});
