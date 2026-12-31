import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask, type TaskLogEvent } from '@ordewell/core';
import { EMPTY_RUN, taskLogPage, taskLogTail } from '@ordewell/core/plan-utils';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { PhoneNavigation } from '../navigation';
import { PhoneRoot } from '../PhoneRoot';
import type { PhoneSessionHost } from '../phoneSessionHost';
import { PhoneTransport } from '../phoneTransport';

/*
 * What was written to a task, or to a question of the main plan, on a page
 * that ended before the answer came: the session's next page gives back only
 * what did not arrive, where it was written, and sends nothing by itself.
 */

const PLAN = { status: 'approved', runners: [], generatedAt: '', lastUpdated: '' };
const TASKS = ['Parse the config', 'Write the docs'].map((title, i) => ({ ...createTask({ id: `t${i + 1}`, order: i + 1, title }), subtasks: [], assignedRunner: 'claude-code' }));
const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
const START: TaskLogEvent = { type: 'turn_start', message: 'do it' };
const queued = (text: string, messageId: string): TaskLogEvent => ({ type: 'message_queued', messageId, text });
const read = (text: string, messageId: string): TaskLogEvent => ({ type: 'message_delivered', messageId, text });

type Live = Record<string, Record<string, unknown>>;
interface Has {
  /** The first task's log, by attempt; the second's is one turn. */
  logs?: Record<number, TaskLogEvent[]>;
  live?: Live;
  /** How much of a log goes at once. */
  bytes?: number;
}

const RUNNING: Live = { t1: { status: 'in_progress' }, t2: { status: 'in_progress' } };
const asks = (question: string): Live => ({ ...RUNNING, t1: { status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: question } });

/** The list of what waits on the person, as the computer makes it of the run. */
const waitsIn = (live: Live) => (live.t1!.checkpoint === undefined ? [] : [{
  id: 'checkpoint:t1:1', kind: 'checkpoint', task: { id: 't1', ref: '#1', title: 'Parse the config' }, attempt: 1, reason: `Checkpoint: ${String(live.t1!.checkpoint)}`,
  options: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject', note: 'required' }],
}]);

