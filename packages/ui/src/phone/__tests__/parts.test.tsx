import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN, outlineTask, planRows, reduceRun } from '@ordewell/core/plan-utils';
import type { SurfaceTask } from '@ordewell/core';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { PhoneNavigation } from '../navigation';
import { PhoneApp } from '../PhoneApp';
import { PhoneSessionHost } from '../phoneSessionHost';
import { PhoneTransport } from '../phoneTransport';

afterEach(cleanup);

const TASKS = [{ id: 't1', order: 1, title: 'Read the storage layer', type: 'ai', status: 'completed', description: '', dependencies: [], subtasks: [], assignedRunner: 'codex', prompt: 'Read it.' }] as unknown as SurfaceTask[];
const LONG = [{ ...TASKS[0]!, prompt: `Read it. ${'With care. '.repeat(40)}`, handoff: { summary: 'It is read.', findings: [], findingCount: 0, attempt: 1 } }] as unknown as SurfaceTask[];
const RUN = reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan: { tasks: TASKS, taskNumbers: {}, runners: [], generatedAt: '', lastUpdated: '', status: 'approved' } as never });
const ASKS = { id: 'e1', kind: 'failed', task: { id: 't1', ref: '#1', title: 'Read the storage layer' }, attempt: 1, reason: 'It failed.', options: [{ id: 'retry', label: 'Retry' }] };

/** A computer that answers a session in parts; the plan is let through when the test says so. */
function computer(start: Partial<PhoneSessionStart> = {}, escalations: unknown[] = [], long = false) {
  const asked: { route: string; params?: Record<string, string> }[] = [];
  let plan: (answer?: PhoneCallAnswer) => void = () => undefined;
  let page: (answer?: PhoneCallAnswer) => void = () => undefined;
  let task: (answer?: PhoneCallAnswer) => void = () => undefined;
  const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
  const position = { stream: 'd1', seq: 0 };
  const { tasks, ...run } = { ...RUN, escalations };
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params) => {
      asked.push({ route, params });
      if (route !== 'sessions.load') return ok({ ok: true });
      if (params?.since === `d1.${position.seq}` && params.part === 'chat') return ok({ ok: true, part: 'chat', goal: 'Ship it', position, unchanged: true });
      if (params?.before !== undefined) return new Promise((resolve) => { page = (answer) => resolve(answer ?? ok({ ok: true, part: 'chat', goal: 'Ship it', position, before: params.before, conversation: { conversationHistory: [{ role: 'user', content: 'The very first.', timestamp: '2026-01-01T00:00:00.000Z' }], researchLog: [] } })); });
      if (params?.part === 'task') return new Promise((resolve) => { task = (answer) => resolve(answer ?? ok({ ok: true, part: 'task', position, task: LONG[0], long: 'h1' })); });
      if (params?.part === 'chat') {
        return ok({
          ok: true, part: 'chat', goal: 'Ship it', position, conversation: { conversationHistory: [{ role: 'assistant', content: 'Here is the plan.', timestamp: '2026-01-01T00:01:00.000Z' }], researchLog: [] }, earlier: '2026-01-01T00:01:00.000Z',
          approvals: [], run: { activity: EMPTY_RUN.activity, escalations }, progress: { done: 1, total: 1 },
        });
      }
      return new Promise((resolve) => { plan = (answer) => resolve(answer ?? ok({ ok: true, part: 'plan', position, reading: 'd1.1', order: ['t1'], rows: long ? [{ task: outlineTask(LONG[0]!).task, long: 'h1' }] : planRows(TASKS, tasks), plan: { status: 'approved', runners: [], generatedAt: '', lastUpdated: '' }, run })); });
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream) => { transport.events.frame(stream, JSON.stringify({ type: 'connected', sessionId: 's1', ...position })); }),
    unfollow: vi.fn(async () => undefined), ask: vi.fn(async () => null), openLink: vi.fn(async () => undefined), screen: vi.fn(async () => undefined), drafts: vi.fn(async () => undefined), project: vi.fn(async () => undefined), started: vi.fn(async () => undefined),
  } as unknown as PhoneBridge & { screen: ReturnType<typeof vi.fn> };
  const whole = { sessionId: 's1', workspace: '/w', connected: true, scale: 1, ...start };
  const transport: PhoneTransport = new PhoneTransport(bridge, whole);
  const host = new PhoneSessionHost(whole, transport, bridge);
  const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
  return {
    asked, bridge, transport, host, settle,
    /** The computer told something nobody heard. */
    moveOn: () => { position.seq += 1; },
    plan: async (answer?: PhoneCallAnswer) => { plan(answer); await settle(); },
    page: async (answer?: PhoneCallAnswer) => { page(answer); await settle(); },
    task: async (answer?: PhoneCallAnswer) => { task(answer); await settle(); },
    show: async (kept?: string) => {
      render(<PhoneApp host={host} transport={transport} navigation={new PhoneNavigation(bridge)} kept={kept} />);
      await act(async () => { await host.show(); });
      await settle();
    },
  };
}
const tab = (name: RegExp) => screen.getByRole('tab', { name });

