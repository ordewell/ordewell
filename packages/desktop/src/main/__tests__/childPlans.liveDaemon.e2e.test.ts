import { execFileSync } from 'child_process';
import { writeFileSync } from 'fs';
import { join } from 'path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSession, createTask, createWorktreeIsolation, LeaseHost, ModelResolver, openTaskLog, readDaemonToken, RUN_SETTINGS_DEFAULTS, RunnerRegistry, saveSession, tokenSubprotocols, bearerHeaderValue,
  refusalOf, type IRunner, type LegacyPlanState, type Session,
} from '@ordewell/core';
import { fakeConfig, fakeFileSystem, FakeRunnerSession } from '@ordewell/core/testing';
import { DaemonChildHost, type DaemonCallResult, type DaemonTransport, type StreamEvent } from '@ordewell/ui/host';
import type { HostToWebview } from '@ordewell/ui/protocol';
import { buildRequest, childStreamPath, namingWorkspace } from '../../shared/routes';
import { liveDaemon, type LiveDaemon } from './liveDaemon';

/*
 * The Desktop chat's child plans (ADR-0055 D20) against the real daemon: the
 * host that draws them (`DaemonChildHost`), the Desktop app's own request
 * builder and its route allowlist, a real HTTP client and a real child
 * socket, on a real Session over a real repository. Only the planners' turns
 * and the task runner are scripted. These pin what the host's own tests take
 * on trust: which route accepts what it sends, and what the daemon sends back.
 */

const WAIT = { timeout: 20_000 };
const ROOT = 'session-root';
const QUESTION = 'May I drop the table?';

type Tools = {
  submitPlan?(args: unknown, extra: { signal: AbortSignal }): Promise<{ isError?: boolean; text: string }>;
  taskComplete?(args: unknown, extra: { signal: AbortSignal }): Promise<{ isError?: boolean; text: string }>;
  checkpoint?(args: unknown, extra: { signal: AbortSignal }): Promise<{ isError?: boolean; text: string }>;
};
type Turn = (tools: Tools) => Promise<void>;

function planner(turns: Turn[]) {
  const asked: string[] = [];
  let tools: Tools | undefined;
  const next = async (text: string) => {
    asked.push(text);
    const turn = turns.shift();
    if (turn && tools) await turn(tools);
    return { kind: 'message', text: 'Done with this turn.', researchLog: [] };
  };
  const service = {
    reset() {},
    hasActiveConversation: () => tools !== undefined,
    plannerToolsAttached: () => true,
    restart() {},
    startConversation: async (req: { goal: string; initialMessage?: string; plannerTools?: { handler: Tools } }) => {
      tools = req.plannerTools?.handler;
      return next(req.initialMessage ?? req.goal);
    },
    continueConversation: (text: string) => next(text),
  };
  return { asked, service: service as never };
}

const signal = () => ({ signal: new AbortController().signal });
const SUBMIT = (tasks: unknown[]): Turn => async (tools) => {
  const reply = await tools.submitPlan!({ tasks }, signal());
  if (reply.isError) throw new Error(reply.text);
};
const DONE: Turn = async (tools) => {
  const reply = await tools.taskComplete!({ status: 'done', summary: 'All written.', commit: { subject: 'Write it' } }, signal());
  if (reply.isError) throw new Error(reply.text);
};
const REPLY: Turn = async () => undefined;
const ASKS = (question: string): Turn => async (tools) => { await tools.checkpoint!({ question }, signal()); };

const aiTask = (id: string, order: number) => ({
  id, order, title: `Write ${id}`, description: id, type: 'ai', prompt: `write ${id}`, sliceType: 'AFK', autonomy: 'AFK', dependencies: [],
});
const delegated = () => createTask({ id: 'd', order: 1, title: 'Delegated subtree', type: 'delegated', goal: 'Write a', budget: { tokens: 2_000_000 }, protectedPaths: ['tests/'], grants: ['delegate'] });

function repo(root: string): void {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[name];
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@example.com');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'README.md'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'initial');
}

function heldTasks(held: string[]) {
  const sessions = new Map<string, FakeRunnerSession>();
  const waiting = new Map<string, () => void>();
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      sessions.set(opts.taskId, session);
      const finish = () => {
        writeFileSync(join(opts.cwd, `${opts.taskId}.txt`), `written by ${opts.taskId}\n`);
        session.reportComplete({ status: 'done', summary: 'Done.' });
      };
      if (held.includes(opts.taskId)) waiting.set(opts.taskId, finish);
      else setTimeout(finish, 5);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  };
  return { runner, sessions, release: (taskId: string) => waiting.get(taskId)?.() };
}

