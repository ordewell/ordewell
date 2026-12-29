import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdoptSessionResponse, RunTask, SessionChatPart, SessionPlanPart, SessionTaskPart, SurfaceTask } from '@ordewell/core';
import { EMPTY_RUN, outlineTask, planRows, reduceRun } from '@ordewell/core/plan-utils';
import { DaemonSessionHost } from '../DaemonSessionHost';
import type { DaemonCallResult, DaemonTransport, StreamEvent } from '../daemonTransport';
import type { HostEnv } from '../hostEnv';

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await new Promise((resolve) => { setTimeout(resolve, 0); }); };

interface Entry { role: 'user' | 'assistant'; content: string; timestamp: string; kind?: string; checkpoint?: unknown }

/**
 * A computer that holds one session and numbers what it tells, as the daemon
 * does. Its answers and its socket are two roads: each is let through when the
 * test says so, so either can come first.
 */
function computer({ knowsParts = true, knowsPages = true, page = Infinity, stream = 'd1', tasks = ['t1', 't2'] } = {}) {
  const session = {
    stream, seq: 0, history: [] as Entry[], steps: [] as unknown[],
    tasks: tasks.map((id, i) => ({ id, order: i + 1, title: `Task ${id}`, type: 'ai', status: 'pending', description: '', dependencies: [], subtasks: [], assignedRunner: 'codex', prompt: `Do ${id}` })) as unknown as SurfaceTask[],
    turn: undefined as undefined | { turnId: string; frames: unknown[]; transcriptFrom?: number }, escalations: [] as unknown[], reading: 1, changed: new Map<string, number>(),
  };
  const sockets = new Set<(event: StreamEvent) => void>();
  const asked: Record<string, string>[] = [];
  const statusListeners = new Set<(status: { state: string }) => void>();
  let connected = true;
  /** Answers on their way, while the test holds them. */
  let holding = false;
  const onTheWay: { part: string | undefined; go: () => void }[] = [];

  const run = () => ({ ...reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan: { tasks: session.tasks, taskNumbers: {}, runners: [], generatedAt: '', lastUpdated: '', status: 'approved' } as never }), escalations: session.escalations as never });
  const position = () => ({ stream: session.stream, seq: session.seq });
  const plan = { status: 'approved', runners: ['codex'], generatedAt: '', lastUpdated: '' };
  const load = (params: Record<string, string>): AdoptSessionResponse | SessionChatPart | SessionPlanPart | SessionTaskPart => {
    const { part, since, after, before } = params;
    const history = session.turn?.transcriptFrom === undefined ? session.history : session.history.slice(0, session.turn.transcriptFrom);
    const turn = session.turn ? { plannerTurnId: session.turn.turnId, plannerTurn: { turnId: session.turn.turnId, frames: [...session.turn.frames] } } : {};
    if (!knowsParts || part === undefined) {
      return JSON.parse(JSON.stringify({ ok: true, goal: 'Ship it', plan: { ...plan, tasks: session.tasks, conversationHistory: session.history, researchLog: [] }, run: run(), ...turn, position: position() })) as AdoptSessionResponse;
    }
    if (part === 'chat') {
      const head = { ok: true, part: 'chat', goal: 'Ship it', position: position() } as const;
      if (since === `${session.stream}.${session.seq}`) return { ...head, unchanged: true };
      if (knowsPages && before !== undefined) {
        const older = history.filter(({ timestamp }) => timestamp < before);
        const from = Math.max(older.length - page, 0);
        return JSON.parse(JSON.stringify({ ...head, before, conversation: { conversationHistory: older.slice(from), researchLog: [] }, ...(from > 0 ? { earlier: older[from]!.timestamp } : {}) })) as SessionChatPart;
      }
      const from = after === undefined || !history.some(({ timestamp }) => timestamp === after) ? Math.max(history.length - page, 0) : undefined;
      return JSON.parse(JSON.stringify({
        ...head, conversation: { conversationHistory: from === undefined ? history.filter(({ timestamp }) => timestamp >= after!) : history.slice(from), researchLog: [] }, ...(from === undefined ? { joins: after } : from > 0 ? { earlier: history[from]!.timestamp } : {}), ...turn,
        approvals: [], run: { activity: EMPTY_RUN.activity, escalations: session.escalations }, progress: { done: 0, total: session.tasks.length },
      })) as SessionChatPart;
    }
    const longOf = (task: SurfaceTask): string => JSON.stringify(outlineTask(task).left ?? '');
    if (part === 'task') {
      const task = session.tasks.find(({ id }) => id === params.task);
      return JSON.parse(JSON.stringify({ ok: true, part: 'task', position: position(), ...(task ? { task, long: longOf(task) } : {}) })) as SessionTaskPart;
    }
    const { tasks: runTasks, ...rest } = run();
    const base = since?.startsWith(`${session.stream}.`) ? Number(since.split('.')[1]) : undefined;
    const rows = planRows(session.tasks, runTasks)!.filter(({ task }) => base === undefined || (session.changed.get(task.id) ?? 0) > base)
      .map((row) => { const { task, left } = outlineTask(row.task); return params.light === '1' && knowsPages && left !== undefined ? { ...row, task, long: longOf(row.task) } : row; });
    return JSON.parse(JSON.stringify({ ok: true, part: 'plan', position: position(), reading: `${session.stream}.${session.reading}`, ...(base === undefined ? {} : { since }), order: session.tasks.map(({ id }) => id), rows, plan, run: rest })) as SessionPlanPart;
  };

  const transport: DaemonTransport = {
    call: async (route, params = {}): Promise<DaemonCallResult> => {
      if (route !== 'sessions.load') return { ok: true, status: 200, data: route === 'settings.get' ? {} : { ok: true, skills: [], runners: [], children: [] } };
      asked.push({ ...params });
      if (!connected) return { ok: false, error: 'The computer is not connected.', lost: 'not-made' };
      // Read when it reaches the computer, which is when it was asked; it is the answer that takes its time.
      const data = load(params as Record<string, string>);
      if (!holding) return { ok: true, status: 200, data };
      return new Promise((resolve) => { onTheWay.push({ part: params.part, go: () => resolve(connected ? { ok: true, status: 200, data } : { ok: false, error: 'It broke.', lost: 'unanswered' }) }); });
    },
    subscribe: (id, listener) => {
      if (id !== 's1') return () => undefined;
      if (!connected) { queueMicrotask(() => listener({ kind: 'closed', code: 1006, reason: 'away' })); return () => undefined; }
      sockets.add(listener);
      const greeting = [knowsParts ? { type: 'connected', sessionId: 's1', ...position() } : { type: 'connected', sessionId: 's1' }, ...(knowsParts ? [] : [{ type: 'run_snapshot', sessionId: 's1', view: run(), approvals: [], ...position() }])];
      queueMicrotask(() => { if (sockets.has(listener)) for (const frame of greeting) listener({ kind: 'frame', frame: JSON.parse(JSON.stringify(frame)) }); });
      return () => { sockets.delete(listener); };
    },
    status: async () => ({ state: connected ? 'connected' : 'away' }),
    onStatus: (listener) => { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
    join: async () => ({ ok: false, reason: 'no-host', message: '' }),
    leave: async () => undefined,
  };
  /** Tells every socket something, numbered. */
  const tell = (message: Record<string, unknown>) => {
    session.seq += 1;
    const frame = JSON.parse(JSON.stringify({ ...message, ...position() })) as unknown;
    for (const socket of [...sockets]) socket({ kind: 'frame', frame });
  };
  const change = (id: string, to: Partial<SurfaceTask>) => {
    Object.assign(session.tasks.find((task) => task.id === id)!, to);
    session.reading += 1;
    session.changed.set(id, session.reading);
  };
  return {
    session, asked, transport, tell,
    say: (role: Entry['role'], content: string) => {
      const entry = { role, content, timestamp: at(session.history.length) };
      session.history.push(entry);
      return entry;
    },
    /** A planner's whole reply: its turn, its words as they stream and as they land. */
    reply: (turnId: string, content: string) => {
      tell({ type: 'planner_turn_started', turnId });
      tell({ type: 'planner_text_delta', turnId, segmentId: `${turnId}-s`, text: content });
      const timestamp = at(session.history.length);
      session.history.push({ role: 'assistant', content, timestamp });
      tell({ type: 'planner_message', turnId, content, timestamp, runs: [{ text: content, startedAt: timestamp, segmentId: `${turnId}-s` }] });
      tell({ type: 'planner_turn_ended', turnId, outcome: 'message' });
    },
    status: (id: string, status: string) => {
      change(id, { status } as never);
      tell({ type: 'status_update', tasks: [{ id, status, verdict: null }], escalations: session.escalations });
    },
    change,
    hold: () => { holding = true; },
    /** Lets the oldest answer of that part through. */
    pass: async (part?: string) => {
      const i = onTheWay.findIndex((one) => part === undefined || one.part === part);
      if (i < 0) throw new Error(`no ${part ?? 'answer'} on its way`);
      onTheWay.splice(i, 1)[0]!.go();
      await flush();
    },
    release: async () => { holding = false; for (const one of onTheWay.splice(0)) one.go(); await flush(); },
    drop: () => { connected = false; for (const listener of [...statusListeners]) listener({ state: 'away' }); const was = [...sockets]; sockets.clear(); for (const socket of was) socket({ kind: 'closed', code: 1006, reason: 'broke' }); },
    restore: async () => { connected = true; for (const listener of [...statusListeners]) listener({ state: 'connected' }); await flush(); },
    sockets,
  };
}

