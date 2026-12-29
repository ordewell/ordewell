import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { IRunner } from '../../interfaces/IRunner';
import { createTask } from '../../models/Task';
import { cleanEnv } from '../gitExec';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { fakeConfig, FakeRunnerSession, removeDir } from '../../testing';
import { closeSessions, makeSession } from './sessionTestKit';

/** The next goal beside what the person does to the merge with git, on a real repository. */

const roots: string[] = [];
afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const GOAL = 'Take care of #1/F1: “The Windows installer was not tested”';

/** A run of one task that landed a file and left a finding, merged into `main` by Merge all, and its plan as saved. */
async function mergedRun(findings: { severity: 'minor'; title: string }[] = [{ severity: 'minor', title: 'The Windows installer was not tested' }]) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-next-goal-')));
  roots.push(root);
  git(root, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) git(root, 'config', key, value);
  writeFileSync(join(root, 'README.md'), 'hello\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
  const base = git(root, 'rev-parse', 'HEAD');
  const runner: IRunner = {
    spawn: vi.fn(async ({ taskId, cwd }: Parameters<IRunner['spawn']>[0]) => {
      const agent = new FakeRunnerSession(`s-${taskId}`, taskId);
      setTimeout(() => {
        writeFileSync(join(cwd!, 'a.txt'), 'a\n');
        agent.reportComplete({ status: 'done', summary: 'Done.', findings });
      }, 5);
      return agent;
    }),
    stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
  };
  const session = makeSession({
    runner,
    isolation: createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' }),
    config: fakeConfig({ worktreeIsolation: true }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', mergeAtGatesAutomatically: false } }),
    workspaceRoot: () => root,
  });
  const now = new Date().toISOString();
  session.loadPlan({ tasks: [createTask({ id: 'a', order: 1, title: 'Add a', prompt: 'write a.txt' })], generatedAt: now, lastUpdated: now, status: 'approved', runners: ['claude-code'] }, 'goal', root);
  await session.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(session.runMergeView()).not.toBeNull(), { timeout: 20_000 });
  expect(await session.execute({ command: 'merge_all' }, { kind: 'user' })).toMatchObject({ ok: true });
  const offered = () => session.runSnapshot().nextGoal;
  await vi.waitFor(() => expect(session.runSnapshot().whatNext).toBe(true));
  if (findings.length > 0) expect(offered()).toBe(GOAL);
  return { root, base, session, offered, reopen: () => session.loadPlan(structuredClone(session.planState!), 'goal', root) };
}

it('is gone once a session is opened again after its merge was taken back out of the branch', async () => {
  const { root, base, offered, reopen } = await mergedRun();
  // Another run cut from the merge keeps it on a branch of Ordewell's, which is not the person's.
  git(root, 'branch', 'ordewell/other/integration');
  git(root, 'reset', '-q', '--hard', base);

  reopen();

  await vi.waitFor(() => expect(offered()).toBeUndefined());
});

it('says a clean merge is where the person goes on, though it offers no goal, and still does when the session is opened again', async () => {
  const { session, offered, reopen } = await mergedRun([]);
  expect(offered()).toBeUndefined();

  reopen();

  await vi.waitFor(() => expect(session.runSnapshot().whatNext).toBe(true));
});

it('hands git nothing a plan file names that is no commit, or lies outside the workspace', async () => {
  const { root, base } = await mergedRun();
  const isolation = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });

  await expect(isolation.takenOut!(root, [{ repo: '.', merge: '--all' }])).rejects.toThrow('Invalid recorded landing commit');
  await expect(isolation.takenOut!(root, [{ repo: '..', merge: base }])).rejects.toThrow('outside the workspace');
  // Git has cleared a commit away that no branch held.
  expect(await isolation.takenOut!(root, [{ repo: '.', merge: 'a'.repeat(40) }])).toBe(true);
});

it('stays where the merge stands on the branch and another is checked out', async () => {
  const { root, base, offered, reopen } = await mergedRun();
  git(root, 'checkout', '-q', '-b', 'other', base);

  reopen();

  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(offered()).toBe(GOAL);
});
