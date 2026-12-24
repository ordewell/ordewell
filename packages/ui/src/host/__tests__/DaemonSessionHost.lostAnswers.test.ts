import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTask, RUN_SETTINGS_DEFAULTS, type DaemonRouteId, type SurfacePlan } from '@ordewell/core';
import type { HostToWebview } from '../../protocol';
import { DaemonSessionHost, type DaemonSessionHostOptions } from '../DaemonSessionHost';
import type { DaemonCallResult, DaemonRouteParams, DaemonTransport, StreamEvent } from '../daemonTransport';
import type { HostEnv } from '../hostEnv';

/*
 * A transport whose connection can go while a call is out (a phone's): the
 * call may have been carried out, and nobody knows until the session is read
 * again. Nothing is sent a second time but by the person.
 */

const PLAN: SurfacePlan = {
  tasks: [{ ...createTask({ id: 't1', order: 1, title: 'Parse the config' }), subtasks: [] }],
  generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'],
};
const UNANSWERED: DaemonCallResult = { ok: false, error: 'The connection ended.', lost: 'unanswered' };
const NOT_MADE: DaemonCallResult = { ok: false, error: 'The computer is not connected.', lost: 'not-made' };
const user = (content: string) => ({ role: 'user', content, timestamp: '2026-01-01T00:00:00.000Z' });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function phone() {
  const calls: DaemonRouteId[] = [];
  /** What the computer holds, as its next read answers. */
  const held: { history: unknown[]; more: Record<string, unknown> } = { history: [], more: {} };
  const answers = new Map<DaemonRouteId, DaemonCallResult>([['settings.get', { ok: true, status: 200, data: { run: RUN_SETTINGS_DEFAULTS } }]]);
  let socket: ((event: StreamEvent) => void) | undefined;
  const statusListeners = new Set<(status: { state: string }) => void>();
  const transport: DaemonTransport = {
    call: async (route: DaemonRouteId, _params?: DaemonRouteParams) => {
      calls.push(route);
      if (route === 'sessions.load' && !answers.has(route)) return { ok: true, status: 200, data: { ok: true, goal: 'Ship it', plan: { ...PLAN, conversationHistory: held.history }, ...held.more } };
      return answers.get(route) ?? { ok: true, status: 200, data: { ok: true } };
    },
    subscribe: (_id, listener) => { socket = listener; return () => { if (socket === listener) socket = undefined; }; },
    status: async () => ({ state: 'connected' }),
    onStatus: (listener) => { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
    join: async () => ({ ok: false, reason: 'no-host', message: '' }),
    leave: async () => undefined,
  };
  const env: HostEnv = {
    surface: 'desktop', appName: 'the test host', confirm: async () => null, askForKey: async () => null,
    openLogin: async () => { throw new Error('none'); }, openExternal: vi.fn(), storage: { get: () => null, set: () => undefined }, onFocus: () => () => undefined,
  };
  let seq = 0;
  /** A computer that restarted holds no session until one is loaded, and its socket says nothing of it. */
  let restarted = false;
  const greet = (): void => {
    seq = 0;
    socket?.({ kind: 'frame', frame: { type: 'connected', sessionId: 's1' } });
    if (restarted) return;
    socket?.({ kind: 'frame', frame: { type: 'run_snapshot', sessionId: 's1', view: { tasks: PLAN.tasks, runMerge: null, handoff: null, mergeResult: null }, stream: 'd1', seq } });
  };
  return {
    transport, env, held, answers, greet,
    count: (route: DaemonRouteId) => calls.filter((r) => r === route).length,
    frame: (frame: Record<string, unknown>) => socket?.({ kind: 'frame', frame: { ...frame, stream: 'd1', seq: ++seq } }),
    drop: () => { const was = socket; socket = undefined; was?.({ kind: 'closed', code: 1006, reason: 'gone' }); },
    restart: () => { restarted = true; },
    back: () => { for (const listener of [...statusListeners]) listener({ state: 'connected' }); greet(); },
  };
}

const hosts: DaemonSessionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.release(); });

async function opened(computer: ReturnType<typeof phone>, options: DaemonSessionHostOptions = {}): Promise<{ host: DaemonSessionHost; seen: HostToWebview[] }> {
  const host = new DaemonSessionHost('/work', computer.transport, computer.env, options);
  hosts.push(host);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((msg) => seen.push(msg));
  await host.open('s1');
  computer.greet();
  await settle();
  return { host, seen };
}

const returned = (seen: HostToWebview[]) => seen.flatMap((m) => (m.type === 'promptUnsent' ? [m.text] : []));
const errors = (seen: HostToWebview[]) => seen.flatMap((m) => (m.type === 'showError' ? [m] : []));