/** The Desktop renderer's transport, with its own request builder and allowlist, over the real daemon's HTTP and sockets. */
function desktopTransport(port: number, workspace: string): DaemonTransport {
  return {
    call: async (route, params, body): Promise<DaemonCallResult> => {
      const built = buildRequest(route, namingWorkspace(route, params, workspace), body);
      if (!built.ok) return { ok: false, error: built.error };
      const token = readDaemonToken(port);
      const response = await fetch(`http://127.0.0.1:${port}${built.request.path}`, {
        method: built.request.method,
        headers: { ...(token ? { Authorization: bearerHeaderValue(token) } : {}), ...(built.request.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(built.request.body !== undefined ? { body: built.request.body } : {}),
      });
      const data: unknown = await response.json().catch(() => undefined);
      return response.ok ? { ok: true, status: response.status, data } : { ok: false, status: response.status, error: String((data as { error?: string } | undefined)?.error ?? response.statusText), data };
    },
    subscribe: () => () => undefined,
    subscribeChild: (rootId, childId, listener) => {
      const path = childStreamPath(rootId, childId, workspace);
      if (!path.ok) throw new Error(path.error);
      const token = readDaemonToken(port);
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path.request.path}`, token ? tokenSubprotocols(token) : undefined);
      socket.on('message', (data) => listener({ kind: 'frame', frame: JSON.parse(String(data)) } satisfies StreamEvent));
      socket.on('close', (code, reason) => listener({ kind: 'closed', code, reason: String(reason) }));
      socket.on('error', () => undefined);
      return () => { socket.removeAllListeners(); socket.on('error', () => undefined); socket.close(); };
    },
    status: async () => ({ state: 'connected' }),
    onStatus: () => () => undefined,
    join: async () => ({ ok: false, reason: 'free', message: 'No holder.' }),
    leave: async () => undefined,
  };
}

let live: { daemon: LiveDaemon; session: Session; host: DaemonChildHost } | undefined;

afterEach(async () => {
  if (!live) return;
  const { daemon, session, host } = live;
  live = undefined;
  host.dispose();
  daemon.pool.destroyAll();
  await session.gone;
  await daemon.close();
});

/** A delegating root on the daemon, run to where `held`'s first task is with its runner, and the Desktop's child host on it. */
async function tree(turns: Record<string, Turn[]>, held: string[] = ['a']) {
  const daemon = await liveDaemon();
  const workspace = daemon.workspace;
  repo(workspace);
  const planners = Object.fromEntries(Object.entries(turns).map(([id, script]) => [id, planner(script)])) as Record<string, ReturnType<typeof planner>>;
  const runners = heldTasks(held);
  const internals = daemon.pool as unknown as {
    broadcast(id: string, workspace: string, message: unknown): void;
    registerSession(id: string, workspace: string, session: Session): void;
  };
  const config = fakeConfig({ maxParallelSessions: 3, autonomousMode: true });
  const registry = new RunnerRegistry();
  const session = createSession({
    config, registry, runner: runners.runner,
    notifications: { info() {}, warn() {}, error() {}, async confirm() { return undefined; } },
    workspaceRoot: () => workspace,
    fsAdapter: fakeFileSystem(),
    broadcast: (message) => internals.broadcast(ROOT, workspace, message),
    onNotice: (notice) => internals.broadcast(ROOT, workspace, notice),
    modelResolver: new ModelResolver(registry, config, { execImpl: async () => ({ stdout: '' }) }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', delegationTokens: 5_000_000, mergeAtGatesAutomatically: false } }),
    sessionId: ROOT,
    saveSession, openTaskLog,
    isolation: createWorktreeIsolation({ resolvePath: async () => process.env.PATH ?? '', config: fakeConfig({ worktreeIsolation: true }) }),
    leaseHost: new LeaseHost(),
    delegationOffered: true,
    childDeps: (task) => ({ aiService: planners[task.id].service, fsAdapter: { ...fakeFileSystem(), getWorkspaceRoot: () => workspace } }),
  });
  const plan = { tasks: [delegated()], runners: ['claude-code'], status: 'approved', generatedAt: '2026-11-01T10:00:00.000Z' } as unknown as LegacyPlanState;
  session.loadPlan(plan, 'the root goal', workspace, { sessionId: ROOT });
  internals.registerSession(ROOT, workspace, session);

  const transport = desktopTransport(daemon.port, workspace);
  const posted: HostToWebview[] = [];
  const host = new DaemonChildHost({
    call: async (route, params, body) => {
      const result = await transport.call(route, params, body);
      if (result.ok) return result.data as never;
      throw refusalOf(result.status, result.data, result.error);
    },
    subscribeChild: transport.subscribeChild!,
    rootId: () => ROOT,
    post: (message) => posted.push(message),
  });
  live = { daemon, session, host };
  await session.execute({ command: 'run_plan' }, { kind: 'user' });
  if (held.length > 0) await vi.waitFor(() => expect(runners.sessions.has(held[0])).toBe(true), WAIT);
  const ofType = <T extends HostToWebview['type']>(type: T) => posted.filter((m): m is Extract<HostToWebview, { type: T }> => m.type === type);
  return { daemon, session, host, posted, ofType, planners, transport, ...runners };
}

/** The id of the child plan of task `d`, once its subplanner is parked between turns: a child is named by its own session, not by the task. */
async function parked(host: DaemonChildHost, ofType: (type: 'children') => Array<{ children: Array<{ sessionId: string; taskId?: string; state: string }> }>): Promise<string> {
  await vi.waitFor(async () => {
    await host.refresh();
    expect(ofType('children').at(-1)?.children.find((child) => child.taskId === 'd')?.state).toBe('parked');
  }, WAIT);
  return ofType('children').at(-1)!.children.find((child) => child.taskId === 'd')!.sessionId;
}

describe('the Desktop chat\'s child plans over the real daemon', () => {
  it('lists the plans below the root, opens one, and shows its plan and run as the daemon holds them', async () => {
    const { host, ofType } = await tree({ d: [SUBMIT([aiTask('a', 1)]), REPLY, DONE] });
    const child = await parked(host, ofType as never);

    await host.open(child);
    await vi.waitFor(() => expect(ofType('childView').at(-1)?.view.plan?.tasks.map((task) => task.id)).toEqual(['a']), WAIT);
    const shown = ofType('childView').at(-1)!.view;
    expect(shown.child).toMatchObject({ sessionId: child, parent: ROOT, taskId: 'd', depth: 1 });
    expect(shown).not.toHaveProperty('position');
    expect(ofType('childNotice')).toEqual([]);
  });

  it('shows a child runner\'s question on its task and answers it on the child\'s route, which the runner receives', async () => {
    const { host, ofType, sessions, release, session } = await tree({ d: [SUBMIT([aiTask('a', 1)]), REPLY, DONE] });
    const child = await parked(host, ofType as never);
    const answer = sessions.get('a')!.callCheckpoint(QUESTION);
    await host.open(child);
    await vi.waitFor(() => {
      const task = ofType('childView').at(-1)?.view.run.tasks.find((t) => t.id === 'a');
      expect(task?.checkpoint).toBe(QUESTION);
    }, WAIT);

    await host.answer({ answerId: 'a1', childId: child, taskId: 'a', question: QUESTION, answer: 'approve' });

    expect(ofType('checkpointResult')).toEqual([{ type: 'checkpointResult', answerId: 'a1' }]);
    await expect(answer).resolves.toMatchObject({ kind: 'continue' });
    await vi.waitFor(() => expect(ofType('childView').at(-1)?.view.run.tasks.find((t) => t.id === 'a')?.checkpoint).toBeUndefined(), WAIT);
    release('a');
    await vi.waitFor(() => expect(session.planTasks[0].status).toBe('completed'), WAIT);
  });

  it('gives back the daemon\'s refusal of an answer to a question that is not the one waiting', async () => {
    const { host, ofType, sessions } = await tree({ d: [SUBMIT([aiTask('a', 1)]), REPLY, DONE] });
    const child = await parked(host, ofType as never);
    sessions.get('a')!.callCheckpoint(QUESTION);
    await host.open(child);
    await vi.waitFor(() => expect(ofType('childView').at(-1)?.view.run.tasks.find((t) => t.id === 'a')?.checkpoint).toBe(QUESTION), WAIT);

    await host.answer({ answerId: 'a2', childId: child, taskId: 'a', question: 'A different question?', answer: 'approve' });

    const result = ofType('checkpointResult').at(-1);
    expect(result).toMatchObject({ answerId: 'a2', error: expect.any(String) });
    expect(result?.error).not.toBe('');
  });

  it('speaks to the open subplanner, which hears the words', async () => {
    const { host, ofType, planners } = await tree({ d: [SUBMIT([aiTask('a', 1)]), REPLY, DONE] });
    const child = await parked(host, ofType as never);
    await host.open(child);
    await vi.waitFor(() => expect(ofType('childView')).not.toHaveLength(0), WAIT);

    await host.message(child, 'Please also add a test.');

    expect(ofType('childMessageResult').at(-1)).toMatchObject({ childId: child, status: expect.stringMatching(/woken|queued/) });
    await vi.waitFor(() => expect(planners.d.asked.join('\n')).toContain('Please also add a test.'), WAIT);
  });

  it('answers a subplanner\'s question at the root\'s route with a raise of its budget, which the Desktop allows', async () => {
    const { host, ofType, transport, planners, release } = await tree({ d: [SUBMIT([aiTask('a', 1)]), ASKS('Which way?'), REPLY, DONE] });
    const child = await parked(host, ofType as never);
    await host.open(child);
    // Asked to carry on, the subplanner stops at a checkpoint on the root's task.
    await host.message(child, 'ask');
    await vi.waitFor(async () => {
      const result = await transport.call('plans.checkpointApprove', { sessionId: ROOT, taskId: 'd' }, { raiseTokens: 100_000 });
      expect(result.ok).toBe(true);
    }, WAIT);
    await vi.waitFor(() => expect(planners.d.asked.join('\n')).toContain('The plan above answered your question: approved'), WAIT);
    release('a');
  });
});
