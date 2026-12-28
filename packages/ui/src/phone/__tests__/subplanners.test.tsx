import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createTask, RUN_SETTINGS_DEFAULTS, type ChildPlanEntry, type RunView, type Task } from '@ordewell/core';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { PhoneApp } from '../PhoneApp';
import { PhoneDrafts } from '../drafts';
import { PhoneNavigation } from '../navigation';
import { PhoneSessionHost } from '../phoneSessionHost';
import { PhoneTransport } from '../phoneTransport';

/*
 * A session whose main planner delegated to a subplanner, which delegated in
 * its turn: every level reached, acted on and left as a person does it, over
 * the bridge the app answers.
 */

const task = (id: string, order: number, title: string, over: Partial<Task> = {}): Task => ({ ...createTask({ id, order, title }), subtasks: [], ...over }) as Task;
const entry = (sessionId: string, parent: string, taskId: string, depth: number, title: string, over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId, parent, taskId, depth, title, node: `root/${sessionId}`, state: 'parked', ...over });

const ROOT = [task('t1', 1, 'Parse the config', { status: 'in_progress' }), task('d1', 2, 'Rework the import', { type: 'delegated', goal: 'Rework the import', status: 'in_progress' }), task('t3', 3, 'Publish it')];
const FIRST = [task('c1', 1, 'List the fields', { status: 'completed' }), task('d2', 2, 'Rework the form', { type: 'delegated', goal: 'Rework the form', status: 'in_progress' })];
const SECOND = [task('g1', 1, 'Split the form', { status: 'awaiting_user' }), task('g2', 2, 'Check each field', { status: 'in_progress' })];

/** Why the last subplanner's second task is held, when it is. */
let onHold: string | undefined;