/** One page of the session. What is sent hangs until `answer`. */
function page(has: Has = {}, start: Partial<PhoneSessionStart> = {}) {
  const kit = { drafts: start.drafts ?? '', sent: [] as unknown[], answer: (_answer: PhoneCallAnswer): void => undefined, host: undefined as PhoneSessionHost | undefined };
  const position = { stream: 'd1', seq: 0 };
  const run = () => ({ ...EMPTY_RUN, tasks: TASKS.map((task) => ({ ...task, ...(has.live ?? RUNNING)[task.id] })), escalations: waitsIn(has.live ?? RUNNING) });
  const logOf = (task: string) => (task === 't1' ? has.logs ?? { 1: [START] } : { 1: [START] });
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params, text) => {
      if (!transport.connected) return { lost: 'not-made', error: 'The computer is away.' };
      if (['plans.executeCommand', 'plans.taskMessage', 'plans.checkpointApprove', 'plans.checkpointReject'].includes(route)) {
        kit.sent.push(JSON.parse(text!));
        return new Promise((resolve) => { kit.answer = resolve; });
      }
      if (route === 'sessions.taskLog') return ok({ attempts: Object.keys(logOf(params!.taskId!)).map(Number), position });
      if (route === 'sessions.taskLogAttempt') {
        const events = logOf(params!.taskId!)[Number(params!.attempt)] ?? [];
        return ok(params!.before === undefined ? { events: [], tail: taskLogTail(events, has.bytes ?? 100_000), position } : { events: [], page: taskLogPage(events, params!.before, has.bytes ?? 100_000), position });
      }
      if (route !== 'sessions.load') return ok({ ok: true });
      if (params?.part === 'plan') return ok({ ok: true, part: 'plan', position, reading: 'd1.1', order: ['t1', 't2'], rows: TASKS.map((task) => ({ task, run: run().tasks.find(({ id }) => id === task.id) })), plan: PLAN, run: { ...run(), tasks: [] } });
      return ok({ ok: true, part: 'chat', goal: 'Ship it', position, approvals: [], run: { activity: EMPTY_RUN.activity, escalations: waitsIn(has.live ?? RUNNING) }, progress: { done: 0, total: 2 }, conversation: { conversationHistory: [], researchLog: [] } });
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream) => { if (!transport.connected) { setTimeout(() => transport.events.closed(stream, 1006, ''), 0); return; } transport.events.frame(stream, JSON.stringify({ type: 'connected', sessionId: 's1', ...position })); }),
    unfollow: vi.fn(async () => undefined), ask: vi.fn(async () => null), openLink: vi.fn(async () => undefined), screen: vi.fn(async () => undefined),
    drafts: vi.fn(async (text: string) => { kit.drafts = text; }),
    keepFiles: vi.fn(async () => undefined), lookAtFile: vi.fn(async () => null),
  };
  const session: PhoneSessionStart = { sessionId: 's1', workspace: '/w', connected: true, scale: 1, ...start };
  const transport: PhoneTransport = new PhoneTransport(bridge as unknown as PhoneBridge, session);
  return {
    kit, transport,
    show: async () => {
      render(<PhoneRoot start={session} bridge={bridge as unknown as PhoneBridge} transport={transport} navigation={new PhoneNavigation(bridge as unknown as PhoneBridge)} onHost={(host) => { kit.host = host; }} />);
      await settle();
      await settle();
    },
    leave: (): Partial<PhoneSessionStart> => {
      const memory = kit.host!.remember()?.text;
      const { drafts } = kit;
      cleanup();
      kit.host!.release();
      return { drafts, ...(memory ? { memory } : {}) };
    },
  };
}

const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
const press = async (button: HTMLElement) => { await act(async () => { fireEvent.click(button); }); await settle(); };
const plan = () => within(document.querySelector<HTMLElement>('#view-plan')!);
const openPlan = () => press(screen.getByRole('tab', { name: /^Plan/ }));
const openTask = async (pc: ReturnType<typeof page>, id = 't1') => { await act(async () => { pc.kit.host!.navigator?.openTask(id); }); await settle(); };
const box = () => document.querySelector<HTMLTextAreaElement>('.task-log-input')!;
const send = async (text: string) => { fireEvent.change(box(), { target: { value: text } }); await press(screen.getAllByRole('button', { name: /^(Send|Continue|Resume)$/ }).at(-1)!); };

async function next(start: Partial<PhoneSessionStart>, has: Has = {}) {
  const pc = page(has, start);
  await pc.show();
  return pc;
}

/** What the app holds after a page was left while `text` was on its way to the first task. */
async function leftSending(text: string, has: Has = {}): Promise<Partial<PhoneSessionStart>> {
  const pc = await next({}, has);
    await openTask(pc);
  await send(text);
  expect(pc.kit.sent).toHaveLength(1);
  expect(box().value).toBe('');
  const { drafts } = pc.leave();
  return { drafts };
}

beforeEach(() => { window.HTMLElement.prototype.scrollIntoView = vi.fn(); });
afterEach(() => cleanup());

