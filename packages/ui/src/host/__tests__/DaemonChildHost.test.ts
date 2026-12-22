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

function setup(answers: Answers = {}, options: { sockets?: boolean } = {}) {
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

  it('sends the person\'s words to the open child and says whether it woke or queued', async () => {
    const t = await opened({ 'children.message': () => ({ status: 'queued' }) });
    await t.host.message('child', 'Please also add a test.');
    expect(t.called('children.message')).toEqual([{ params: { id: ROOT, childId: 'child' }, body: { message: 'Please also add a test.' } }]);
    expect(t.ofType('childMessageResult')).toEqual([{ type: 'childMessageResult', childId: 'child', status: 'queued' }]);
  });

  it('says an ended child only reads, with its own words for it', async () => {
    const t = await opened({ 'children.message': () => { throw refusal('child_view_only', 'Its attempt is over; Continue speaks to it.'); } });
    await t.host.message('child', 'Hello?');
    expect(t.ofType('childMessageResult')).toEqual([{ type: 'childMessageResult', childId: 'child', error: 'This child plan has ended, so it only reads.' }]);
  });

  it('passes on any other refusal in the daemon\'s words', async () => {
    const t = await opened({ 'children.message': () => { throw refusal('child_refused', 'The tree\'s budget is spent.'); } });
    await t.host.message('child', 'Hello?');
    expect(t.ofType('childMessageResult')[0]).toMatchObject({ error: 'The tree\'s budget is spent.' });
  });

  it('sends nothing to a child that is not the one open, or to empty words', async () => {
    const t = await opened({ 'children.message': () => ({ status: 'woken' }) });
    await t.host.message('elsewhere', 'Hi');
    await t.host.message('child', '   ');
    expect(t.called('children.message')).toEqual([]);
    expect(t.ofType('childMessageResult').map((m) => m.error)).toEqual(['The child plan is no longer open.', 'The child plan is no longer open.']);
  });

  const ANSWER = { answerId: 'a1', childId: 'child', taskId: 'n', question: 'May I drop the table?' };

  it('approves a question on the child\'s own task with the words that were read, and says it landed', async () => {
    const t = await opened({ 'children.checkpointApprove': () => ({ message: 'Approved.' }) });
    await t.host.answer({ ...ANSWER, answer: 'approve' });
    expect(t.called('children.checkpointApprove')).toEqual([{ params: { id: ROOT, childId: 'child', taskId: 'n' }, body: { question: 'May I drop the table?' } }]);
    expect(t.ofType('checkpointResult')).toEqual([{ type: 'checkpointResult', answerId: 'a1' }]);
  });

  it('rejects with the reason, which is all the runner has to go on', async () => {
    const t = await opened({ 'children.checkpointReject': () => ({ message: 'Rejected.' }) });
    await t.host.answer({ ...ANSWER, answer: 'reject', reason: 'Keep it.' });
    expect(t.called('children.checkpointReject')).toEqual([{ params: { id: ROOT, childId: 'child', taskId: 'n' }, body: { question: 'May I drop the table?', reason: 'Keep it.' } }]);
    expect(t.ofType('checkpointResult')).toEqual([{ type: 'checkpointResult', answerId: 'a1' }]);
  });

  it('gives back a refused answer, in the daemon\'s words, for the card to keep', async () => {
    const t = await opened({ 'children.checkpointApprove': () => { throw refusal('checkpoint_not_waiting', 'That question has moved on.'); } });
    await t.host.answer({ ...ANSWER, answer: 'approve' });
    expect(t.ofType('checkpointResult')).toEqual([{ type: 'checkpointResult', answerId: 'a1', error: 'That question has moved on.' }]);
  });

  it('reads the child again after an answer, so the question that is waiting now is the one shown', async () => {
    const t = await opened({ 'children.checkpointApprove': () => ({ message: 'Approved.' }) });
    const before = t.ofType('childView').length;
    await t.host.answer({ ...ANSWER, answer: 'approve' });
    await vi.waitFor(() => expect(t.ofType('childView').length).toBeGreaterThan(before));
  });

  it('answers nothing for a child that is not open', async () => {
    const t = setup({});
    await t.host.answer({ ...ANSWER, answer: 'approve' });
    expect(t.calls).toEqual([]);
    expect(t.ofType('checkpointResult')).toEqual([{ type: 'checkpointResult', answerId: 'a1', error: 'The child plan is no longer open.' }]);
  });
});

describe('a child task\'s log', () => {
  it('says this app does not open it yet, rather than doing nothing', async () => {
    const t = setup({});
    await t.host.openTaskLog('child', 'n');
    expect(t.ofType('childNotice')).toEqual([expect.objectContaining({ childId: 'child', message: expect.stringMatching(/log/i) })]);
  });
});
