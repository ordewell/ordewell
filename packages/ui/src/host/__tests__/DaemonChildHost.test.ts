import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN, type ChildPlanEntry, type ChildPlanView, type StreamStamp } from '@ordewell/core';
import { DaemonRefusal, type DaemonRouteId, type RouteBody, type RouteResponse } from '@ordewell/core/plan-utils';
import type { HostToWebview } from '../../protocol';
import type { StreamEvent } from '../daemonTransport';
import { DaemonChildHost } from '../DaemonChildHost';

/*
 * The Desktop chat's child plans (ADR-0055 D20), over the daemon's routes:
 * `GET /children`, `GET /children/:id`, the child's own socket, and the
 * message and checkpoint routes. The routes' real answers are pinned by
 * childPlans.liveDaemon.e2e.test.ts in the desktop package.
 */

const ROOT = 'root';
const STAMP: StreamStamp = { stream: 's1', seq: 5 };

const entry = (over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({
  sessionId: 'child', parent: ROOT, node: '0/1', taskId: 'd', title: 'Delegate', depth: 1, state: 'working', ...over,
});
const planOf = (title: string) => ({
  tasks: [{ id: 'n', order: 1, title, type: 'ai', status: 'pending', description: '', dependencies: [], subtasks: [] }],
  generatedAt: '', lastUpdated: '', status: 'approved', runners: [],
}) as unknown as NonNullable<ChildPlanView['plan']>;
const viewOf = (over: Partial<ChildPlanView> = {}): ChildPlanView & { position: StreamStamp } => ({
  child: entry(), plan: planOf('First'), run: EMPTY_RUN, position: STAMP, ...over,
});

type Called = [DaemonRouteId, Record<string, string> | undefined, unknown];
type Answers = Partial<{ [Id in DaemonRouteId]: (params: Record<string, string> | undefined, body: unknown) => unknown }>;

function setup(answers: Answers = {}, options: { sockets?: boolean; openTaskLog?: (childId: string, taskId: string, title: string) => boolean } = {}) {
  const posted: HostToWebview[] = [];
  const calls: Called[] = [];
  const open = new Map<string, (event: StreamEvent) => void>();
  const closed: string[] = [];
  let root = ROOT;
  const subscribeChild = vi.fn((rootId: string, childId: string, listener: (event: StreamEvent) => void) => {
    open.set(`${rootId}/${childId}`, listener);
    return () => { closed.push(`${rootId}/${childId}`); open.delete(`${rootId}/${childId}`); };
  });
  const host = new DaemonChildHost({
    call: async <Id extends DaemonRouteId>(route: Id, params?: Record<string, string>, body?: RouteBody<Id>): Promise<RouteResponse<Id>> => {
      calls.push([route, params, body]);
      const answer = answers[route];
      if (!answer) throw new Error(`no answer for ${route}`);
      return answer(params, body) as RouteResponse<Id>;
    },
    ...(options.sockets === false ? {} : { subscribeChild }),
    ...(options.openTaskLog ? { openTaskLog: options.openTaskLog } : {}),
    rootId: () => root,
    post: (message) => posted.push(message),
  });
  hosts.push(host);
  return {
    host, posted, calls, subscribeChild, closed,
    setRoot(id: string) { root = id; },
    called: (route: DaemonRouteId) => calls.filter(([r]) => r === route).map(([, params, body]) => ({ params, body })),
    push(childId: string, ...frames: unknown[]) { for (const frame of frames) open.get(`${ROOT}/${childId}`)?.({ kind: 'frame', frame }); },
    end(childId: string, code: number, reason = '') { open.get(`${ROOT}/${childId}`)?.({ kind: 'closed', code, reason }); },
    isOpen: (childId: string) => open.has(`${ROOT}/${childId}`),
    ofType: <T extends HostToWebview['type']>(type: T) => posted.filter((m): m is Extract<HostToWebview, { type: T }> => m.type === type),
  };
}

const hosts: DaemonChildHost[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const host of hosts.splice(0)) host.dispose();
});
const settle = () => vi.waitFor(() => undefined);
const refusal = (code: string, message: string) => new DaemonRefusal(message, 409, { code } as never);