const ENV = {
  surface: 'phone', appName: 'test', confirm: async () => null, askForKey: async () => null, openLogin: async () => undefined, openExternal: () => undefined, storage: { get: () => null, set: () => undefined }, onFocus: () => () => undefined,
} as unknown as HostEnv;
const hosts: DaemonSessionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.release(); });

function hostOn(there: ReturnType<typeof computer>): DaemonSessionHost {
  const host = new DaemonSessionHost('/w', there.transport, ENV, { tellRestored: false, rereadOnRejoin: true, inParts: true });
  hosts.push(host);
  return host;
}
/** The words on the screen, top to bottom, as a chat that mounts now is given them. */
function words(host: DaemonSessionHost): string[] {
  const { order, byId } = host.getSnapshot().state.conversation;
  return order.flatMap((id) => { const block = byId[id]; return block?.type === 'message' ? [block.text] : []; });
}
const statuses = (host: DaemonSessionHost): string[] => host.getSnapshot().state.run.tasks.map((task: RunTask) => `${task.id}:${task.status}`);
const parts = ({ asked }: ReturnType<typeof computer>): (string | undefined)[] => asked.map(({ part }) => part);

describe('opening a session in parts', () => {
  it('draws the chat and what waits for the person before the plan is there, and asks for each once', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    there.say('assistant', 'On it.');
    there.session.escalations = [{ id: 'e1', kind: 'failed', task: { id: 't1', ref: '#1', title: 'Task t1' }, reason: 'It failed.', options: [] }];
    there.hold();
    const host = hostOn(there);
    void host.open('s1');
    await flush();
    await there.pass('chat');

    expect(words(host)).toEqual(['Ship it', 'On it.']);
    expect(host.getSnapshot()).toMatchObject({ conversation: 'drawn', planRead: 'loading', goal: 'Ship it', progress: { done: 0, total: 2 } });
    expect(host.getSnapshot().state.run.escalations).toHaveLength(1);
    expect(host.getSnapshot().state.plan).toBeNull();

    await there.pass('plan');
    expect(host.getSnapshot().planRead).toBeUndefined();
    expect(host.getSnapshot().state.plan?.tasks.map(({ id }) => id)).toEqual(['t1', 't2']);
    expect(statuses(host)).toEqual(['t1:pending', 't2:pending']);
    expect(parts(there)).toEqual(['chat', 'plan']);
  });

  it('tells a chat that is drawn before the plan is there that nobody knows of a run yet, and no later one', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    there.hold();
    const host = hostOn(there);
    void host.open('s1');
    await flush();
    await there.pass('chat');
    const first = (): unknown => { const told: unknown[] = []; const port = host.port('conversation'); const off = port.subscribe((msg) => told.push(msg)); port.post({ type: 'ready' }); off(); return told[0]; };
    expect(first()).toEqual({ type: 'restoreChat', loading: true });
    await there.pass('plan');
    expect(first()).not.toMatchObject({ type: 'restoreChat' });
    expect(host.getSnapshot().state.sessionLoading).toBe(false);
  });

  it('loses and doubles nothing that is said between the read and the socket', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    there.hold();
    const host = hostOn(there);
    // The socket is slower than the read: it begins after this was said.
    const { subscribe } = there.transport;
    let late: (() => void) | undefined;
    there.transport.subscribe = (id, listener) => { let off = (): void => undefined; if (id !== 's1') return off; late = () => { off = subscribe(id, listener); }; return () => off(); };
    void host.open('s1');
    await flush();
    there.reply('turn-1', 'Said before the socket was there.');
    late!();
    await flush();
    await there.release();

    expect(words(host)).toEqual(['Ship it', 'Said before the socket was there.']);
    there.reply('turn-2', 'And after.');
    await flush();
    expect(words(host)).toEqual(['Ship it', 'Said before the socket was there.', 'And after.']);
  });

  it('loses and doubles nothing that is said while the chat is on its way', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    there.hold();
    const host = hostOn(there);
    void host.open('s1');
    await flush();
    there.reply('turn-1', 'While it was on its way.');
    await flush();
    await there.release();
    expect(words(host)).toEqual(['Ship it', 'While it was on its way.']);
    expect(parts(there)).toEqual(['chat', 'plan']);
  });

  it('joins a turn that runs: what it said so far, then the rest as it comes', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    there.session.turn = { turnId: 'turn-1', transcriptFrom: 1, frames: [{ type: 'planner_turn_started', turnId: 'turn-1' }, { type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'Half ' }] };
    there.say('assistant', 'written in mid-turn, which the turn itself draws');
    const host = hostOn(there);
    await host.open('s1');
    await flush();
    expect(host.getSnapshot().state.isResearchActive).toBe(true);
    there.tell({ type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'and whole.' });
    there.tell({ type: 'planner_message', turnId: 'turn-1', content: 'Half and whole.', timestamp: at(9), runs: [{ text: 'Half and whole.', startedAt: at(9), segmentId: 's' }] });
    there.tell({ type: 'planner_turn_ended', turnId: 'turn-1', outcome: 'message' });
    await vi.waitFor(() => expect(words(host)).toEqual(['Ship it', 'Half and whole.']));
    expect(host.getSnapshot().state.isResearchActive).toBe(false);
  });

  it('shows the run as it stands when a task moves on while the plan is on its way, either road first', async () => {
    const there = computer();
    there.hold();
    const host = hostOn(there);
    void host.open('s1');
    await flush();
    await there.pass('chat');
    // Told after the plan was read, and heard before it: the read alone would undo it.
    there.status('t1', 'in_progress');
    await flush();
    await there.pass('plan');
    expect(statuses(host)).toEqual(['t1:in_progress', 't2:pending']);

    there.status('t1', 'completed');
    await there.release();
    await flush();
    expect(statuses(host)).toEqual(['t1:completed', 't2:pending']);
  });

  it('waits with a plan that is ahead of the socket until the socket has told as much', async () => {
    const there = computer();
    const host = hostOn(there);
    const { subscribe } = there.transport;
    const behind: (() => void)[] = [];
    let slow = false;
    there.transport.subscribe = (id, listener) => subscribe(id, (event) => { if (slow) behind.push(() => listener(event)); else listener(event); });
    there.hold();
    void host.open('s1');
    await flush();
    slow = true;
    // Told, and read by the plan asked for right after, but the socket's road is slow.
    there.status('t1', 'in_progress');
    there.status('t1', 'completed');
    await there.pass('chat');
    await there.pass('plan');
    expect(host.getSnapshot().planRead).toBe('loading');
    for (const go of behind.splice(0)) go();
    slow = false;
    await there.release();
    expect(host.getSnapshot().planRead).toBeUndefined();
    expect(statuses(host)).toEqual(['t1:completed', 't2:pending']);
  });

  it('tells how a run stopped that ended before its tasks were there, with the run\'s own numbers', async () => {
    const there = computer();
    there.change('t1', { status: 'completed' } as never);
    there.hold();
    const host = hostOn(there);
    void host.open('s1');
    await flush();
    await there.pass('chat');
    there.tell({ type: 'execution_stopped' });
    await flush();
    await there.release();
    await vi.waitFor(() => expect(words(host)).toEqual(['Execution stopped: 1/2 tasks complete.']));
  });

  it('says so when the plan did not come, and reads it again when asked', async () => {
    const there = computer();
    const { call } = there.transport;
    let broken = true;
    there.transport.call = async (route, params, body) => (broken && params?.part === 'plan' ? { ok: false, error: 'It is too large.', lost: 'unanswered' } : call(route, params, body));
    const host = hostOn(there);
    await host.open('s1');
    await flush();
    expect(host.getSnapshot()).toMatchObject({ conversation: 'drawn', planRead: 'lost' });
    broken = false;
    host.readPlanAgain();
    await flush();
    expect(host.getSnapshot().planRead).toBeUndefined();
    expect(host.getSnapshot().state.plan?.tasks).toHaveLength(2);
  });
});

