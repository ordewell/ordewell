import { afterEach, describe, expect, it } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, type DaemonRouteId } from '@ordewell/core';
import type { HostToWebview } from '../../protocol';
import { DaemonSessionHost, type DaemonSessionHostOptions } from '../DaemonSessionHost';
import type { DaemonCallResult, DaemonConnection, DaemonRouteParams, DaemonTransport, StreamEvent } from '../daemonTransport';
import type { HostEnv } from '../hostEnv';

/** What is typed while a new session's first turn is out, when the connection goes with that turn. */

const PLAN = { tasks: [], generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'] };
const GOAL = 'Build it';
const KEPT: DaemonCallResult = {
  ok: true, status: 200,
  data: { ok: true, goal: GOAL, plan: { ...PLAN, conversationHistory: [{ role: 'user', content: GOAL, timestamp: '2026-01-01T00:00:00.000Z' }] } },
};

const hosts: DaemonSessionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.release(); });

const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function newSession(options: DaemonSessionHostOptions = {}) {
  const calls: { route: DaemonRouteId; params?: DaemonRouteParams; body?: unknown }[] = [];
  const waiting = new Map<string, (answer: DaemonCallResult) => void>();
  const slow = new Set<string>();
  const answers = new Map<string, DaemonCallResult>();
  const sockets = new Map<string, (event: StreamEvent) => void>();
  const statuses = new Set<(status: DaemonConnection) => void>();
  const transport: DaemonTransport = {
    call: async (route, params, body) => {
      calls.push({ route, params, body });
      const key = `${route} ${params?.id ?? params?.sessionId ?? ''}`;
      if (slow.delete(key)) return new Promise((resolve) => { waiting.set(key, resolve); });
      const set = answers.get(key);
      if (set) return set;
      if (route === 'settings.get') return { ok: true, status: 200, data: { run: RUN_SETTINGS_DEFAULTS } };
      if (route === 'sessions.load') return KEPT;
      return { ok: true, status: 200, data: { ok: true, plan: PLAN } };
    },
    subscribe: (id, listener) => {
      sockets.set(id, listener);
      return () => { if (sockets.get(id) === listener) sockets.delete(id); };
    },
    status: async () => ({ state: 'connected' }),
    onStatus: (listener) => { statuses.add(listener); return () => { statuses.delete(listener); }; },
    join: async () => ({ ok: false, reason: 'no-host', message: '' }),
    leave: async () => undefined,
  };
  const env: HostEnv = {
    surface: 'desktop', appName: 'test', askForKey: async () => null, confirm: async () => null,
    openLogin: async () => { throw new Error('none'); }, openExternal: () => undefined,
    storage: { get: () => null, set: () => undefined }, onFocus: () => () => undefined,
  };
  const host = new DaemonSessionHost('/work', transport, env, { newSessionId: 'N', sleep: async () => undefined, ...options });
  hosts.push(host);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((msg) => seen.push(msg));
  const frame = (id: string, body: object): void => sockets.get(id)?.({ kind: 'frame', frame: body });
  return {
    host,
    hold: (key: string) => { slow.add(key); },
    answers: (key: string, answer: DaemonCallResult) => { answers.set(key, answer); },
    answer: (key: string, answer: DaemonCallResult) => { waiting.get(key)!(answer); },
    greet: (id: string) => {
      frame(id, { type: 'connected', sessionId: id });
      frame(id, { type: 'run_snapshot', sessionId: id, view: { tasks: [], runMerge: null, handoff: null, mergeResult: null }, stream: 'd', seq: 0 });
    },
    turnStarts: (id: string) => frame(id, { type: 'planner_turn_started', turnId: 't1', prompt: GOAL, stream: 'd', seq: 1 }),
    drop: (id: string) => {
      const was = sockets.get(id);
      sockets.delete(id);
      was?.({ kind: 'closed', code: 1006, reason: '' });
    },
    connected: () => { for (const listener of [...statuses]) listener({ state: 'connected' }); },
    held: () => seen.flatMap((m) => (m.type === 'heldPrompts' ? [m.prompts.map((p) => p.text)] : [])).at(-1),
    givenBack: () => seen.flatMap((m) => (m.type === 'promptUnsent' ? [m.text] : [])),
    sent: () => calls.flatMap((c) => (c.route === 'plans.queueMessage' || c.route === 'plans.converseMessage'
      ? [{ to: c.params?.sessionId, message: (c.body as { message: string }).message }] : [])),
  };
}

