import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { E2eStore, saveSession, type IRunner, type LegacyPlanState, type RunnerSpawnOptions } from '@ordewell/core';
import { FakeRunnerSession, homeEnv, removeDir, setEnv } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { LinkLease } from '../linkLease';
import { PhoneNotices } from '../phoneNotices';
import { Phones } from '../phones';
import { startRelayLink } from '../start';
import { NoticePhone, TestPush } from './testPush';

/*
 * A real session of a real pool, its runner alone a stand-in, and the push
 * endpoint a server of the test's (ADR-0088, "Push"): what a runner asks
 * reaches the phone sealed, and opens there.
 */

const COMMAND = 'curl -H "authorization: Bearer hunter2hunter2" https://internal.example/deploy';

let dir: string;
let workspace: string;
let store: E2eStore;
let push: TestPush;
let pool: OrchestratorPool;
let notices: PhoneNotices;
let phone: NoticePhone;
let runners: FakeRunnerSession[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-notice-session-'));
  workspace = join(dir, 'work');
  mkdirSync(join(workspace, '.git'), { recursive: true });
  setEnv({ ORDEWELL_SETTINGS_PATH: join(dir, 'settings.json') });
  store = new E2eStore(join(dir, 'e2e'));
  push = await TestPush.start();
  phone = new NoticePhone(store, 'mine');
  runners = [];
  const runner: IRunner = {
    spawn: vi.fn(async ({ taskId }: RunnerSpawnOptions) => { const spawned = new FakeRunnerSession(`r${runners.length + 1}`, taskId); runners.push(spawned); return spawned; }),
    stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
  };
  pool = new OrchestratorPool({ accountLimitCollectors: () => [], runner });
  notices = new PhoneNotices({ phones: new Phones({ relay: 'wss://relay.example', store }), store, endpoint: push.url });
  pool.followSessions(notices);
});
afterEach(async () => {
  notices.stop();
  pool.destroyAll();
  await push.stop();
  await removeDir(dir);
});

async function running() {
  const plan = {
    status: 'approved', runners: ['claude-code'], generatedAt: '2026-06-01T10:00:00.000Z',
    tasks: [{ id: 't1', order: 1, title: 'Add the limiter', type: 'ai', status: 'pending', description: 'd', dependencies: [], assignedRunner: 'claude-code', subtasks: [], prompt: 'do it' }],
  } as unknown as LegacyPlanState;
  const { id } = saveSession(plan, 'Rate limiting', workspace, 'session-notice');
  pool.adoptSavedSession(id, workspace);
  const session = pool.session(id, workspace);
  await session.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(runners).toHaveLength(1));
  return session;
}

it('tells the phone of a question a runner asks, sealed, and of nothing once it was answered', async () => {
  const session = await running();
  const answer = runners[0].callCheckpoint(`May I run ${COMMAND}?`, new AbortController().signal);
  await vi.waitFor(() => expect(push.sent).toHaveLength(1), { timeout: 15_000 });

  const [{ message, text }] = push.sent;
  expect(phone.open(message.ciphertext)).toEqual({
    v: 1, id: expect.any(String), ts: expect.any(Number), kind: 'needs-you', title: 'Rate limiting', body: '#1 Add the limiter: It asks you a question.', session: 'session-notice', workspace,
  });
  expect(text).not.toMatch(/limiter|limiting|session-notice|hunter2|internal\.example|checkpoint/i);
  await session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'approve' }, { kind: 'user' });
  await answer;
  expect(push.asked).toBe(1);
});

it('keeps quiet after it, until a phone opens the session', async () => {
  const session = await running();
  const answer = runners[0].callCheckpoint('One?', new AbortController().signal);
  await vi.waitFor(() => expect(push.sent).toHaveLength(1), { timeout: 15_000 });
  await session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'approve' }, { kind: 'user' });
  await answer;
  void runners[0].callCheckpoint('Two?', new AbortController().signal).catch(() => undefined);
  await new Promise((resolve) => { setTimeout(resolve, 7_000); });
  expect(push.asked).toBe(1);

  const socket = () => ({ readyState: 1, OPEN: 1, bufferedAmount: 0, send() {}, close() {} }) as unknown as WebSocket;
  // A window of the computer's own is no phone.
  pool.subscribe('session-notice', socket(), workspace);
  const onPhone = socket();
  pool.meter(onPhone);
  pool.subscribe('session-notice', onPhone, workspace);
  await vi.waitFor(() => expect(push.sent).toHaveLength(2), { timeout: 15_000 });
  expect(push.sent[1].message.collapse).toBe(push.sent[0].message.collapse);
});

it('says that a runner waits for a reply, and nothing of what it asks, though the list holds it', async () => {
  const session = await running();
  runners[0].emitEvent({ type: 'assistant_text', runId: 'r', text: `May I run ${COMMAND}?` });
  runners[0].waitForInput();
  await vi.waitFor(() => expect(push.sent).toHaveLength(1), { timeout: 15_000 });

  expect(session.escalations()[0].question?.ask).toContain('internal.example');
  const [{ message, text }] = push.sent;
  const opened = phone.open(message.ciphertext);
  expect(opened).toMatchObject({ kind: 'needs-you', title: 'Rate limiting', body: '#1 Add the limiter: It waits for your reply.' });
  expect(`${JSON.stringify(opened)} ${text}`).not.toMatch(/hunter2|internal\.example|May I/);
});

it('tells it that the run ended', async () => {
  await running();
  runners[0].reportComplete({ status: 'done', summary: 'It works.' });
  runners[0].emitTurnEnd('completed');
  runners[0].emitExit(0);
  await vi.waitFor(() => expect(push.sent).toHaveLength(1), { timeout: 15_000 });
  expect(phone.open(push.sent[0].message.ciphertext)).toMatchObject({ kind: 'finished', title: 'Rate limiting', body: expect.stringMatching(/^The run ended\./) });
});

it('says nothing of a run that was stopped', async () => {
  const session = await running();
  session.stopExecution();
  runners[0].emitExit(1);
  await new Promise((resolve) => { setTimeout(resolve, 7_000); });
  expect(push.asked).toBe(0);
});

it('goes to the official endpoint once a phone asked, and nowhere before, from a daemon that holds no link itself', async () => {
  setEnv(homeEnv(join(dir, 'home')));
  // Mocked, so that nothing leaves this computer.
  const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 202 }));
  const daemon = startRelayLink(createServer(), { port: 1, token: 't', tokenFile: 'token' }, () => false, undefined);
  notices = daemon.notices;
  pool.followSessions(notices);
  await running();
  void runners[0].callCheckpoint('Which one?').catch(() => undefined);
  await new Promise((resolve) => { setTimeout(resolve, 6_000); });
  expect(fetched).not.toHaveBeenCalled();

  const shared = new E2eStore();
  new NoticePhone(shared, 'mine');
  const holder = new LinkLease(shared.dir, 'wss://relay.example');
  expect(holder.take()).toBe(true);
  notices.said('session-notice', { type: 'status_update', tasks: [], escalations: [] });
  notices.said('session-notice', { type: 'status_update', tasks: [], escalations: pool.session('session-notice', workspace).escalations() });
  await vi.waitFor(() => expect(fetched).toHaveBeenCalled(), { timeout: 15_000 });
  expect(fetched.mock.calls.map(([url]) => url)).toEqual(['https://relay.ordewell.ai/v1/push/send']);
  fetched.mockRestore();
});