describe('a session read in parts, once it is open', () => {
  const opened = async (there = computer()) => {
    for (let i = 0; i < 40; i++) there.say(i % 2 ? 'assistant' : 'user', `Message ${i}`);
    const host = hostOn(there);
    await host.open('s1');
    await flush();
    there.asked.length = 0;
    return { there, host };
  };

  it('asks after a break only whether anything was said, and draws nothing anew when not', async () => {
    const { there, host } = await opened();
    there.reply('turn-1', 'Heard live.');
    await flush();
    const { conversation, plan } = host.getSnapshot().state;
    there.drop();
    await there.restore();

    expect(there.asked).toEqual([expect.objectContaining({ part: 'chat', since: `d1.${there.session.seq}` })]);
    expect(host.getSnapshot().state.conversation).toBe(conversation);
    expect(host.getSnapshot().state.plan).toBe(plan);
    there.reply('turn-2', 'And on.');
    await flush();
    expect(words(host).slice(-2)).toEqual(['Heard live.', 'And on.']);
  });

  it('reads after a break only what it missed, and keeps the rest, nothing lost or doubled', async () => {
    const { there, host } = await opened();
    there.reply('turn-1', 'Heard live.');
    await flush();
    there.drop();
    there.reply('turn-2', 'Missed.');
    there.status('t2', 'completed');
    await there.restore();

    const [chat, plan] = there.asked;
    expect(chat).toMatchObject({ part: 'chat', after: expect.any(String) });
    expect(plan).toMatchObject({ part: 'plan', since: 'd1.1' });
    expect(words(host)).toEqual([...Array.from({ length: 40 }, (_, i) => `Message ${i}`), 'Heard live.', 'Missed.']);
    expect(statuses(host)).toEqual(['t1:pending', 't2:completed']);
    expect(there.asked).toHaveLength(2);
  });

  it('reads it all again from a computer that was started anew', async () => {
    const { there, host } = await opened();
    there.drop();
    Object.assign(there.session, { stream: 'd2', seq: 0, reading: 1, changed: new Map() });
    there.say('user', 'Said to the new one');
    await there.restore();
    expect(words(host).at(-1)).toBe('Said to the new one');
    expect(words(host)).toHaveLength(41);
    expect(host.getSnapshot().state.plan?.tasks).toHaveLength(2);
    there.reply('turn-1', 'It goes on.');
    await flush();
    expect(words(host).at(-1)).toBe('It goes on.');
  });

  it('reads a plan that changed as the difference', async () => {
    const { there, host } = await opened();
    there.change('t1', { title: 'Renamed' } as never);
    there.tell({ type: 'task_updated', taskId: 't1', changes: { title: 'Renamed' } });
    await flush();
    expect(there.asked).toEqual([expect.objectContaining({ part: 'plan', since: 'd1.1' })]);
    expect(host.getSnapshot().state.plan?.tasks.map(({ title }) => title)).toEqual(['Renamed', 'Task t2']);
  });
});