function computer(place?: string, readMs = 0) {
  const stopped = onHold;
  const asked: { route: string; params?: Record<string, string>; body?: unknown }[] = [];
  const answers = new Map<string, PhoneCallAnswer>();
  const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
  const said = (text: string) => ({ role: 'assistant', content: text, timestamp: '2026-01-01T00:00:00.000Z' });
  const plan = (tasks: Task[], history: unknown[] = []) => ({ tasks, generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'], conversationHistory: history });
  const LEFT = { id: 'checkpoint:g1:1', kind: 'checkpoint', task: { id: 'g1', ref: '1/2:#1', title: 'Split the form' }, plan: { sessionId: 's-two', node: '1/2', titles: ['Rework the import', 'Rework the form'] }, reason: 'May I drop the old field?', options: [] };
  const run = (tasks: object[]): RunView => ({ tasks, runMerge: null, handoff: null, mergeResult: null, escalations: tasks === ROOT ? [LEFT] : [] }) as unknown as RunView;
  const held = { tree: [entry('s-one', 's1', 'd1', 1, 'Rework the import'), entry('s-two', 's-one', 'd2', 2, 'Rework the form', { leftToPerson: ['g1'] })] };
  const second = SECOND.map((one) => (one.id === 'g1' ? { ...one, attempted: true, awaitingReason: 'checkpoint', checkpoint: 'May I drop the old field?' } : stopped ? { ...one, attempted: true, status: 'pending', holdReason: stopped } : { ...one, attempted: true }));
  const child = (id: string) => {
    const [tasks, live, words] = id === 's-one' ? [FIRST, FIRST, 'The form is with a subplanner.'] : [SECOND, second, 'One question is left.'];
    return { child: held.tree.find((one) => one.sessionId === id), goal: `Goal of ${id}`, plan: plan(tasks, [said(words)]), run: run(live), position: { stream: 'c', seq: 0 } };
  };
  const frame = (stream: number, body: object) => transport.events.frame(stream, JSON.stringify(body));
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params, body) => {
      asked.push({ route, params, ...(body !== undefined ? { body: JSON.parse(body) } : {}) });
      const answer = answers.get(route);
      if (route.startsWith('children.') && readMs > 0) await new Promise((resolve) => { setTimeout(resolve, readMs); });
      if (answer) return answer;
      if (route === 'sessions.load') return ok({ ok: true, goal: 'Ship it', plan: plan(ROOT), run: run(ROOT) });
      if (route === 'settings.get') return ok({ delegationOffered: true, run: RUN_SETTINGS_DEFAULTS });
      if (route === 'children.list') return ok({ children: held.tree });
      if (route === 'children.get') return held.tree.some((one) => one.sessionId === params?.childId) ? ok(child(params!.childId!)) : { status: 404, body: JSON.stringify({ error: 'This tree has no such child plan.', code: 'child_not_found' }) };
      if (route === 'children.message') return ok({ status: 'queued' });
      if (route === 'children.taskLog') return ok({ attempts: [1], position: { stream: 'c', seq: 0 } });
      if (route === 'children.taskLogAttempt') return ok({ attempt: 1, events: [{ type: 'text', runId: 'r', text: 'Splitting the form now.' }], position: { stream: 'c', seq: 0 } });
      if (route === 'children.tree') return ok({ plans: [], from: 1, total: 0, states: { working: 0, parked: 0, ended: 0 } });
      if (route.startsWith('children.')) return ok({ message: 'Done.' });
      return ok({ ok: true });
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream, of) => {
      frame(stream, { type: 'connected', sessionId: of ?? 's1' });
      if (of !== undefined) return;
      frame(stream, { type: 'run_snapshot', sessionId: 's1', view: run(ROOT), stream: 'd1', seq: 0 });
      frame(stream, { type: 'child_tree', sessionId: 's1', children: held.tree });
    }),
    unfollow: vi.fn<PhoneBridge['unfollow']>(async () => undefined),
    ask: vi.fn<PhoneBridge['ask']>(async () => null),
    openLink: vi.fn<PhoneBridge['openLink']>(async () => undefined),
    screen: vi.fn<PhoneBridge['screen']>(async () => undefined),
    lookAtFile: vi.fn(async () => null), showFile: vi.fn(async () => undefined),
  } satisfies PhoneBridge;
  const start: PhoneSessionStart = { sessionId: 's1', workspace: '/w', connected: true, scale: 1, ...(place === undefined ? {} : { place }) };
  const transport: PhoneTransport = new PhoneTransport(bridge, start);
  const host = new PhoneSessionHost(start, transport, bridge);
  const navigation = new PhoneNavigation(bridge);
  const of = (route: string) => asked.filter((a) => a.route === route);
  /** The app's bar: the title it was last given, none on the main planner's own screen. */
  const bar = () => bridge.screen.mock.calls.at(-1)?.[0];
  return { asked, answers, held, bridge, start, transport, host, navigation, of, bar, frame, kept: () => bridge.screen.mock.calls.at(-1)?.[1] };
}

let open: ReturnType<typeof computer>;
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 5); }); });
async function show(place?: string, readMs = 0, drafts?: PhoneDrafts) {
  open = computer(place, readMs);
  render(<PhoneApp host={open.host} transport={open.transport} navigation={open.navigation} kept={open.start.place} drafts={drafts} />);
  await act(async () => { await open.host.show(); });
  await settle();
  return open;
}
const shown = <T extends HTMLElement>(all: T[]): T => all.find((one) => !one.closest('[hidden]'))!;
const tap = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); await settle(); };
const back = async () => { act(() => open.navigation.goBack()); await settle(); };
const tab = (name: RegExp) => shown(screen.getAllByRole('tab', { name }));
const row = (name: RegExp) => shown(screen.getAllByRole('button', { name }).filter((one) => one.classList.contains('task-heading')));
const menu = () => shown(screen.getAllByRole<HTMLSelectElement>('combobox', { name: 'Show tasks' })) as HTMLSelectElement;
/** What the filter says is chosen. */
const chosen = () => menu().selectedOptions[0]?.textContent;
const choose = async (name: string) => { const option = [...menu().options].find(({ textContent }) => textContent === name); if (!option) throw new Error(`no choice ${name}`); await act(async () => { fireEvent.change(menu(), { target: { value: option.value } }); await Promise.resolve(); }); };
const crumbs = () => within(shown(screen.getAllByRole('navigation', { name: 'Where you are' }))).getAllByRole('button').map((one) => one.textContent);
const visible = (text: string | RegExp) => screen.queryAllByText(text).some((one) => !one.closest('[hidden]'));

