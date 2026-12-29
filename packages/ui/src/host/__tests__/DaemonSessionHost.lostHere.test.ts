import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTask, RUN_SETTINGS_DEFAULTS, type DaemonRouteId, type SurfacePlan } from '@ordewell/core';
import type { HostToWebview } from '../../protocol';
import { DaemonSessionHost } from '../DaemonSessionHost';
import type { DaemonCallResult, DaemonTransport, StreamEvent } from '../daemonTransport';
import type { HostEnv } from '../hostEnv';

/*
 * A daemon on this computer that a call was lost to (the desktop app): it is
 * asked what became of the call, for a bounded time, and the person reads
 * what it says. Nothing is ever sent a second time by itself.
 */

const PLAN: SurfacePlan = {
  tasks: [{ ...createTask({ id: 't1', order: 1, title: 'Parse the config' }), subtasks: [] }],
  generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'],
};
const SENTENCE = 'It broke, so this may or may not have been done.';
const UNANSWERED: DaemonCallResult = { ok: false, error: SENTENCE, lost: 'unanswered' };
const HANDOFF = { files: [], repos: [] };
const user = (content: string) => ({ role: 'user', content, timestamp: '2026-01-01T00:00:00.000Z' });
const planner = (content: string) => ({ ...user(content), role: 'assistant' });
const ok = (data: unknown): DaemonCallResult => ({ ok: true, status: 200, data });

function daemon() {
  const calls: DaemonRouteId[] = [];
  const held = { exists: true, openingLooks: 0, history: [] as unknown[], more: {} as Record<string, unknown>, run: null as Record<string, unknown> | null };
  const answers = new Map<DaemonRouteId, DaemonCallResult>([['settings.get', ok({ run: RUN_SETTINGS_DEFAULTS })]]);
  let away = false;
  const plan = () => ({ ...PLAN, conversationHistory: held.history });
  const view = () => ({ tasks: PLAN.tasks, runMerge: null, handoff: null, mergeResult: null, ...held.run });
  const transport: DaemonTransport = {
    call: async (route) => {
      calls.push(route);
      if (answers.has(route)) return answers.get(route)!;
      if (route === 'sessions.load' && held.openingLooks > 0) {
        held.openingLooks -= 1;
        return { ok: false, status: 404, error: 'Session not found', data: { error: 'Session not found', code: 'session_not_found', opening: true } };
      }
      if (!held.exists && (route === 'sessions.load' || route === 'sessions.get')) return { ok: false, status: 404, error: 'Session not found', data: { error: 'Session not found', code: 'session_not_found' } };
      if (route === 'sessions.load') return ok({ ok: true, goal: 'Ship it', plan: plan(), ...held.more });
      if (route === 'sessions.get') return ok({ meta: { id: 's1', goal: 'Ship it' }, conversation: { conversationHistory: held.history }, plan: plan(), run: view() });
      return ok({ ok: true });
    },
    subscribe: (id, listener: (event: StreamEvent) => void) => {
      let open = !away;
      if (open) queueMicrotask(() => {
        if (!open) return;
        listener({ kind: 'frame', frame: { type: 'connected', sessionId: id } });
        listener({ kind: 'frame', frame: { type: 'run_snapshot', sessionId: id, view: view(), stream: 'd1', seq: 0 } });
      });
      return () => { open = false; };
    },
    status: async () => ({ state: away ? 'reconnecting' : 'connected' }),
    onStatus: () => () => undefined,
    join: async () => ({ ok: false, reason: 'no-host', message: '' }),
    leave: async () => undefined,
  };
  return { transport, held, answers, count: (route: DaemonRouteId) => calls.filter((r) => r === route).length, leave: () => { away = true; } };
}

const hosts: DaemonSessionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.release(); });

function hostOver(d: ReturnType<typeof daemon>, confirm: HostEnv['confirm'] = async () => null) {
  const env: HostEnv = {
    surface: 'desktop', appName: 'the test host', confirm, askForKey: async () => null,
    openLogin: async () => { throw new Error('none'); }, openExternal: vi.fn(), storage: { get: () => null, set: () => undefined }, onFocus: () => () => undefined,
  };
  const host = new DaemonSessionHost('/work', d.transport, env, { lostWaitMs: 200, sleep: async () => undefined });
  hosts.push(host);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((msg) => seen.push(msg));
  const errors = () => seen.flatMap((m) => (m.type === 'showError' ? [m] : []));
  const returned = () => seen.flatMap((m) => (m.type === 'promptUnsent' ? [m.text] : []));
  return { host, errors, returned };
}

