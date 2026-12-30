import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN, type ChildPlanEntry, type ChildPlanView, type StreamStamp } from '@ordewell/core';
import { DaemonRefusal, type DaemonRouteId, type RouteBody, type RouteResponse } from '@ordewell/core/plan-utils';
import type { HostToTaskLog } from '../../protocol';
import type { StreamEvent } from '../daemonTransport';
import { FollowedChild } from '../FollowedChild';

/* A child plan followed for the task tabs open on it, over its own socket and log routes (ADR-0055 D20). */

const entry = (over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId: 'child', parent: 'root', node: 'root/1', taskId: 'd', title: 'Reports', depth: 1, state: 'working', ...over });

function setup({ status = 'in_progress', child = entry() } = {}) {
  let read: { status: string; child: ChildPlanEntry; asks?: string } | Error = { status, child };
  let listener: ((event: StreamEvent) => void) | undefined;
  const calls: [DaemonRouteId, unknown, unknown][] = [];
  const logs: Record<number, string> = { 1: 'First words' };
  const says = (text: string) => [{ type: 'text', text }];
  const answers: Partial<Record<DaemonRouteId, (params: Record<string, string>) => unknown>> = {
    'children.get': () => {
      if (read instanceof Error) throw read;
      const task = { id: 'n', order: 1, title: 'Write the CSV', type: 'ai', status: read.status, assignedRunner: 'codex', dependencies: [], subtasks: [], ...(read.asks ? { awaitingReason: 'checkpoint', checkpoint: read.asks } : {}) };
      return { child: read.child, plan: { tasks: [task], status: 'approved', runners: [] }, run: { ...EMPTY_RUN, tasks: [task] }, position: { stream: 's', seq: 1 } satisfies StreamStamp } as unknown as ChildPlanView;
    },
    'children.taskLog': () => ({ attempts: Object.keys(logs).map(Number), position: { stream: 's', seq: 1 } }),
    'children.taskLogAttempt': ({ attempt }) => ({ attempt: Number(attempt), events: says(logs[Number(attempt)]!), position: { stream: 's', seq: 1 } }),
    'children.taskMessage': () => ({ message: 'Sent.' }),
  };
  const followed = new FollowedChild('child', {
    call: async <Id extends DaemonRouteId>(route: Id, params?: Readonly<Record<string, string>>, body?: RouteBody<Id>): Promise<RouteResponse<Id>> => {
      calls.push([route, params, body]);
      const answer = answers[route];
      if (!answer) throw new Error(`no answer for ${route}`);
      return answer({ ...params }) as RouteResponse<Id>;
    },
    subscribeChild: (_root, _child, next) => { listener = next; return () => { listener = undefined; }; },
    rootId: () => 'root',
    accountLimits: () => [],
    openFile: () => undefined,
  });
  followed_.push(followed);
  const seen: HostToTaskLog[] = [];
  return {
    followed, calls, answers, seen, logs,
    now(next: { status: string; child?: ChildPlanEntry; asks?: string } | Error) { read = next instanceof Error ? next : { child: entry(), ...next }; },
    connected: () => listener !== undefined,
    push: (...frames: unknown[]) => { for (const frame of frames) listener?.({ kind: 'frame', frame }); },
    end: (code: number) => listener?.({ kind: 'closed', code, reason: '' }),
    async tab() {
      const off = followed.subscribe(() => undefined);
      await vi.waitFor(() => expect(followed.getSnapshot().view).toBeDefined());
      const log = followed.log('n');
      log.subscribe((message) => seen.push(message));
      log.post({ type: 'ready' });
      await vi.waitFor(() => expect(seen.at(-1)?.type).toBe('init'));
      return { off, log };
    },
    status: () => seen.flatMap((m) => (m.type === 'init' || m.type === 'status' ? [m.status] : [])).at(-1),
    words: () => JSON.stringify(seen),
  };
}

const followed_: FollowedChild[] = [];
afterEach(() => { vi.useRealTimers(); for (const one of followed_.splice(0)) one.close(); });