describe('the child plans the daemon lists', () => {
  it('reads the tree from the root and shows it', async () => {
    const t = setup({ 'children.list': () => ({ children: [entry(), entry({ sessionId: 'deeper', parent: 'child', depth: 2 })] }) });
    await t.host.refresh();
    expect(t.called('children.list')).toEqual([{ params: { id: ROOT }, body: undefined }]);
    expect(t.ofType('children')).toEqual([{ type: 'children', rootId: ROOT, children: [entry(), entry({ sessionId: 'deeper', parent: 'child', depth: 2 })] }]);
  });

  it('shows the tree the root\'s socket sends, as the frame sent it', async () => {
    const t = setup({ 'children.list': () => ({ children: [] }) });
    await t.host.refresh();
    // The root's own socket is the session host's; the list is read here only when asked.
    expect(t.ofType('children')).toHaveLength(1);
  });

  it('drops a list that came back after the root was replaced', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const t = setup({ 'children.list': () => new Promise((resolve) => { answer = resolve; }) });
    const reading = t.host.refresh();
    t.setRoot('other');
    answer({ children: [entry()] });
    await reading;
    expect(t.ofType('children')).toEqual([]);
  });
});

describe('opening a child plan', () => {
  it('says a child was asked for before anything of it, so a chat that had left the last one shows this one', async () => {
    const t = setup({ 'children.get': () => viewOf() });
    await t.host.open('child');
    expect(t.posted[0]).toEqual({ type: 'childOpening', childId: 'child' });
    expect(t.ofType('childView')).not.toEqual([]);
  });

  it('follows its socket, reads it, and shows the plan and the run without the read\'s position', async () => {
    const t = setup({ 'children.get': () => viewOf() });
    await t.host.open('child');
    expect(t.subscribeChild).toHaveBeenCalledWith(ROOT, 'child', expect.any(Function));
    expect(t.called('children.get')).toEqual([{ params: { id: ROOT, childId: 'child' }, body: undefined }]);
    const shown = t.ofType('childView');
    expect(shown).toHaveLength(1);
    expect(shown[0].view).toEqual({ child: entry(), plan: planOf('First'), run: EMPTY_RUN });
    expect(shown[0].view).not.toHaveProperty('position');
  });

  it('reads the plan again when a frame says it changed, and shows what it now holds', async () => {
    let title = 'First';
    const t = setup({ 'children.get': () => viewOf({ plan: planOf(title) }) });
    await t.host.open('child');
    title = 'Second';
    t.push('child', { type: 'task_updated', sessionId: 'child', stream: 's1', seq: 6, taskId: 'n', task: {} });
    await vi.waitFor(() => expect(t.ofType('childView')).toHaveLength(2));
    expect(t.ofType('childView')[1].view.plan?.tasks[0].title).toBe('Second');
  });

  it('reads a busy child about once a second, and always its last change', async () => {
    vi.useFakeTimers();
    let title = 'First';
    let slow = Promise.resolve();
    let seq = 5;
    const t = setup({ 'children.get': async () => { const now = title; await slow; return viewOf({ plan: planOf(now) }); } });
    await t.host.open('child');
    const moves = async (n: number) => { for (let i = 0; i < n; i++) { title = `Move ${i}`; t.push('child', { type: 'status_update', sessionId: 'child', stream: 's1', seq: ++seq, tasks: [] }); await vi.advanceTimersByTimeAsync(20); } };
    await moves(40);
    expect(t.called('children.get')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.called('children.get')).toHaveLength(2);
    expect(t.ofType('childView').at(-1)?.view.plan?.tasks[0].title).toBe('Move 39');
    // A move that comes while a read is out is one more read after it.
    slow = new Promise((resolve) => { setTimeout(resolve, 1_500); });
    await moves(1);
    await vi.advanceTimersByTimeAsync(1_000);
    title = 'Last';
    t.push('child', { type: 'status_update', sessionId: 'child', stream: 's1', seq: ++seq, tasks: [] });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(t.ofType('childView').at(-1)?.view.plan?.tasks[0].title).toBe('Last');
    expect(t.called('children.get').length).toBeLessThanOrEqual(4);
  });

  it('shows the child\'s run as its own snapshot says', async () => {
    const t = setup({ 'children.get': () => viewOf() });
    await t.host.open('child');
    const run = { ...EMPTY_RUN, tasks: [{ id: 'n', title: 'Nested', status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: 'May I?', subtasks: [] }] };
    t.push('child', { type: 'run_snapshot', sessionId: 'child', stream: 's1', seq: 9, view: run });
    await vi.waitFor(() => expect(t.ofType('childView').at(-1)?.view.run).toEqual(run));
  });

  it('says so, and closes, when the daemon does not hold the child', async () => {
    const t = setup({ 'children.get': () => { throw refusal('child_not_found', 'No such child plan.'); } });
    await t.host.open('child');
    expect(t.ofType('childClosed')).toHaveLength(1);
    expect(t.ofType('childNotice').at(-1)).toMatchObject({ childId: 'child', message: 'No such child plan.' });
    expect(t.isOpen('child')).toBe(false);
  });

  it('lets go of the one open when another opens, and ignores what the first still sends', async () => {
    const t = setup({ 'children.get': (params) => viewOf({ child: entry({ sessionId: params!.childId }) }) });
    await t.host.open('child');
    await t.host.open('other');
    expect(t.closed).toEqual([`${ROOT}/child`]);
    const before = t.ofType('childView').length;
    t.push('child', { type: 'task_updated', sessionId: 'child', stream: 's1', seq: 7, taskId: 'n', task: {} });
    await settle();
    expect(t.ofType('childView')).toHaveLength(before);
  });

  it('closes the socket with the pane', async () => {
    const t = setup({ 'children.get': () => viewOf() });
    await t.host.open('child');
    t.host.close();
    expect(t.isOpen('child')).toBe(false);
  });

  it('closes the pane when the daemon ends the socket for a plan it no longer holds', async () => {
    const t = setup({ 'children.get': () => viewOf() });
    await t.host.open('child');
    t.end('child', 4404, 'Not found');
    expect(t.ofType('childClosed')).toHaveLength(1);
    expect(t.ofType('childNotice').at(-1)).toMatchObject({ childId: 'child', message: 'The child plan is no longer open.' });
  });

  it('follows the socket again after a drop, and reads the plan again', async () => {
    vi.useFakeTimers();
    const t = setup({ 'children.get': () => viewOf() });
    await t.host.open('child');
    t.end('child', 1006);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.subscribeChild).toHaveBeenCalledTimes(2);
    expect(t.called('children.get')).toHaveLength(2);
    expect(t.isOpen('child')).toBe(true);
  });

  it('reads once when the host has no child socket, and says it will not follow', async () => {
    const t = setup({ 'children.get': () => viewOf() }, { sockets: false });
    await t.host.open('child');
    expect(t.ofType('childView')).toHaveLength(1);
    expect(t.ofType('childNotice').at(-1)?.message).toMatch(/not follow/i);
  });
});