describe('a session remembered from a moment ago', () => {
  it('is on the screen at once, and then as it stands, with only the difference read', async () => {
    const there = computer();
    for (let i = 0; i < 40; i++) there.say(i % 2 ? 'assistant' : 'user', `Message ${i}`);
    const first = hostOn(there);
    await first.open('s1');
    await flush();
    there.reply('turn-1', 'Heard live.');
    there.status('t1', 'completed');
    await flush();
    const memory = first.remember()!;
    first.release();
    there.reply('turn-2', 'While it was closed.');
    there.asked.length = 0;

    there.hold();
    const host = hostOn(there);
    expect(host.recall('s1', memory.text)).toBe(true);
    expect(words(host).slice(-2)).toEqual(['Message 39', 'Heard live.']);
    expect(host.getSnapshot()).toMatchObject({ sessionId: 's1', goal: 'Ship it', conversation: 'drawn' });
    expect(host.getSnapshot().planRead).toBeUndefined();
    expect(statuses(host)).toEqual(['t1:completed', 't2:pending']);

    await flush();
    // What the app may ask ahead of the page is what the page then asks.
    expect(there.asked[0]).toMatchObject(memory.ask);
    await there.release();
    expect(words(host)).toEqual([...Array.from({ length: 40 }, (_, i) => `Message ${i}`), 'Heard live.', 'While it was closed.']);
    expect(there.asked.map(({ part, since }) => [part, since !== undefined])).toEqual([['chat', true], ['plan', true]]);
  });

  it('asks one small question when nothing happened since, and goes on from there', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    const first = hostOn(there);
    await first.open('s1');
    await flush();
    const memory = first.remember()!;
    first.release();
    there.asked.length = 0;
    const host = hostOn(there);
    host.recall('s1', memory.text);
    await flush();
    expect(parts(there)).toEqual(['chat']);
    there.reply('turn-1', 'It goes on.');
    await flush();
    expect(words(host)).toEqual(['Ship it', 'It goes on.']);
  });

  it('remembers a turn under way as it looked, and takes it up again from the computer', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    const first = hostOn(there);
    await first.open('s1');
    await flush();
    there.session.turn = { turnId: 'turn-1', transcriptFrom: 1, frames: [{ type: 'planner_turn_started', turnId: 'turn-1' }, { type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'Half ' }] };
    for (const frame of there.session.turn.frames) there.tell(frame as Record<string, unknown>);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    const memory = first.remember()!;
    first.release();
    const host = hostOn(there);
    host.recall('s1', memory.text);
    expect(words(host)).toEqual(['Ship it', 'Half ']);
    await flush();
    there.tell({ type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'and whole.' });
    await vi.waitFor(() => expect(words(host)).toEqual(['Ship it', 'Half and whole.']));
    expect(host.getSnapshot().state.isResearchActive).toBe(true);
  });

  it('takes no memory it cannot read, nor another session\'s', async () => {
    const there = computer();
    const host = hostOn(there);
    for (const text of ['', '{', '{"v":0}', 'null', '[]']) expect(host.recall('s1', text)).toBe(false);
    await host.open('s1');
    await flush();
    const memory = host.remember()!;
    expect(hostOn(there).recall('s2', memory.text)).toBe(false);
  });
});

