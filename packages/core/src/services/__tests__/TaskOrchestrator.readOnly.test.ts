import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Attachment } from '../../models/Attachment';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { createTask, type Task } from '../../models/Task';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { fakeConfig, FakeRunnerSession, FakeWorktreeIsolation, flushMicrotasks } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import type { IConfig } from '../../interfaces/IConfig';
import type { IRunner, IRunnerSession } from '../../interfaces/IRunner';
import type { TaskShell, TaskShellSite } from '../../interfaces/IFileSystem';
import type { RunnerSpawnOptions } from '../AbstractRunner';

/**
 * A read-only task lands nothing (ADR-0046): it runs in a worktree of its own
 * that goes whatever it changed, its runner is given `run_command` from the
 * task's shell, and its report is all that comes back.
 */
function setup(opts: { config?: Partial<IConfig>; sessionId?: string; stateRoot?: string } = {}) {
  const isolation = new FakeWorktreeIsolation();
  const sessions: FakeRunnerSession[] = [];
  const requests: RunnerSpawnOptions[] = [];
  const sites: TaskShellSite[] = [];
  const shells: Array<TaskShell & { end: ReturnType<typeof vi.fn> }> = [];
  const runner = {
    spawn: vi.fn(async (o: RunnerSpawnOptions): Promise<IRunnerSession> => {
      requests.push(o);
      const session = new FakeRunnerSession(`s${sessions.length + 1}`, o.taskId, `native-${o.taskId}-${sessions.length + 1}`);
      sessions.push(session);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  } satisfies IRunner;
  const orchestrator = TaskOrchestrator.compose({
    config: fakeConfig({ worktreeIsolation: true, ...opts.config }),
    notifications: fakeNotification(),
    runner,
    output: new BufferedTaskOutputSource(),
    registry: new RunnerRegistry(),
    isolation,
    workspaceRoot: () => '/repo',
    workspaceEnv: async () => ({ env: {}, blockedEnvrc: null, refused: [], trackedEnvFile: null }),
    ...(opts.sessionId ? { sessionId: () => opts.sessionId!, treeId: () => opts.sessionId! } : {}),
    ...(opts.stateRoot ? { stateRoot: opts.stateRoot } : {}),
    taskShell: (site) => {
      sites.push(site);
      const shell = { run: vi.fn(async () => ({ success: true, output: 'ran', truncated: false })), end: vi.fn() };
      shells.push(shell);
      return shell;
    },
  });
  const spawned = (taskId: string) => requests.filter((r) => r.taskId === taskId);
  const latest = (taskId: string) => sessions.filter((s) => s.taskId === taskId).at(-1)!;
  const status = (taskId: string) => orchestrator.storeInstance.get(taskId)!.status;
  const record = (taskId: string) => orchestrator.runs.planIsolation?.run.tasks[taskId];
  return { orchestrator, isolation, spawned, latest, status, record, sites, shells };
}

const task = (id: string, order: number, over: Partial<Task> = {}) =>
  createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', taskMode: 'bypassPermissions', ...over });
/** On the mode Claude Code's manifest tags read-only (ADR-0001). */
const readOnly = (id: string, order: number, over: Partial<Task> = {}) => task(id, order, { taskMode: 'plan', ...over });

describe('a read-only task (ADR-0046)', () => {
  it('runs in a worktree of its own, given a shell that may write it, and a change task is given none', async () => {
    const env = setup();
    env.orchestrator.loadPlan([readOnly('r1', 1), task('c2', 2)]);

    await env.orchestrator.approveReview();

    const cwd = env.spawned('r1')[0].cwd;
    expect(cwd).toBe('/fake-worktrees/run1/1-r1');
    expect(env.record('r1')?.readOnly).toBe(true);
    // The worktree's `.git` is named so the sealed profile keeps it the repository's (ADR-0046).
    expect(env.sites).toEqual([{ cwd, writable: cwd, worktrees: [cwd] }]);
    expect(env.spawned('r1')[0].shell).toBe(env.shells[0]);
    expect(env.spawned('c2')[0].shell).toBeUndefined();
    expect(env.record('c2')?.readOnly).toBeUndefined();
  });

  it('in a repo group, is given a shell that may write only the worktrees of the repos it declares (ADR-0014)', async () => {
    const env = setup();
    env.isolation.repos = ['api', 'web'];
    env.orchestrator.loadPlan([readOnly('r1', 1, { repos: ['api'] }), readOnly('r2', 2)]);

    await env.orchestrator.approveReview();

    const [declares, every] = [env.spawned('r1')[0].cwd!, env.spawned('r2')[0].cwd!];
    expect(env.sites).toEqual([
      { cwd: declares, writable: declares, worktrees: [`${declares}/api`, `${declares}/web`], writes: [`${declares}/api`] },
      { cwd: every, writable: every, worktrees: [`${every}/api`, `${every}/web`] },
    ]);
  });

  it('lands nothing when it passes, whatever it changed: its worktree goes and its report is its result', async () => {
    const env = setup();
    env.orchestrator.loadPlan([readOnly('r1', 1)]);
    await env.orchestrator.approveReview();

    env.latest('r1').reportComplete({ status: 'done', summary: 'Three findings: the cache is never invalidated.' });

    await vi.waitFor(() => expect(env.status('r1')).toBe('completed'));
    expect(env.isolation.taskIdsFor('integrate')).toEqual([]);
    expect(env.isolation.calls).toContainEqual({ op: 'release', taskId: 'r1', keep: false });
    expect(env.record('r1')).toBeUndefined();
    expect(env.orchestrator.storeInstance.get('r1')!.handoff?.summary).toContain('the cache is never invalidated');
    expect(env.shells[0].end).toHaveBeenCalled();
  });

  it('lets its worktree go when it fails too, with nothing kept for inspection', async () => {
    const env = setup();
    env.orchestrator.loadPlan([readOnly('r1', 1)]);
    await env.orchestrator.approveReview();

    env.latest('r1').reportComplete({ status: 'failed', summary: '', reason: 'could not reproduce' });

    await vi.waitFor(() => expect(env.status('r1')).toBe('failed'));
    await flushMicrotasks();
    expect(env.isolation.taskIdsFor('integrate')).toEqual([]);
    expect(env.record('r1')).toBeUndefined();
    expect(env.shells[0].end).toHaveBeenCalled();
  });

  it('lands nothing when the user marks it complete', async () => {
    const env = setup();
    env.orchestrator.loadPlan([readOnly('r1', 1)]);
    await env.orchestrator.approveReview();
    await vi.waitFor(() => expect(env.spawned('r1')).toHaveLength(1));

    await env.orchestrator.markTaskComplete('r1');

    expect(env.status('r1')).toBe('completed');
    expect(env.isolation.taskIdsFor('integrate')).toEqual([]);
    expect(env.record('r1')).toBeUndefined();
  });

  it('where the run does not isolate, runs from the workspace root with nothing of it writable', async () => {
    const env = setup();
    env.isolation.availability = { active: false, reason: 'disabled' };
    env.orchestrator.loadPlan([readOnly('r1', 1)]);

    await env.orchestrator.approveReview();

    expect(env.spawned('r1')[0].cwd).toBe('/repo');
    expect(env.sites).toEqual([{ cwd: '/repo' }]);
    expect(env.isolation.taskIdsFor('prepare')).toEqual([]);
  });
});

describe('the files a task was handed', () => {
  const image: Attachment = { id: 'att-1', sha256: 'a'.repeat(64), name: 'mockup.png', mime: 'image/png', bytes: 73, width: 3, height: 2, kind: 'image' };
  const gone: Attachment = { ...image, id: 'att-2', sha256: 'b'.repeat(64), name: 'old.png' };
  let stateRoot: string;
  let folder: string;
  let line: string;

  beforeEach(() => {
    stateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-readonly-files-')));
    folder = join(stateRoot, '.ordewell', 'sessions', 'sess-1', 'attachments');
    line = `- mockup.png (image, 3x2): ${join(folder, `${'a'.repeat(64)}.png`)}`;
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${'a'.repeat(64)}.png`), 'png');
  });

  afterEach(() => {
    rmSync(stateRoot, { recursive: true, force: true });
  });

  it('names one the session no longer holds by its name alone, as removed', async () => {
    const env = setup({ sessionId: 'sess-1', stateRoot });
    env.orchestrator.loadPlan([task('c1', 1, { attachments: [image, gone] })]);

    await env.orchestrator.approveReview();

    await vi.waitFor(() => expect(env.spawned('c1')).toHaveLength(1));
    const { prompt } = env.spawned('c1')[0];
    expect(prompt).toContain(`do c1\n\nAttached files, on disk for you to read:\n${line}\n`);
    expect(prompt).toContain('Attached files since removed from the session, so not there to read:\n- old.png (image, 3x2)');
    expect(prompt).not.toContain('b'.repeat(64));
  });

  it('names each one by its path in the session under the brief, and lets a read-only task\'s sealed runs read that folder', async () => {
    const env = setup({ sessionId: 'sess-1', stateRoot });
    env.orchestrator.loadPlan([readOnly('r1', 1, { attachments: [image] }), task('c2', 2, { attachments: [image] }), task('c3', 3)]);

    await env.orchestrator.approveReview();

    await vi.waitFor(() => expect(env.spawned('c3')).toHaveLength(1));
    expect(env.spawned('r1')[0].prompt).toContain(`do r1\n\nAttached files, on disk for you to read:\n${line}\n`);
    expect(env.spawned('c2')[0].prompt).toContain(`do c2\n\nAttached files, on disk for you to read:\n${line}\n`);
    expect(env.spawned('c3')[0].prompt).not.toContain('Attached files');
    // The runner may read that folder, for a runner whose own rules would ask of a read outside its worktree.
    expect(env.spawned('c2')[0].attachments).toBe(folder);
    // Handed none, and still let to read them: a person may send it one while it runs.
    expect(env.spawned('c3')[0].attachments).toBe(folder);
    const cwd = env.spawned('r1')[0].cwd;
    expect(env.sites).toEqual([{ cwd, writable: cwd, worktrees: [cwd], attachments: folder }]);
  });
});
