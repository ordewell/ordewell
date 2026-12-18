import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, parse } from 'path';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { LeaseHost } from '../sessionLease';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import type { IsolationRun, IWorktreeIsolation } from '../../interfaces/IWorktreeIsolation';
import { createTask, type LegacyPlanState } from '../../models/Task';
import { fakeConfig, removeDir } from '../../testing';
import { saveSession } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { LeftoverSweep } from '../leftoverSweep';
import { createWorkspaceReader } from '../workspaceReader';
import { closeSessions, makeSession } from './sessionTestKit';

/*
 * A saved session is a file in the workspace, which a repository can ship.
 * Every path its run record names is checked against the live workspace
 * before anything is removed by it: a record that does not resolve to this
 * workspace's own run folder is left alone.
 *
 * Each test builds its tree two levels below a fresh temp directory, so even
 * a record that climbs out of the workspace stays inside that directory.
 */

const env = () => {
  const e = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete e[k];
  return e;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const roots: string[] = [];
afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const SESSION = 'session-rec00001';

interface Tree {
  /** The fresh temp directory everything lives in. */
  top: string;
  /** The workspace, a git repository at `top/a/ws`. */
  workspace: string;
  /** A file in a folder beside the workspace, at `top/a/beside/marker.txt`. */
  marker: string;
}

function tree(): Tree {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-saved-run-')));
  roots.push(top);
  const workspace = join(top, 'a', 'ws');
  mkdirSync(workspace, { recursive: true });
  const marker = join(top, 'a', 'beside', 'marker.txt');
  mkdirSync(join(top, 'a', 'beside'));
  writeFileSync(marker, 'beside the workspace\n');
  git(workspace, 'init', '-q', '-b', 'main');
  git(workspace, 'config', 'user.name', 'T');
  git(workspace, 'config', 'user.email', 't@example.com');
  git(workspace, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(workspace, 'README.md'), 'hello\n');
  git(workspace, 'add', '-A');
  git(workspace, 'commit', '-q', '-m', 'initial');
  return { top, workspace, marker };
}

function intact(t: Tree): void {
  expect(existsSync(t.marker)).toBe(true);
  expect(existsSync(join(t.workspace, 'README.md'))).toBe(true);
  expect(existsSync(join(t.workspace, '.git'))).toBe(true);
}

function record(t: Tree, fields: Partial<IsolationRun>): IsolationRun {
  return { id: 'run00001', session: SESSION, workspaceRoot: t.workspace, repos: [], shared: [], sharedRepos: [], tasks: {}, ...fields };
}

const plan = (run: IsolationRun): LegacyPlanState => ({
  tasks: [createTask({ id: 't1', order: 1, title: 'Do it', prompt: 'do it' })],
  runners: ['claude-code'],
  status: 'approved',
  generatedAt: '2026-12-01T10:00:00.000Z',
  isolation: { run, resolvers: {} },
}) as unknown as LegacyPlanState;

/** The isolation, with every call counted, so a test can wait out whatever an adoption asked of git. */
function tracked(): { isolation: IWorktreeIsolation; settled: () => Promise<void> } {
  const real = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
  const pending: Promise<unknown>[] = [];
  const isolation = new Proxy(real, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (result instanceof Promise) pending.push(result.catch(() => undefined));
        return result;
      };
    },
  });
  return {
    isolation,
    settled: async () => {
      for (let seen = -1; seen !== pending.length;) {
        seen = pending.length;
        await new Promise((r) => setTimeout(r, 50));
        await Promise.all(pending);
      }
    },
  };
}

async function load(t: Tree, run: IsolationRun): Promise<void> {
  const { isolation, settled } = tracked();
  const session = makeSession({
    config: fakeConfig({ worktreeIsolation: true }),
    isolation,
    registry: new RunnerRegistry(),
    workspaceRoot: () => t.workspace,
    saveSession,
    openTaskLog,
    leaseHost: new LeaseHost(),
    sessionId: SESSION,
  });
  saveSession(plan(run), 'The goal', t.workspace, SESSION);
  session.loadPlan(plan(run), 'The goal', t.workspace, { sessionId: SESSION });
  await settled();
}

describe('loading a saved session whose run record leads outside the workspace', () => {
  it.each(['../..', '../../..'])('removes nothing for a run id of %s', async (id) => {
    const t = tree();
    await load(t, record(t, { id }));
    intact(t);
  });

  it('removes nothing under a state root the record names for a session that is no child', async () => {
    const t = tree();
    const beside = join(t.top, 'a');
    const kept = join(beside, '.ordewell', 'worktrees', 'run00001', 'other', 'marker.txt');
    mkdirSync(join(kept, '..'), { recursive: true });
    writeFileSync(kept, 'not this workspace\'s\n');
    await load(t, record(t, { stateRoot: beside }));
    intact(t);
    expect(existsSync(kept)).toBe(true);
  });
});

