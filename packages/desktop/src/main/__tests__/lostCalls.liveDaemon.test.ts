import net, { type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CliAgentAiService, OpenAiService, readDaemonToken, resetInstalledPlanner, type ConversationTurn } from '@ordewell/core';
import { DaemonSessionHost, type DaemonTransport, type HostEnv, type StreamEvent } from '@ordewell/ui/host';
import type { HostToWebview } from '@ordewell/ui/protocol';
import { buildRequest, sessionStreamPath } from '../../shared/routes';
import { DaemonProxy } from '../daemon/proxy';
import { liveDaemon, type LiveDaemon } from './liveDaemon';

/*
 * The window's session host over the app's own HTTP client, against the real
 * daemon, with a line between them that breaks at a chosen moment of a call.
 */

type Moment = 'before it is sent' | 'half sent' | 'sent, not answered' | 'half answered';
const MOMENTS: Moment[] = ['before it is sent', 'half sent', 'sent, not answered', 'half answered'];

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

/** A line to the daemon that breaks the next call whose path ends in `path`, at `moment`. */
async function brittle(to: () => number) {
  let next: { path: string; moment: Moment } | null = null;
  const seen: string[] = [];
  const sockets = new Set<Socket>();
  const server = net.createServer((client) => {
    const up = net.connect(to(), '127.0.0.1');
    for (const socket of [client, up]) { sockets.add(socket); socket.on('error', () => undefined); socket.on('close', () => sockets.delete(socket)); }
    let moment: Moment | null = null;
    const drop = (): void => { client.resetAndDestroy(); up.destroy(); };
    client.on('data', (bytes: Buffer) => {
      const line = /^([A-Z]+) ([^ ?]+)/.exec(bytes.toString('latin1'));
      if (line) seen.push(`${line[1]} ${line[2]}`);
      if (next && line?.[2]?.endsWith(next.path)) { moment = next.moment; next = null; }
      if (moment === 'before it is sent') return drop();
      if (moment === 'half sent') { up.write(bytes.subarray(0, bytes.length - 5)); setTimeout(drop, 20); return; }
      up.write(bytes);
      if (moment === 'sent, not answered') setTimeout(drop, 40);
    });
    up.on('data', (bytes: Buffer) => {
      if (moment === 'sent, not answered') return;
      if (moment === 'half answered') { client.write(bytes.subarray(0, bytes.length - 5), () => setTimeout(drop, 10)); return; }
      client.write(bytes);
    });
    client.on('close', () => up.destroy());
    up.on('close', () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }));
  return { port: (server.address() as AddressInfo).port, seen, breakNext: (path: string, moment: Moment) => { next = { path, moment }; }, breakAll: () => { for (const s of sockets) s.destroy(); } };
}

async function windowOn(options?: Parameters<typeof liveDaemon>[0]) {
  const daemon: LiveDaemon = await liveDaemon(options);
  closers.push(() => daemon.close());
  const reply = async (): Promise<ConversationTurn> => ({ kind: 'message', text: 'Understood.', researchLog: [] }) as unknown as ConversationTurn;
  vi.spyOn(OpenAiService.prototype, 'startConversation').mockImplementation(reply);
  vi.spyOn(OpenAiService.prototype, 'continueConversation').mockImplementation(reply);
  vi.spyOn(CliAgentAiService.prototype, 'startConversation').mockImplementation(reply);
  let port = daemon.port;
  const line = await brittle(() => port);
  const proxy = new DaemonProxy({ port: () => line.port, hostPort: () => port, token: () => readDaemonToken(port), log: () => undefined });
  const transport: DaemonTransport = {
    call: async (route, params, body) => {
      const built = buildRequest(route, params, body);
      if (!built.ok) throw new Error(built.error);
      return proxy.call(built.request);
    },
    subscribe: (id, listener: (event: StreamEvent) => void) => {
      const built = sessionStreamPath(id);
      if (!built.ok) throw new Error(built.error);
      return proxy.stream(built.request.path, listener);
    },
    status: async () => ({ state: 'connected' }),
    onStatus: () => () => undefined,
    join: async () => ({ ok: false, reason: 'no-host', message: '' }),
    leave: async () => undefined,
  };
  const env: HostEnv = {
    surface: 'desktop', appName: 'the test host', confirm: async () => null, askForKey: async () => null,
    openLogin: async () => { throw new Error('none'); }, openExternal: vi.fn(), storage: { get: () => null, set: () => undefined }, onFocus: () => () => undefined,
  };
  const host = new DaemonSessionHost(daemon.workspace, transport, env, { lostWaitMs: 5_000 });
  closers.push(() => host.release());
  const messages: HostToWebview[] = [];
  host.port('conversation').subscribe((m) => messages.push(m));
  return {
    host, daemon, line,
    /** The daemon goes, with the turn it runs, and another is there in its place. */
    replaced: async () => {
      const other = await liveDaemon({ home: daemon.home });
      closers.push(() => other.close());
      daemon.pool.destroyAll();
      port = other.port;
      line.breakAll();
      return other;
    },
    errors: () => messages.flatMap((m) => (m.type === 'showError' ? [m.error] : [])),
    returned: () => messages.flatMap((m) => (m.type === 'promptUnsent' ? [m.text] : [])),
    history: () => (daemon.pool.session(host.sessionId, daemon.workspace).planState?.conversationHistory ?? []).filter((m) => m.role === 'user').map((m) => m.content),
    say: (text: string) => host.handle({ type: 'sendMessage', text, typed: true }),
  };
}

const SYSTEM_WORDS = /ECONN|EPIPE|hang up|socket|aborted/i;