describe('what is not yet as the computer has it, when the connection breaks or the person leaves', () => {
  const E = { id: 'e1', kind: 'failed', task: { id: 't1', ref: '#1', title: 'Task t1' }, reason: 'It failed.', options: [] };
  const opened = async () => {
    const there = computer();
    there.say('user', 'Ship it');
    const host = hostOn(there);
    await host.open('s1');
    await flush();
    return { there, host };
  };
  const back = async (there: ReturnType<typeof computer>, host: DaemonSessionHost) => {
    const memory = host.remember()!;
    host.release();
    return async () => {
      const next = hostOn(there);
      next.recall('s1', memory.text);
      await flush();
      return next;
    };
  };
  const title = (host: DaemonSessionHost) => host.getSnapshot().state.plan?.tasks[0]?.title;
  const rename = (there: ReturnType<typeof computer>) => { there.change('t1', { title: 'Renamed' } as never); there.tell({ type: 'task_updated', taskId: 't1', changes: { title: 'Renamed' } }); };

  it('asks again for a plan whose read was lost with the connection, though nothing was said since', async () => {
    const { there, host } = await opened();
    there.hold();
    rename(there);
    await flush();
    there.drop();
    await there.release();
    await there.restore();
    expect(title(host)).toBe('Renamed');
  });

  it('asks again for a plan that was on its way when the person left', async () => {
    const { there, host } = await opened();
    there.hold();
    rename(there);
    await flush();
    const come = await back(there, host);
    await there.release();
    expect(title(await come())).toBe('Renamed');
  });

  it('shows no question that was answered while the person was away, nor a status that went back', async () => {
    const { there, host } = await opened();
    there.session.escalations = [E];
    there.status('t1', 'in_progress');
    await flush();
    const come = await back(there, host);
    there.session.escalations = [];
    there.change('t1', { status: 'pending' } as never);
    // As it was when the plan was read, so the plan's difference has no word of it.
    there.session.changed.clear();
    there.session.reading = 1;
    there.tell({ type: 'status_update', tasks: [{ id: 't1', status: 'pending', verdict: null }], escalations: [] });
    const next = await come();
    expect(next.getSnapshot().state.run.escalations).toEqual([]);
    expect(statuses(next)).toEqual(['t1:pending', 't2:pending']);
  });

  it('shows at once what stood when the person left, not what the plan was last read with', async () => {
    const { there, host } = await opened();
    there.status('t1', 'in_progress');
    await flush();
    const memory = host.remember()!;
    host.release();
    there.hold();
    const next = hostOn(there);
    next.recall('s1', memory.text);
    expect(statuses(next)).toEqual(['t1:in_progress', 't2:pending']);
  });

  it('does not show a message as sent that never arrived', async () => {
    const { there, host } = await opened();
    const { call } = there.transport;
    there.transport.call = async (route, params, body) => (route === 'plans.converseMessage' ? new Promise(() => undefined) : call(route, params, body));
    void host.handle({ type: 'sendMessage', text: 'Never arrives', typed: true } as never);
    await vi.waitFor(() => expect(words(host)).toContain('Never arrives'));
    expect(words(await (await back(there, host))())).toEqual(['Ship it']);
  });

  it('shows the rest of a reply whose Stop never arrived', async () => {
    const { there, host } = await opened();
    there.session.turn = { turnId: 'turn-1', transcriptFrom: 1, frames: [{ type: 'planner_turn_started', turnId: 'turn-1' }, { type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'Half ' }] };
    for (const frame of there.session.turn.frames) there.tell(frame as Record<string, unknown>);
    await flush();
    const { call } = there.transport;
    there.transport.call = async (route, params, body) => (route === 'plans.stopPlanning' ? { ok: false, error: 'It broke.', lost: 'unanswered' } : call(route, params, body));
    await host.handle({ type: 'stopResearch' } as never);
    there.drop();
    await there.restore();
    there.tell({ type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'and whole.' });
    await vi.waitFor(() => expect(words(host)).toEqual(['Ship it', 'Half and whole.']));
  });

  it('still says that a run stopped when the person left before its tasks were there', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    there.hold();
    const host = hostOn(there);
    void host.open('s1');
    await flush();
    await there.pass('chat');
    there.tell({ type: 'execution_stopped' });
    await flush();
    const come = await back(there, host);
    await there.release();
    const next = await come();
    await vi.waitFor(() => expect(words(next)).toEqual(['Ship it', 'Execution stopped: 0/2 tasks complete.']));
  });
});

