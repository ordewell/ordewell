import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { createTask } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import type { INotification } from '../../interfaces/INotification';
import { fakeConfig, FakeRunnerSession, removeDir } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import { git, hasGit, pair, roots } from './gitWorktreeIsolationKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

/** A runner that writes one file in each repo it is told to, in the task workspace it was handed, then passes. */
function writingRunner(repos: readonly string[]) {
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      setTimeout(() => {
        for (const repo of repos) {
          mkdirSync(join(opts.cwd!, repo), { recursive: true });
          writeFileSync(join(opts.cwd!, repo, `${opts.taskId}.txt`), `written by ${opts.taskId}\n`);
        }
        session.reportComplete({ status: 'done', summary: 'Done.' });
      }, 5);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  };
  return runner;
}

function said(notifications: INotification): string {
  return [notifications.info, notifications.warn, notifications.error]
    .flatMap((fn) => vi.mocked(fn).mock.calls.map((call) => String(call[0])))
    .join('\n');
}

function compose(root: string, writes: readonly string[]) {
  const runner = writingRunner(writes);
  const notifications = fakeNotification();
  const isolation = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
  const orchestrator = TaskOrchestrator.compose({ config: fakeConfig(), notifications, runner, output: new BufferedTaskOutputSource(), isolation, workspaceRoot: () => root });
  return { orchestrator, runner, notifications };
}

describe.skipIf(!hasGit)('a change task in a repo group that writes a repo it does not declare (ADR-0014)', () => {
  it('waits on the user, naming the repo, and lands none of its work', async () => {
    const root = pair();
    const { orchestrator, notifications } = compose(root, ['api', 'web']);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api'] })]);
    await orchestrator.approveReview();

    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.status).toBe('awaiting_user'));
    expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed');
    const text = said(notifications);
    expect(text).toContain('Task "Change the api" passed, but it wrote web, which is not among the repos it declares (api), so none of it landed.');
    expect(text).not.toMatch(/git could not/);
    const integration = git(join(root, 'api'), 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/*/integration');
    for (const repo of ['api', 'web']) {
      expect(git(join(root, repo), 'ls-tree', '-r', '--name-only', integration).split('\n'), repo).not.toContain('t1.txt');
    }
  });

  it('lands its kept work once its repos include that repo, without running it again', async () => {
    const root = pair();
    const { orchestrator, runner } = compose(root, ['api', 'web']);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed'));

    orchestrator.storeInstance.update('t1', { repos: ['api', 'web'] });
    await orchestrator.landKeptWork('t1');

    expect(orchestrator.storeInstance.get('t1')?.status).toBe('completed');
    expect(runner.spawn).toHaveBeenCalledTimes(1);
    const integration = git(join(root, 'api'), 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/*/integration');
    for (const repo of ['api', 'web']) expect(git(join(root, repo), 'show', `${integration}:t1.txt`), repo).toBe('written by t1');
  });

  it('lands a task that wrote only what it declares', async () => {
    const root = pair();
    const { orchestrator } = compose(root, ['api']);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.status).toBe('completed'));
  });
});