describe('a message to a task whose page ended before its answer', () => {
  it('comes back to that task\'s box alone, and is not sent by itself', async () => {
    const pc = await next(await leftSending('Use the lexer'));
    await openTask(pc, 't2');
    expect(box().value).toBe('');
    await openTask(pc);
    await waitFor(() => expect(box().value).toBe('Use the lexer'));
    expect(pc.kit.sent).toEqual([]);
    expect(JSON.parse(pc.kit.drafts)).toEqual({ 'task//t1': 'Use the lexer' });
  });

  it.each<[string, Has]>([
    ['in its queue', { logs: { 1: [START, queued('Use the lexer', 'q1')] } }],
    ['read by its runner', { logs: { 1: [START, queued('Use the lexer', 'q1'), read('Use the lexer', 'q1')] } }],
    ['sent as one with another', { logs: { 1: [START, { type: 'turn_start', message: 'First\nUse the lexer', forced: true }] } }],
    ['in an attempt since', { logs: { 1: [START], 2: [{ type: 'turn_start', message: 'Use the lexer' }] } }],
    ['further back than the log is read', { bytes: 300, logs: { 1: [START, read('Use the lexer', 'q1'), ...Array.from({ length: 12 }, (_, i): TaskLogEvent => read(`Later ${i} ${'x'.repeat(80)}`, `l${i}`))] } }],
  ])('stays out of the box when it is %s', async (_where, has) => {
    const pc = await next(await leftSending('Use the lexer'), has);
    await openTask(pc);
    await settle();
    expect(box().value).toBe('');
    expect(pc.kit.drafts).toBe('');
  });

  it('is told from the same words said before, read or still waiting', async () => {
    const before = { logs: { 1: [START, read('yes', 'q1'), queued('yes', 'q2')] } };
    const left = await leftSending('yes', before);
    // The older one was read since: that is still only one.
    await openTask(await next(left, { logs: { 1: [...before.logs[1], read('yes', 'q2')] } }));
    await waitFor(() => expect(box().value).toBe('yes'));
    cleanup();
    await openTask(await next(left, { logs: { 1: [...before.logs[1], read('yes', 'q2'), queued('yes', 'q3')] } }));
    await settle();
    expect(box().value).toBe('');
  });

  it('comes back above what was typed since', async () => {
    const pc = await next();
    await openTask(pc);
    await send('Use the lexer');
    fireEvent.change(box(), { target: { value: 'and the parser' } });
    await settle();
    const { drafts } = pc.leave();
    await openTask(await next({ drafts }));
    await waitFor(() => expect(box().value).toBe('Use the lexer\nand the parser'));
  });

  it('waits while there is no connection to ask over', async () => {
    const pc = await next();
    await openTask(pc);
    await send('Use the lexer');
    const away = await next({ ...pc.leave(), connected: false });
    await openTask(away);
    expect(box()?.value ?? '').toBe('');
    await act(async () => { away.transport.events.status(true); });
    await waitFor(() => expect(box().value).toBe('Use the lexer'));
  });

  it('is no longer kept once the task took it', async () => {
    const pc = await next();
    await openTask(pc);
    await send('Use the lexer');
    expect(pc.kit.drafts).not.toBe('');
    await act(async () => { pc.kit.answer(ok({ ok: true })); });
    await settle();
    expect(pc.kit.drafts).toBe('');
  });

  it('is only the box\'s once it was refused', async () => {
    const pc = await next();
    await openTask(pc);
    await send('Use the lexer');
    await act(async () => { pc.kit.answer({ status: 409, body: JSON.stringify({ error: 'It is not running.' }) }); });
    await settle();
    expect(JSON.parse(pc.kit.drafts)).toEqual({ 'task//t1': 'Use the lexer' });
  });

  describe('that continues it', () => {
    const DONE: Live = { ...RUNNING, t1: { status: 'completed', continuable: true, attempted: true } };

    it('comes back when the task can still be continued', async () => {
      await openTask(await next(await leftSending('One more thing', { live: DONE }), { live: DONE }));
      await waitFor(() => expect(box().value).toBe('One more thing'));
    });

    it('stays out of the box while the attempt it started has no log yet, and once that has it', async () => {
      const has: Has = { live: RUNNING, logs: { 1: [START] } };
      const pc = await next(await leftSending('One more thing', { live: DONE }), has);
    await openTask(pc);
      await settle();
      expect(box().value).toBe('');
      has.logs = { 1: [START], 2: [{ type: 'turn_start', message: 'One more thing' }] };
      await act(async () => { pc.transport.events.frame(1, JSON.stringify({ type: 'task_log', sessionId: 's1', taskId: 't1', attempt: 2, events: has.logs![2], stream: 'd1', seq: 1 })); });
      await act(async () => { pc.kit.host!.taskLog('t1').refresh(); });
      await settle();
      expect(box().value).toBe('');
      expect(pc.kit.drafts).toBe('');
    });
  });
});