describe('a session that opens in parts', () => {
  it('has the chat to read while the plan is on its way, and says so only where the plan would be', async () => {
    const phone = computer();
    await phone.show();
    expect(screen.getByText('Here is the plan.')).toBeVisible();
    expect(screen.queryByText('Earlier messages are on the computer.')).toBeNull();
    expect(screen.queryByText('Loading the session…')).toBeNull();
    expect(phone.bridge.screen).toHaveBeenCalled();
    // The tab counts already what the plan will show.
    expect(tab(/^Plan/)).toHaveAccessibleName('Plan, 1 of 1 done');

    fireEvent.click(tab(/^Plan/));
    expect(screen.getByText('Loading the plan…')).toBeVisible();
    expect(screen.queryByText(/No tasks|No plan/)).toBeNull();
    await phone.plan();
    expect(screen.queryByText('Loading the plan…')).toBeNull();
    expect(screen.getAllByText(/Read the storage layer/).length).toBeGreaterThan(0);
    expect(phone.asked.filter(({ route }) => route === 'sessions.load').map(({ params }) => params?.part)).toEqual(['chat', 'plan']);
  });

  it('opens on what waits for the person before the plan is there', async () => {
    const phone = computer({}, [ASKS]);
    await phone.show();
    expect(tab(/^Needs you/)).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/It failed\./)).toBeVisible();
  });

  it('says that the plan did not come, and reads it again when asked', async () => {
    const phone = computer();
    await phone.show();
    fireEvent.click(tab(/^Plan/));
    await phone.plan({ lost: 'unanswered', error: 'It is too large.' });
    expect(screen.getByRole('alert')).toHaveTextContent('The plan did not arrive.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await phone.settle();
    expect(screen.getByText('Loading the plan…')).toBeVisible();
    await phone.plan();
    expect(screen.queryByRole('alert')).toBeNull();
    // It was never the session that did not open: the list is not kept away by it.
    expect(phone.transport.lostLoads).toBe(0);
  });

  it('waits at the task the last page was on, and does not call it gone', async () => {
    const phone = computer();
    await phone.show(JSON.stringify({ place: { taskId: 't1' }, looks: {} }));
    expect(screen.getByText('Loading the task…')).toBeVisible();
    expect(screen.queryByText('This task is no longer in the plan.')).toBeNull();
    await phone.plan();
    expect(screen.queryByText('Loading the task…')).toBeNull();
    expect(screen.queryByText('This task is no longer in the plan.')).toBeNull();
  });

  it('is there at once from what the app kept of it, connected or not, and asks once how it stands', async () => {
    const first = computer();
    await first.show();
    await first.plan();
    const memory = first.host.remember()!;
    cleanup();
    first.host.release();

    const away = computer({ memory: memory.text, connected: false });
    await away.show();
    expect(screen.getByText('Here is the plan.')).toBeVisible();
    fireEvent.click(tab(/^Plan/));
    expect(screen.getAllByText(/Read the storage layer/).length).toBeGreaterThan(0);
    cleanup();

    const again = computer({ memory: memory.text });
    await again.show();
    expect(screen.getByText('Here is the plan.')).toBeVisible();
    expect(again.asked.filter(({ route }) => route === 'sessions.load').map(({ params }) => params)).toEqual([expect.objectContaining(memory.ask)]);
  });
});