describe('what is typed while the first turn of a new session loses the connection', () => {
  async function phoneLosesFirstTurn({ turnSeen = true } = {}) {
    const w = newSession({ startOnce: true });
    w.hold('plans.converseStart N');
    const started = w.host.handle({ type: 'sendMessage', text: GOAL, typed: true });
    await settle();
    w.greet('N');
    if (turnSeen) w.turnStarts('N');
    await w.host.handle({ type: 'holdPrompt', text: 'Also add tests' });
    await w.host.handle({ type: 'holdPrompt', text: 'And a changelog' });
    expect(w.held()).toEqual(['Also add tests', 'And a changelog']);
    w.drop('N');
    w.answer('plans.converseStart N', { ok: false, error: 'The connection ended.', lost: 'unanswered' });
    await settle();
    return { ...w, started };
  }

  /** The first turn failed with no answer, and the next send is asking for the session the daemon kept. */
  async function desktopSendsAgain() {
    const w = newSession();
    w.hold('plans.converseStart N');
    const first = w.host.handle({ type: 'sendMessage', text: GOAL, typed: true });
    await settle();
    w.answer('plans.converseStart N', { ok: false, error: 'The daemon stopped.' });
    await first;
    w.hold('sessions.load N');
    const second = w.host.handle({ type: 'sendMessage', text: 'Go on', typed: true });
    await settle();
    await w.host.handle({ type: 'holdPrompt', text: 'Also add tests' });
    expect(w.held()).toEqual(['Also add tests']);
    return { ...w, second };
  }

  it('comes back to the composer, once and in the order typed, when the session is there again', async () => {
    const w = await phoneLosesFirstTurn();
    w.connected();
    await settle();
    w.greet('N');
    await w.started;
    await settle();
    expect(w.givenBack()).toEqual(['Also add tests\nAnd a changelog']);
    expect(w.held()).toEqual([]);
    expect(w.sent()).toEqual([]);
  });

  it('goes to no other session opened before the first is drawn again', async () => {
    const w = await phoneLosesFirstTurn();
    w.connected();
    await settle();
    // Followed again, and not drawn yet.
    expect(w.held()).toEqual(['Also add tests', 'And a changelog']);
    await w.host.open('B');
    w.greet('B');
    await w.started;
    await settle();
    expect(w.givenBack()).toEqual([]);
    expect(w.sent()).toEqual([]);
  });

  it('comes back when it was typed while the next send looks for the session the daemon kept', async () => {
    const w = await desktopSendsAgain();
    w.hold('plans.converseMessage N');
    w.answer('sessions.load N', KEPT);
    await settle();
    // Followed again, and not drawn yet: this one is held too.
    await w.host.handle({ type: 'holdPrompt', text: 'And a changelog' });
    w.greet('N');
    await settle();
    w.answer('plans.converseMessage N', { ok: true, status: 200, data: { ok: true, plan: PLAN } });
    await w.second;
    await settle();
    expect(w.givenBack()).toEqual(['Also add tests\nAnd a changelog']);
    expect(w.held()).toEqual([]);
    expect(w.sent()).toEqual([{ to: 'N', message: 'Go on' }]);
  });

  it('goes once, after the next send, when that is answered before the session is drawn', async () => {
    const w = await desktopSendsAgain();
    w.answer('sessions.load N', KEPT);
    await w.second;
    w.greet('N');
    await settle();
    expect(w.sent().map((s) => s.message)).toEqual(['Go on', 'Also add tests']);
    expect(w.givenBack()).toEqual([]);
  });

  it('comes back behind the next send when that is refused before the session is drawn', async () => {
    const w = await desktopSendsAgain();
    w.answers('plans.converseMessage N', { ok: false, status: 409, error: 'no', data: { error: 'no', code: 'planner_not_ready' } });
    w.answer('sessions.load N', KEPT);
    await w.second;
    w.greet('N');
    await settle();
    expect(w.givenBack()).toEqual(['Go on\nAlso add tests']);
  });

  it.each([false, true])('comes back when typed after the session is followed again and before it is drawn (dropped again: %s)', async (again) => {
    const w = await phoneLosesFirstTurn({ turnSeen: false });
    w.connected();
    await settle();
    if (again) w.drop('N');
    await w.host.handle({ type: 'holdPrompt', text: 'Then a release' });
    if (again) w.connected();
    await settle();
    w.greet('N');
    await w.started;
    await settle();
    expect(w.givenBack()).toEqual(['Also add tests\nAnd a changelog\nThen a release']);
    expect(w.held()).toEqual([]);
    expect(w.sent()).toEqual([]);
  });

  it('comes back when the session cannot be read again', async () => {
    const w = await phoneLosesFirstTurn({ turnSeen: false });
    w.answers('sessions.load N', { ok: false, status: 500, error: 'no', data: { error: 'no' } });
    w.greet('N');
    await w.started;
    await settle();
    expect(w.givenBack()).toEqual(['Also add tests\nAnd a changelog']);
    expect(w.sent()).toEqual([]);
  });
});
