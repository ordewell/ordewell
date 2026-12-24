import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Hono } from 'hono';
import WebSocket from 'ws';
import {
  createSession, DAEMON_SUBPROTOCOL, ModelResolver, RunnerRegistry, SettingsService,
  type LegacyPlanState, type PlannerQueueFrame, type QueuedPlannerMessage, type Session, type SessionDeps,
} from '@ordewell/core';
import { fakeConfig, fakeFileSystem, removeDir, setEnv } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { plansRoute } from '../../routes/plans';
import { settingsRoute } from '../../routes/settings';
import { createWsHandler } from '../stream';

/*
 * Two clients on one session (ADR-0084 M8): a laptop and a desktop, each with a
 * socket of its own, driving the daemon's routes. What one does, the other's
 * socket says.
 */
const ID = 'session-two';

/** A planner whose turns the test ends by hand, as a turn takes its time. */
function heldPlanner() {
  const asked: string[] = [];
  const ending: ((reply: string) => void)[] = [];
  const turn = (text: string, signal?: AbortSignal) => new Promise((resolve, reject) => {
    asked.push(text);
    const end = (reply: string) => resolve({ kind: 'message', text: reply, researchLog: [] });
    ending.push(end);
    // A stopped turn is over: the next `end` is for the one after it.
    signal?.addEventListener('abort', () => { ending.splice(ending.indexOf(end), 1); reject(new Error('aborted')); });
  });
  const service = {
    reset() {},
    restart() {},
    hasActiveConversation: () => asked.length > 0,
    plannerToolsAttached: () => true,
    startConversation: (req: { goal: string; initialMessage?: string; signal?: AbortSignal }) => turn(req.initialMessage ?? req.goal, req.signal),
    continueConversation: (text: string, _progress: unknown, signal?: AbortSignal) => turn(text, signal),
  };
  return {
    asked,
    end: () => ending.shift()?.('Done.'),
    service: service as unknown as NonNullable<SessionDeps['aiService']>,
  };
}

interface Client {
  frames: { type: string }[];
  queue(): string[] | undefined;
  count(type: string): number;
  post(path: string, body: Record<string, unknown>): Promise<Response>;
  unqueue(id: string): Promise<Response>;
}