describe('a computer that does not know the parts', () => {
  it('is read whole, and followed as before, whatever comes between', async () => {
    const there = computer({ knowsParts: false });
    there.say('user', 'Ship it');
    there.hold();
    const host = hostOn(there);
    void host.open('s1');
    await flush();
    there.reply('turn-1', 'While it was on its way.');
    await flush();
    await there.release();
    expect(words(host)).toEqual(['Ship it', 'While it was on its way.']);
    expect(host.getSnapshot().planRead).toBeUndefined();
    expect(statuses(host)).toEqual(['t1:pending', 't2:pending']);
    there.status('t1', 'completed');
    await flush();
    expect(statuses(host)).toEqual(['t1:completed', 't2:pending']);

    there.drop();
    there.reply('turn-2', 'Missed.');
    await there.restore();
    expect(words(host)).toEqual(['Ship it', 'While it was on its way.', 'Missed.']);
  });

  it('is read whole when it took the place of one that did', async () => {
    const there = computer();
    there.say('user', 'Ship it');
    const host = hostOn(there);
    await host.open('s1');
    await flush();
    there.drop();
    const older = computer({ knowsParts: false, stream: 'd0', tasks: ['t1', 't2', 't3'] });
    older.say('user', 'Ship it');
    older.say('assistant', 'From the older one.');
    Object.assign(there.transport, older.transport, { onStatus: there.transport.onStatus });
    await there.restore();
    expect(words(host)).toEqual(['Ship it', 'From the older one.']);
    expect(statuses(host)).toHaveLength(3);
  });
});