describe('an answer to a question of the main plan', () => {
  const QUESTION = 'Which database?';
  const form = () => plan().queryByRole('group', { name: 'Question on Parse the config' });
  const words = () => (form() ? [...form()!.querySelectorAll('textarea')].map(({ value }) => value).filter(Boolean) : []);
  const openForm = async () => { await openPlan(); if (!form()) await press(plan().getByRole('button', { name: /Answer/ })); };
  const reject = async (reason: string, go: boolean) => {
    await openForm();
    await press(within(form()!).getByRole('button', { name: /^Reject/ }));
    fireEvent.change(form()!.querySelector('textarea')!, { target: { value: reason } });
    await settle();
    if (go) await press(within(form()!).getAllByRole('button', { name: /^(Reject|Send)/ }).at(-1)!);
  };

  it.each([['typed and not sent', false], ['on its way as the page ended', true]])('comes back to its form, %s, and is not sent by itself', async (_how, go) => {
    const first = await next({}, { live: asks(QUESTION) });
    await reject('Use SQLite', go);
    expect(first.kit.sent).toHaveLength(go ? 1 : 0);
    const pc = await next(first.leave(), { live: asks(QUESTION) });
    await openPlan();
    await waitFor(() => expect(words()).toEqual(['Use SQLite']));
    expect(pc.kit.sent).toEqual([]);
  });

  it('does not come back once its question is answered, nor to the task\'s next one', async () => {
    const first = await next({}, { live: asks(QUESTION) });
    await reject('Use SQLite', true);
    const left = first.leave();
    for (const live of [RUNNING, asks('Which port?')]) {
      const pc = await next(left, { live });
      await openPlan();
      if (live !== RUNNING) await openForm();
      expect(words()).toEqual([]);
      expect(plan().queryByText('Words not sent')).toBeNull();
      await waitFor(() => expect(pc.kit.drafts).toBe(''));
      cleanup();
    }
  });

  it('stays away until the computer says that the question is still asked', async () => {
    const first = await next({}, { live: asks(QUESTION) });
    await reject('Use SQLite', true);
    const pc = await next({ ...first.leave(), connected: false }, { live: asks(QUESTION) });
    await openPlan();
    expect(words()).toEqual([]);
    await act(async () => { pc.transport.events.status(true); });
    await waitFor(() => expect(words()).toEqual(['Use SQLite']));
  });

  it('is no longer kept once it was taken', async () => {
    const pc = await next({}, { live: asks(QUESTION) });
    await reject('Use SQLite', true);
    expect(pc.kit.drafts).toContain('Use SQLite');
    await act(async () => { pc.kit.answer(ok({ ok: true })); });
    await settle();
    expect(pc.kit.drafts).toBe('');
  });
});

describe('an answer typed in the box of a task that asks', () => {
  const live = asks('Which name?');

  it('goes to the question the person read, and comes back only while that is still asked', async () => {
    const pc = await next({}, { live });
    await openTask(pc);
    expect(screen.getByRole('note').textContent).toContain('Which name?');
    await send('Maria');
    expect(pc.kit.sent).toEqual([{ command: 'answer_checkpoint', task: 't1', answer: 'reject', reply: true, reason: 'Maria', question: 'Which name?' }]);
    const { drafts } = pc.leave();

    const again = await next({ drafts }, { live });
    await openTask(again);
    await waitFor(() => expect(box().value).toBe('Maria'));
    expect(again.kit.sent).toEqual([]);
    cleanup();

    const taken = await next({ drafts });
    await openTask(taken);
    await waitFor(() => expect(taken.kit.drafts).toBe(''));
    expect(box().value).toBe('');
  });
});