describe('speaking to a child plan', () => {
  const opened = async (answers: Answers) => {
    const t = setup({ 'children.get': () => viewOf(), ...answers });
    await t.host.open('child');
    return t;
  };

  const OVER = 'This child plan has ended, so it only reads.';
  const NOT_OPEN = 'The child plan is no longer open.';
  const ANSWER = { answerId: 'a1', childId: 'child', taskId: 'n', question: 'May I drop the table?' };

  it('sends the person\'s words to the open child and answers whether it woke or queued', async () => {
    const t = await opened({ 'children.message': () => ({ status: 'queued' }) });
    expect(await t.host.message('child', 'Please also add a test.')).toBe('queued');
    expect(t.called('children.message')).toEqual([{ params: { id: ROOT, childId: 'child' }, body: { message: 'Please also add a test.' } }]);
  });

  it('answers a question on the child\'s own task with the words that were read, a rejection with its reason', async () => {
    const t = await opened({ 'children.checkpointApprove': () => ({ message: 'Approved.' }), 'children.checkpointReject': () => ({ message: 'Rejected.' }) });
    await t.host.answer({ ...ANSWER, answer: 'approve' });
    await t.host.answer({ ...ANSWER, answer: 'reject', reason: 'Keep it.' });
    await t.host.answer({ ...ANSWER, answer: 'reply', reason: 'Only the old one.' });
    expect(t.called('children.checkpointApprove')).toEqual([{ params: { id: ROOT, childId: 'child', taskId: 'n' }, body: { question: 'May I drop the table?' } }]);
    expect(t.called('children.checkpointReject')).toEqual([{ params: { id: ROOT, childId: 'child', taskId: 'n' }, body: { question: 'May I drop the table?', reason: 'Keep it.' } }, { params: { id: ROOT, childId: 'child', taskId: 'n' }, body: { question: 'May I drop the table?', reason: 'Only the old one.', reply: true } }]);
  });

  it('refuses in a surface\'s own words for an ended child, and in the daemon\'s for anything else', async () => {
    const over = () => { throw refusal('child_view_only', 'Its attempt is over; Continue speaks to it.'); };
    const ended = await opened({ 'children.message': over, 'children.checkpointApprove': over });
    await expect(ended.host.message('child', 'Hello?')).rejects.toThrow(OVER);
    await expect(ended.host.answer({ ...ANSWER, answer: 'approve' })).rejects.toThrow(OVER);

    const spent = await opened({ 'children.message': () => { throw refusal('child_refused', 'The tree\'s budget is spent.'); } });
    await expect(spent.host.message('child', 'Hello?')).rejects.toThrow('The tree\'s budget is spent.');
  });

  it('sends nothing to a child that is not the one open', async () => {
    const t = await opened({});
    const before = t.calls.length;
    await expect(t.host.message('elsewhere', 'Hi')).rejects.toThrow(NOT_OPEN);
    await expect(t.host.answer({ ...ANSWER, childId: 'elsewhere', answer: 'approve' })).rejects.toThrow(NOT_OPEN);
    expect(t.calls).toHaveLength(before);
  });

  it('reads the child again when asked to show it, and only the one open', async () => {
    const t = await opened({});
    const before = t.ofType('childView').length;
    await t.host.show('elsewhere');
    expect(t.ofType('childView')).toHaveLength(before);
    await t.host.show('child');
    expect(t.ofType('childView')).toHaveLength(before + 1);
  });
});

