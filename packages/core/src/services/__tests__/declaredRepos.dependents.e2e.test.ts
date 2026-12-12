import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, lstatSync, writeFileSync } from 'fs';
import { join } from 'path';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { createTask, type Task } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import { fakeConfig, FakeRunnerSession, removeDir } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import { git, hasGit, pair, roots } from './gitWorktreeIsolationKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

/** What a task found in api as it started: whether the file t1 writes was there, the commit api's checkout holds, and whether it was a link (a read-only snapshot) or a worktree of its own. */
interface Seen { apiHasT1: boolean; apiHead: string; apiIsLink: boolean; integrationTip: string }

/**
 * A runner that, for each task, records what it finds in api, then writes
 * `<task>.txt` in the repo `writes` names for it, and passes.
 */
function recordingRunner(root: string, writes: Record<string, string>) {
  const seen: Record<string, Seen> = {};
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      const api = join(opts.cwd!, 'api');
      const integration = git(join(root, 'api'), 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/*/integration');
      seen[opts.taskId] = {
        apiHasT1: existsSync(join(api, 't1.txt')),
        apiHead: git(api, 'rev-parse', 'HEAD'),
        apiIsLink: lstatSync(api).isSymbolicLink(),
        integrationTip: git(join(root, 'api'), 'rev-parse', integration),
      };
      setTimeout(() => {
        writeFileSync(join(opts.cwd!, writes[opts.taskId], `${opts.taskId}.txt`), `written by ${opts.taskId}\n`);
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

async function runPlan(tasks: Task[], writes: Record<string, string>) {
  const root = pair();
  const userHead = git(join(root, 'api'), 'rev-parse', 'HEAD');
  const { runner, seen } = recordingRunner(root, writes);
  const isolation = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
  const orchestrator = TaskOrchestrator.compose({ config: fakeConfig(), notifications: fakeNotification(), runner, output: new BufferedTaskOutputSource(), isolation, workspaceRoot: () => root });
  orchestrator.loadPlan(tasks);
  await orchestrator.approveReview();
  for (const t of tasks) await vi.waitFor(() => expect(orchestrator.storeInstance.get(t.id)?.status, t.id).toBe('completed'));
  return { root, seen, userHead };
}

const changeApi = (repos?: string[]) => createTask({ id: 't1', order: 1, title: 'Change the api', prompt: 'write', ...(repos ? { repos } : {}) });
const useInWeb = (over: Partial<Task> = {}) => createTask({ id: 't2', order: 2, title: 'Use it in web', prompt: 'write', repos: ['web'], dependencies: ['t1'], ...over });

// D20: a task sees a sibling's landed work in a repo it only reads when it depends on the task that landed it.
describe.skipIf(!hasGit)('a dependent task that reads a repo its dependency landed in (ADR-0014)', () => {
  it.each([
    ['declares api', ['api']],
    ['leaves its repos out', undefined],
  ])('reads the landed commit when the dependency %s and the dependent declares only web', async (_, repos) => {
    const { seen, userHead } = await runPlan([changeApi(repos), useInWeb()], { t1: 'api', t2: 'web' });

    expect(seen.t2.apiHasT1).toBe(true);
    expect(seen.t2.apiHead).toBe(seen.t2.integrationTip);
    expect(seen.t2.apiHead).not.toBe(userHead);
    // Still a read-only snapshot, not a worktree it could land from.
    expect(seen.t2.apiIsLink).toBe(true);
  });

  it('reads it through a dependency of a dependency too', async () => {
    const third = createTask({ id: 't3', order: 3, title: 'Polish web', prompt: 'write', repos: ['web'], dependencies: ['t2'] });

    const { seen } = await runPlan([changeApi(['api']), useInWeb(), third], { t1: 'api', t2: 'web', t3: 'web' });

    expect(seen.t3.apiHasT1).toBe(true);
    expect(seen.t3.apiIsLink).toBe(true);
  });

  it('reads the run\'s start in a repo no dependency of it landed in', async () => {
    // t2 depends on t1, which landed only in web: api is read as the run started.
    const { seen, userHead } = await runPlan([changeApi(['web']), useInWeb({ repos: ['web'] })], { t1: 'web', t2: 'web' });

    expect(seen.t2.apiHasT1).toBe(false);
    expect(seen.t2.apiHead).toBe(userHead);
    expect(seen.t2.apiIsLink).toBe(true);
  });
});
