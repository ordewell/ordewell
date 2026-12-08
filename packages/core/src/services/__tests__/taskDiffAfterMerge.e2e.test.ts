import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IRunner } from '../../interfaces/IRunner';
import type { LegacyPlanState } from '../../models/Task';
import { fakeConfig, FakeRunnerSession, removeDir } from '../../testing';
import { loadSession, saveSession } from '../../utils/sessionStore';
import { defaultExecFile } from '../gitExec';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { readLandedDiff } from '../taskDiffRead';
import { createWorkspaceReader } from '../workspaceReader';
import { git, hasGit, initRepo, makeRepo, realpath } from './gitWorktreeIsolationKit';
import { closeSessions, makeSession, taskOf } from './sessionTestKit';
import { ctx, heldPlanner, plan, prose, task } from './supervisorTestKit';

/**
 * What a task changed, asked after its run merged and closed: the run record,
 * with each task's starting commit and branch, is gone, and the landing merges
 * stay in the user's history. Both readers of a diff are asked, the planner's
 * `task_diff` and the host route's, over real git isolation.
 */

const roots: string[] = [];
afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const reader = createWorkspaceReader({ config: { workspaceRepos: [] } });

/** A session that ran one task writing `slugify.js` and woke its supervisor, the run merged automatically unless `merge` is off. */
async function mergedRun(sessionId: string, merge = true) {
  const workspace = makeRepo();
  roots.push(workspace);
  const config = fakeConfig({ worktreeIsolation: true });
  const planner = heldPlanner();
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      setTimeout(() => {
        writeFileSync(join(opts.cwd!, 'slugify.js'), 'export const slugify = (s) => s;\n');
        session.reportComplete({ status: 'done', summary: 'Wrote it.' });
      }, 5);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  };
  const messages: string[] = [];
  const session = makeSession({
    config,
    runner,
    aiService: planner.aiService,
    sessionId,
    saveSession,
    isolation: createWorktreeIsolation({ config, resolvePath: async () => process.env.PATH ?? '' }),
    workspaceRoot: () => workspace,
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', mergeAtGatesAutomatically: merge } }),
    broadcast: (m) => messages.push(m.type),
  });
  session.loadPlan(plan([task('t1', 1)]), 'build it', workspace);
  await session.execute({ command: 'run_plan' }, { kind: 'user' });
  if (merge) await vi.waitFor(() => expect(messages).toContain('run_closed'), { timeout: 20_000 });
  await vi.waitFor(() => expect(planner.calls.length).toBe(1), { timeout: 20_000 });
  const ask = async (args: { task: string; path?: string; repo?: string }) => {
    const reply = await planner.tools().taskDiff!(args, ctx);
    return { isError: reply.isError, body: JSON.parse(reply.text) as Record<string, unknown> };
  };
  const done = () => planner.calls[0].finish(prose('Done.'));
  return { workspace, session, planner, ask, done };
}

/** The saved session opened again, as `change` leaves its plan, and asked by a planner of its own. */
async function reopened(workspace: string, sessionId: string, change: (saved: LegacyPlanState) => void) {
  const saved = loadSession(sessionId, workspace)!;
  change(saved.plan);
  const planner = heldPlanner();
  const session = makeSession({ aiService: planner.aiService, sessionId: `${sessionId}-again`, saveSession, workspaceRoot: () => workspace });
  session.loadPlan(saved.plan, 'build it', workspace);
  const chatted = session.continueConversation('what did task 1 change?');
  await vi.waitFor(() => expect(planner.calls.length).toBe(1), { timeout: 20_000 });
  const reply = await planner.tools().taskDiff!({ task: '#1' }, ctx);
  planner.calls[0].finish(prose('Done.'));
  await chatted;
  saveSession(session.planState!, 'build it', workspace, `${sessionId}-again`);
  return { planner: JSON.parse(reply.text) as Record<string, unknown>, host: await reader.taskDiff(workspace, `${sessionId}-again`, 't1', {}) };
}

