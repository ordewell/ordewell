import { describe, it, expect, vi, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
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

/** A runner that writes one file in each repo it is told to, in the task workspace it was handed, does `after`, then passes. */
function writingRunner(repos: readonly string[], after?: () => void) {
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      setTimeout(() => {
        for (const repo of repos) {
          mkdirSync(join(opts.cwd!, repo), { recursive: true });
          writeFileSync(join(opts.cwd!, repo, `${opts.taskId}.txt`), `written by ${opts.taskId}\n`);
        }
        after?.();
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

/** A runner that does `act` in the task workspace on each spawn, numbered from 1, and records whether web's file was already there, then passes. */
function actingRunner(act: (cwd: string, spawn: number) => void) {
  const seen: { hadWeb: boolean }[] = [];
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}-${seen.length + 1}`, opts.taskId);
      seen.push({ hadWeb: existsSync(join(opts.cwd!, 'web', `${opts.taskId}.txt`)) });
      const spawn = seen.length;
      setTimeout(() => {
        act(opts.cwd!, spawn);
        session.reportComplete({ status: 'done', summary: 'Done.' });
      }, 5);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  };
  return { runner, seen };
}

function said(notifications: INotification): string {
  return [notifications.info, notifications.warn, notifications.error]
    .flatMap((fn) => vi.mocked(fn).mock.calls.map((call) => String(call[0])))
    .join('\n');
}

function compose(root: string, writes: readonly string[] | IRunner, after?: () => void) {
  const runner = Array.isArray(writes) ? writingRunner(writes, after) : writes as IRunner;
  const notifications = fakeNotification();
  const isolation = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
  const orchestrator = TaskOrchestrator.compose({ config: fakeConfig(), notifications, runner, output: new BufferedTaskOutputSource(), isolation, workspaceRoot: () => root });
  return { orchestrator, runner, notifications };
}

/**
 * Task t1's repos narrowed to api while it runs, after its worktrees were cut with web declared. Undeclared from the
 * start, web would be the run's read-only snapshot (GitWorktreeIsolation.snapshots.e2e.test.ts), which no write reaches
 * a landing through.
 */
function narrowToApi(orchestrator: TaskOrchestrator): void {
  orchestrator.storeInstance.update('t1', { repos: ['api'] });
}

describe.skipIf(!hasGit)('a change task in a repo group that writes a repo it does not declare (ADR-0014)', () => {
  it('waits on the user, naming the repo, and lands none of its work', async () => {
    const root = pair();
    const { orchestrator, notifications } = compose(root, ['api', 'web'], () => narrowToApi(orchestrator));
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api', 'web'] })]);
    await orchestrator.approveReview();

    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.status).toBe('awaiting_user'));
    expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed');
    // Kept for the waits that word it, none of which may call it git's refusal.
    expect(orchestrator.storeInstance.get('t1')?.verdict?.undeclaredWrites).toEqual(['web']);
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
    const { orchestrator, runner } = compose(root, ['api', 'web'], () => narrowToApi(orchestrator));
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api', 'web'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed'));

    orchestrator.storeInstance.update('t1', { repos: ['api', 'web'] });
    await orchestrator.landKeptWork('t1');

    expect(orchestrator.storeInstance.get('t1')?.status).toBe('completed');
    expect(orchestrator.storeInstance.get('t1')?.verdict?.undeclaredWrites).toBeUndefined();
    expect(runner.spawn).toHaveBeenCalledTimes(1);
    const integration = git(join(root, 'api'), 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/*/integration');
    for (const repo of ['api', 'web']) expect(git(join(root, repo), 'show', `${integration}:t1.txt`), repo).toBe('written by t1');
  });

  it('goes on from its kept work when retried once its repos include that repo', async () => {
    const root = pair();
    const write = (cwd: string, repo: string) => writeFileSync(join(cwd, repo, 't1.txt'), `written by t1 in ${repo}\n`);
    const { runner, seen } = actingRunner((cwd, spawn) => {
      if (spawn === 1) {
        for (const repo of ['api', 'web']) write(cwd, repo);
        narrowToApi(orchestrator);
      }
    });
    const { orchestrator } = compose(root, runner);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api', 'web'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed'));

    orchestrator.storeInstance.update('t1', { repos: ['api', 'web'] });
    await orchestrator.retryTask('t1');

    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.status).toBe('completed'));
    expect(seen).toEqual([{ hadWeb: false }, { hadWeb: true }]);
    expect(vi.mocked(runner.spawn).mock.calls[1][0].prompt).toContain('wrote web, which its repos did not include then, so none of its work landed.');
    const integration = git(join(root, 'api'), 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/*/integration');
    for (const repo of ['api', 'web']) expect(git(join(root, repo), 'show', `${integration}:t1.txt`), repo).toBe(`written by t1 in ${repo}`);
  });

  it('starts afresh when retried with its repos as they were', async () => {
    const root = pair();
    const { runner, seen } = actingRunner((cwd, spawn) => {
      writeFileSync(join(cwd, 'api', 't1.txt'), 'api\n');
      if (spawn === 1) {
        writeFileSync(join(cwd, 'web', 't1.txt'), 'web\n');
        narrowToApi(orchestrator);
      }
    });
    const { orchestrator } = compose(root, runner);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api', 'web'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed'));

    await orchestrator.retryTask('t1');

    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.status).toBe('completed'));
    expect(seen).toEqual([{ hadWeb: false }, { hadWeb: false }]);
  });

  it('tells a runner it is moved to that its repos still do not include the repo, when they do not', async () => {
    const root = pair();
    const { runner, seen } = actingRunner((cwd, spawn) => {
      writeFileSync(join(cwd, 'api', 't1.txt'), 'api\n');
      if (spawn === 1) {
        writeFileSync(join(cwd, 'web', 't1.txt'), 'web\n');
        narrowToApi(orchestrator);
      }
    });
    const { orchestrator } = compose(root, runner);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api', 'web'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed'));

    orchestrator.storeInstance.update('t1', orchestrator.releaseMovedResume('t1', { assignedRunner: 'codex' }));
    orchestrator.storeInstance.admitRunner('codex');
    await orchestrator.retryTask('t1');

    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.status).toBe('awaiting_user'));
    const prompt = vi.mocked(runner.spawn).mock.calls[1][0].prompt;
    expect(prompt).toContain('wrote web, which its repos did not include, so none of its work landed. Its repos still do not include web');
    expect(prompt).not.toContain('Its repos include it now');
  });

  it('words a landing that fails in an undeclared repo for another reason as that reason', async () => {
    const root = pair();
    const { runner } = actingRunner((cwd) => {
      writeFileSync(join(cwd, 'api', 't1.txt'), 'api\n');
      rmSync(join(cwd, 'web'), { recursive: true, force: true });
      narrowToApi(orchestrator);
    });
    const { orchestrator, notifications } = compose(root, runner);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api', 'web'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed'));

    const text = said(notifications);
    expect(text).toMatch(/git could not integrate its work in web \(its worktree is gone/);
    expect(text).not.toContain('once its repos include');
    expect(orchestrator.storeInstance.get('t1')?.verdict?.undeclaredWrites).toBeUndefined();
  });

  // The write to the run's snapshot is gone once the snapshot is taken again, so landing the kept work would land without it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('offers a retry, never a landing of its kept work, for a task that wrote the snapshot of a repo it reads', async () => {
    const root = pair();
    const { runner } = actingRunner((cwd) => {
      writeFileSync(join(cwd, 'api', 't1.txt'), 'api\n');
      const web = join(cwd, 'web');
      chmodSync(web, 0o755);
      writeFileSync(join(web, 't1.txt'), 'web\n');
    });
    const { orchestrator, notifications } = compose(root, runner);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.awaitingReason).toBe('landing-failed'));

    const verdict = orchestrator.storeInstance.get('t1')?.verdict;
    expect(verdict?.lostSnapshotWrites).toEqual(['web']);
    expect(verdict?.undeclaredWrites).toBeUndefined();
    const text = said(notifications);
    expect(text).toContain('Task "Change the api" passed, but the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too');
    expect(text).toContain('Retry it: the retry reads web again without that write.');
    expect(text).not.toMatch(/once its repos include|land its kept work|git could not/i);
  });

  it('lands a task that wrote only what it declares', async () => {
    const root = pair();
    const { orchestrator } = compose(root, ['api']);
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', repos: ['api'] })]);
    await orchestrator.approveReview();
    await vi.waitFor(() => expect(orchestrator.storeInstance.get('t1')?.status).toBe('completed'));
  });
});
