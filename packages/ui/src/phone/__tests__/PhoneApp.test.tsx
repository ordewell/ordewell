import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createTask, RUN_SETTINGS_DEFAULTS, type Escalation, type RunView } from '@ordewell/core';
import type { PhoneBridge, PhoneCallAnswer } from '../bridge';
import { PhoneApp } from '../PhoneApp';
import { PhoneDrafts } from '../drafts';
import { PhoneNavigation } from '../navigation';
import { PhoneSessionHost } from '../phoneSessionHost';
import { PhoneTransport } from '../phoneTransport';

/*
 * The phone's session screen over the bridge the app answers, with a computer
 * that holds one session.
 */

const TASK = { ...createTask({ id: 't1', order: 1, title: 'Parse the config' }), subtasks: [] };
const waits: Escalation = {
  id: 'failed:t1:1', kind: 'failed', task: { id: 't1', ref: '#1', title: 'Parse the config' }, attempt: 1, reason: 'Task #1 failed on attempt 1.',
  options: [{ id: 'retry', label: 'Retry' }, { id: 'skip', label: 'Skip' }],
};
const runView = (escalations: Escalation[] = []): RunView => ({ tasks: [TASK], runMerge: null, handoff: null, mergeResult: null, escalations });

function computer(connected = true) {
  const asked: { route: string; params?: Record<string, string>; body?: unknown }[] = [];
  const answers = new Map<string, PhoneCallAnswer>();
  const held: { run: RunView; history: unknown[] } = { run: runView(), history: [] };
  const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
  const plan = () => ({ tasks: [TASK], generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'], conversationHistory: held.history });
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params, body) => {
      asked.push({ route, params, ...(body !== undefined ? { body: JSON.parse(body) } : {}) });
      const said = answers.get(route);
      if (said) return said;
      if (route === 'sessions.load') return ok({ ok: true, goal: 'Ship it', plan: plan(), run: held.run });
      if (route === 'settings.get') return ok({ run: RUN_SETTINGS_DEFAULTS });
      if (route === 'plans.converseMessage') return ok({ plan: plan() });
      return ok({ ok: true });
    }),
    // The computer greets a stream with the run as it stands, which has the host read the session.
    follow: vi.fn<PhoneBridge['follow']>(async (stream) => {
      transport.events.frame(stream, JSON.stringify({ type: 'connected', sessionId: 's1' }));
      transport.events.frame(stream, JSON.stringify({ type: 'run_snapshot', sessionId: 's1', view: held.run, stream: 'd1', seq: 0 }));
    }),
    unfollow: vi.fn<PhoneBridge['unfollow']>(async () => undefined),
    ask: vi.fn<PhoneBridge['ask']>(async () => null),
    openLink: vi.fn<PhoneBridge['openLink']>(async () => undefined),
    screen: vi.fn<PhoneBridge['screen']>(async () => undefined),
    lookAtFile: vi.fn(async () => null), showFile: vi.fn(async () => undefined),
  } satisfies PhoneBridge;
  const start = { sessionId: 's1', workspace: '/w', connected, scale: 1 };
  const transport: PhoneTransport = new PhoneTransport(bridge, start);
  const host = new PhoneSessionHost(start, transport, bridge);
  const count = (route: string) => asked.filter((a) => a.route === route).length;
  return { asked, answers, held, bridge, transport, host, count, navigation: new PhoneNavigation(bridge) };
}

let open: ReturnType<typeof computer>;
async function show(phone = computer(), drafts?: PhoneDrafts): Promise<typeof open> {
  open = phone;
  render(<PhoneApp host={open.host} transport={open.transport} navigation={open.navigation} drafts={drafts} />);
  await act(async () => { await open.host.show(); await new Promise((resolve) => { setTimeout(resolve, 0); }); });
  return open;
}
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const type = (text: string) => {
  const field = screen.getByRole('textbox', { name: /message/i });
  fireEvent.change(field, { target: { value: text } });
  return field;
};