describe.skipIf(!hasGit)('a task diff after its run merged and closed', () => {
  it('lists the files and reads a patch, for the planner and for the host', async () => {
    const env = await mergedRun('merged-diff');
    // The run closed: no task branch is left to read from.
    expect(git(env.workspace, 'branch', '--list', 'ordewell/*')).toBe('');
    expect(env.session.isolationView()).toBeNull();
    expect(taskOf(env.session, 't1')?.status).toBe('completed');

    const list = await env.ask({ task: '#1' });
    expect(list.isError).toBeFalsy();
    expect(list.body.output).toContain('[repo .] slugify.js: +1 -0\n');
    const patch = await env.ask({ task: '#1', path: 'slugify.js' });
    expect(patch.body.output).toContain('+export const slugify = (s) => s;');

    expect(await reader.taskDiff(env.workspace, 'merged-diff', 't1', {}))
      .toEqual({ available: true, text: '[repo .] slugify.js: +1 -0\n' });
    expect(await reader.taskDiff(env.workspace, 'merged-diff', 't1', { path: 'slugify.js' }))
      .toMatchObject({ available: true, text: expect.stringContaining('+export const slugify = (s) => s;') });
    env.done();
  });

  it('gives the host the whole file on each side, which no scope can read any more', async () => {
    const env = await mergedRun('merged-sides');
    env.done();
    const target = { workspace: env.workspace, repo: '.', scope: 'task' as const, sessionId: 'merged-sides', taskId: 't1' };
    await expect(reader.content(target, 'slugify.js')).rejects.toMatchObject({ code: 'gone' });

    expect(await reader.taskDiff(env.workspace, 'merged-sides', 't1', { repo: '.', path: 'slugify.js' }))
      .toMatchObject({ available: true, sides: { before: '', after: 'export const slugify = (s) => s;\n' } });
    // The planner reads the patch alone, as before.
    expect((await env.ask({ task: '#1', path: 'slugify.js' })).body).not.toHaveProperty('sides');
  });

  it('gives them too for a landed task of a run still open, whose branch landing removed', async () => {
    const env = await mergedRun('open-sides', false);
    env.done();
    expect(git(env.workspace, 'branch', '--list', 'ordewell/*/1-*')).toBe('');

    expect(await reader.taskDiff(env.workspace, 'open-sides', 't1', { repo: '.', path: 'slugify.js' }))
      .toMatchObject({ available: true, sides: { before: '', after: 'export const slugify = (s) => s;\n' } });
    await env.session.discardRun();
  });

  it('names the merge commit instead of a diff once the checkout no longer holds it', async () => {
    const env = await mergedRun('reset-away');
    const merge = git(env.workspace, 'rev-parse', 'HEAD');
    git(env.workspace, 'reset', '--hard', '-q', 'HEAD^1');

    const read = await env.ask({ task: '#1' });
    expect(read.isError).toBeFalsy();
    expect(read.body).toMatchObject({ available: false, cause: 'not-attributable', task: { ref: '#1', status: 'completed' } });
    expect(read.body).not.toHaveProperty('ok');
    expect(read.body.output).toBeUndefined();
    // A read that could not be made stays a failed call.
    const refused = await env.ask({ task: '#1', path: '../outside' });
    expect(refused).toMatchObject({ isError: true, body: { ok: false } });
    const host = await reader.taskDiff(env.workspace, 'reset-away', 't1', {});
    expect(host).toMatchObject({ available: false, cause: 'not-attributable' });
    for (const reason of [host.available ? '' : host.reason, JSON.stringify(read.body)]) {
      expect(reason).toContain('not in the branch you have checked out');
      expect(reason).toContain(`git show -m --first-parent ${merge.slice(0, 12)}`);
      expect(reason).not.toContain('no isolated run');
    }
    env.done();
  });

  it('says the run merged and where to look, for a session saved before the merge commits were kept', async () => {
    const env = await mergedRun('old-session');
    env.done();
    const read = await reopened(env.workspace, 'old-session', (saved) => {
      delete saved.tasks[0].handoff!.change!.landings;
    });
    const said = 'this session\'s run was merged and closed';
    expect(read.host).toMatchObject({ available: false, cause: 'not-attributable', reason: expect.stringContaining(said) });
    for (const reason of [read.host.available ? '' : read.host.reason, JSON.stringify(read.planner)]) {
      expect(reason).toContain('git log --first-parent --stat');
      expect(reason).not.toContain('no isolated run');
    }
    expect(read.planner.output).toBeUndefined();
  });

  it('does not claim a merge for such a session whose run closed without one', async () => {
    const env = await mergedRun('old-discarded', false);
    env.done();
    await env.session.discardRun();
    const read = await reopened(env.workspace, 'old-discarded', (saved) => {
      delete saved.tasks[0].handoff!.change!.landings;
    });
    expect(read.host).toMatchObject({ available: false, cause: 'not-attributable', reason: expect.stringContaining('the run that landed this task has closed') });
    expect(read.planner).toMatchObject({ available: false, cause: 'not-attributable', reason: read.host.available ? '' : read.host.reason });
  });

  it('names the merge commit of work discarded with its run', async () => {
    const env = await mergedRun('discarded', false);
    const landing = taskOf(env.session, 't1')!.handoff!.change!.landings![0].merge;
    env.done();
    await env.session.discardRun();
    expect(git(env.workspace, 'branch', '--list', 'ordewell/*')).toBe('');

    const host = await reader.taskDiff(env.workspace, 'discarded', 't1', {});
    expect(host).toMatchObject({ available: false, cause: 'not-attributable' });
    expect(host.available ? '' : host.reason).toContain(`git show -m --first-parent ${landing.slice(0, 12)}`);
    expect(host.available ? '' : host.reason).not.toContain('merged and closed');
  });
});