const cleanups: (() => Promise<void> | void)[] = [];
let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-two-clients-')));
  const restore = setEnv({ ORDEWELL_SETTINGS_PATH: join(home, 'settings.json') });
  cleanups.push(() => removeDir(home), restore);
});
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function daemon() {
  const planner = heldPlanner();
  const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  const internals = pool as unknown as {
    broadcast(id: string, workspace: string, message: unknown): void;
    registerSession(id: string, workspace: string, session: Session): void;
  };
  const config = fakeConfig();
  const registry = new RunnerRegistry();
  const session = createSession({
    config, registry,
    aiService: planner.service,
    runner: { spawn: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 },
    notifications: { info() {}, warn() {}, error() {}, async confirm() { return undefined; } },
    workspaceRoot: () => home,
    fsAdapter: fakeFileSystem(),
    broadcast: (message) => internals.broadcast(ID, home, message),
    onNotice: (notice) => internals.broadcast(ID, home, notice),
    onDelegationTold: () => (pool as unknown as { delegationTold(): void }).delegationTold(),
    modelResolver: new ModelResolver(registry, config, { execImpl: async () => ({ stdout: '' }) }),
    settings: () => ({}),
    sessionId: ID,
    saveSession: () => {},
    openTaskLog: () => ({ attempt: 1, append() {} }),
  });
  const now = '2026-12-07T10:00:00.000Z';
  const plan: LegacyPlanState = { tasks: [], runners: ['claude-code'], status: 'draft', generatedAt: now, lastUpdated: now, conversationHistory: [] };
  session.loadPlan(plan, 'the goal', home, { sessionId: ID, persist: false });
  internals.registerSession(ID, home, session);

  const app = new Hono().route('/api/plans', plansRoute(pool)).route('/api/settings', settingsRoute(pool));
  const server = http.createServer();
  server.on('upgrade', createWsHandler(pool));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const sockets: WebSocket[] = [];
  cleanups.push(async () => {
    for (const socket of sockets) socket.close();
    pool.destroyAll();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const connect = async (name: string): Promise<Client> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/session/${ID}`, [DAEMON_SUBPROTOCOL]);
    sockets.push(socket);
    const frames: { type: string }[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as { type: string }));
    await vi.waitFor(() => expect(frames.map((f) => f.type)).toContain('run_snapshot'));
    const json = (method: string, path: string, body?: unknown) => Promise.resolve(app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    return {
      frames,
      queue: () => (frames.filter((f) => f.type === 'planner_queue') as PlannerQueueFrame[]).at(-1)?.queue.map((m: QueuedPlannerMessage) => m.text),
      count: (type) => frames.filter((f) => f.type === type).length,
      post: (path, body) => json('POST', `/api/plans/${ID}/${path}`, { client: name, ...body }),
      unqueue: (id) => json('DELETE', `/api/plans/${ID}/converse/queue/${id}`),
    };
  };
  return { planner, session, pool, join: connect, app };
}

/** The laptop's turn, running, with the desktop watching. */
async function midTurn() {
  const harness = await daemon();
  const laptop = await harness.join('laptop');
  const desktop = await harness.join('desktop');
  const opening = laptop.post('converse/message', { message: 'plan it' });
  await vi.waitFor(() => expect(harness.planner.asked).toHaveLength(1));
  return { ...harness, laptop, desktop, opening };
}

const queueIds = (session: Session) => session.queuedPrompts().map((m) => m.id);

describe('a message queued on one client', () => {
  it('shows on both, and on one that joins afterwards', async () => {
    const { laptop, desktop, join } = await midTurn();

    expect((await laptop.post('converse/queue', { message: 'use sqlite' })).status).toBe(200);

    await vi.waitFor(() => expect([laptop.queue(), desktop.queue()]).toEqual([['use sqlite'], ['use sqlite']]));
    const late = await join('phone');
    await vi.waitFor(() => expect(late.queue()).toEqual(['use sqlite']));
  });

  it('can be removed from the other', async () => {
    const { laptop, desktop, session, planner, opening } = await midTurn();
    await laptop.post('converse/queue', { message: 'use sqlite' });

    const removed = await desktop.unqueue(queueIds(session)[0]);

    expect(await removed.json()).toEqual({ removed: true, text: 'use sqlite' });
    await vi.waitFor(() => expect(laptop.queue()).toEqual([]));
    planner.end();
    await opening;
    expect(planner.asked).toHaveLength(1);
  });

  it('is sent now from the other, with what that one typed', async () => {
    const { laptop, desktop, planner } = await midTurn();
    await laptop.post('converse/queue', { message: 'use sqlite' });

    const forced = desktop.post('converse/message/now', { message: 'and now', queued: true });

    await vi.waitFor(() => expect(planner.asked).toHaveLength(2));
    expect(planner.asked[1]).toContain('use sqlite\nand now');
    await vi.waitFor(() => expect(laptop.queue()).toEqual([]));
    planner.end();
    expect((await forced).status).toBe(200);
  });

  it('goes once the turn ends, and the queue empties on both', async () => {
    const { laptop, desktop, planner } = await midTurn();
    await desktop.post('converse/queue', { message: 'use sqlite' });

    planner.end();

    await vi.waitFor(() => expect(planner.asked).toHaveLength(2));
    expect(planner.asked[1]).toContain('use sqlite');
    await vi.waitFor(() => expect([laptop.queue(), desktop.queue()]).toEqual([[], []]));
    planner.end();
  });
});

describe('Stop on one client', () => {
  it('leaves the other\'s queued message where both see it, and gives its own back', async () => {
    const { laptop, desktop, planner, opening } = await midTurn();
    await laptop.post('converse/queue', { message: 'mine' });
    await desktop.post('converse/queue', { message: 'theirs' });

    const stopped = await laptop.post('planning/stop', {});

    expect(await stopped.json()).toEqual({ cancelled: true, returned: ['mine'] });
    await opening;
    await vi.waitFor(() => expect([laptop.queue(), desktop.queue()]).toEqual([['theirs'], ['theirs']]));
    expect(planner.asked).toHaveLength(1);
  });
});

describe('a settings change on one client', () => {
  const answered = async (planner: ReturnType<typeof heldPlanner>, session: Session, text: string): Promise<void> => {
    const at = planner.asked.length;
    const sent = session.continueConversation(text);
    await vi.waitFor(() => expect(planner.asked).toHaveLength(at + 1));
    planner.end();
    await sent;
  };

  it('reaches the other\'s socket', async () => {
    const { join, app } = await daemon();
    const [laptop, desktop] = [await join('laptop'), await join('desktop')];

    const written = await app.request('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run: { mergeAtGatesAutomatically: true } }) });

    expect(written.status).toBe(200);
    await vi.waitFor(() => expect([laptop.count('settings_changed'), desktop.count('settings_changed')]).toEqual([1, 1]));
    expect((laptop.frames.find((frame) => frame.type === 'settings_changed') as { changedKeys?: string[] }).changedKeys)
      .toEqual(['mergeAtGatesAutomatically']);
  });

  it('says it waits for the next message while the planner is not told of Subplanners, and tells both once it is', async () => {
    const { join, app, session, planner } = await daemon();
    const [laptop, desktop] = [await join('laptop'), await join('desktop')];
    const read = async () => (await (await app.request(`/api/settings?sessionId=${ID}`)).json()) as { delegationPending?: boolean; run: { delegationTokens: number } };
    await answered(planner, session, 'hello');
    expect((await read()).delegationPending).toBeUndefined();

    const written = await app.request('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run: { delegationTokens: 5_000_000 }, sessionId: ID }) });
    expect(await written.json()).toMatchObject({ delegationPending: true, run: { delegationTokens: 5_000_000 } });
    await vi.waitFor(() => expect([laptop.count('settings_changed'), desktop.count('settings_changed')]).toEqual([1, 1]));

    await answered(planner, session, 'split it');
    await vi.waitFor(() => expect([laptop.count('settings_changed'), desktop.count('settings_changed')]).toEqual([2, 2]));
    expect((await read()).delegationPending).toBeUndefined();
  });

  it('leaves an open session as it was when Subplanners change with no session named, as from the command line', async () => {
    const { app, session, planner } = await daemon();
    await answered(planner, session, 'hello');
    await app.request('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run: { delegationTokens: 5_000_000 } }) });
    expect(session.runSettings().delegationTokens).toBe(0);
    expect(session.delegationPending).toBe(false);
  });

  it('reaches them when another process writes the settings file', async () => {
    const { join } = await daemon();
    const laptop = await join('laptop');

    new SettingsService().setAutonomousMode(false);

    await vi.waitFor(() => expect(laptop.count('settings_changed')).toBeGreaterThan(0));
  });
});