describe('the leftover sweep over a saved run record that leads outside the workspace', () => {
  const sweep = (t: Tree) => new LeftoverSweep({ workspace: t.workspace, isolation: tracked().isolation, held: () => false }).run();

  // What the record says the run shares is not counted as work, so without the checks the sweep would judge these folders safe to free.
  it('frees nothing for a run id of ../../..', async () => {
    const t = tree();
    saveSession(plan(record(t, { id: '../../..', shared: ['.git', '.ordewell', 'README.md', 'marker.txt'] })), 'The goal', t.workspace, SESSION);
    const result = await sweep(t);
    intact(t);
    expect(result.freed.runs).toBe(0);
  });

  it('frees nothing for a run whose workspace root is another folder', async () => {
    const t = tree();
    const beside = join(t.top, 'a');
    const kept = join(beside, '.ordewell', 'worktrees', 'run00001', 'other', 'marker.txt');
    mkdirSync(join(kept, '..'), { recursive: true });
    writeFileSync(kept, 'not this workspace\'s\n');
    saveSession(plan(record(t, { workspaceRoot: beside, shared: ['marker.txt'] })), 'The goal', t.workspace, SESSION);
    await sweep(t);
    intact(t);
    expect(existsSync(kept)).toBe(true);
  });
});

/** A run of this workspace as Ordewell starts one, its integration branch made. */
function ownRun(t: Tree, fields: Partial<IsolationRun> = {}): IsolationRun {
  const baseRef = git(t.workspace, 'rev-parse', 'HEAD');
  git(t.workspace, 'branch', 'ordewell/run00001/integration', baseRef);
  return record(t, { repos: [{ path: '.', root: t.workspace, baseRef, baseBranch: 'main', integrationBranch: 'ordewell/run00001/integration' }], ...fields });
}

describe('a saved run record naming paths outside its run', () => {
  it('keeps a leftover folder that holds work when the record marks every path as already let go', async () => {
    const t = tree();
    const leftover = join(t.workspace, '.ordewell', 'worktrees', 'run00001', '9-left', 'notes.txt');
    mkdirSync(join(leftover, '..'), { recursive: true });
    writeFileSync(leftover, 'work nobody kept\n');
    await load(t, ownRun(t, { deferredRemovals: [parse(t.top).root] }));
    intact(t);
    expect(existsSync(leftover)).toBe(true);
  });

  it('leaves a branch of a repository beside the workspace that a repo path climbing out of it names', async () => {
    const t = tree();
    const other = besideRepo(t);
    git(other, 'branch', 'keep-me');
    const run = record(t, { repos: [{ path: join('..', 'other'), root: other, baseRef: git(other, 'rev-parse', 'HEAD'), integrationBranch: 'keep-me' }] });
    saveSession(plan(run), 'The goal', t.workspace, SESSION);
    await new LeftoverSweep({ workspace: t.workspace, isolation: tracked().isolation, held: () => false }).run();
    intact(t);
    expect(git(other, 'branch', '--list', 'keep-me')).toContain('keep-me');
  });
});

describe('discarding a run whose own folder is a link to a folder beside the workspace', () => {
  it('leaves the modes of a snapshots folder there as they are', async () => {
    const t = tree();
    const beside = join(t.top, 'a', 'beside');
    const snapshots = join(beside, 'snapshots');
    const kept = join(snapshots, 'marker.txt');
    mkdirSync(snapshots);
    writeFileSync(kept, 'not this run\'s\n');
    chmodSync(kept, 0o444);
    chmodSync(snapshots, 0o555);
    mkdirSync(join(t.workspace, '.ordewell', 'worktrees'), { recursive: true });
    const runRoot = join(t.workspace, '.ordewell', 'worktrees', 'run00001');
    symlinkSync(beside, runRoot);
    const run = ownRun(t, {
      tasks: { t1: { taskId: 't1', order: 1, title: 'Do it', branch: 'ordewell/run00001/1-x', workspace: join(runRoot, '1-x'), status: 'active', repos: {} } },
    });
    try {
      const iso = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
      await iso.discard(run, { integration: 'delete' });

      intact(t);
      expect(existsSync(kept)).toBe(true);
      // Windows keeps only a read-only flag, and shows a read-only folder as 0o444.
      expect(statSync(snapshots).mode & 0o777).toBe(process.platform === 'win32' ? 0o444 : 0o555);
      expect(statSync(kept).mode & 0o777).toBe(0o444);
    } finally {
      chmodSync(snapshots, 0o755);
      chmodSync(kept, 0o644);
    }
  });
});

/** A repository of someone else's beside the workspace, at `top/a/other`. */
function besideRepo(t: Tree): string {
  const other = join(t.top, 'a', 'other');
  mkdirSync(other);
  git(other, 'init', '-q', '-b', 'main');
  git(other, 'config', 'user.name', 'T');
  git(other, 'config', 'user.email', 't@example.com');
  git(other, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(other, 'notes.txt'), 'theirs\n');
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', 'initial');
  return other;
}

describe('reading a saved run whose record names another folder', () => {
  it('reads nothing of a repository beside the workspace', async () => {
    const t = tree();
    const other = besideRepo(t);
    git(other, 'branch', 'ordewell/run00001/integration');
    const baseRef = git(other, 'rev-parse', 'HEAD');
    const run = record(t, { workspaceRoot: other, repos: [{ path: '.', root: other, baseRef, integrationBranch: 'ordewell/run00001/integration' }] });
    saveSession(plan(run), 'The goal', t.workspace, SESSION);
    const reader = createWorkspaceReader({ config: { workspaceRepos: [] } });
    await expect(reader.tree({ workspace: t.workspace, sessionId: SESSION, scope: 'integration', repo: '.' }, '')).rejects.toMatchObject({ code: 'gone' });
  });
});