describe('a session that is only as it was last known', () => {
  const behind = () => document.querySelector('.phone')!.hasAttribute('data-behind');

  it('says so from the moment the connection goes until all of it is read again', async () => {
    const phone = computer();
    await phone.show();
    await phone.plan();
    expect(behind()).toBe(false);

    act(() => { phone.transport.events.closed(1, 1006, 'broke'); phone.transport.events.status(false); });
    expect(behind()).toBe(true);
    expect(screen.getByText('Here is the plan.')).toBeVisible();

    // Something was told meanwhile, so the chat comes first and the plan, which says how its tasks stand, after it.
    phone.moveOn();
    act(() => phone.transport.events.status(true));
    await phone.settle();
    expect(behind()).toBe(true);
    await phone.plan();
    expect(behind()).toBe(false);
  });

  it('is so when it is drawn from what the app kept of it, until the computer says that it still stands', async () => {
    const first = computer();
    await first.show();
    await first.plan();
    const memory = first.host.remember()!;
    cleanup();
    first.host.release();

    const phone = computer({ memory: memory.text, connected: false });
    await phone.show();
    expect(behind()).toBe(true);
    act(() => phone.transport.events.status(true));
    await phone.settle();
    expect(behind()).toBe(false);
  });
});

describe('what is read only once it is looked at', () => {
  const log = () => document.querySelector('.message-list') as HTMLElement;
  /** jsdom has no layout: the list is on screen, and shows all it has. */
  const onScreen = () => vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  afterEach(() => { vi.restoreAllMocks(); });

  it('has older messages above the newest once the person is near them, down to the first', async () => {
    onScreen();
    const phone = computer();
    await phone.show();
    fireEvent.scroll(log());
    await phone.settle();
    expect(screen.getByText('Loading earlier messages…')).toBeInTheDocument();
    await phone.page();
    await vi.waitFor(() => expect(screen.getByText('The very first.')).toBeInTheDocument());
    expect([...log().querySelectorAll('.chat-msg')].map((el) => el.textContent)).toEqual([expect.stringContaining('The very first.'), expect.stringContaining('Here is the plan.')]);
    expect(screen.getByText('Start of the conversation')).toBeInTheDocument();
  });

  it('says that older messages did not come, there and nowhere else, and reads them when asked', async () => {
    onScreen();
    const phone = computer();
    await phone.show();
    fireEvent.scroll(log());
    await phone.settle();
    await phone.page({ lost: 'unanswered', error: 'It broke.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Earlier messages did not load.');
    expect(phone.transport.lostLoads).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await phone.settle();
    await phone.page();
    await vi.waitFor(() => expect(screen.getByText('The very first.')).toBeInTheDocument());
  });

  it('has a task\'s prompt and handoff once it is opened, with a sign until then', async () => {
    const phone = computer({}, [], true);
    await phone.show(JSON.stringify({ place: { taskId: 't1' }, looks: {} }));
    expect(phone.asked.some(({ params }) => params?.part === 'task')).toBe(false);
    await phone.plan();
    expect(phone.asked.filter(({ params }) => params?.part === 'task').map(({ params }) => params?.task)).toEqual(['t1']);
    fireEvent.click(tab(/^Details/));
    expect(screen.getByText('Loading the details…')).toBeVisible();
    await phone.task({ lost: 'unanswered', error: 'It broke.' });
    expect(screen.getByRole('alert')).toHaveTextContent('The details did not arrive.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await phone.settle();
    await phone.task();
    expect(screen.queryByText('Loading the details…')).toBeNull();
    expect(screen.getByText(/With care\. With care/)).toBeVisible();
    expect(screen.getByText(/It is read\./)).toBeInTheDocument();
  });
});