describe('reading back through a conversation', () => {
  /** A session of `n` messages, open on its newest five. */
  async function long(n = 23, more: Parameters<typeof computer>[0] = {}) {
    const there = computer({ page: 5, ...more });
    for (let i = 0; i < n; i++) there.say(i % 2 ? 'assistant' : 'user', `M${i}`);
    const host = hostOn(there);
    await host.open('s1');
    await flush();
    return { there, host };
  }
  const M = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => `M${from + i}`);
  const older = async (host: DaemonSessionHost): Promise<void> => { host.readOlder(); await flush(); };
  const ids = (host: DaemonSessionHost): readonly string[] => host.getSnapshot().state.conversation.order;

  it('lays each page before the one it follows, up to the first message, and says where it is', async () => {
    const { host, there } = await long();
    expect(words(host)).toEqual(M(18, 23));
    expect(host.getSnapshot().earlier).toBe('more');
    const shown = ids(host);
    there.hold();
    host.readOlder();
    host.readOlder();
    await flush();
    expect(host.getSnapshot().earlier).toBe('loading');
    await there.release();
    expect(words(host)).toEqual(M(13, 23));
    // What was on screen is what it was: a view keeps its place by it.
    expect(ids(host).slice(-5)).toEqual(shown);
    expect(there.asked.filter(({ before }) => before !== undefined)).toHaveLength(1);

    for (let i = 0; i < 6; i++) await older(host);
    expect(words(host)).toEqual(M(0, 23));
    expect(host.getSnapshot().earlier).toBe('start');
    expect(new Set(ids(host)).size).toBe(ids(host).length);
    expect(there.asked.filter(({ before }) => before !== undefined)).toHaveLength(4);
  });

  it('has nothing above a conversation that is all there', async () => {
    const { host, there } = await long(4);
    expect(host.getSnapshot().earlier).toBeUndefined();
    await older(host);
    expect(there.asked.filter(({ before }) => before !== undefined)).toHaveLength(0);
  });

  it('keeps its place while a reply streams, and the reply goes on', async () => {
    const { host, there } = await long();
    there.tell({ type: 'planner_turn_started', turnId: 'turn-1' });
    there.tell({ type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'Half ' });
    there.hold();
    host.readOlder();
    await flush();
    there.tell({ type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'and whole.' });
    await there.release();
    await vi.waitFor(() => expect(words(host)).toEqual([...M(13, 23), 'Half and whole.']));
    expect(host.getSnapshot().state.isResearchActive).toBe(true);
  });

  it('keeps what was read over a reconnect, joined by what was missed, and goes on from there', async () => {
    const { host, there } = await long();
    await older(host);
    there.drop();
    there.say('user', 'M23');
    there.session.seq += 1;
    await there.restore();
    expect(words(host)).toEqual(M(13, 24));
    expect(host.getSnapshot().earlier).toBe('more');
    await older(host);
    expect(words(host)).toEqual(M(8, 24));
    for (let i = 0; i < 4; i++) await older(host);
    there.drop();
    await there.restore();
    expect(words(host)).toEqual(M(0, 24));
    expect(host.getSnapshot().earlier).toBe('start');
  });

  it('says that a page did not come, and reads it when asked again or once there is a connection', async () => {
    const { host, there } = await long();
    there.hold();
    host.readOlder();
    await flush();
    there.drop();
    await there.release();
    expect(host.getSnapshot().earlier).toBe('failed');
    expect(words(host)).toEqual(M(18, 23));
    await older(host);
    expect(host.getSnapshot().earlier).toBe('failed');
    await there.restore();
    expect(host.getSnapshot().earlier).toBe('more');
    await older(host);
    expect(words(host)).toEqual(M(13, 23));
  });

  it('goes on across a compaction made while it reads', async () => {
    const { host, there } = await long();
    await older(host);
    there.tell({ type: 'planner_compaction', compaction: { id: 'c1', origin: 'ordewell', trigger: 'manual', status: 'condensed' } });
    there.session.history.push({ role: 'assistant', kind: 'compaction', content: 'In short.', timestamp: at(23), checkpoint: { id: 'c1', keptFrom: 20, trigger: 'manual' } });
    await older(host);
    expect(words(host)).toEqual(M(8, 23));
    there.drop();
    await there.restore();
    for (let i = 0; i < 3; i++) await older(host);
    expect(words(host)).toEqual(M(0, 23));
    const { order, byId } = host.getSnapshot().state.conversation;
    expect(order.filter((id) => byId[id]?.type === 'compaction')).toEqual([order.at(-1)]);
  });

  it('shows what a transcript was condensed into above its first page, not above a gap', async () => {
    const there = computer({ page: 5 });
    there.say('assistant', 'In short.');
    Object.assign(there.session.history[0]!, { kind: 'compaction' });
    for (let i = 1; i < 9; i++) there.say('user', `M${i}`);
    const { call } = there.transport;
    // The newest part always has it: an app that has no pages reads the rest by it.
    there.transport.call = async (route, params, body) => {
      const answer = await call(route, params, body);
      const data = answer.ok ? answer.data as Partial<SessionChatPart> : {};
      if (route === 'sessions.load' && data.part === 'chat' && data.before === undefined && data.earlier) data.conversation!.conversationHistory!.unshift(there.session.history[0] as never);
      return answer;
    };
    const host = hostOn(there);
    await host.open('s1');
    await flush();
    const kinds = () => { const { order, byId } = host.getSnapshot().state.conversation; return order.map((id) => byId[id]!.type); };
    expect(kinds()).not.toContain('compaction');
    await older(host);
    expect(kinds()[0]).toBe('compaction');
    expect(words(host)).toEqual(M(1, 9));
    expect(host.getSnapshot().earlier).toBe('start');
  });

  it('starts over when the conversation was taken back past what is held, and drops a page asked before that', async () => {
    const { host, there } = await long();
    await older(host);
    there.hold();
    host.readOlder();
    await flush();
    there.session.history.splice(9);
    there.session.seq += 1;
    const late = there.pass;
    there.drop();
    await there.restore();
    await there.release();
    await late().catch(() => undefined);
    expect(words(host)).toEqual(M(4, 9));
    await older(host);
    expect(words(host)).toEqual(M(0, 9));
  });

  it('goes back to the end of a session that was left while reading far up, with the rest a scroll away', async () => {
    const { host, there } = await long();
    await older(host);
    await older(host);
    const memory = host.remember()!;
    expect(memory.text).not.toContain('M12');
    host.release();
    const next = hostOn(there);
    next.recall('s1', memory.text);
    expect(words(next)).toEqual(M(18, 23));
    expect(next.getSnapshot().earlier).toBe('more');
    await flush();
    await older(next);
    expect(words(next)).toEqual(M(13, 23));
  });

  it('says where the rest is for a computer that has the parts and no pages, and asks it once', async () => {
    const { host, there } = await long(23, { knowsPages: false });
    await older(host);
    expect(words(host)).toEqual(M(18, 23));
    expect(host.getSnapshot().earlier).toBe('elsewhere');
    await older(host);
    expect(there.asked.filter(({ before }) => before !== undefined)).toHaveLength(1);
  });

  it('asks a computer for its pages again once it is another build', async () => {
    const { host, there } = await long(23, { knowsPages: false });
    await older(host);
    expect(host.getSnapshot().earlier).toBe('elsewhere');
    there.drop();
    there.session.stream = 'd2';
    await there.restore();
    expect(host.getSnapshot().earlier).toBe('more');
  });

  it('has nothing to read back for a computer without the parts, which sent all it sends', async () => {
    const { host } = await long(23, { knowsParts: false });
    expect(words(host)).toEqual(M(0, 23));
    expect(host.getSnapshot().earlier).toBeUndefined();
  });
});