async function toSecond() {
  await tap(tab(/^Plan/));
  await tap(row(/Rework the import/));
  await tap(tab(/^Plan/));
  await tap(row(/Rework the form/));
}

describe('subplanners on a phone', () => {
  beforeEach(() => { onHold = undefined; window.HTMLElement.prototype.scrollIntoView = vi.fn(); });
  afterEach(() => { cleanup(); open.host.release(); });

  it('is only last known while its own socket is away, whatever the session above it has heard', async () => {
    await show();
    await tap(tab(/^Plan/));
    await tap(row(/Rework the import/));
    const behind = () => document.querySelector('.phone')!.hasAttribute('data-behind');
    expect(behind()).toBe(false);
    act(() => open.transport.events.closed(2, 1006, 'broke'));
    expect(behind()).toBe(true);
    // It is followed again by itself, and read.
    await waitFor(() => expect(behind()).toBe(false), { timeout: 5_000 });
  });

  it('opens a subplanner from its row, one inside it, and a task of that, and Back goes up one level each time', async () => {
    const phone = await show();
    await toSecond();
    expect(phone.bar()).toBe('Rework the form');
    expect(crumbs()).toEqual(['Main planner', 'Rework the import']);
    await tap(tab(/^Plan/));
    await tap(row(/Check each field/));
    expect(phone.bar()).toBe('#2 Check each field');
    expect(crumbs()).toEqual(['Main planner', 'Rework the import', 'Rework the form']);
    await waitFor(() => expect(visible(/Splitting the form now/)).toBe(true));

    const way: unknown[] = [];
    for (let i = 0; i < 3; i++) { await back(); way.push(phone.bar()); }
    expect(way).toEqual(['Rework the form', 'Rework the import', undefined]);
    expect(tab(/^Plan/).getAttribute('aria-selected')).toBe('true');
  });

  it('goes straight to the main planner from any depth', async () => {
    const phone = await show();
    await toSecond();
    await tap(shown(screen.getAllByRole('button', { name: 'Main planner' })));
    expect(phone.bar()).toBeUndefined();
    expect(tab(/^Plan/).getAttribute('aria-selected')).toBe('true');
  });

  it('filters the plan of any level, and finds the filter as it was left', async () => {
    await show();
    await tap(tab(/^Plan/));
    expect([...menu().options].map(({ textContent }) => textContent)).toEqual(['All 3', 'Needs you 1', 'Running 2', 'Next 1', 'Done 0', 'Subplanners 2']);
    expect(chosen()).toBe('All 3');
    expect(document.querySelector('#view-plan .phone-filter')?.hasAttribute('data-on')).toBe(false);
    await choose('Subplanners 2');
    expect(document.querySelector('#view-plan .phone-scroll')?.getAttribute('data-filter')).toBe('subplanners');
    // It stands out, and says what is chosen.
    expect(document.querySelector('#view-plan .phone-filter[data-on] .phone-filter-shown')?.textContent).toBe('Subplanners 2');
    await tap(row(/Rework the import/));
    await tap(tab(/^Plan/));
    await choose('Subplanners 1');
    await tap(row(/Rework the form/));
    await back();
    expect(chosen()).toBe('Subplanners 1');
    await back();
    expect(chosen()).toBe('Subplanners 2');
    await choose('All 3');
    expect(document.querySelector('#view-plan .phone-scroll')?.hasAttribute('data-filter')).toBe(false);
  });

  it('says so when nothing is left under the filter', async () => {
    const phone = await show();
    await tap(tab(/^Plan/));
    await choose('Next 1');
    const all = ROOT.map((one) => ({ ...one, status: 'completed' }));
    act(() => phone.frame(1, { type: 'run_snapshot', sessionId: 's1', view: { tasks: all, runMerge: null, handoff: null, mergeResult: null, escalations: [] }, stream: 'd1', seq: 1 }));
    await waitFor(() => expect(visible('Nothing is next.')).toBe(true));
    await choose('All 3');
    expect(visible('Nothing is next.')).toBe(false);
  });

  it('shows from the main plan which subplanner waits, and lands on its question, which is answered there', async () => {
    const phone = await show();
    await tap(tab(/^Plan/));
    await tap(within(document.querySelector<HTMLElement>('#view-plan')!).getByRole('button', { name: 'Answer in Rework the form' }));
    expect(phone.bar()).toBe('Rework the form');
    expect(tab(/^Plan/).getAttribute('aria-selected')).toBe('true');
    expect(visible('May I drop the old field?')).toBe(true);
    await tap(shown(screen.getAllByRole('button', { name: /^Approve/ })));
    expect(phone.of('children.checkpointApprove')).toEqual([{ route: 'children.checkpointApprove', params: { id: 's1', childId: 's-two', taskId: 'g1' }, body: { question: 'May I drop the old field?' } }]);
  });

  it('writes to a subplanner\'s planner, and keeps the words of one that would not go', async () => {
    const phone = await show();
    await toSecond();
    const field = () => shown(screen.getAllByRole<HTMLTextAreaElement>('textbox', { name: 'Message subplanner' }));
    fireEvent.change(field(), { target: { value: 'Keep the old field' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(phone.of('children.message')).toEqual([]);
    phone.answers.set('children.message', { status: 409, body: JSON.stringify({ error: 'Its budget is spent.', code: 'child_refused' }) });
    await tap(shown(screen.getAllByRole('button', { name: 'Send' })));
    expect(visible(/Its budget is spent/)).toBe(true);
    expect(field().value).toBe('Keep the old field');
    phone.answers.delete('children.message');
    await tap(shown(screen.getAllByRole('button', { name: 'Send' })));
    expect(visible(/Its budget is spent/)).toBe(false);
    expect(phone.of('children.message').at(-1)).toEqual({ route: 'children.message', params: { id: 's1', childId: 's-two' }, body: { message: 'Keep the old field' } });
    expect(field().value).toBe('');
  });

  it('tells the person of words that would not go, wherever they are by then, until they have read it', async () => {
    const phone = await show();
    await toSecond();
    fireEvent.change(shown(screen.getAllByRole('textbox', { name: 'Message subplanner' })), { target: { value: 'Keep the old field' } });
    let answer = (_said: PhoneCallAnswer): void => undefined;
    const call = phone.bridge.call.getMockImplementation()!;
    phone.bridge.call.mockImplementation((route, params, body) => (route === 'children.message' ? new Promise((resolve) => { answer = resolve; }) : call(route, params, body)));
    await tap(shown(screen.getAllByRole('button', { name: 'Send' })));
    await tap(shown(screen.getAllByRole('button', { name: 'Main planner' })));
    act(() => answer({ status: 409, body: JSON.stringify({ error: 'Its budget is spent.', code: 'child_refused' }) }));
    await settle();
    expect(visible(/Not sent to Rework the form: Its budget is spent/)).toBe(true);
    await tap(tab(/^Plan/));
    await tap(row(/Rework the import/));
    expect(visible(/Its budget is spent/)).toBe(true);
    await tap(shown(screen.getAllByRole('button', { name: 'OK' })));
    expect(visible(/Its budget is spent/)).toBe(false);
  });

  it('takes back the news of a refused answer once the next one lands', async () => {
    const phone = await show();
    await tap(tab(/^Plan/));
    await tap(within(document.querySelector<HTMLElement>('#view-plan')!).getByRole('button', { name: 'Answer in Rework the form' }));
    phone.answers.set('children.checkpointApprove', { status: 409, body: JSON.stringify({ error: 'It has moved on.', code: 'child_refused' }) });
    await tap(shown(screen.getAllByRole('button', { name: /^Approve/ })));
    expect(visible(/Not answered in Rework the form: It has moved on/)).toBe(true);
    phone.answers.delete('children.checkpointApprove');
    await tap(shown(screen.getAllByRole('button', { name: /^Approve/ })));
    expect(visible(/Not answered in/)).toBe(false);
  });

  it('goes to a question once, and not again when the subplanner is opened for itself', async () => {
    await show();
    await tap(tab(/^Plan/));
    await tap(within(document.querySelector<HTMLElement>('#view-plan')!).getByRole('button', { name: 'Answer in Rework the form' }));
    expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
    await back();
    await tap(tab(/^Plan/));
    await tap(row(/Rework the form/));
    expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('names what it opens again as soon as it is read, and leads up from it before the tree is told', async () => {
    const phone = await show(JSON.stringify({ place: { childId: 's-two', taskId: 'g2' }, looks: {} }), 40);
    expect(phone.asked.filter(({ route, params }) => route.startsWith('children.') && params?.id !== 's1')).toEqual([]);
    await waitFor(() => expect(phone.bar()).toBe('#2 Check each field'));
    act(() => phone.frame(1, { type: 'child_tree', sessionId: 's1', children: [] }));
    await back();
    expect(phone.bar()).toBe('Rework the form');
    await back();
    expect(phone.bar()).not.toBeUndefined();
  });

  it('stops one task at once, and asks before it stops a plan', async () => {
    const phone = await show();
    await toSecond();
    await tap(shown(screen.getAllByRole('button', { name: /About this/ })));
    await tap(shown(screen.getAllByRole('button', { name: 'Stop this plan' })));
    expect(phone.bridge.ask).toHaveBeenCalledTimes(1);
    expect(phone.bridge.ask.mock.calls[0]![0]).toContain('Rework the form');
    expect(phone.of('children.taskStop')).toEqual([]);
    phone.bridge.ask.mockResolvedValue('stop');
    await tap(shown(screen.getAllByRole('button', { name: /About this/ })));
    await tap(shown(screen.getAllByRole('button', { name: 'Stop this plan' })));
    expect(phone.of('children.taskStop').at(-1)?.params).toEqual({ id: 's1', childId: 's-one', taskId: 'd2' });

    await tap(tab(/^Plan/));
    await tap(row(/Check each field/));
    await tap(shown(screen.getAllByRole('button', { name: /About this task/ })));
    await tap(shown(screen.getAllByRole('button', { name: 'Stop' })));
    expect(phone.of('children.taskStop').at(-1)?.params).toEqual({ id: 's1', childId: 's-two', taskId: 'g2' });
    expect(phone.bridge.ask).toHaveBeenCalledTimes(2);
  });

  it('reads what a subplanner\'s task changed, and says which side is old when the computer cannot', async () => {
    const phone = await show();
    await toSecond();
    await tap(tab(/^Plan/));
    await tap(row(/Check each field/));
    phone.answers.set('children.taskDiff', { status: 200, body: JSON.stringify({ available: true, text: '[repo .] src/form.ts: +4 -1' }) });
    await tap(tab(/^Changes/));
    expect(shown(screen.getAllByRole('list', { name: 'Changed files' })).textContent).toContain('form.ts');
    expect(phone.of('children.taskDiff')[0]?.params).toEqual({ id: 's1', childId: 's-two', taskId: 'g2' });
    phone.answers.set('children.taskDiff', { status: 403, body: JSON.stringify({ error: 'Refused: GET x is not a route a phone may call.' }) });
    await tap(tab(/^Log/));
    await tap(tab(/^Changes/));
    expect(visible(/Update Ordewell on the computer/)).toBe(true);
  });

  it('says who starts a stopped task of a subplanner again, and leads to its chat', async () => {
    onHold = 'cancelled; retry or force start to run it again';
    const phone = await show();
    await toSecond();
    await tap(tab(/^Plan/));
    await tap(row(/Check each field/));
    expect(visible(/retry or force start/)).toBe(false);
    const note = screen.getByText(/only its subplanner can start it again/i);
    await tap(within(note.parentElement!).getByRole('button', { name: 'Open its chat' }));
    expect(phone.bar()).toBe('Rework the form');
    expect(tab(/^Chat/).getAttribute('aria-selected')).toBe('true');
  });

  it('gives the app the words not sent to a subplanner and to its task, and finds them on the next page', async () => {
    const drafts = vi.fn();
    const write = (name: RegExp | string, value: string) => fireEvent.change(shown(screen.getAllByRole('textbox', { name })), { target: { value } });
    await show(undefined, 0, new PhoneDrafts(drafts));
    await toSecond();
    write('Message subplanner', 'Half a thought');
    await tap(tab(/^Plan/));
    await tap(row(/Check each field/));
    write(/^Message/, 'Half a hint');
    const kept = drafts.mock.lastCall![0] as string;
    cleanup();
    open.host.release();

    await show(undefined, 0, new PhoneDrafts(drafts, kept));
    await toSecond();
    const words = (name: RegExp | string) => (shown(screen.getAllByRole('textbox', { name })) as HTMLTextAreaElement).value;
    expect(words('Message subplanner')).toBe('Half a thought');
    await tap(tab(/^Plan/));
    await tap(row(/Check each field/));
    expect(words(/^Message/)).toBe('Half a hint');
  });

  it('gives the app an answer half written to a subplanner\'s question, and finds it on the next page', async () => {
    const drafts = vi.fn();
    const answer = () => shown(screen.getAllByRole('textbox').filter((one) => one.closest('.child-question'))) as HTMLTextAreaElement;
    await show(undefined, 0, new PhoneDrafts(drafts));
    await toSecond();
    await tap(tab(/^Plan/));
    await tap(shown(screen.getAllByRole('button', { name: /Reject/ })));
    fireEvent.change(answer(), { target: { value: 'Keep it for a year' } });
    const kept = drafts.mock.lastCall![0] as string;
    const place = open.kept();
    cleanup();
    open.host.release();

    await show(place, 0, new PhoneDrafts(drafts, kept));
    expect(answer().value).toBe('Keep it for a year');
  });

  it('says that a subplanner has ended, and takes no words for it', async () => {
    const phone = await show();
    phone.held.tree = phone.held.tree.map((one) => (one.sessionId === 's-two' ? { ...one, state: 'ended' } : one));
    act(() => phone.frame(1, { type: 'child_tree', sessionId: 's1', children: phone.held.tree }));
    await toSecond();
    expect(visible(/this subplanner has ended/)).toBe(true);
    expect(screen.queryAllByRole('textbox', { name: 'Message subplanner' }).some((one) => !one.closest('[hidden]'))).toBe(false);
  });

  it('stays where it is through a lost connection, and a page made anew opens there again', async () => {
    const phone = await show();
    await toSecond();
    await tap(tab(/^Plan/));
    await choose('Running 1');
    await tap(row(/Check each field/));
    act(() => { phone.transport.events.status(false); phone.transport.events.closed(1, 1006, ''); });
    await settle();
    act(() => phone.transport.events.status(true));
    await settle();
    expect(phone.bar()).toBe('#2 Check each field');
    const place = phone.kept();
    expect(place).toBeTypeOf('string');

    cleanup();
    phone.host.release();
    const again = await show(place);
    expect(again.bar()).toBe('#2 Check each field');
    expect(crumbs()).toEqual(['Main planner', 'Rework the import', 'Rework the form']);
    await back();
    expect(chosen()).toBe('Running 1');
  });
});
