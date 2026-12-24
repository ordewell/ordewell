// Part of GitWorktreeIsolation: split by describe so CI's shards (vitest splits by file) balance. Helpers: gitWorktreeIsolationKit.ts

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { dirname, join, relative } from 'path';
import { fakeConfig, removeDir } from '../../testing';
import { unlinkLink } from '../worktreeLink';
import { hasGit, create, task, roots, repo, realpath, initRepo, lexists } from './gitWorktreeIsolationKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

const put = (at: string, content: string): void => {
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, content);
};

/** A link as pnpm makes one: relative to where its folder really is, a junction on Windows, in place of a link already there. */
const link = (target: string, at: string): void => {
  mkdirSync(dirname(at), { recursive: true });
  if (lexists(at)) unlinkLink(at);
  symlinkSync(process.platform === 'win32' ? target : relative(realpath(dirname(at)), target), at, 'junction');
};

/**
 * What pnpm 12's install writes, whether `pnpm install` was typed or
 * `pnpm run` made it first (seen with 12.30.1): packages already in the store
 * stay, while its hoisted links, the commands inside the packages and its
 * records are written again. `top` depends on `deep`; the project loads `top`,
 * and so does each of `packages`.
 */
function pnpmInstall(root: string, packages: string[] = []): void {
  const modules = join(root, 'node_modules');
  const store = join(modules, '.pnpm');
  const at = (name: string) => join(store, `${name}@1.0.0`, 'node_modules', name);
  for (const [name, code] of [['top', "module.exports = 'top ' + require('deep');\n"], ['deep', "module.exports = 'deep';\n"]]) {
    if (existsSync(join(at(name), 'package.json'))) continue;
    put(join(at(name), 'index.js'), code);
    put(join(at(name), 'package.json'), `{"name":"${name}","version":"1.0.0"}\n`);
  }
  link(at('deep'), join(store, 'top@1.0.0', 'node_modules', 'deep'));
  link(at('deep'), join(store, 'node_modules', 'deep'));
  put(join(at('top'), 'node_modules', '.bin', 'deep'), `#!/bin/sh\nexec node "${at('deep')}/index.js" "$@"\n`);
  put(join(store, 'lock.yaml'), `lockfileVersion: '9.0'\n# ${root}\n`);
  put(join(modules, '.modules.yaml'), `virtualStoreDir: ${store}\n`);
  put(join(modules, '.pnpm-workspace-state-v1.json'), `{"projects":["${root.replace(/\\/g, '/')}"]}\n`);
  for (const dir of [root, ...packages.map((name) => join(root, name))]) link(at('top'), join(dir, 'node_modules', 'top'));
}

/** Every entry under `dir` but git's and Ordewell's own, a link by its text and a file by its content. */
function contents(dir: string, under = ''): Record<string, string> {
  const all: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, under), { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '.ordewell') continue;
    const name = join(under, entry.name);
    if (entry.isSymbolicLink()) all[name] = `-> ${readlinkSync(join(dir, name))}`;
    else if (entry.isDirectory()) Object.assign(all, { [name]: 'folder' }, contents(dir, name));
    else all[name] = readFileSync(join(dir, name), 'utf8');
  }
  return all;
}

const loads = (cwd: string, name: string): string => spawnSync(process.execPath, ['-p', `require('${name}')`], { cwd, encoding: 'utf8' }).stdout.trim();

/**
 * With pnpm 12 a mere `pnpm run` installs first, so whatever a worktree's
 * node_modules leads pnpm to, an agent's test command writes (#756).
 */
describe.skipIf(!hasGit)("a pnpm install in a worktree changes nothing of the user's (ADR-0013)", () => {
  const isolation = () => create({ config: fakeConfig({ worktreeIsolation: true }) });

  it('in a workspace, its root and its packages: not while the task runs, nor once its worktree is gone', async () => {
    const root = repo({
      '.gitignore': 'node_modules\n', 'package.json': '{"name":"app"}\n', 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'packages/a/package.json': '{"name":"a"}\n',
    });
    pnpmInstall(root, ['packages/a']);
    const before = contents(root);
    const iso = isolation();
    const run = await iso.startRun(root);

    const { cwd } = await iso.prepare(task(1, 'Runs pnpm test'), run);
    expect([loads(cwd, 'top'), loads(join(cwd, 'packages', 'a'), 'top')]).toEqual(['top deep', 'top deep']);
    pnpmInstall(cwd, ['packages/a']);

    expect(contents(root)).toEqual(before);
    expect(loads(join(cwd, 'packages', 'a'), 'top')).toBe('top deep');
    expect(realpath(join(cwd, 'node_modules', 'top'))).toBe(join(cwd, 'node_modules', '.pnpm', 'top@1.0.0', 'node_modules', 'top'));
    expect((await iso.release(run, 'task-1', { keep: false })).refused).toEqual([]);
    expect(existsSync(cwd)).toBe(false);
    expect(contents(root)).toEqual(before);
  });

  it('where the user keeps node_modules elsewhere, behind a link', async () => {
    const root = repo({ '.gitignore': 'node_modules\n', 'package.json': '{"name":"app"}\n' });
    const elsewhere = realpath(mkdtempSync(join(tmpdir(), 'ordewell-modules-')));
    roots.push(elsewhere);
    pnpmInstall(elsewhere);
    symlinkSync(join(elsewhere, 'node_modules'), join(root, 'node_modules'), 'junction');
    const before = contents(elsewhere);
    const iso = isolation();
    const run = await iso.startRun(root);

    const { cwd } = await iso.prepare(task(1, 'Runs pnpm test'), run);
    expect(loads(cwd, 'top')).toBe('top deep');
    pnpmInstall(cwd);
    expect((await iso.release(run, 'task-1', { keep: false })).refused).toEqual([]);

    expect(contents(elsewhere)).toEqual(before);
    expect(lstatSync(join(root, 'node_modules')).isSymbolicLink()).toBe(true);
  });

  it('at the folder of a repo group, whose repositories are the packages of one pnpm workspace', async () => {
    const dir = realpath(mkdtempSync(join(tmpdir(), 'ordewell-pnpm-group-')));
    roots.push(dir);
    for (const name of ['api', 'web']) initRepo(join(dir, name), { '.gitignore': 'node_modules\n', 'package.json': `{"name":"${name}"}\n` });
    put(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - api\n  - web\n');
    pnpmInstall(dir, ['api', 'web']);
    const before = contents(dir);
    const iso = isolation();
    const run = await iso.startRun(dir);

    const { cwd } = await iso.prepare(task(1, 'Runs pnpm test'), run);
    expect([loads(cwd, 'top'), loads(join(cwd, 'api'), 'top')]).toEqual(['top deep', 'top deep']);
    pnpmInstall(cwd, ['api', 'web']);
    expect(contents(dir)).toEqual(before);
    expect((await iso.release(run, 'task-1', { keep: false })).refused).toEqual([]);

    expect(existsSync(cwd)).toBe(false);
    expect(contents(dir)).toEqual(before);
  });
});