/** A merge of its own, as a landing makes one: `files` committed on a branch (null removes one), then merged with `--no-ff`. */
function landing(root: string, branch: string, files: Record<string, string | null>): string {
  git(root, 'switch', '-q', '-c', branch);
  for (const [file, content] of Object.entries(files)) {
    if (content === null) rmSync(join(root, file));
    else writeFileSync(join(root, file), content);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', branch);
  git(root, 'switch', '-q', 'main');
  git(root, 'merge', '-q', '--no-ff', '-m', `Merge: ${branch}`, branch);
  return git(root, 'rev-parse', 'HEAD');
}

describe.skipIf(!hasGit)('the whole files the host reads from landing merges', () => {
  /** A copy of a merged run's saved session, its task's landings swapped for merges `make` builds on top of it. */
  async function landedAs(sessionId: string, make: (workspace: string) => string[]) {
    const env = await mergedRun(sessionId);
    env.done();
    const merges = make(env.workspace);
    const saved = loadSession(sessionId, env.workspace)!;
    saved.plan.tasks[0].handoff!.change!.landings = merges.map((merge) => ({ repo: '.', merge }));
    // Under an id of its own, so no late save of the live session writes over it: a file name holds an id's first eight characters.
    saveSession(saved.plan, 'build it', env.workspace, `landed-${sessionId}`);
    return async (path: string) => {
      const read = await reader.taskDiff(env.workspace, `landed-${sessionId}`, 't1', { repo: '.', path });
      expect(read).toMatchObject({ available: true });
      return read.available ? read.sides : undefined;
    };
  }

  it('gives a removed file its before side, and an edited one both, unchanged lines included', async () => {
    const sides = await landedAs('sides-removed', (root) => {
      writeFileSync(join(root, 'kept.txt'), 'a\nb\nc\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'kept');
      return [landing(root, 'change', { 'slugify.js': null, 'kept.txt': 'a\nB\nc\n' })];
    });
    expect(await sides('slugify.js')).toEqual({ before: 'export const slugify = (s) => s;\n', after: '' });
    expect(await sides('kept.txt')).toEqual({ before: 'a\nb\nc\n', after: 'a\nB\nc\n' });
  });

  it('joins two landings of a file only while nothing else changed it between them', async () => {
    const sides = await landedAs('sides-two', (root) => {
      const first = landing(root, 'first', { 'joined.txt': 'one\n', 'parted.txt': 'one\n' });
      landing(root, 'sibling', { 'parted.txt': 'sibling\n' });
      return [first, landing(root, 'second', { 'joined.txt': 'two\n', 'parted.txt': 'two\n' })];
    });
    expect(await sides('joined.txt')).toEqual({ before: '', after: 'two\n' });
    expect(await sides('parted.txt')).toBeUndefined();
  });

  it('sends the patch alone for a file too large to show, or binary on one side', async () => {
    const sides = await landedAs('sides-unshown', (root) => [
      landing(root, 'unshown', { 'large.txt': 'x\n'.repeat(600_000), 'blob.bin': 'a\0b', 'small.txt': 'small\n' }),
    ]);
    expect(await sides('large.txt')).toBeUndefined();
    expect(await sides('blob.bin')).toBeUndefined();
    expect(await sides('small.txt')).toEqual({ before: '', after: 'small\n' });
  });
});

describe.skipIf(!hasGit)('a diff read from landing merges', () => {
  const invoker = { exec: defaultExecFile, resolvePath: async () => process.env.PATH ?? '' };

  function repo(): string {
    const root = makeRepo();
    roots.push(root);
    return root;
  }

  it('reads a file two landings changed as one, with both patches', async () => {
    const root = repo();
    const first = landing(root, 'first', { 'a.txt': 'one\n' });
    const second = landing(root, 'second', { 'a.txt': 'two\n', 'b.txt': 'b\n' });
    const landings = [{ repo: '.', merge: first }, { repo: '.', merge: second }];

    expect(await readLandedDiff(invoker, root, landings, {}))
      .toEqual({ available: true, text: '[repo .] a.txt: +2 -1\n[repo .] b.txt: +1 -0\n' });
    const patch = await readLandedDiff(invoker, root, landings, { path: 'a.txt' });
    expect(patch).toMatchObject({ available: true, text: expect.stringMatching(/\+one[\s\S]*-one\n\+two/) });
    expect(await readLandedDiff(invoker, root, landings, { names: true })).toEqual({ available: true, text: 'a.txt\0b.txt' });
  });

  it('reads each repository of a group from its own merge, and the one `repo` selects', async () => {
    const workspace = realpath(mkdtempSync(join(tmpdir(), 'ordewell-landed-')));
    roots.push(workspace);
    const api = initRepo(join(workspace, 'api'));
    const web = initRepo(join(workspace, 'web'));
    const landings = [{ repo: 'api', merge: landing(api, 'one', { 'api.txt': 'a\n' }) }, { repo: 'web', merge: landing(web, 'two', { 'web.txt': 'w\n' }) }];

    expect(await readLandedDiff(invoker, workspace, landings, {}))
      .toEqual({ available: true, text: '[repo api] api.txt: +1 -0\n[repo web] web.txt: +1 -0\n' });
    expect(await readLandedDiff(invoker, workspace, landings, { repo: 'web' }))
      .toEqual({ available: true, text: '[repo web] web.txt: +1 -0\n' });
    expect(await readLandedDiff(invoker, workspace, landings, { names: true }))
      .toEqual({ available: true, text: 'api/api.txt\0web/web.txt' });
    expect(await readLandedDiff(invoker, workspace, landings, { repo: 'docs' })).toMatchObject({ available: false, cause: 'error' });

    git(web, 'reset', '-q', '--hard', 'HEAD^1');
    expect(await readLandedDiff(invoker, workspace, landings, {}))
      .toMatchObject({ available: false, cause: 'not-attributable', reason: expect.stringContaining(`git -C web show -m --first-parent ${landings[1].merge.slice(0, 12)}`) });
  });

  it('says so when git no longer has the merge, and fails on a plan naming anything but one', async () => {
    const root = repo();
    const merge = landing(root, 'only', { 'a.txt': 'a\n' });
    const gone = '0123456789012345678901234567890123456789';

    expect(await readLandedDiff(invoker, root, [{ repo: '.', merge: gone }], {}))
      .toMatchObject({ available: false, cause: 'not-attributable', reason: expect.stringContaining('git no longer has') });
    for (const landings of [[{ repo: '.', merge: 'HEAD' }], [{ repo: '..', merge }]]) {
      expect(await readLandedDiff(invoker, root, landings, {})).toMatchObject({ available: false, cause: 'error' });
    }
    expect(await readLandedDiff(invoker, root, [{ repo: '.', merge }], { path: '../a.txt' })).toMatchObject({ available: false, cause: 'error' });
    expect(await readLandedDiff(invoker, root, [{ repo: '.', merge }], { path: 'nope.txt' })).toMatchObject({ available: false, cause: 'error' });
  });
});

