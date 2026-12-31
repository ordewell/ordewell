// Sessions that start a run in one repository at the same moment: the clean-up of one never takes what another has just made. Real git, real leases, and the other session in a process of its own.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { build } from 'esbuild';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig, patient, removeDir } from '../../testing';
import { saveSession } from '../../utils/sessionStore';
import { leaseFile, type SessionLeaseRecord } from '../../utils/leaseRecord';
import { defaultExecFile, type GitExecFn } from '../gitExec';
import { LeaseHost } from '../sessionLease';
import { branches, create, git, hasGit, pair, realpath, repo, roots, task, worktreePaths } from './gitWorktreeIsolationKit';
import { mark, marked } from './mergingSession';
import type { Starting } from './startingSession';

const releases: Array<() => void> = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  while (releases.length) releases.pop()!();
  while (children.length) children.pop()!.kill('SIGKILL');
  while (roots.length) await removeDir(roots.pop()!);
});

let bundled = '';
beforeAll(async () => {
  bundled = realpath(mkdtempSync(join(tmpdir(), 'ordewell-starting-')));
  await build({ entryPoints: [join(__dirname, 'startingSession.ts')], outfile: join(bundled, 'session.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', external: ['vitest'] });
});
afterAll(() => removeDir(bundled));

function folder(name: string): string {
  const dir = realpath(mkdtempSync(join(tmpdir(), `ordewell-${name}-`)));
  roots.push(dir);
  return dir;
}

/** Another Ordewell process that has just started a run in `dir` and has no task at work yet. */
async function anotherStarted(starting: Omit<Starting, 'gate'>) {
  const gate = folder('gate');
  writeFileSync(join(gate, 'in.json'), JSON.stringify({ ...starting, gate }));
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const [session, gate] = process.argv.slice(1);
    require(session).startAsSession(JSON.parse(fs.readFileSync(gate + '/in.json', 'utf8')))
      .then((result) => fs.writeFileSync(gate + '/out.json', JSON.stringify(result)));
  `, join(bundled, 'session.cjs'), gate], { stdio: ['ignore', 'ignore', 'pipe'] });
  children.push(child);
  let said = '';
  child.stderr.on('data', (chunk) => { said += String(chunk); });
  const ended = new Promise<number | null>((resolve) => child.on('close', resolve));
  await Promise.race([marked(gate, 'started', 60_000), ended]);
  if (!existsSync(join(gate, 'started'))) throw new Error(`the other session never started its run: ${said}`);
  return {
    run: JSON.parse(readFileSync(join(gate, 'run.json'), 'utf8')) as IsolationRun,
    async firstTask(): Promise<string> {
      mark(gate, 'go');
      const code = await ended;
      if (code !== 0) throw new Error(`the other session exited ${String(code)}: ${said}`);
      return (JSON.parse(readFileSync(join(gate, 'out.json'), 'utf8')) as { cwd: string }).cwd;
    },
    async crash(): Promise<void> {
      child.kill('SIGKILL');
      await ended;
    },
  };
}

const iso = (execFileImpl?: GitExecFn) => create({ config: fakeConfig({ worktreeIsolation: true }), ...(execFileImpl ? { execFileImpl } : {}) });

/** Holds `session`'s lease here, as a second window of this process does; the answer lets it go. */
function opens(session: string, dir: string): () => void {
  const lease = new LeaseHost().lease(() => undefined);
  lease.claim(session, dir);
  const close = () => lease.release();
  releases.push(close);
  return close;
}

/** This process's session, its lease held, starting a run and sweeping as a start does. */
async function startsHere(dir: string, session = 'session-here', sweeping = iso()): Promise<IsolationRun> {
  opens(session, dir);
  const run = { ...await iso().startRun(dir, undefined, { session }), session };
  await sweeping.sweep(run);
  return run;
}

/** `session`'s saved file, naming `run` as its own or no run at all. */
function saved(dir: string, session: string, run?: IsolationRun): void {
  saveSession({
    tasks: [], generatedAt: '2026-12-31T00:00:00Z', lastUpdated: '2026-12-31T00:00:00Z', status: 'approved', runners: [],
    ...(run ? { isolation: { run: { ...run, session }, resolvers: {} } } : {}),
  }, 'goal', dir, session);
}

/** A run of `session`'s that landed one task, which the user's branch has taken. */
async function mergedRun(dir: string, session: string, owner: { session: string } | undefined = { session }): Promise<IsolationRun> {
  const run = await iso().startRun(dir, undefined, owner);
  const t = task(1, 'Add a file');
  const { cwd } = await iso().prepare(t, run);
  writeFileSync(join(cwd, `${session}.txt`), 'landed\n');
  expect(await iso().integrate(t, run)).toBe('merged');
  await iso().handoff(run);
  git(dir, 'merge', '-q', '--no-edit', run.repos[0].integrationBranch);
  return run;
}

const integrations = (dir: string): string[] => git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/').split('\n').filter(Boolean).sort();
const branchesOf = (...runs: IsolationRun[]): string[] => runs.map((run) => `ordewell/${run.id}/integration`).sort();

describe.skipIf(!hasGit)('a run started while another session starts one', () => {
  it('leaves the other\'s branch, and its first task starts', async () => {
    const dir = repo();
    const other = await anotherStarted({ dir, session: 'session-other' });

    const here = await startsHere(dir);

    expect(integrations(dir)).toEqual(branchesOf(other.run, here));
    expect(existsSync(await other.firstTask())).toBe(true);
  }, patient(60_000));

  it('clears the branch of one that crashed right after its start', async () => {
    const dir = repo();
    const other = await anotherStarted({ dir, session: 'session-other' });
    await other.crash();

    const here = await startsHere(dir);

    expect(integrations(dir)).toEqual(branchesOf(here));
  }, patient(60_000));

  it('leaves a subplanner\'s, whose root alone holds a lease', async () => {
    const dir = repo();
    const other = await anotherStarted({ dir, session: 'session-other', owner: { session: 'session-other', child: 'session-child' } });

    const here = await startsHere(dir);

    expect(integrations(dir)).toEqual(branchesOf(other.run, here));
    expect(existsSync(await other.firstTask())).toBe(true);
  }, patient(60_000));

  it('leaves it in every repository of a group, one that could not be isolated aside', async () => {
    const dir = pair();
    mkdirSync(join(dir, 'empty'));
    git(join(dir, 'empty'), 'init', '-q');
    const other = await anotherStarted({ dir, session: 'session-other' });
    expect(other.run.repos).toHaveLength(2);

    const here = await startsHere(dir);

    for (const { root } of other.run.repos) expect(integrations(root)).toEqual(branchesOf(other.run, here));
  }, patient(60_000));

  it('starts isolated though git finds the worktree another session is making half made', async () => {
    const dir = repo();
    const entry = join(dir, '.git', 'worktrees', 'other');
    const halfMade = () => {
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'locked'), 'initializing');
      writeFileSync(join(entry, 'gitdir'), join(dir, 'other', '.git'));
      writeFileSync(join(entry, 'commondir'), '');
    };
    let met = 0;
    const starting = iso(async (file, args, opts) => {
      const adds = args.includes('worktree') && args.includes('add');
      if (adds && met % 2 === 0) halfMade();
      return defaultExecFile(file, args, opts).catch((err: unknown) => {
        if (adds) met++;
        rmSync(entry, { recursive: true, force: true });
        throw err;
      });
    });

    const run = await starting.startRun(dir, undefined, { session: 'session-a' });
    met = 2;
    const { cwd } = await starting.prepare(task(1, 'First'), run);

    expect(met).toBe(3);
    expect(run.repos).toHaveLength(1);
    expect(existsSync(join(cwd, 'README.md'))).toBe(true);
  });

  it('leaves it where the two hold the repository through different workspaces', async () => {
    const dir = pair();
    const other = await anotherStarted({ dir, session: 'session-other' });
    const [inner] = other.run.repos;

    const here = await startsHere(inner.root);

    expect(integrations(inner.root)).toEqual(branchesOf(other.run, here));
  }, patient(60_000));
});

describe.skipIf(!hasGit)('what a start clears of other sessions', () => {
  it('a run that never landed anything, once its session has closed', async () => {
    const dir = repo();
    const close = opens('session-a', dir);
    const earlier = await iso().startRun(dir, undefined, { session: 'session-a' });
    const during = await startsHere(dir, 'session-b');
    expect(integrations(dir)).toEqual(branchesOf(earlier, during));
    close();

    const after = await startsHere(dir, 'session-c');

    expect(integrations(dir)).toEqual(branchesOf(during, after));
  });

  it('a merged run its open session has let go of, and not one it still names', async () => {
    const dir = repo();
    opens('session-a', dir);
    opens('session-b', dir);
    await mergedRun(dir, 'session-a');
    const goesOn = await mergedRun(dir, 'session-b');
    saved(dir, 'session-a');
    saved(dir, 'session-b', goesOn);

    const here = await startsHere(dir);

    expect(integrations(dir)).toEqual(branchesOf(goesOn, here));
  });

  it('an earlier run of its own session', async () => {
    const dir = repo();
    await iso().startRun(dir, undefined, { session: 'session-here' });

    const here = await startsHere(dir);

    expect(integrations(dir)).toEqual(branchesOf(here));
  });

  it('a run no branch says the owner of, as an older Ordewell makes it, only while no other session may be at it', async () => {
    const dir = repo();
    const close = opens('session-old', dir);
    const started = await iso().startRun(dir);
    const landed = await mergedRun(dir, 'landed', undefined);
    saved(dir, 'session-old');

    const during = await startsHere(dir, 'session-b');
    expect(integrations(dir)).toEqual(branchesOf(started, during));
    expect(landed.id).not.toBe(started.id);
    close();
    while (releases.length) releases.pop()!();

    const after = await startsHere(dir, 'session-c');
    expect(integrations(dir)).toEqual(branchesOf(after));
  });

  it('nothing of a session whose computer slept: its heartbeat is old, its process is there', async () => {
    const dir = repo();
    opens('session-a', dir);
    const run = await iso().startRun(dir, undefined, { session: 'session-a' });
    const file = leaseFile('session-a', dir);
    const record = JSON.parse(readFileSync(file, 'utf8')) as SessionLeaseRecord;
    writeFileSync(file, JSON.stringify({ ...record, heartbeatAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() }));

    const here = await startsHere(dir);

    expect(integrations(dir)).toEqual(branchesOf(run, here));
  });

  it('a run of a session that is gone, whose clock was years ahead and whose pid another program has now', async () => {
    const dir = repo();
    const close = opens('session-a', dir);
    const run = await iso().startRun(dir, undefined, { session: 'session-a' });
    const file = leaseFile('session-a', dir);
    const record = JSON.parse(readFileSync(file, 'utf8')) as SessionLeaseRecord;
    close();
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...record, pid: process.ppid, heartbeatAt: '2099-01-01T00:00:00.000Z' }));

    const here = await startsHere(dir);

    expect(integrations(dir)).not.toContain(run.repos[0].integrationBranch);
    expect(integrations(dir)).toEqual(branchesOf(here));
  });

  it.each([
    ['a repository', repo, 'whole'],
    ['a group', pair, 'whole'],
    ['a repository, git itself cut off as it made the worktree', repo, 'locked'],
    ['a repository, git cut off and the folder gone', repo, 'gone'],
  ] as const)('what a start killed as it tried a worktree left in %s, and nothing of one still trying', async (_where, make, left) => {
    const dir = make();
    const repos = make === pair ? [join(dir, 'api'), join(dir, 'web')] : [dir];
    const close = opens('session-a', dir);
    const tried = await new Promise<string>((resolve) => {
      const killed = iso(async (file, args, opts) => {
        const said = await defaultExecFile(file, args, opts);
        if (!args.includes('worktree') || !args.includes('add')) return said;
        resolve(args.find((arg) => arg.includes('worktrees'))!);
        return new Promise(() => undefined);
      });
      void killed.startRun(dir, undefined, { session: 'session-a' });
    });
    if (left !== 'whole') git(repos[0], 'worktree', 'lock', '--reason', 'initializing', tried);

    const during = await startsHere(dir, 'session-b');
    expect(existsSync(tried)).toBe(true);
    close();
    if (left === 'gone') await removeDir(tried);
    const after = await startsHere(dir, 'session-c');

    for (const root of repos) {
      expect(integrations(root)).toEqual(branchesOf(during, after));
      expect(worktreePaths(root)).toEqual([realpath(root)]);
    }
    expect(existsSync(tried)).toBe(false);
    expect(readdirSync(join(dir, '.ordewell', 'worktrees')).filter((id) => ![during.id, after.id].includes(id))).toEqual([]);
  });

  it('a merged task branch whose integration branch is gone, though another session is open', async () => {
    const dir = repo();
    opens('session-a', dir);
    saved(dir, 'session-a');
    git(dir, 'branch', 'ordewell/earlier/1-add-a-file');

    await startsHere(dir);

    expect(branches(dir)).not.toContain('ordewell/earlier/1-add-a-file');
  });

  it('a run in a repository that keeps no logs of its branches', async () => {
    const dir = repo();
    git(dir, 'config', 'core.logAllRefUpdates', 'false');
    const close = opens('session-a', dir);
    const run = await iso().startRun(dir, undefined, { session: 'session-a' });
    const during = await startsHere(dir, 'session-b');
    expect(integrations(dir)).toEqual(branchesOf(run, during));
    close();

    const after = await startsHere(dir, 'session-c');

    expect(integrations(dir)).toEqual(branchesOf(during, after));
  });

  it('no branch that a commit reached while it was being cleared', async () => {
    const dir = repo();
    const old = await iso().startRun(dir);
    const branch = old.repos[0].integrationBranch;
    let landed = '';
    const sweeping = iso(async (file, args, opts) => {
      if (!landed && ((args.includes('update-ref') && args.includes('-d')) || (args.includes('branch') && args.includes('-d')))) {
        landed = git(dir, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Landed just now');
        git(dir, 'update-ref', `refs/heads/${branch}`, landed);
      }
      return defaultExecFile(file, args, opts);
    });

    await startsHere(dir, 'session-here', sweeping);

    expect(landed).not.toBe('');
    expect(git(dir, 'rev-parse', branch)).toBe(landed);
  });

  it('nor one a commit reached as its own session let it go', async () => {
    const dir = repo();
    const run = await iso().startRun(dir, undefined, { session: 'session-a' });
    const branch = run.repos[0].integrationBranch;
    let landed = '';
    let reads = 0;
    const discarding = iso(async (file, args, opts) => {
      const said = await defaultExecFile(file, args, opts);
      if (args.includes('rev-parse') && args.some((arg) => arg.startsWith(`refs/heads/${branch}`)) && ++reads === 1) {
        landed = git(dir, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Landed just now');
        git(dir, 'update-ref', `refs/heads/${branch}`, landed);
      }
      return said;
    });

    await discarding.discard(run, { integration: 'delete-merged' });

    expect(landed).not.toBe('');
    expect(git(dir, 'rev-parse', branch)).toBe(landed);
  });

  it('nor one made again for a session that is open', async () => {
    const dir = repo();
    opens('session-a', dir);
    const run = { ...await iso().startRun(dir, undefined, { session: 'session-a' }), session: 'session-a' };
    git(dir, 'branch', '-D', run.repos[0].integrationBranch);
    await iso().reviewDiff(run);

    const here = await startsHere(dir);

    expect(integrations(dir)).toEqual(branchesOf(run, here));
  });
});
