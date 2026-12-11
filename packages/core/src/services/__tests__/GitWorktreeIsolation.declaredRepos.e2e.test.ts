// Part of GitWorktreeIsolation: a repo group's task lands only the repos it declares (ADR-0014). Helpers: gitWorktreeIsolationKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fakeConfig, removeDir } from '../../testing';
import { hasGit, create, git, task, roots, group, GROUP } from './gitWorktreeIsolationKit';
import type { Task } from '../../models/Task';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

const declaring = (order: number, title: string, repos: string[]): Task => ({ ...task(order, title), repos });

describe.skipIf(!hasGit)('WorktreeIsolation over a repo group, with declared repos', () => {
  it('lands none of a task that wrote a repo it does not declare, naming that repo', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const integration = `ordewell/${run.id}/integration`;
    const before = Object.fromEntries(GROUP.map((repo) => [repo, git(join(dir, repo), 'rev-parse', integration)]));
    const t = declaring(1, 'Api only', ['api']);
    const { cwd } = await iso.prepare(t, run);
    writeFileSync(join(cwd, 'api', 'route.ts'), 'route\n');
    writeFileSync(join(cwd, 'web', 'page.html'), 'page\n');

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

  it('a retry once the repo is declared keeps what was written, holds a worktree for every repo, and lands it all', async () => {
    const dir = group();
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(dir);
    const first = await iso.prepare(declaring(1, 'Api only', ['api']), run);
    // Every repo's worktree is there whatever the task declares: the rest stay readable.
    for (const repo of GROUP) expect(git(join(first.cwd, repo), 'branch', '--show-current'), repo).toBe(run.tasks['task-1'].branch);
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