async function opened(d: ReturnType<typeof daemon>, confirm?: HostEnv['confirm']) {
  const shown = hostOver(d, confirm);
  await shown.host.open('s1');
  await vi.waitFor(() => expect(shown.host.getSnapshot().conversation).toBe('drawn'));
  return shown;
}

describe('a message whose answer was lost', () => {
  it('is said to be unsent, and is back in the composer, once the daemon says it does not have it', async () => {
    const d = daemon();
    const { host, errors, returned } = await opened(d);
    d.answers.set('plans.converseMessage', UNANSWERED);
    await host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    expect(returned()).toEqual(['Add a test']);
    expect(errors()).toEqual([{ type: 'showError', code: 'connection_lost', error: expect.stringMatching(/was not sent\. It is back in the message box/) }]);
    expect(d.count('plans.converseMessage')).toBe(1);
  });

  it('needs no word when the daemon has it and answered it', async () => {
    const d = daemon();
    const { host, errors, returned } = await opened(d);
    d.answers.set('plans.converseMessage', UNANSWERED);
    d.held.history = [user('Add a test'), planner('Added.')];
    await host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    expect(returned()).toEqual([]);
    expect(errors()).toEqual([]);
  });

  it('is said to wait when its turn went with a daemon that stopped', async () => {
    const d = daemon();
    const { host, errors, returned } = await opened(d);
    d.answers.set('plans.converseMessage', UNANSWERED);
    d.held.history = [user('Add a test')];
    await host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    expect(returned()).toEqual([]);
    expect(errors()).toEqual([{ type: 'showError', code: 'connection_lost', error: expect.stringMatching(/Your message is kept/) }]);
  });

  it('goes back to the composer unsettled when the daemon does not come back in time', async () => {
    const d = daemon();
    const { host, errors, returned } = await opened(d);
    d.answers.set('plans.converseMessage', UNANSWERED);
    d.leave();
    await host.handle({ type: 'sendMessage', text: 'Add a test', typed: true });
    expect(returned()).toEqual(['Add a test']);
    expect(errors()).toEqual([{ type: 'showError', code: 'connection_lost', mayBeDone: true, error: SENTENCE }]);
  });
});

describe('a first message whose answer was lost', () => {
  it('is followed when the daemon has its session, and starts none beside it', async () => {
    const d = daemon();
    const { host, errors, returned } = hostOver(d);
    d.answers.set('plans.converseStart', UNANSWERED);
    d.held.history = [user('Ship it'), planner('What first?')];
    await host.handle({ type: 'sendMessage', text: 'Ship it', typed: true });
    expect(returned()).toEqual([]);
    expect(errors()).toEqual([]);
    expect(host.getSnapshot().goal).toBe('Ship it');
    expect(d.count('plans.converseStart')).toBe(1);
  });

  it('is waited for while the daemon has it and is yet to open its session', async () => {
    const d = daemon();
    d.held.openingLooks = 3;
    const { host, errors, returned } = hostOver(d);
    d.answers.set('plans.converseStart', UNANSWERED);
    d.held.history = [user('Ship it'), planner('What first?')];
    await host.handle({ type: 'sendMessage', text: 'Ship it', typed: true });
    expect(returned()).toEqual([]);
    expect(errors()).toEqual([]);
    expect(d.count('plans.converseStart')).toBe(1);
    expect(host.getSnapshot().goal).toBe('Ship it');
  });

  it('is back in the composer when the daemon has none, and asks for it again before the next start', async () => {
    const d = daemon();
    d.held.exists = false;
    const { host, errors, returned } = hostOver(d);
    d.answers.set('plans.converseStart', UNANSWERED);
    await host.handle({ type: 'sendMessage', text: 'Ship it', typed: true });
    expect(returned()).toEqual(['Ship it']);
    expect(errors()).toEqual([expect.objectContaining({ code: 'connection_lost', error: expect.stringMatching(/was not sent/) })]);

    d.held.exists = true;
    await host.handle({ type: 'sendMessage', text: 'Ship it, please', typed: true });
    expect(d.count('plans.converseStart')).toBe(1);
    expect(d.count('plans.converseMessage')).toBe(1);
  });
});