describe('a task of a child plan in a tab', () => {
  it('reads its log through the child, and goes on with what its socket brings', async () => {
    const t = setup();
    await t.tab();
    expect(t.calls.filter(([route]) => route === 'children.taskLogAttempt')).toEqual([['children.taskLogAttempt', { id: 'root', childId: 'child', taskId: 'n', attempt: '1' }, undefined]]);
    expect(t.words()).toContain('First words');
    expect(t.status()).toMatchObject({ title: 'Write the CSV', orderLabel: '1', runner: 'codex', child: { id: 'child' } });
    expect(t.status()?.child?.note).toBeUndefined();
    t.push({ type: 'task_log', sessionId: 'child', taskId: 'n', attempt: 1, events: [{ type: 'text', text: 'Live words' }], stream: 's', seq: 2 });
    expect(t.words()).toContain('Live words');
  });

  it('sends a message to that child\'s task, and nothing that forces', async () => {
    const t = setup();
    const { log } = await t.tab();
    log.post({ type: 'sendTaskMessage', text: 'Round half up.' });
    log.post({ type: 'interruptTask' });
    await vi.waitFor(() => expect(t.calls.filter(([route]) => route === 'children.taskMessage')).toEqual([['children.taskMessage', { id: 'root', childId: 'child', taskId: 'n' }, { message: 'Round half up.' }]]));
  });

  it('gives the words back with the daemon\'s refusal', async () => {
    const t = setup();
    const { log } = await t.tab();
    t.answers['children.taskMessage'] = () => { throw new DaemonRefusal('It moved on.', 409, { code: 'child_refused' }); };
    log.post({ type: 'sendTaskMessage', text: 'Round half up.' });
    await vi.waitFor(() => expect(t.seen.at(-1)).toEqual({ type: 'showError', error: 'It moved on.', draft: 'Round half up.' }));
  });

  it.each([
    ['a task that has finished', { status: 'completed' }, 'This task is not running, so it takes no message.'],
    ['a plan that has ended', { status: 'in_progress', child: entry({ state: 'ended' }) }, 'This child plan has ended, so it only reads.'],
    ['a plan that refuses one', { status: 'in_progress', child: entry({ refused: 'Its budget is spent.' }) }, 'Its budget is spent.'],
  ])('says why %s takes no message, as the plan moves', async (_name, next, note) => {
    const t = setup();
    await t.tab();
    t.now(next);
    t.followed.refresh([entry()]);
    await vi.waitFor(() => expect(t.status()?.child).toEqual({ id: 'child', note }));
  });

  it('reads the log again after its socket dropped, since what came meanwhile was missed', async () => {
    const t = setup();
    await t.tab();
    vi.useFakeTimers();
    t.end(1006);
    t.logs[1] = 'First words, and what was missed';
    await vi.advanceTimersByTimeAsync(10_000);
    t.push({ type: 'connected', sessionId: 'child' });
    await vi.advanceTimersByTimeAsync(100);
    expect(t.words()).toContain('what was missed');
  });

  it('keeps what it read when the daemon lets the session go, and follows again once the tree is told', async () => {
    const t = setup();
    const { log } = await t.tab();
    t.end(1001);
    expect(t.followed.getSnapshot()).toMatchObject({ view: { child: { title: 'Reports' } }, gone: 'The child plan is no longer open.' });
    expect(t.followed.log('n')).toBe(log);
    // A tree that no longer holds it is no reason to ask for it.
    t.followed.refresh([]);
    expect(t.connected()).toBe(false);
    t.logs[1] = 'First words, and what was missed';
    t.followed.refresh([entry()]);
    expect(t.connected()).toBe(true);
    t.push({ type: 'connected', sessionId: 'child' });
    await vi.waitFor(() => expect(t.followed.getSnapshot().gone).toBeUndefined());
    await vi.waitFor(() => expect(t.words()).toContain('what was missed'));
  });

  it('says why a plan the daemon does not hold cannot be shown', async () => {
    const t = setup();
    t.now(new DaemonRefusal('No such child plan.', 404, { code: 'child_not_found' }));
    t.followed.subscribe(() => undefined);
    await vi.waitFor(() => expect(t.followed.getSnapshot()).toEqual({ gone: 'No such child plan.' }));
    expect(t.connected()).toBe(false);
  });

  it('lets the socket go with the last tab, and not between two that follow each other', async () => {
    const t = setup();
    const { off } = await t.tab();
    off();
    const next = t.followed.subscribe(() => undefined);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    expect(t.connected()).toBe(true);
    next();
    await vi.waitFor(() => expect(t.connected()).toBe(false));
  });
});