describe('a task that is opened from the list', () => {
  const PROMPT = `Do it. ${'With care. '.repeat(60)}`;
  async function listed(more: Parameters<typeof computer>[0] = {}) {
    const there = computer(more);
    there.say('user', 'Ship it');
    there.session.tasks[0]!.prompt = PROMPT;
    const host = hostOn(there);
    await host.open('s1');
    await flush();
    return { there, host };
  }
  const prompt = (host: DaemonSessionHost): string | undefined => host.getSnapshot().state.plan?.tasks[0]?.prompt;

  it('is read whole then, once, and stays so while only its status moves', async () => {
    const { there, host } = await listed();
    expect(prompt(host)).toBeUndefined();
    expect(host.taskRead('t1')).toBe('loading');
    // One the list has whole is not asked for.
    expect(host.taskRead('t2')).toBeUndefined();
    host.lookAtTask('t2');
    host.lookAtTask('t1');
    host.lookAtTask('t1');
    await flush();
    expect(prompt(host)).toBe(PROMPT);
    expect(host.taskRead('t1')).toBeUndefined();
    there.status('t1', 'in_progress');
    host.refreshPlan();
    await flush();
    expect(host.getSnapshot().state.plan?.tasks[0]).toMatchObject({ status: 'in_progress', prompt: PROMPT });
    host.lookAtTask('t1');
    await flush();
    expect(there.asked.filter(({ part }) => part === 'task')).toEqual([expect.objectContaining({ task: 't1' })]);
  });

  it('is read again by itself once its long fields are others, and shows those it has until then', async () => {
    const { there, host } = await listed();
    host.lookAtTask('t1');
    await flush();
    there.change('t1', { prompt: `${PROMPT}And more.` });
    there.hold();
    host.refreshPlan();
    await flush();
    await there.pass('plan');
    expect(host.taskRead('t1')).toBeUndefined();
    expect(prompt(host)).toBe(PROMPT);
    await there.release();
    expect(prompt(host)).toBe(`${PROMPT}And more.`);

    // Nobody looks at it any more: what changes of it is read when somebody does.
    host.lookAtTask(undefined);
    there.change('t1', { prompt: `${PROMPT}And more again.` });
    host.refreshPlan();
    await flush();
    expect(there.asked.filter(({ part }) => part === 'task')).toHaveLength(2);
  });

  it('is not left out of date when its newer fields were lost with the connection and nothing else was said', async () => {
    const { there, host } = await listed();
    host.lookAtTask('t1');
    await flush();
    there.change('t1', { prompt: `${PROMPT}And more.` });
    there.hold();
    host.refreshPlan();
    await flush();
    await there.pass('plan');
    there.drop();
    await there.release();
    expect(host.taskRead('t1')).toBe('lost');
    await there.restore();
    expect(host.taskRead('t1')).toBeUndefined();
    expect(prompt(host)).toBe(`${PROMPT}And more.`);
  });

  it('arrives though the conversation started over while it was read', async () => {
    const { there, host } = await listed({ page: 1 });
    there.say('user', 'And this');
    there.hold();
    host.lookAtTask('t1');
    await flush();
    there.session.history.splice(0, 2, { role: 'user', content: 'Another', timestamp: at(50) });
    there.session.seq += 2;
    there.tell({ type: 'notice', level: 'info', message: 'x' });
    await flush();
    await there.pass('chat');
    expect(words(host)).toContain('Another');
    await there.pass('task');
    await there.release();
    expect(host.taskRead('t1')).toBeUndefined();
    expect(prompt(host)).toBe(PROMPT);
  });

  it('is still there when the session is opened again with no way to the computer', async () => {
    const { there, host } = await listed();
    host.lookAtTask('t1');
    await flush();
    const memory = host.remember()!;
    host.release();
    there.drop();
    const next = hostOn(there);
    next.recall('s1', memory.text);
    expect(next.taskRead('t1')).toBeUndefined();
    expect(prompt(next)).toBe(PROMPT);
  });

  it('says that it did not come, and reads it once there is a connection', async () => {
    const { there, host } = await listed();
    there.hold();
    host.lookAtTask('t1');
    await flush();
    there.drop();
    await there.release();
    expect(host.taskRead('t1')).toBe('lost');
    await there.restore();
    // The person is still on it.
    expect(host.taskRead('t1')).toBeUndefined();
    expect(prompt(host)).toBe(PROMPT);
  });

  it('is whole in the list of a computer that sends it so', async () => {
    const { there, host } = await listed({ knowsPages: false });
    expect(prompt(host)).toBe(PROMPT);
    expect(host.taskRead('t1')).toBeUndefined();
    host.lookAtTask('t1');
    await flush();
    expect(there.asked.some(({ part }) => part === 'task')).toBe(false);
  });
});