describe('what is typed while a lost message is looked for', () => {
  /** The message is out and lost, and the look for it waits at its first read of the session. */
  async function looking(text: string, first: boolean) {
    const d = daemon();
    const w = first ? hostOver(d) : await opened(d);
    d.held.history = [user(text), planner('What next?')];
    d.answers.set(first ? 'plans.converseStart' : 'plans.converseMessage', UNANSWERED);
    const call = d.transport.call;
    let read!: () => void;
    const reached = new Promise<void>((resolve) => {
      d.transport.call = async (route, params, body) => {
        if (route === 'sessions.load') await new Promise<void>((go) => { read = go; resolve(); });
        return call(route, params, body);
      };
    });
    const sent = w.host.handle({ type: 'sendMessage', text, typed: true });
    await reached;
    d.transport.call = call;
    return { ...w, d, sent, read };
  }

  it.each([['a first message', true], ['a later message', false]])('comes back once, and is not sent, with %s', async (_what, first) => {
    const { host, returned, errors, d, sent, read } = await looking('Ship it', first);
    await host.handle({ type: 'holdPrompt', text: 'Also add tests' });
    read();
    await sent;
    expect(returned()).toEqual(['Also add tests']);
    expect(errors()).toEqual([]);
    expect(d.count('plans.converseStart') + d.count('plans.converseMessage')).toBe(1);
    expect(d.count('plans.queueMessage')).toBe(0);
  });
});

describe('an answer to a blocked run that was lost', () => {
  it('is said once, as one that may have been taken', async () => {
    const d = daemon();
    d.answers.set('plans.isolationRunWithout', UNANSWERED);
    let blocked!: (event: StreamEvent) => void;
    const subscribe = d.transport.subscribe;
    d.transport.subscribe = (id, listener) => { if (id === 's1') blocked = listener; return subscribe(id, listener); };
    let choose!: (choice: string) => void;
    const { host, errors } = await opened(d, () => new Promise((resolve) => { choose = resolve; }));
    blocked({ kind: 'frame', frame: { type: 'isolation_blocked', sessionId: 's1', reason: 'dirty', message: 'Uncommitted changes', stream: 'd1', seq: 1 } });
    await vi.waitFor(() => expect(choose).toBeTypeOf('function'));
    await host.open('s2');
    choose('shared_root');
    await vi.waitFor(() => expect(d.count('plans.isolationRunWithout')).toBe(1));
    expect(errors()).toEqual([]);
    await host.open('s1');
    await vi.waitFor(() => expect(errors()).toEqual([{ type: 'showError', code: 'connection_lost', mayBeDone: true, error: SENTENCE }]));
  });
});

describe('a run whose start was not answered', () => {
  it('is left to run when the daemon says it goes', async () => {
    const d = daemon();
    const { host, errors } = await opened(d);
    d.answers.set('plans.execute', UNANSWERED);
    // The plan stays approved while its run lasts.
    d.held.run = { activity: { starting: true, running: false, scheduled: false, resumable: false, advancesOnItsOwn: true } };
    await host.handle({ type: 'sendSystemCommand', command: 'executePlan' });
    expect(errors()).toEqual([]);
    expect(d.count('plans.execute')).toBe(1);
  });

  it('is said not to go when it does not, and is not started by itself', async () => {
    const d = daemon();
    const { host, errors } = await opened(d);
    d.answers.set('plans.execute', UNANSWERED);
    await host.handle({ type: 'sendSystemCommand', command: 'executePlan' });
    expect(errors()).toEqual([{ type: 'showError', code: 'connection_lost', error: expect.stringMatching(/not going now\. Start it again/) }]);
    expect(d.count('plans.execute')).toBe(1);
  });
});

describe('a merge whose answer was lost', () => {
  it('counts as done when the run has nothing left to hand over', async () => {
    const d = daemon();
    d.held.run = { handoff: HANDOFF };
    const { host, errors } = await opened(d);
    d.answers.set('plans.isolationMerge', UNANSWERED);
    d.held.run = null;
    expect(await host.mergeConfirmed()).toBe(true);
    expect(errors()).toEqual([]);
    expect(d.count('plans.isolationMerge')).toBe(1);
  });

  it('says that it may be done when the run still has its work', async () => {
    const d = daemon();
    d.held.run = { handoff: HANDOFF };
    const { host, errors } = await opened(d);
    d.answers.set('plans.isolationMerge', UNANSWERED);
    expect(await host.mergeConfirmed()).toBe(false);
    expect(errors()).toEqual([{ type: 'showError', code: 'connection_lost', mayBeDone: true, error: SENTENCE }]);
    expect(d.count('plans.isolationMerge')).toBe(1);
  });
});