describe('a child plan followed whole, as a phone shows it', () => {
  const said = (text: string) => ({ type: 'planner_message', stream: 's', seq: 2, content: text, timestamp: '2026-01-01T00:00:00.000Z' });

  it('holds the conversation beside the view, and tells it apart from the plan', async () => {
    const child = setup();
    const moved = vi.fn();
    child.followed.conversation.subscribe(moved);
    await child.tab();
    child.push(said('Two tasks are left.'));
    await vi.waitFor(() => expect(JSON.stringify(child.followed.conversation.getSnapshot())).toContain('Two tasks are left.'));
    expect(moved).toHaveBeenCalled();
  });

  it('gives what is typed in a task\'s own box as the answer to what it asks', async () => {
    const child = setup();
    child.answers['children.checkpointReject'] = () => ({ message: 'Answered.' });
    child.now({ status: 'awaiting_user', asks: 'Which name?' });
    const { log } = await child.tab();
    await vi.waitFor(() => expect(child.status()).toMatchObject({ asks: 'Which name?', child: { id: 'child' } }));
    expect(child.status()?.child).not.toHaveProperty('note');
    log.post({ type: 'sendTaskMessage', text: 'Maria', question: 'Which name?' });
    await vi.waitFor(() => expect(child.calls.filter(([route]) => /checkpoint/.test(route))).toEqual([
      ['children.checkpointReject', { id: 'root', childId: 'child', taskId: 'n' }, { question: 'Which name?', reason: 'Maria', reply: true }],
    ]));
  });

  it('sends a person\'s words and their answer on the child\'s own routes', async () => {
    const child = setup();
    child.answers['children.message'] = () => ({ status: 'queued' });
    child.answers['children.checkpointApprove'] = () => ({ message: 'Approved.' });
    await child.tab();
    expect(await child.followed.message('Leave the tests')).toBe('queued');
    await child.followed.answer({ childId: 'child', taskId: 'n', question: 'May I?', answer: 'approve', reason: 'Yes, once' });
    expect(child.calls.filter(([route]) => /message|checkpoint/.test(route))).toEqual([
      ['children.message', { id: 'root', childId: 'child' }, { message: 'Leave the tests' }],
      ['children.checkpointApprove', { id: 'root', childId: 'child', taskId: 'n' }, { question: 'May I?', reason: 'Yes, once' }],
    ]);
  });

  it('keeps what was said on screen while the session above lets go of its socket, and reads it anew after', async () => {
    const child = setup();
    await child.tab();
    child.push(said('Before the tunnel.'));
    const words = () => JSON.stringify(child.followed.conversation.getSnapshot());
    await vi.waitFor(() => expect(words()).toContain('Before the tunnel.'));
    child.followed.pause();
    expect(words()).toContain('Before the tunnel.');
    expect(child.followed.getSnapshot().view).toBeDefined();
    const read = child.answers['children.get']!;
    child.answers['children.get'] = (params) => { const view = read(params) as { plan: object }; return { ...view, plan: { ...view.plan, conversationHistory: [{ role: 'assistant', content: 'As it stands now.', timestamp: '2026-01-01T00:00:00.000Z' }] } }; };
    child.followed.refresh([entry()]);
    await vi.waitFor(() => expect(words()).toContain('As it stands now.'));
    await vi.waitFor(() => expect(words()).not.toContain('Before the tunnel.'));
  });
});