describe('the session screen on a phone', () => {
  beforeEach(() => { window.HTMLElement.prototype.scrollIntoView = vi.fn(); });
  afterEach(() => { open.host.release(); });

  it('opens on the chat, and on Needs you when something waits', async () => {
    await show();
    expect(tab(/^Chat/).getAttribute('aria-selected')).toBe('true');
    expect(tab(/^Plan/).getAttribute('aria-label')).toBe('Plan, 0 of 1 done');
  });

  it('opens a session that waits on what it waits for, and answers it once', async () => {
    const phone = computer();
    phone.held.run = runView([waits]);
    await show(phone);
    expect(tab(/^Needs you, 1 waiting/).getAttribute('aria-selected')).toBe('true');
    await act(async () => { fireEvent.click(within(screen.getByRole('tabpanel', { name: /needs you/i })).getByRole('button', { name: /Retry/ })); });
    expect(phone.count('plans.answerEscalation')).toBe(1);
  });

  it('goes to what waits when the person taps a notice about it, from wherever they were', async () => {
    const phone = computer();
    phone.held.run = runView([waits]);
    let tapped = (): void => undefined;
    open = phone;
    render(<PhoneApp host={open.host} transport={open.transport} navigation={open.navigation} onWaiting={(listener) => { tapped = listener; return () => undefined; }} />);
    await act(async () => { await open.host.show(); await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    fireEvent.click(tab(/^Plan/));
    fireEvent.click(await screen.findByRole('button', { name: /Parse the config/ }));
    expect(phone.bridge.screen.mock.lastCall?.[0]).toContain('Parse the config');
    act(() => tapped());
    expect(phone.bridge.screen.mock.lastCall?.[0]).toBe(undefined);
    expect(tab(/^Needs you, 1 waiting/).getAttribute('aria-selected')).toBe('true');
  });

  it('stays in the chat for someone writing there when something comes to wait', async () => {
    const phone = await show();
    type('half a tho');
    fireEvent.input(screen.getByRole('textbox', { name: /message/i }));
    phone.held.run = runView([waits]);
    act(() => phone.transport.events.frame(1, JSON.stringify({ type: 'run_snapshot', sessionId: 's1', view: phone.held.run, stream: 'd1', seq: 1 })));
    await waitFor(() => expect(tab(/^Needs you, 1 waiting/)).toBeTruthy());
    expect(tab(/^Chat/).getAttribute('aria-selected')).toBe('true');
  });

  it('asks a checkpoint under Needs you, and leaves the plan its own tab', async () => {
    const phone = computer();
    const paused = { ...TASK, status: 'running' as const, checkpoint: { summary: 'Publish the numbers?', pausedAt: '2026-01-01T00:00:00.000Z' } };
    phone.held.run = { ...runView([{ ...waits, id: 'checkpoint:t1:1', kind: 'checkpoint', reason: 'Checkpoint: Publish the numbers?', options: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject' }] }]), tasks: [paused] } as unknown as RunView;
    await show(phone);
    expect(screen.getAllByText(/Publish the numbers\?/)).toHaveLength(1);
    fireEvent.click(tab(/^Plan/));
    expect(document.querySelector('#view-plan')?.textContent).toContain('Parse the config');
    expect(document.querySelector('#view-plan')?.textContent).not.toContain('Publish the numbers?');
  });

  it('asks at the token limit with the two answers the computer names, and nothing to write', async () => {
    const phone = computer();
    phone.held.run = runView([{ ...waits, id: 'checkpoint:t1:1', kind: 'checkpoint', atLimit: true, reason: '"Parse the config" reached your limit of 2 million tokens for one subplanner.', options: [{ id: 'approve', label: 'Continue' }, { id: 'reject', label: 'Stop here' }] }]);
    await show(phone);
    const view = document.querySelector('#view-needs')!;
    expect(view.textContent).toContain('reached your limit of 2 million tokens');
    expect([...view.querySelectorAll('button')].map((button) => button.textContent)).toEqual(expect.arrayContaining(['Continue', 'Stop here']));
    expect(view.querySelector('textarea, input')).toBeNull();
  });

  it('runs the plan', async () => {
    const phone = await show();
    fireEvent.click(tab(/^Plan/));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })); });
    await waitFor(() => expect(phone.count('plans.execute')).toBe(1));
  });

  it('makes a new line on Return, and sends with the button', async () => {
    const phone = await show();
    const field = type('hello');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(phone.count('plans.converseMessage')).toBe(0);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /send/i })); });
    expect(phone.asked.find((a) => a.route === 'plans.converseMessage')?.body).toMatchObject({ message: 'hello', surface: 'phone' });
  });

  it('gives a message that never left back to the composer, and does not offer to send it for the person', async () => {
    const phone = await show();
    phone.answers.set('plans.converseMessage', { lost: 'not-made', error: 'The computer is not connected.' });
    type('hello').focus();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /send/i })); });
    await waitFor(() => expect((screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement).value).toBe('hello'));
    // The keyboard goes with the focus: over it a small screen has no room for why.
    expect(document.activeElement).toBe(document.body);
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
    expect(phone.count('plans.converseMessage')).toBe(1);
  });

  it('says what went wrong wherever the person is', async () => {
    const phone = await show();
    phone.answers.set('plans.execute', { status: 409, body: '{"error":"The folder is busy"}' });
    fireEvent.click(tab(/^Plan/));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })); });
    await waitFor(() => expect(document.querySelector('.phone-problem')?.textContent).toContain('The folder is busy'));
  });

  it('refuses a command that belongs to the computer', async () => {
    const phone = await show();
    await act(async () => { await phone.host.handle({ type: 'sendMessage', text: '/login', typed: true }); });
    expect(phone.count('plans.converseMessage')).toBe(0);
    expect(await screen.findByText('Sign in on the computer: a phone cannot.')).toBeTruthy();
  });

  it('names a task to the app, which leads back from it to the plan and not out of the session', async () => {
    const phone = await show();
    fireEvent.click(tab(/^Plan/));
    fireEvent.click(await screen.findByRole('button', { name: /Parse the config/ }));
    expect(phone.bridge.screen.mock.lastCall?.[0]).toBe('#1 Parse the config');
    act(() => phone.navigation.goBack());
    expect(phone.bridge.screen.mock.lastCall?.[0]).toBe(undefined);
    expect(tab(/^Plan/).getAttribute('aria-selected')).toBe('true');
  });

  it('keeps a task\'s whole title and what can be done to it one tap away, in the row its status is in', async () => {
    const phone = computer();
    phone.held.run = { ...runView(), tasks: [{ ...TASK, status: 'failed' }] } as unknown as RunView;
    await show(phone);
    fireEvent.click(tab(/^Plan/));
    fireEvent.click(await screen.findByRole('button', { name: /Parse the config/ }));
    expect(screen.queryByRole('heading', { name: 'Parse the config' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Failed.*About this task/ }));
    expect(screen.getByRole('heading', { name: 'Parse the config' })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    // Asked for: the log is what there is to see now.
    expect(screen.queryByRole('heading', { name: 'Parse the config' })).toBeNull();
  });

  it('keeps the answer to a waiting task in sight', async () => {
    const phone = computer();
    phone.held.run = runView([waits]);
    await show(phone);
    fireEvent.click(tab(/^Plan/));
    fireEvent.click(await screen.findByRole('button', { name: /Parse the config/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(tab(/^Needs you/).getAttribute('aria-selected')).toBe('true');
  });

  it('answers a task on its own card, however many wait before it', async () => {
    const shownCards: string[] = [];
    window.HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) { shownCards.push(this.textContent ?? ''); });
    const phone = computer();
    phone.held.run = runView([{ ...waits, id: 'failed:t0:1', task: { id: 't0', ref: '#0', title: 'Another one' } }, waits]);
    await show(phone);
    fireEvent.click(tab(/^Plan/));
    fireEvent.click(await screen.findByRole('button', { name: /Parse the config/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(shownCards).toHaveLength(1);
    expect(shownCards[0]).toContain('#1 Parse the config');
  });

  it('gives the last cards the room to come to the top, and takes it back once they are answered', async () => {
    const last: Escalation = { ...waits, id: 'failed:t1:1' };
    const first: Escalation = { ...waits, id: 'failed:t0:1', task: { id: 't0', ref: '#0', title: 'Another one' } };
    const phone = computer();
    phone.held.run = runView([first, last]);
    await show(phone);
    const scroller = document.querySelector<HTMLElement>('.phone-needs')!;
    // A list that ends 120 px before its last card is at the top.
    const room = () => Number.parseInt(scroller.style.getPropertyValue('--phone-land-room') || '0', 10);
    window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) { return { top: this.dataset.waitingTask === 't1' ? 220 - room() : 100 } as DOMRect; };
    try {
      fireEvent.click(tab(/^Plan/));
      fireEvent.click(await screen.findByRole('button', { name: /Parse the config/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
      expect(room()).toBe(120);
      expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(2);
      await act(async () => { phone.transport.events.frame(phone.bridge.follow.mock.calls[0]![0], JSON.stringify({ type: 'run_snapshot', sessionId: 's1', view: runView([first]), stream: 'd1', seq: 1 })); });
      await waitFor(() => expect(room()).toBe(0));
    } finally {
      // The one jsdom has is on Element.
      delete (window.HTMLElement.prototype as Partial<HTMLElement>).getBoundingClientRect;
    }
  });

  it('gives the app a note half written on a card, and finds it on the next page and after another card\'s', async () => {
    const reply = (id: string, title: string): Escalation => ({ id: `input:${id}:1`, kind: 'input', task: { id, ref: `#${id}`, title }, attempt: 1, reason: 'Waiting for your input.', options: [{ id: 'reply', label: 'Reply', note: 'required' }] });
    const asking = () => { const phone = computer(); phone.held.run = runView([reply('1', 'Name the store'), reply('2', 'Pick a colour')]); return phone; };
    const note = () => screen.getByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement;
    const keep = vi.fn();
    await show(asking(), new PhoneDrafts(keep));
    fireEvent.click(await screen.findByRole('button', { name: 'Reply: #1 Name the store' }));
    fireEvent.change(note(), { target: { value: 'Call it Shelf' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reply: #2 Pick a colour' }));
    expect(note().value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Reply: #1 Name the store' }));
    expect(note().value).toBe('Call it Shelf');
    // New words go on from the old ones.
    expect(note().selectionStart).toBe('Call it Shelf'.length);
    const kept = keep.mock.lastCall![0] as string;
    cleanup();
    open.host.release();

    const phone = await show(asking(), new PhoneDrafts(keep, kept));
    expect(note().value).toBe('Call it Shelf');
    // Nobody tapped it on this page, so no keyboard comes up by itself.
    expect(document.activeElement).not.toBe(note());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(keep.mock.lastCall).toEqual(['']);
    fireEvent.click(screen.getByRole('button', { name: 'Reply: #1 Name the store' }));
    expect(note().value).toBe('');
    fireEvent.change(note(), { target: { value: 'Shelf' } });
    await act(async () => { fireEvent.click(within(note().closest('form')!).getByRole('button', { name: 'Reply' })); });
    expect(JSON.stringify(phone.asked)).toContain('"note":"Shelf"');
  });

  it('leaves a failure the planner is on out of what needs the person', async () => {
    const phone = computer();
    phone.held.run = runView([{ ...waits, withPlanner: true }]);
    await show(phone);
    expect(tab(/^Chat/).getAttribute('aria-selected')).toBe('true');
    expect(tab(/^Needs you/).getAttribute('aria-label')).toBe('Needs you');
  });

  it('gives the app a message not sent yet, finds it on the next page, and lets go of it once it is sent', async () => {
    const keep = vi.fn();
    await show(computer(), new PhoneDrafts(keep));
    type('Half a thought');
    const kept = keep.mock.lastCall![0] as string;
    cleanup();
    open.host.release();

    const phone = await show(computer(), new PhoneDrafts(keep, kept));
    expect((screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement).value).toBe('Half a thought');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /send/i })); });
    expect(phone.count('plans.converseMessage')).toBe(1);
    expect(keep.mock.lastCall).toEqual(['']);
  });

  it('gives words back on the next page when the screen was left before their send failed', async () => {
    let kept = '';
    const phone = computer();
    await show(phone, new PhoneDrafts((text) => { kept = text; }));
    let fail = (_answer: PhoneCallAnswer): void => undefined;
    const answer = phone.bridge.call.getMockImplementation()!;
    phone.bridge.call.mockImplementation((route, params, body) => (route === 'plans.converseMessage' ? new Promise((resolve) => { fail = resolve; }) : answer(route, params, body)));
    type('Do not touch the database');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /send/i })); });
    phone.host.remember();
    cleanup();
    phone.host.release();
    await act(async () => { fail({ lost: 'not-made', error: 'x' }); });

    const next = await show(computer(), new PhoneDrafts(() => undefined, kept));
    await waitFor(() => expect((screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement).value).toBe('Do not touch the database'));
    expect(next.count('plans.converseMessage')).toBe(0);
  });

  it('shows the person their own message when they send it from further up the chat', async () => {
    const phone = computer();
    phone.held.history = [{ role: 'assistant', content: 'Here is the plan.', timestamp: '2026-01-01T00:00:00.000Z' }];
    await show(phone);
    const list = document.querySelector<HTMLElement>('#view-chat .message-list')!;
    let top = 100;
    Object.defineProperties(list, { clientHeight: { get: () => 100 }, scrollHeight: { get: () => 900 }, scrollTop: { get: () => top, set: (to: number) => { top = to; } } });
    fireEvent.scroll(list);
    type('hello');
    expect(top).toBe(100);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /send/i })); });
    expect(top).toBe(900);
  });

  it('gives the app a title it takes, however long the task\'s is', async () => {
    const phone = computer();
    const long = { ...TASK, title: 'é'.repeat(300) };
    phone.held.run = { ...runView(), tasks: [long] } as unknown as RunView;
    phone.answers.set('sessions.load', { status: 200, body: JSON.stringify({ ok: true, goal: 'Ship it', plan: { tasks: [long], generatedAt: '', lastUpdated: '', status: 'approved', runners: [], conversationHistory: [] }, run: phone.held.run }) });
    await show(phone);
    fireEvent.click(tab(/^Plan/));
    fireEvent.click(await screen.findByRole('button', { name: /ééé/ }));
    const title = phone.bridge.screen.mock.lastCall?.[0] ?? '';
    expect(title.startsWith('#1 ééé')).toBe(true);
    // SessionWebView.swift refuses one of more than 200 bytes, and the task would have no title and no way back.
    expect(new TextEncoder().encode(title).length).toBeLessThanOrEqual(200);
  });

  it('asks with the question and its answers, the rest one tap away', async () => {
    const phone = computer();
    phone.held.run = runView([{ ...waits, guide: { why: 'It did not pass.', brief: true, recommended: { option: 'retry', reason: 'It may pass now.' }, effects: { retry: 'Runs it again.' }, afterwards: { byItself: true, text: 'The run carries on.' } } }]);
    await show(phone);
    const more = (await screen.findByText('Details')).closest('details')!;
    expect(more.open).toBe(false);
    expect(screen.getByText('It did not pass.').closest('details')).toBeNull();
    for (const text of ['Runs it again. Advised: It may pass now.', 'The run carries on.']) expect(within(more).getByText(text)).toBeTruthy();
  });

  it('waits for the connection, then opens by itself', async () => {
    const phone = await show(computer(false));
    // Nothing of its own to show: the app's wait stays until the page says where it is.
    expect(phone.bridge.screen).not.toHaveBeenCalled();
    expect(phone.asked).toEqual([]);
    await act(async () => { phone.transport.events.status(true); });
    await waitFor(() => expect(tab(/^Chat/)).toBeTruthy());
    expect(phone.bridge.screen.mock.lastCall?.[0]).toBe(undefined);
  });

  it('stops asking for a session that broke the connection twice, says so, and opens it when the person tries again', async () => {
    const phone = computer();
    phone.answers.set('sessions.load', { lost: 'unanswered', error: 'The connection broke.' });
    await show(phone);
    const returns = async () => { await act(async () => { phone.transport.events.status(false); phone.transport.events.status(true); await new Promise((resolve) => { setTimeout(resolve, 0); }); }); };
    for (let i = 0; i < 5; i++) await returns();
    expect(phone.count('sessions.load')).toBe(2);
    expect(screen.getByRole('alert').textContent).toMatch(/^The connection broke\..*tried twice/);

    // Asked for while the connection is away, it opens as soon as it is back.
    act(() => phone.transport.events.status(false));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByRole('alert').textContent).toContain('opens when the connection is back');
    phone.answers.delete('sessions.load');
    await act(async () => { phone.transport.events.status(true); });
    expect(await screen.findByRole('tab', { name: /^Chat/ })).toBeTruthy();
  });

  it('goes on reading a session that is on screen, however often the connection broke under it', async () => {
    const phone = await show();
    phone.answers.set('sessions.load', { lost: 'unanswered', error: 'The connection broke.' });
    const again = async () => { await act(async () => { await phone.transport.call('sessions.load', { id: 's1' }); }); };
    await again(); await again(); await again();
    phone.answers.delete('sessions.load');
    const before = phone.count('sessions.load');
    await act(async () => { phone.host.refreshPlan(); await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    await waitFor(() => expect(phone.count('sessions.load')).toBeGreaterThan(before));
    expect(phone.host.leftAlone).toBe(false);
  });

  it('says that it is loading while a session that did not load is tried again', async () => {
    const phone = computer();
    phone.answers.set('sessions.load', { lost: 'unanswered', error: 'The connection broke.' });
    await show(phone);
    expect(screen.getByRole('alert').textContent).toContain('The connection broke.');
    phone.bridge.call.mockImplementation(() => new Promise(() => undefined));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Loading the session…')).toBeTruthy();
  });

  describe('until the conversation is drawn', () => {
    const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    /** The computer answers a load as `next` says. */
    const loads = (phone: typeof open, next: () => Promise<PhoneCallAnswer> | PhoneCallAnswer) => {
      const answer = phone.bridge.call.getMockImplementation()!;
      phone.bridge.call.mockImplementation(async (route, params, body) => {
        const said = await answer(route, params, body);
        return route === 'sessions.load' ? next() : said;
      });
    };
    const HERE = { role: 'assistant', content: 'Here is the plan.', timestamp: '2026-01-01T00:00:00.000Z' };
    const whole = (phone: typeof open): PhoneCallAnswer => ({ status: 200, body: JSON.stringify({ ok: true, goal: 'Ship it', plan: { tasks: [TASK], generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'], conversationHistory: [HERE] }, run: phone.held.run }) });
    const loading = () => screen.queryByText('Loading the session…');

    it('keeps the one loading sign, and tells the app nothing, until the messages are there', async () => {
      const phone = computer();
      let answer: (value: PhoneCallAnswer) => void = () => undefined;
      loads(phone, () => new Promise((resolve) => { answer = resolve; }));
      render(<PhoneApp host={phone.host} transport={phone.transport} navigation={phone.navigation} />);
      await act(async () => { void phone.host.show(); });
      await settle();
      expect(loading()).toBeTruthy();
      expect(phone.bridge.screen).not.toHaveBeenCalled();
      answer(whole(phone));
      await settle();
      expect(screen.getByText('Here is the plan.')).toBeTruthy();
      expect(loading()).toBeNull();
      expect(phone.bridge.screen).toHaveBeenCalledTimes(1);
      // The one read there is: the socket beside it asks for no second.
      expect(phone.count('sessions.load')).toBe(1);
    });

    it('ends for a session with no message yet', async () => {
      const phone = await show();
      expect(loading()).toBeNull();
      expect(phone.bridge.screen).toHaveBeenCalled();
      expect(phone.bridge.screen.mock.lastCall?.[0]).toBeUndefined();
    });

    it('ends for a session another window holds, which can only be read here', async () => {
      const phone = computer();
      const holder = { pid: 1, host: { kind: 'vscode' }, since: '2026-01-01T00:00:00.000Z' };
      phone.answers.set('sessions.load', { status: 409, body: JSON.stringify({ error: 'Held', code: 'session_held', sessionHeld: { holder, runners: [] } }) });
      phone.answers.set('sessions.get', { status: 200, body: JSON.stringify({ meta: { id: 's1', goal: 'Ship it' }, plan: { tasks: [TASK], status: 'approved' }, conversation: { conversationHistory: [{ role: 'assistant', content: 'Here is the plan.', timestamp: '2026-01-01T00:00:00.000Z' }] } }) });
      await show(phone);
      expect(loading()).toBeNull();
      expect(screen.getByText(/open in another window/)).toBeTruthy();
      expect(screen.getByText('Here is the plan.')).toBeTruthy();
    });

    it('ends when the computer refuses the read, and says why', async () => {
      const phone = computer();
      loads(phone, () => ({ status: 500, body: '{"error":"The session file is damaged"}' }));
      await show(phone);
      expect(loading()).toBeNull();
      expect(screen.getByRole('alert').textContent).toContain('The session file is damaged');
    });

    it('ends when the answer is lost, and reads it again when asked', async () => {
      const phone = computer();
      let lost = true;
      loads(phone, () => lost ? { lost: 'unanswered', error: 'The answer was too large.' } : whole(phone));
      await show(phone);
      expect(loading()).toBeNull();
      expect(screen.getByRole('alert').textContent).toContain('The answer was too large.');
      lost = false;
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
      await settle();
      expect(screen.getByText('Here is the plan.')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('ends when the connection goes before anything is read, and goes on by itself when it is back', async () => {
      const phone = computer();
      let away = true;
      loads(phone, () => {
        if (!away) return whole(phone);
        phone.transport.events.status(false);
        return { lost: 'unanswered', error: 'It broke.' };
      });
      await show(phone);
      expect(loading()).toBeNull();
      expect(screen.getByRole('alert').textContent).toContain('It broke.');
      away = false;
      await act(async () => { phone.transport.events.status(true); });
      await settle();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText('Here is the plan.')).toBeTruthy();
    });

    it('is over once the messages are there, though the computer closes the session\'s stream', async () => {
      const phone = computer();
      const greet = phone.bridge.follow.getMockImplementation()!;
      phone.bridge.follow.mockImplementation(async (stream) => { phone.transport.events.closed(stream, 1006, ''); });
      loads(phone, () => whole(phone));
      await show(phone);
      expect(loading()).toBeNull();
      expect(screen.getByText('Here is the plan.')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
      const follows = phone.bridge.follow.mock.calls.length;
      phone.bridge.follow.mockImplementation(greet);
      // Joined again by itself.
      await waitFor(() => expect(phone.bridge.follow.mock.calls.length).toBeGreaterThan(follows));
    });

    it('is over when the computer closes this phone\'s connection to the session, which says so', async () => {
      const phone = computer();
      phone.bridge.follow.mockImplementation(async (stream) => { phone.transport.events.closed(stream, 4410, 'Disconnected by the computer'); });
      loads(phone, () => whole(phone));
      await show(phone);
      expect(loading()).toBeNull();
      expect(screen.getByText('Here is the plan.')).toBeTruthy();
      expect(screen.getByText(/Disconnected by the computer/)).toBeTruthy();
      const follows = phone.bridge.follow.mock.calls.length;
      // A computer that restarted meanwhile only greets: the read is this phone's to ask for.
      phone.bridge.follow.mockImplementation(async (stream) => { phone.transport.events.frame(stream, JSON.stringify({ type: 'connected', sessionId: 's1' })); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Connect again' })); });
      await settle();
      expect(phone.bridge.follow.mock.calls.length).toBe(follows + 1);
      expect(screen.queryByText(/Disconnected by the computer/)).toBeNull();
    });
  });

  it('opens a link in a message only when it is tapped, through the app', async () => {
    const phone = computer();
    phone.held.history = [{ role: 'assistant', content: 'See [the docs](https://example.com/docs) <img src="https://example.com/x.png">', timestamp: '2026-01-01T00:00:00.000Z' }];
    await show(phone);
    expect(document.querySelector('img[src^="http"]')).toBeNull();
    expect(phone.bridge.openLink).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByText('the docs')); });
    expect(phone.bridge.openLink.mock.calls).toEqual([['https://example.com/docs']]);
  });

  it('never leaves its session', async () => {
    const phone = await show();
    const before = phone.asked.length;
    await phone.host.open('another');
    expect(phone.asked).toHaveLength(before);
    expect(phone.host.showing).toBe(true);
  });
});
