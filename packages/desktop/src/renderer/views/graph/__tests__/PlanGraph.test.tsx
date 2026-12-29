import { act, cleanup as cleanupGraph, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { FrameApi } from '../../../frame/api';
import { DaemonHost } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { selectedTask, selectTask } from '../../../session/selection';
import { runTask as changesRunTask, runView, worktree } from '../../changes/__tests__/fixtures';
import { PlanGraph } from '../PlanGraph';

// jsdom has no ResizeObserver or matchMedia.
beforeAll(() => {
  class Observer { observe() {} unobserve() {} disconnect() {} }
  Object.assign(globalThis, { ResizeObserver: Observer });
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

const PLAN = surfacePlan([
  surfaceTask({ id: 'a', order: 1, title: 'Read the spec' }),
  surfaceTask({ id: 'b', order: 2, title: 'Parse the config', dependencies: ['a'] }),
  surfaceTask({ id: 'c', order: 3, title: 'Write the docs', dependencies: ['a'] }),
]);

let hosts: DaemonHost[] = [];
afterEach(() => {
  for (const host of hosts) host.dispose();
  hosts = [];
});

function frameApi(): FrameApi {
  return {
    openTab: vi.fn(),
    announce: vi.fn(),
    showBanner: vi.fn(() => () => undefined),
    registerCommand: vi.fn(() => () => undefined),
    setPrimaryAction: vi.fn(),
  } as unknown as FrameApi;
}

async function openedHost(plan = PLAN) {
  const saved = { plan };
  const daemon = fakeDaemon({ 'sessions.load': () => ok({ ok: true, plan: saved.plan, goal: 'Ship the parser' }) });
  const host = new DaemonHost('/work/acme');
  hosts.push(host);
  await act(() => host.open('s1'));
  await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
  return { host, daemon, saved };
}

const face = (name: RegExp) => screen.getByRole('button', { name });

describe('PlanGraph', () => {
  it('draws a node for each task, named by order, title and status', async () => {
    const { host } = await openedHost();
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /^#1 Read the spec, / })).toBeInTheDocument();
    expect(face(/^#2 Parse the config, /)).toBeInTheDocument();
    expect(face(/^#3 Write the docs, /)).toBeInTheDocument();
  });

  it('marks the node the List selected, and moves the mark when the selection moves', async () => {
    const { host } = await openedHost();
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    await screen.findByRole('button', { name: /^#2 / });
    expect(document.querySelector('[aria-current="true"]')).toBeNull();

    act(() => selectTask(host, 'b'));
    expect(face(/^#2 /)).toHaveAttribute('aria-current', 'true');

    act(() => selectTask(host, 'c'));
    expect(face(/^#2 /)).not.toHaveAttribute('aria-current');
    expect(face(/^#3 /)).toHaveAttribute('aria-current', 'true');
  });

  it('selects on click and shows the task in the plan panel, opening no tab', async () => {
    const { host } = await openedHost();
    const api = frameApi();
    const navigator = { openTask: vi.fn(), openFile: vi.fn(), showPlan: vi.fn() };
    host.setNavigator(navigator);
    render(<PlanGraph host={host} api={api} onCannotDraw={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /^#3 / }));

    expect(selectedTask(host)).toBe('c');
    expect(navigator.showPlan).toHaveBeenCalledTimes(1);
    expect(api.openTab).not.toHaveBeenCalled();
    expect(navigator.openTask).not.toHaveBeenCalled();
  });

  it('shows the task with Enter and follows the one edge there is with an arrow key', async () => {
    const { host } = await openedHost();
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    const reveal = vi.spyOn(host, 'revealTask');
    const open = vi.spyOn(host, 'openTask');

    fireEvent.keyDown(await screen.findByRole('button', { name: /^#2 / }), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(face(/^#1 /));
    fireEvent.keyDown(face(/^#2 /), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(face(/^#3 /));

    fireEvent.keyDown(face(/^#1 /), { key: 'Enter' });
    expect(reveal).toHaveBeenCalledWith('a');
    expect(selectedTask(host)).toBe('a');
    expect(open).not.toHaveBeenCalled();
  });

  it('asks which dependent to go to when there are several, then goes there', async () => {
    const { host } = await openedHost();
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);

    fireEvent.keyDown(await screen.findByRole('button', { name: /^#1 / }), { key: 'ArrowRight' });
    const menu = await screen.findByRole('menu', { name: 'Dependents of #1' });
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      expect.stringContaining('Parse the config'), expect.stringContaining('Write the docs'),
    ]);
    fireEvent.click(screen.getByRole('menuitem', { name: /Write the docs/ }));
    expect(menu).not.toBeInTheDocument();
    expect(document.activeElement).toBe(face(/^#3 /));
  });

  it('opens a task on Chat from its card', async () => {
    const plan = surfacePlan([
      surfaceTask({ id: 'r', order: 1, title: 'Running', type: 'ai', assignedRunner: 'claude-code', status: 'in_progress', attempted: true }),
    ]);
    const { host } = await openedHost(plan);
    const open = vi.spyOn(host, 'openTask');
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open chat for #1 Running' }));
    expect(open).toHaveBeenCalledWith('r', 'chat');
  });

  it('draws a row per chain, and the stages of the whole plan at one switch', async () => {
    const { host } = await openedHost();
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    await screen.findByRole('button', { name: /^#1 / });
    expect(screen.getAllByRole('row')).toHaveLength(1);
    expect(screen.queryByText('Stage 1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Whole plan' }));
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Stage 1', 'Stage 2']);
    expect(document.querySelectorAll('.graph-card')).toHaveLength(3);
  });

  it('offers Stop, Retry and Skip where each applies, by the same host messages the List posts', async () => {
    const plan = surfacePlan([
      surfaceTask({ id: 'f', order: 1, title: 'Broken', type: 'ai', assignedRunner: 'claude-code', status: 'failed' }),
    ]);
    const { host } = await openedHost(plan);
    const handle = vi.spyOn(host, 'handle');
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);

    fireEvent.keyDown(await screen.findByRole('button', { name: /^#1 / }), { key: 'ContextMenu' });
    const menu = await screen.findByRole('menu');
    expect(menu).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: /Retry/ }));
    expect(handle).toHaveBeenCalledWith({ type: 'sendSystemCommand', command: 'retry', taskId: 'f' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens a task\'s whole change on its tab\'s Changes view from Open diff', async () => {
    const plan = surfacePlan([surfaceTask({ id: 'w', order: 1, title: 'Isolated', type: 'ai', assignedRunner: 'claude-code', status: 'failed' })]);
    const { host, daemon } = await openedHost(plan);
    const isolated = changesRunTask({ id: 'w', order: 1, title: 'Isolated', status: 'failed', isolation: worktree('integrated') });
    await act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: runView([isolated]), stream: 'd1', seq: 0 }); });
    const open = vi.spyOn(host, 'openTask');
    const api = frameApi();
    render(<PlanGraph host={host} api={api} onCannotDraw={vi.fn()} />);

    fireEvent.keyDown(await screen.findByRole('button', { name: /^#1 / }), { key: 'ContextMenu' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /Open diff/ }));
    expect(open).toHaveBeenCalledWith('w', 'changes');
    expect(api.openTab).not.toHaveBeenCalled();
    expect(selectedTask(host)).toBe('w');
  });

  it('shows no peek for a card the pointer left before the delay, across a render in between', async () => {
    const { host } = await openedHost();
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    const card = (await screen.findByRole('button', { name: /^#2 / })).closest('.graph-card');
    if (!card) throw new Error('no card');
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(card);
      act(() => selectTask(host, 'c'));
      fireEvent.mouseLeave(card);
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says a loop of dependencies cannot be drawn instead of drawing it', async () => {
    const plan = surfacePlan([
      surfaceTask({ id: 'a', order: 1, title: 'One', dependencies: ['b'] }),
      surfaceTask({ id: 'b', order: 2, title: 'Two', dependencies: ['a'] }),
    ]);
    const { host } = await openedHost(plan);
    const onCannotDraw = vi.fn();
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={onCannotDraw} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/depend on each other/);
    expect(onCannotDraw).toHaveBeenCalledWith(expect.stringContaining('#1, #2'));
  });

  it('flags a signed-out agent on its card and offers its Log in in the menu', async () => {
    const plan = surfacePlan([surfaceTask({ id: 'a', order: 1, title: 'Read the spec', assignedRunner: 'codex' })]);
    const daemon = fakeDaemon({
      'sessions.load': ok({ ok: true, plan, goal: 'Ship the parser' }),
      'runners.list': ok({
        runners: [{
          id: 'codex', name: 'Codex', enabled: true,
          auth: { state: 'signed-out', loginCommand: ['codex', 'login'], signIn: { runner: 'codex', label: 'Codex', login: ['codex', 'login'] } },
        }],
        orchestratorModel: '',
      }),
      'models.list': ok({ models: [], modelsByRunner: {}, modesByRunner: {}, orchestratorModel: '', providers: [], orchestratorModels: [], providerErrors: {} }),
      'settings.get': ok({ orchestratorModel: '', aiProvider: 'codex', plannerThinkingEffort: '', autonomousMode: false, maxParallel: 3, modelAllowlist: {}, run: { ...RUN_SETTINGS_DEFAULTS } }),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    await act(() => host.handle({ type: 'ready' }));
    await act(() => host.open('s1'));
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);

    const card = (await screen.findByRole('button', { name: /^#1 Read the spec, / })).closest('.graph-card');
    expect(card).toHaveTextContent('Signed out');
    expect(card!.querySelector('.graph-card-note')).toHaveAttribute('title', 'Codex is not signed in. Sign in with /login codex, or run codex login.');

    const handle = vi.spyOn(host, 'handle').mockResolvedValue(undefined);
    fireEvent.contextMenu(card!, { clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Log in' }));
    await waitFor(() => expect(handle).toHaveBeenCalledWith({ type: 'loginPlanner', runner: 'codex' }));
    expect(daemon.calls('sessions.load')).toHaveLength(1);
  });

  describe('a delegated task', () => {
    const DELEGATED = surfacePlan([surfaceTask({ id: 'd', order: 1, title: 'Reports', type: 'delegated', goal: 'Write the reports', status: 'in_progress' }), surfaceTask({ id: 'a', order: 2, title: 'Read the spec' })]);
    const child = (sessionId: string, state: 'working' | 'ended') => ({ sessionId, parent: 's1', node: 'root/1', taskId: 'd', title: 'Reports', depth: 1, state });
    const drawn = async (...children: ReturnType<typeof child>[]) => {
      const { host, daemon } = await openedHost(DELEGATED);
      const handle = vi.spyOn(host, 'handle').mockResolvedValue(undefined);
      render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
      await screen.findByRole('button', { name: /^#1 Reports/ });
      act(() => daemon.push('s1', { type: 'child_tree', sessionId: 's1', children }));
      return handle;
    };

    it('opens its subplanner from its card and from its menu, and offers it only once there is one', async () => {
      const handle = await drawn();
      expect(screen.queryByRole('button', { name: /^Open subplanner/ })).toBeNull();
      cleanupGraph();
      const opened = await drawn(child('c1', 'working'));
      fireEvent.click(screen.getByRole('button', { name: 'Open subplanner: #1 Reports' }));
      expect(opened).toHaveBeenLastCalledWith({ type: 'openChild', childId: 'c1' });
      fireEvent.contextMenu(screen.getByRole('button', { name: /^#1 Reports/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open subplanner' }));
      expect(opened).toHaveBeenCalledTimes(2);
      expect(handle).not.toHaveBeenCalled();
    });

    it('asks which of a retried task\'s plans to open', async () => {
      const handle = await drawn(child('c1', 'ended'), child('c2', 'working'));
      fireEvent.contextMenu(screen.getByRole('button', { name: /^#1 Reports/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open subplanner' }));
      expect(screen.getByRole('menu', { name: 'Subplanners of #1 Reports' })).toBeInTheDocument();
      const [first, second] = screen.getAllByRole('menuitem');
      expect(first).toHaveFocus();
      expect([first!.textContent, second!.textContent]).toEqual(['Reports · attempt 1, ended', 'Reports · attempt 2, working']);
      fireEvent.click(second!);
      expect(handle).toHaveBeenCalledWith({ type: 'openChild', childId: 'c2' });
    });
  });

  it('does not put itself in order again as a run starts that somebody watches', async () => {
    const plan = surfacePlan([surfaceTask({ id: 'a', order: 1, title: 'First' }), surfaceTask({ id: 'b', order: 2, title: 'Second' }), surfaceTask({ id: 'c', order: 3, title: 'Third' })]);
    const { host, daemon } = await openedHost(plan);
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    await screen.findByRole('button', { name: /^#1 / });
    const order = () => [...document.querySelectorAll<HTMLElement>('.graph-card')].map((card) => card.dataset.id);
    expect(order()).toEqual(['a', 'b', 'c']);
    const view = runView(plan.tasks.map((t) => changesRunTask({ ...t, ...(t.id === 'c' ? { status: 'in_progress', attempted: true } : {}) } as Parameters<typeof changesRunTask>[0])));
    await act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view, stream: 'd1', seq: 0 }); });
    expect(face(/^#3 Third, running/)).toBeInTheDocument();
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('says that a task needs somebody where the List says so, also one that only waits for a merge', async () => {
    const plan = surfacePlan([surfaceTask({ id: 'a', order: 1, title: 'First' }), surfaceTask({ id: 'b', order: 2, title: 'Second' })]);
    const { host, daemon } = await openedHost(plan);
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    await screen.findByRole('button', { name: /^#1 / });
    const wait = { id: 'merge-gate:b', kind: 'merge-gate', task: { id: 'b', ref: '#2', title: 'Second' }, reason: 'Merge #1 first.', options: [] };
    const view = { ...runView(plan.tasks.map((t) => changesRunTask({ ...t, ...(t.id === 'b' ? { mergeGate: ['a'] } : {}) } as Parameters<typeof changesRunTask>[0]))), escalations: [wait] } as unknown as ReturnType<typeof runView>;
    await act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view, stream: 'd1', seq: 0 }); });
    expect(face(/^#2 Second, .*needs you$/)).toBeInTheDocument();
    expect(face(/^#1 /)).not.toHaveAccessibleName(/needs you/);
    expect(screen.getByText('Merge gate')).toHaveAttribute('data-tone', 'attention');
  });

  it('puts every card, count and stage in one tab stop, and says what a count is of', async () => {
    const plan = surfacePlan([surfaceTask({ id: 'a', order: 1, title: 'Over', status: 'completed' }), surfaceTask({ id: 'b', order: 2, title: 'Next', dependencies: ['a'] }), surfaceTask({ id: 'c', order: 3, title: 'Last', dependencies: ['b'] })]);
    const { host } = await openedHost(plan);
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    const grid = await screen.findByRole('grid', { name: 'Plan graph' });
    const stops = () => [...grid.querySelectorAll<HTMLElement>('button[tabindex="0"]')].map((b) => b.dataset.item);
    expect(stops()).toEqual(['b']);
    // Read from left to right: the count first, then the cards.
    expect(within(grid).getAllByRole('gridcell').map((cell) => cell.querySelector<HTMLElement>('[data-item]')!.dataset.item)).toEqual(['done:c', 'b', 'c']);
    expect(within(grid).getByRole('button', { name: '1 done' })).toHaveAttribute('aria-description', 'Finished tasks this row went on from');
    fireEvent.click(screen.getByRole('button', { name: 'Whole plan' }));
    act(() => face(/^#2 /).focus());
    fireEvent.keyDown(face(/^#2 /), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(within(grid).getByRole('columnheader', { name: /Stage 1/ }).querySelector('button'));
    expect(stops()).toEqual(['stage:1']);
  });

  it('leaves a list of tasks with Tab, back to the count it was opened from', async () => {
    const plan = surfacePlan([surfaceTask({ id: 'a', order: 1, title: 'Over', status: 'completed' }), surfaceTask({ id: 'b', order: 2, title: 'Also over', status: 'completed' }), surfaceTask({ id: 'c', order: 3, title: 'Next', dependencies: ['a', 'b'] })]);
    const { host } = await openedHost(plan);
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '2 done' }));
    const lines = within(screen.getByRole('dialog', { name: '2 done' })).getAllByRole('button');
    expect(lines[0]).toHaveFocus();
    fireEvent.keyDown(lines[0]!, { key: 'End' });
    expect(lines[1]).toHaveFocus();
    fireEvent.keyDown(lines[1]!, { key: 'Tab' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: '2 done' })).toHaveFocus();
  });

  it('says so of a plan with nothing in it, and of one that is over', async () => {
    const empty = await openedHost(surfacePlan([]));
    render(<PlanGraph host={empty.host} api={frameApi()} onCannotDraw={vi.fn()} />);
    expect(await screen.findByText('No tasks yet.')).toBeInTheDocument();
    cleanupGraph();
    const over = await openedHost(surfacePlan([surfaceTask({ id: 'a', order: 1, title: 'Over', status: 'completed' })]));
    render(<PlanGraph host={over.host} api={frameApi()} onCannotDraw={vi.fn()} />);
    expect(await screen.findByText('All done.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '1 done in all' }));
    expect(screen.getByRole('dialog', { name: 'Done' })).toBeInTheDocument();
  });

  describe('what is over', () => {
    const plan = surfacePlan([
      surfaceTask({ id: 'a', order: 1, title: 'Read the spec', status: 'completed' }),
      surfaceTask({ id: 'z', order: 2, title: 'Something else', status: 'completed' }),
      surfaceTask({ id: 'b', order: 3, title: 'Parse the config', dependencies: ['a'], status: 'in_progress', attempted: true }),
      surfaceTask({ id: 'c', order: 4, title: 'Write the docs', dependencies: ['b'] }),
      surfaceTask({ id: 'd', order: 5, title: 'Draw the icon' }),
    ]);
    const said = (status: Record<string, string>) => runView(plan.tasks.map((t) => changesRunTask({ ...t, status: status[t.id] ?? t.status, attempted: t.attempted } as Parameters<typeof changesRunTask>[0])));
    let seq = 0;
    // Faked before the graph is drawn, or its own timer is the real one; what the queries wait by stays real.
    const CLOCK = { toFake: ['setInterval', 'clearInterval', 'Date'] } satisfies Parameters<typeof vi.useFakeTimers>[0];
    async function shown() {
      const { host, daemon, saved } = await openedHost(plan);
      const tell = (status: Record<string, string>) => act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: said(status), stream: 'd1', seq: seq++ }); });
      seq = 0;
      await tell({});
      const drawn = render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
      await screen.findByRole('button', { name: /^#3 / });
      const places = () => Object.fromEntries([...document.querySelectorAll<HTMLElement>('.graph-card')].map((card) => [card.dataset.id, [card.style.left, card.style.top].join()]));
      return { host, daemon, saved, tell, places, drawn };
    }

    it('is a count at the start of its chain and one for the plan, and each opens to its tasks', async () => {
      const { host } = await shown();
      expect(screen.queryByRole('button', { name: /^#1 / })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '1 done' }));
      const list = screen.getByRole('dialog', { name: '1 done' });
      expect(within(list).getAllByRole('button').map((line) => line.textContent)).toEqual(['#1Read the spec']);
      fireEvent.keyDown(list, { key: 'Escape' });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '1 done' }));
      fireEvent.click(document.querySelector('.graph-done')!);
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Done' })).getByRole('button', { name: /Something else/ }));
      expect(selectedTask(host)).toBe('z');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('is named, with what waits, for the task that is selected, while the rest steps back', async () => {
      const { host } = await shown();
      fireEvent.click(face(/^#3 /));
      const near = screen.getByRole('region', { name: '#3 Parse the config' });
      expect(within(near).getByRole('region', { name: 'Waited for' })).toHaveTextContent('Read the spec');
      expect(within(near).getByRole('region', { name: 'Waits for it' })).toHaveTextContent('Write the docs');
      expect([...document.querySelectorAll<HTMLElement>('.graph-card[data-aside]')].map((card) => card.dataset.id)).toEqual(['d']);
      fireEvent.click(screen.getByRole('button', { name: 'Show all again' }));
      expect(selectedTask(host)).toBeNull();
      expect(document.querySelector('[data-aside]')).toBeNull();
    });

    it('stays in its place until nobody has touched the window for a minute', async () => {
      vi.useFakeTimers(CLOCK);
      try {
        const { tell, places } = await shown();
        fireEvent.pointerMove(window);
        const before = places();
        await tell({ b: 'completed', c: 'in_progress' });
        expect(places()).toEqual(before);
        expect(document.querySelector('.graph-card[data-id="b"]')).toHaveAttribute('data-over');
        expect(screen.getByRole('button', { name: '1 done' })).toBeInTheDocument();
        act(() => { vi.advanceTimersByTime(40_000); });
        fireEvent.pointerMove(window);
        act(() => { vi.advanceTimersByTime(40_000); });
        expect(places()).toEqual(before);
        act(() => { vi.advanceTimersByTime(20_000); });
        expect(places().b).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('folds in a run that never rests: three minutes after the last touch, though a task changes every 20 seconds', async () => {
      vi.useFakeTimers(CLOCK);
      try {
        const { tell, places } = await shown();
        fireEvent.pointerMove(window);
        const before = places();
        const pass = async (seconds: number): Promise<void> => {
          for (let gone = 0; gone < seconds; gone += 20) {
            await tell({ b: 'completed', c: (gone / 20) % 2 ? 'pending' : 'in_progress' });
            act(() => { vi.advanceTimersByTime(20_000); });
          }
        };
        await pass(120);
        // Somebody points at it: the minute, and the wait after it, start again.
        fireEvent.pointerMove(window);
        await pass(160);
        expect(places()).toEqual(before);
        await pass(20);
        expect(places().b).toBeUndefined();
        // What changes from here on has its own two minutes: a graph somebody only watches does not jump with each task.
        const canvas = document.querySelector('.graph-canvas')!;
        const turn = canvas.getAttribute('data-turn');
        await pass(100);
        expect(canvas.getAttribute('data-turn')).toBe(turn);
      } finally {
        vi.useRealTimers();
      }
    });

    it('folds once the window is hidden, and what follows takes its place', async () => {
      const { tell, places } = await shown();
      const first = places().b;
      await tell({ b: 'completed', c: 'in_progress' });
      const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      seen.mockRestore();
      expect(places().b).toBeUndefined();
      expect(places().c).toBe(first);
      expect(screen.getByRole('button', { name: '2 done' })).toBeInTheDocument();
      expect(document.querySelector('.graph-canvas')).toHaveAttribute('data-turn', 'odd');
    });

    it('keeps the keyboard where it was: on the count that took in its card', async () => {
      const { tell } = await shown();
      act(() => face(/^#3 /).focus());
      await tell({ b: 'completed', c: 'in_progress' });
      const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      seen.mockRestore();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '2 done' }));
    });

    it('keeps a card that came and ended while somebody looked, until the next calm moment', async () => {
      const { daemon, saved, places } = await shown();
      const later = { ...plan, tasks: [...plan.tasks, surfaceTask({ id: 'n', order: 6, title: 'One more' })] };
      const say = (status: string) => act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: runView(later.tasks.map((t) => changesRunTask({ ...t, status: t.id === 'n' ? status : t.status } as Parameters<typeof changesRunTask>[0]))), stream: 'd1', seq: 5 + status.length }); });
      saved.plan = later;
      await act(async () => { daemon.push('s1', { type: 'plan_generated', plan: later }); });
      await say('pending');
      await screen.findByRole('button', { name: /^#6 One more, not started/ });
      const at = places();
      await say('completed');
      expect(places()).toEqual(at);
    });
  });

  describe('comes back as it was left', () => {
    const chain = (count: number, over: Parameters<typeof surfaceTask>[0][] = []) => surfacePlan([...Array.from({ length: count }, (_, i) => surfaceTask({ id: `t${i}`, order: i + 1, title: `Task ${i}` })), ...over.map((task) => surfaceTask(task))]);
    const scroller = () => screen.getByRole('grid', { name: 'Plan graph' });
    const scroll = (top: number) => { scroller().scrollTop = top; fireEvent.scroll(scroller()); };
    const pressed = () => screen.getByRole('button', { name: 'Whole plan' }).getAttribute('aria-pressed');

    it('on the whole plan and at the same card, for its session alone', async () => {
      const { host, daemon } = await openedHost(chain(12));
      const first = render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Whole plan' }));
      scroll(300);
      first.unmount();
      const again = render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
      expect(pressed()).toBe('true');
      expect(scroller().scrollTop).toBe(300);

      await act(() => host.open('s2'));
      await act(async () => { daemon.push('s2', { type: 'connected', sessionId: 's2' }); });
      expect(pressed()).toBe('false');
      expect(scroller().scrollTop).toBe(0);
      await act(() => host.open('s1'));
      await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
      expect(pressed()).toBe('true');
      expect(scroller().scrollTop).toBe(300);
      again.unmount();
    });

    it('in the other pane, where it is drawn before it is gone from the first', async () => {
      const { host } = await openedHost(chain(12));
      const pane = (key: string) => <PlanGraph key={key} host={host} api={frameApi()} onCannotDraw={vi.fn()} />;
      const { rerender } = render(pane('left'));
      fireEvent.click(await screen.findByRole('button', { name: 'Whole plan' }));
      scroll(300);
      rerender(pane('right'));
      expect(pressed()).toBe('true');
      expect(scroller().scrollTop).toBe(300);
    });

    it('at the present work where it had not been scrolled, or the card it stood at is gone', async () => {
      const { host, daemon } = await openedHost(chain(6));
      const draw = () => render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
      const first = draw();
      await screen.findByRole('button', { name: /^#1 / });
      scroll(200);
      first.unmount();
      const over = runView(chain(6).tasks.map((t) => changesRunTask({ ...t, ...(t.id === 't2' ? { status: 'completed' } : {}) } as Parameters<typeof changesRunTask>[0])));
      await act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: over, stream: 'd1', seq: 0 }); });
      const second = draw();
      expect(screen.queryByRole('button', { name: /^#3 / })).toBeNull();
      expect(scroller().scrollTop).toBe(0);
      second.unmount();
      draw();
      expect(scroller().scrollTop).toBe(0);
    });
  });

  it('says how many rounds a loop has at most until its check is in one', async () => {
    const loop = { body: ['b'], maxRounds: 3 };
    const plan = surfacePlan([surfaceTask({ id: 'a', order: 1, title: 'Check', loop }), surfaceTask({ id: 'b', order: 2, title: 'Mend' })]);
    const { host, daemon } = await openedHost(plan);
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    expect(await screen.findByText('Up to 3 rounds')).toBeInTheDocument();
    const view = runView(plan.tasks.map((t) => changesRunTask({ ...t, ...(t.id === 'a' ? { status: 'in_progress', attempted: true } : {}) } as Parameters<typeof changesRunTask>[0])));
    await act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view, stream: 'd1', seq: 0 }); });
    expect(screen.getByText('Round 1 of 3')).toBeInTheDocument();
  });

  it('gives a task from further on a card once it runs, and keeps it there when it is done', async () => {
    const plan = surfacePlan(Array.from({ length: 12 }, (_, i) => surfaceTask({ id: `t${i}`, order: i + 1, title: `Task ${i}`, dependencies: i ? [`t${i - 1}`] : [] })));
    const { host, daemon } = await openedHost(plan);
    render(<PlanGraph host={host} api={frameApi()} onCannotDraw={vi.fn()} />);
    expect(await screen.findByRole('button', { name: '4 later' })).toBeInTheDocument();
    const at = async (running: number, seq: number) => {
      const view = runView(plan.tasks.map((t, i) => changesRunTask({ ...t, status: i < running ? 'completed' : i === running ? 'in_progress' : 'pending', ...(i <= running ? { attempted: true } : {}) } as Parameters<typeof changesRunTask>[0])));
      await act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view, stream: 'd1', seq }); });
    };
    const place = (id: string) => document.querySelector<HTMLElement>(`.graph-card[data-id="${id}"]`)?.style.cssText;
    await at(0, 0);
    await at(8, 1);
    const stood = place('t8');
    expect(stood).toBeDefined();
    await at(9, 2);
    expect(place('t8')).toBe(stood);
    expect(face(/^#9 Task 8, passed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2 later' })).toBeInTheDocument();
  });
});