describe('a child task\'s log', () => {
  it('is the window\'s to open, on the child that holds the task', async () => {
    const openTaskLog = vi.fn(() => true);
    const t = setup({ 'children.get': () => viewOf() }, { openTaskLog });
    await t.host.open('child');
    await t.host.openTaskLog('child', 'n');
    expect(openTaskLog).toHaveBeenCalledWith('child', 'n', '1:#1 First');
    expect(t.ofType('childNotice')).toEqual([]);
  });

  it('says where it can be read, in a window with no place for one', async () => {
    const t = setup({});
    await t.host.openTaskLog('child', 'n');
    expect(t.ofType('childNotice')).toEqual([{ type: 'childNotice', childId: 'child', message: 'This screen does not show the log of a subplanner\'s task. Open the session on your computer to read it.' }]);
  });
});

describe('stopping below the root', () => {
  it('stops one task of the plan that holds it, and answers in the daemon\'s words', async () => {
    const t = setup({ 'children.taskStop': () => ({ message: 'Stopped #1 "Nested".' }), 'children.list': () => ({ children: [entry()] }) });
    expect(await t.host.plans()).toEqual([entry()]);
    expect(await t.host.stop('child', 'n')).toBe('Stopped #1 "Nested".');
    expect(t.called('children.taskStop')).toEqual([{ params: { id: ROOT, childId: 'child', taskId: 'n' }, body: {} }]);
  });

  it('says that a daemon with no such route cannot stop it, and any refusal in the daemon\'s words', async () => {
    const older = setup({ 'children.taskStop': () => { throw new DaemonRefusal('Not Found', 404); } });
    await expect(older.host.stop('child', 'n')).rejects.toThrow('This daemon is older than this window and cannot stop a subplanner\'s task.');
    const gone = setup({ 'children.taskStop': () => { throw new DaemonRefusal('This child plan has no task "n".', 404, { code: 'child_task_not_found' }); } });
    await expect(gone.host.stop('child', 'n')).rejects.toThrow('This child plan has no task "n".');
    const over = setup({ 'children.taskStop': () => { throw refusal('child_view_only', 'Its attempt is over.'); } });
    await expect(over.host.stop('child', 'n')).rejects.toThrow('This child plan has ended, so it only reads.');
  });
});

describe('the whole tree', () => {
  const PAGE = { plans: [], from: 31, total: 40, states: { working: 0, parked: 0, ended: 0 } };

  it('is read a page at a time, for the root or under one plan', async () => {
    const t = setup({ 'children.tree': () => PAGE });
    expect(await t.host.tree({ from: 1 })).toEqual(PAGE);
    await t.host.tree({ under: 'root/1/2', from: 31 });
    expect(t.called('children.tree')).toEqual([{ params: { id: ROOT, from: '1' }, body: undefined }, { params: { id: ROOT, from: '31', under: 'root/1/2' }, body: undefined }]);
  });

  it('says when the daemon is too old to have it', async () => {
    const t = setup({ 'children.tree': () => { throw new DaemonRefusal('Not Found', 404); } });
    await expect(t.host.tree({ from: 1 })).rejects.toThrow('This daemon is older than this window and cannot list its subplanners.');
  });

  it('carries the task to land on to the surface that draws the child', async () => {
    const t = setup({ 'children.get': () => viewOf() });
    await t.host.open('child', 'n');
    expect(t.posted[0]).toEqual({ type: 'childOpening', childId: 'child', taskId: 'n' });
  });
});