/** A planner whose turns end only when told to. */
function thinksLong(): () => void {
  const ends: Array<() => void> = [];
  const turn = () => new Promise<ConversationTurn>((resolve) => { ends.push(() => resolve({ kind: 'message', text: 'Done.', researchLog: [] } as unknown as ConversationTurn)); });
  vi.spyOn(OpenAiService.prototype, 'startConversation').mockImplementation(turn);
  vi.spyOn(OpenAiService.prototype, 'continueConversation').mockImplementation(turn);
  return () => { for (const end of ends.splice(0)) end(); };
}

describe.each(MOMENTS)('a connection that breaks %s', (moment) => {
  const arrives = moment === 'sent, not answered' || moment === 'half answered';
  const expectWords = (w: Awaited<ReturnType<typeof windowOn>>, text: string): void => {
    expect(w.returned()).toEqual(arrives ? [] : [text]);
    expect(w.errors()).toEqual(arrives ? [] : [expect.stringMatching(/was not sent/)]);
    expect(w.errors().join()).not.toMatch(SYSTEM_WORDS);
  };

  it('leaves a message in the session once, or in the composer', async () => {
    const w = await windowOn();
    await w.say('go on');
    w.line.breakNext('/converse/message', moment);
    await w.say('go on');
    await vi.waitFor(() => expect(w.history()).toEqual(arrives ? ['go on', 'go on'] : ['go on']));
    expectWords(w, 'go on');
  });

  it('leaves a first message in one session, or in the composer', async () => {
    const w = await windowOn();
    w.line.breakNext('/converse/start', moment);
    await w.say('Ship it');
    expect(w.daemon.pool.getPlanState(w.host.sessionId) !== null).toBe(arrives);
    expect(w.line.seen.filter((call) => call.endsWith('/converse/start'))).toHaveLength(1);
    expectWords(w, 'Ship it');
  });

  it('leaves a message queued behind a long turn once, or in the composer', async () => {
    const w = await windowOn();
    await w.say('Ship it');
    const end = thinksLong();
    const thinking = w.say('Think long');
    await vi.waitFor(() => expect(w.host.getSnapshot().state.isResearchActive).toBe(true));
    w.line.breakNext('/converse/queue', moment);
    await w.say('And this');
    expectWords(w, 'And this');
    await vi.waitFor(() => { end(); expect(w.history()).toEqual(['Ship it', 'Think long', ...(arrives ? ['And this'] : [])]); });
    end();
    await thinking;
  });

  it('starts a run once, or says that it does not go', async () => {
    const w = await windowOn();
    await w.say('Ship it');
    const session = w.daemon.pool.session(w.host.sessionId, w.daemon.workspace);
    await session.addTask({ title: 'Write a', type: 'ai', prompt: 'write a' });
    const asked = vi.spyOn(session, 'execute');
    w.line.breakNext('/execute', moment);
    await w.host.handle({ type: 'sendSystemCommand', command: 'executePlan' });
    expect(asked).toHaveBeenCalledTimes(arrives ? 1 : 0);
    expect(w.errors()).toEqual(arrives ? [] : [expect.stringMatching(/not going now\. Start it again/)]);
  });
});

it('never calls a first message unsent while the daemon still looks for the planner with it', async () => {
  resetInstalledPlanner();
  closers.push(resetInstalledPlanner);
  let found: () => void = () => undefined;
  const looking = new Promise<void>((resolve) => { found = resolve; });
  const w = await windowOn({ looking: () => looking });
  w.line.breakNext('/converse/start', 'sent, not answered');
  const said = w.say('Ship it');
  await vi.waitFor(() => expect(w.line.seen.filter((call) => call.endsWith('/load')).length).toBeGreaterThan(1));
  expect(w.returned()).toEqual([]);
  found();
  await said;
  await vi.waitFor(() => expect(w.history()).toEqual(['Ship it']));
  expect(w.returned()).toEqual([]);
  expect(w.errors()).toEqual([]);
});

it('never calls it unsent either while the daemon still asks the planner picked for it', async () => {
  const w = await windowOn();
  let asked: () => void = () => undefined;
  const asking = new Promise<void>((resolve) => { asked = resolve; });
  // The planner a first message names is asked whether it is ready before its session is registered.
  const pool = w.daemon.pool as unknown as { openPlanningSession(...args: unknown[]): unknown };
  const open = pool.openPlanningSession.bind(pool);
  pool.openPlanningSession = (...args) => asking.then(() => open(...args));
  w.line.breakNext('/converse/start', 'sent, not answered');
  const said = w.say('Ship it');
  await vi.waitFor(() => expect(w.line.seen.filter((call) => call.endsWith('/load')).length).toBeGreaterThan(1));
  asked();
  await said;
  await vi.waitFor(() => expect(w.history()).toEqual(['Ship it']));
  expect(w.returned()).toEqual([]);
  expect(w.errors()).toEqual([]);
});

it('keeps a message whose turn went with its daemon, and says how to have it answered', async () => {
  const w = await windowOn();
  await w.say('Ship it');
  thinksLong();
  const said = w.say('Add a test');
  await vi.waitFor(() => expect(w.host.getSnapshot().state.isResearchActive).toBe(true));
  const other = await w.replaced();
  await said;
  expect(w.line.seen.filter((call) => call.endsWith('/converse/message'))).toHaveLength(1);
  expect(w.returned()).toEqual([]);
  expect(w.errors()).toEqual([expect.stringMatching(/Your message is kept: send "go on"/)]);
  const kept = other.pool.session(w.host.sessionId, w.daemon.workspace).planState;
  expect(JSON.stringify([kept?.conversationHistory, kept?.pendingTurns]).split('Add a test')).toHaveLength(2);
});