describe('a message whose answer never came', () => {
  it('is left alone when the computer turns out to have it, its turn still running', async () => {
    const computer = phone();
    const { host, seen } = await opened(computer);
    computer.answers.set('plans.converseMessage', UNANSWERED);
    const sent = host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    await settle();
    computer.drop();
    computer.held.history = [user('Add a test')];
    computer.held.more = { plannerTurnId: 'turn-1', plannerTurn: { turnId: 'turn-1', frames: [{ type: 'planner_turn_started', turnId: 'turn-1', prompt: 'Add a test' }] } };
    computer.back();
    await sent;
    await settle();

    expect(computer.count('plans.converseMessage')).toBe(1);
    expect(returned(seen)).toEqual([]);
    expect(errors(seen)).toEqual([]);
    expect(host.getSnapshot().state.isResearchActive).toBe(true);
  });

  it('goes back to the composer, unsent, when the computer never got it', async () => {
    const computer = phone();
    const { host, seen } = await opened(computer);
    computer.answers.set('plans.converseMessage', UNANSWERED);
    const sent = host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    await settle();
    computer.drop();
    expect(returned(seen)).toEqual([]);
    computer.back();
    await sent;
    await settle();

    expect(computer.count('plans.converseMessage')).toBe(1);
    expect(returned(seen)).toEqual(['Add a test']);
    // An error that offers Try Again would send it once more.
    expect(errors(seen).filter((m) => m.resend !== undefined)).toEqual([]);
    expect(host.getSnapshot().state.isResearchActive).toBe(false);
  });

  it('counts a repeat of an earlier message as its own', async () => {
    const computer = phone();
    computer.held.history = [user('go on')];
    const { host, seen } = await opened(computer);
    computer.answers.set('plans.converseMessage', UNANSWERED);
    const sent = host.handle({ type: 'sendMessage', text: 'go on', typed: true });
    await settle();
    computer.drop();
    computer.back();
    await sent;
    expect(returned(seen)).toEqual(['go on']);
  });

  it('is given back at once when it never left', async () => {
    const computer = phone();
    const { host, seen } = await opened(computer);
    computer.answers.set('plans.converseMessage', NOT_MADE);
    await host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    expect(returned(seen)).toEqual(['Add a test']);
    expect(errors(seen)).toEqual([expect.objectContaining({ error: 'The computer is not connected.' })]);
    expect(errors(seen)[0]!.resend).toBeUndefined();
  });

  it('is not given back from the queue the computer put it in', async () => {
    const computer = phone();
    const { host, seen } = await opened(computer);
    computer.frame({ type: 'planner_turn_started', turnId: 'turn-1', prompt: 'First' });
    computer.answers.set('plans.queueMessage', UNANSWERED);
    const sent = host.handle({ type: 'holdPrompt', text: 'And then this' });
    await settle();
    computer.drop();
    computer.held.more = { plannerTurnId: 'turn-1' };
    computer.back();
    computer.frame({ type: 'planner_queue', sessionId: 's1', queue: [{ id: 'q1', text: 'And then this' }] });
    await sent;
    await settle();
    expect(computer.count('plans.queueMessage')).toBe(1);
    expect(returned(seen)).toEqual([]);
  });

  it('is known in the one message the computer made of its queue', async () => {
    const computer = phone();
    const { host, seen } = await opened(computer);
    computer.frame({ type: 'planner_turn_started', turnId: 'turn-1', prompt: 'First' });
    computer.answers.set('plans.queueMessage', UNANSWERED);
    const sent = host.handle({ type: 'holdPrompt', text: 'And then this' });
    await settle();
    computer.drop();
    // The turn ended while the phone was away, and the next took all that waited.
    computer.held.history = [user('First'), user('Something else\nAnd then this')];
    computer.back();
    await sent;
    await settle();
    expect(returned(seen)).toEqual([]);
    expect(errors(seen)).toEqual([]);
  });

  it('gives back what was held here for a turn it could not follow, and sends none of it', async () => {
    const computer = phone();
    const { host, seen } = await opened(computer);
    let answer!: (result: DaemonCallResult) => void;
    const call = computer.transport.call.bind(computer.transport);
    computer.transport.call = async (route, params, body) => (route === 'plans.converseMessage' ? new Promise((resolve) => { answer = resolve; }) : call(route, params, body));
    const sent = host.handle({ type: 'sendMessage', text: 'First', typed: true });
    await settle();
    // Before the computer's turn is seen there is no queue to join: it waits here.
    await host.handle({ type: 'holdPrompt', text: 'Second' });
    computer.drop();
    answer(UNANSWERED);
    await settle();
    computer.held.history = [user('First')];
    computer.back();
    await sent;
    await settle();
    expect(returned(seen)).toEqual(['Second']);
    expect(computer.count('plans.queueMessage')).toBe(0);
  });

  it('goes back to the composer when the computer restarted without it', async () => {
    const computer = phone();
    const { host, seen } = await opened(computer, { rereadOnRejoin: true });
    computer.answers.set('plans.converseMessage', UNANSWERED);
    const sent = host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    await settle();
    computer.drop();
    computer.restart();
    computer.back();
    await sent;
    expect(returned(seen)).toEqual(['Add a test']);
    expect(host.getSnapshot().state.isResearchActive).toBe(false);
  });

  it('goes back to the composer when the session cannot be read again', async () => {
    const computer = phone();
    const { host, seen } = await opened(computer);
    computer.answers.set('plans.converseMessage', UNANSWERED);
    const sent = host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    await settle();
    computer.drop();
    computer.answers.set('sessions.load', { ok: false, status: 404, error: 'Session not found' });
    computer.back();
    await sent;
    expect(returned(seen)).toEqual(['Add a test']);
  });
});

describe('a session whose computer restarted', () => {
  it('is loaded there again as its socket is joined, before anything is asked of it', async () => {
    const computer = phone();
    await opened(computer, { rereadOnRejoin: true });
    const before = computer.count('sessions.load');
    computer.drop();
    computer.restart();
    computer.back();
    await settle();
    expect(computer.count('sessions.load')).toBe(before + 1);
  });
});
