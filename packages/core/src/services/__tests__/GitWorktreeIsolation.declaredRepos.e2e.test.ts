// Part of GitWorktreeIsolation: a repo group's task lands only the repos it declares (ADR-0014). Helpers: gitWorktreeIsolationKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fakeConfig, removeDir } from '../../testing';
import { hasGit, create, git, task, roots, group, GROUP } from './gitWorktreeIsolationKit';
import type { Task } from '../../models/Task';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

const declaring = (order: number, title: string, repos: string[]): Task => ({ ...task(order, title), repos });

describe.skipIf(!hasGit)('WorktreeIsolation over a repo group, with declared repos', () => {
  // An undeclared repo is a read-only snapshot (GitWorktreeIsolation.snapshots.e2e.test.ts), so work lands there only
  // from a worktree cut while the task declared it: its repos narrowed by an edit before it landed.
  it('lands none of a task that wrote a repo it no longer declares, naming that repo', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const integration = `ordewell/${run.id}/integration`;
    const before = Object.fromEntries(GROUP.map((repo) => [repo, git(join(dir, repo), 'rev-parse', integration)]));
    const { cwd } = await iso.prepare(declaring(1, 'Api only', ['api', 'web']), run);
    writeFileSync(join(cwd, 'api', 'route.ts'), 'route\n');
    writeFileSync(join(cwd, 'web', 'page.html'), 'page\n');
    const t = declaring(1, 'Api only', ['api']);

    expect(await iso.integrate(t, run)).toBe('failed');
    for (const repo of GROUP) expect(git(join(dir, repo), 'rev-parse', integration), repo).toBe(before[repo]);
    const record = run.tasks['task-1'];
    expect(record.conflictRepo).toBe('web');
    expect(record.landingError).toContain('web');
    expect(record.landingError).toContain('api');
    // Kept, for a retry that declares it to land.
    expect(git(join(dir, 'web'), 'show', `${record.branch}:page.html`)).toBe('page');
    expect(existsSync(cwd)).toBe(true);
  });

  it('a retry once the repo is declared again keeps what was written and lands it all', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const first = await iso.prepare(declaring(1, 'Api only', ['api', 'web']), run);
    // A worktree for each repo it declares; the rest it reads from the run's snapshots.
    for (const repo of ['api', 'web']) expect(git(join(first.cwd, repo), 'branch', '--show-current'), repo).toBe(run.tasks['task-1'].branch);
    expect(git(join(first.cwd, 'infra'), 'branch', '--show-current')).toBe('');
    writeFileSync(join(first.cwd, 'api', 'route.ts'), 'route\n');
    writeFileSync(join(first.cwd, 'web', 'page.html'), 'page\n');
    expect(await iso.integrate(declaring(1, 'Api only', ['api']), run)).toBe('failed');

    const widened = declaring(1, 'Api only', ['api', 'web']);
    const retry = await iso.prepare(widened, run, 'restore');
    expect(retry.cwd).toBe(first.cwd);
    expect(retry.restoration).toBe('restored');
    expect(readFileSync(join(retry.cwd, 'web', 'page.html'), 'utf8')).toBe('page\n');
    expect(readFileSync(join(retry.cwd, 'api', 'route.ts'), 'utf8')).toBe('route\n');
    writeFileSync(join(retry.cwd, 'web', 'more.html'), 'more\n');

    expect(await iso.integrate(widened, run)).toBe('merged');
    const integration = `ordewell/${run.id}/integration`;
    expect(git(join(dir, 'api'), 'show', `${integration}:route.ts`)).toBe('route');
    expect(git(join(dir, 'web'), 'show', `${integration}:page.html`)).toBe('page');
    expect(git(join(dir, 'web'), 'show', `${integration}:more.html`)).toBe('more');
  });

  it('lands only the declared repos it changed, and leaves the others as they were', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const integration = `ordewell/${run.id}/integration`;
    const before = Object.fromEntries(GROUP.map((repo) => [repo, git(join(dir, repo), 'rev-parse', integration)]));
    const t = declaring(1, 'Api and web', ['api', 'web']);
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'api', 'route.ts'), 'route\n');

    expect(await iso.integrate(t, run)).toBe('merged');
    expect(git(join(dir, 'api'), 'show', `${integration}:route.ts`)).toBe('route');
    // Declared but unchanged, and undeclared: neither gets a merge.
    expect(git(join(dir, 'web'), 'rev-parse', integration)).toBe(before.web);
    expect(git(join(dir, 'infra'), 'rev-parse', integration)).toBe(before.infra);
    expect(run.tasks['task-1'].repos.web.changed).toBe(false);
  });

  // D48: an omitted list is every repo writable, as before tasks declared any.
  it('gives a run whose tasks declare nothing no snapshot, a worktree of every repo, and lands every repo they changed', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const integration = `ordewell/${run.id}/integration`;
    const t = task(1, 'Everywhere');
    const { cwd } = await iso.prepare(t, run);
    for (const repo of GROUP) expect(git(join(cwd, repo), 'branch', '--show-current')).toBe(run.tasks['task-1'].branch);
    writeFileSync(join(cwd, 'web', 'page.html'), 'page\n');
    writeFileSync(join(cwd, 'api', 'route.ts'), 'route\n');

    expect(await iso.integrate(t, run)).toBe('merged');
    expect(existsSync(join(dir, '.ordewell', 'worktrees', run.id, 'snapshots'))).toBe(false);
    expect(run.snapshotDigests).toBeUndefined();
    expect(git(join(dir, 'web'), 'show', `${integration}:page.html`)).toBe('page');
    expect(git(join(dir, 'api'), 'show', `${integration}:route.ts`)).toBe('route');
    expect(run.tasks['task-1'].repos.infra.changed).toBe(false);
  });

  it('snapshots only the repos a declaring task leaves out, the first time one is given them', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const { cwd } = await iso.prepare({ ...task(1, 'Api only'), repos: ['api'] }, run);

    expect(readdirSync(join(dir, '.ordewell', 'worktrees', run.id, 'snapshots')).sort()).toEqual(['infra', 'web']);
    expect(Object.keys(run.snapshotDigests ?? {}).sort()).toEqual(['infra', 'web']);
    expect(git(join(cwd, 'api'), 'branch', '--show-current')).toBe(run.tasks['task-1'].branch);
    expect(run.tasks['task-1'].repos.web).toBeUndefined();
  });

  it('holds a task that declares nothing, as one planned before repos, to no list', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const t = task(1, 'Legacy');
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'web', 'page.html'), 'page\n');
    expect(await iso.integrate(t, run)).toBe('merged');
  });
});
