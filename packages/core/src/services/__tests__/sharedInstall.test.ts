import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { InstallWatch, delegatedGuard, installCommand, installEnv, installHealth, worktreeGuard, type InstallHealth, type ProbeFs } from '../sharedInstall';
import { installDirs } from '../worktreeBootstrap';
import { removeDir } from '../../testing';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await removeDir(dirs.pop()!); });

/** A checkout under a temp dir: `files` maps a path to its content, a `link:` content makes a symlink to that target. */
function checkout(files: Record<string, string | object>): string {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'ordewell-install-')));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const at = join(root, rel);
    fs.mkdirSync(dirname(at), { recursive: true });
    if (typeof content === 'string' && content.startsWith('link:')) fs.symlinkSync(content.slice(5), at, 'dir');
    else if (typeof content === 'string' && content === 'dir/') fs.mkdirSync(at, { recursive: true });
    else fs.writeFileSync(at, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}
const pkg = (name: string, extra: object = {}) => ({ name, version: '1.0.0', ...extra });
const installed = (...names: string[]): Record<string, object> => Object.fromEntries(names.map((n) => [`node_modules/${n}/package.json`, pkg(n)]));

describe('the guard names as links what Ordewell linked, or in a child plan what still links out', () => {
  it('a delegated worktree\'s mirrored node_modules and linked .venv, never an install a task made there', () => {
    const user = checkout({ 'node_modules/a/package.json': pkg('a'), '.venv/bin/python': '' });
    const deleg = checkout({
      'node_modules/a': `link:${join(user, 'node_modules', 'a')}`, '.venv': `link:${join(user, '.venv')}`,
      'web/node_modules/a/package.json': pkg('a'), 'web/node_modules/@s/w': 'link:../../w',
    });
    expect(delegatedGuard(deleg, ['.'], user)).toEqual({ in: 'worktree', checkouts: [user], links: ['node_modules', '.venv'] });
    expect(delegatedGuard(join(deleg, 'web'), ['.'], user)).toBeUndefined();
  });

  it('a worktree: every install entry Ordewell\'s record says it linked, a nested one whose links stay within the worktree included', () => {
    expect(worktreeGuard([{ path: '.', root: '/work', linked: ['node_modules', 'packages/a/node_modules', 'vendor', 'dist'] }]))
      .toEqual({ in: 'worktree', checkouts: ['/work'], links: ['node_modules', 'packages/a/node_modules', 'vendor'] });
  });
});

describe('installEnv: a worktree\'s pnpm, told what the layout alone cannot (#756)', () => {
  const at = (root: string, under = '') => join(root, '.ordewell', 'worktrees', 'run', '1-t', under);
  const guard = (root: string) => worktreeGuard([{ path: '.', root, linked: ['node_modules'] }]);
  const noInstall = { pnpm_config_verify_deps_before_run: 'false' };

  it('names the worktree as pnpm\'s workspace only where the nearest pnpm-workspace.yaml up is the user\'s', () => {
    const untracked = checkout({ 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': '', '.ordewell/worktrees/run/1-t/package.json': pkg('app') });
    expect(installEnv(guard(untracked), at(untracked))).toEqual({ ...noInstall, NPM_CONFIG_WORKSPACE_DIR: at(untracked) });
    const around = checkout({ 'pnpm-workspace.yaml': '', 'api/.ordewell/worktrees/run/1-t/package.json': pkg('api') });
    expect(installEnv(guard(join(around, 'api')), at(join(around, 'api')))).toEqual({ ...noInstall, NPM_CONFIG_WORKSPACE_DIR: at(join(around, 'api')) });
    // Its own, at its root, seen from the folder of the repository the workspace is.
    const tracked = checkout({ 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': '', '.ordewell/worktrees/run/1-t/pnpm-workspace.yaml': '', '.ordewell/worktrees/run/1-t/web/package.json': pkg('web') });
    expect(installEnv(guard(tracked), at(tracked, 'web'))).toEqual(noInstall);
  });

  it('says nothing to a task in the user\'s checkout, or whose install is no pnpm one', () => {
    const root = checkout({ 'package-lock.json': '{}', '.ordewell/worktrees/run/1-t/package.json': pkg('app') });
    expect(installEnv(guard(root), at(root))).toEqual({});
    fs.writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    expect(installEnv({ in: 'checkout', installs: ['node_modules'] }, root)).toEqual({});
    expect(installEnv(undefined, at(root))).toEqual({});
  });
});

describe('installHealth: what must not be flagged', () => {
  const whole = (files: Record<string, string | object>) => expect(installHealth(checkout(files)).state).not.toMatch(/incomplete|not-installed/);

  it('a healthy npm install with no .bin, as with no binaries or --no-bin-links', () => {
    whole({ 'package.json': pkg('app', { dependencies: { a: '^1' }, devDependencies: { '@s/b': '^1' } }), 'package-lock.json': '{}', ...installed('a', '@s/b') });
  });

  it('a missing optional dependency', () => {
    whole({ 'package.json': pkg('app', { dependencies: { a: '^1', fsevents: '^2' }, optionalDependencies: { fsevents: '^2' } }), ...installed('a') });
  });

  it('pnpm: top-level links into .pnpm, its record beside them, hoisted or not', () => {
    whole({
      'package.json': pkg('app', { dependencies: { a: '^1' } }), 'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      'node_modules/.pnpm/a@1.0.0/node_modules/a/package.json': pkg('a'), 'node_modules/a': 'link:.pnpm/a@1.0.0/node_modules/a', 'node_modules/.modules.yaml': 'x: 1\n',
    });
  });

  it('yarn classic with its integrity record, and yarn berry linking into its store', () => {
    whole({ 'package.json': pkg('app', { dependencies: { a: '^1' } }), 'yarn.lock': '# yarn lockfile v1\n', ...installed('a'), 'node_modules/.yarn-integrity': '{}' });
    whole({
      'package.json': pkg('app', { dependencies: { a: '^1' } }), 'yarn.lock': '__metadata:\n  version: 8\n',
      'node_modules/.store/a-npm-1.0.0/package/package.json': pkg('a'), 'node_modules/a': 'link:.store/a-npm-1.0.0/package',
    });
  });

  it('yarn PnP, which has no node_modules at all', () => {
    whole({ 'package.json': pkg('app', { dependencies: { a: '^1' } }), 'yarn.lock': '__metadata:\n', '.pnp.cjs': '' });
    whole({ 'package.json': pkg('app', { dependencies: { a: '^1' } }), 'yarn.lock': '__metadata:\n', '.pnp.loader.mjs': '' });
  });

  it('yarn PnP of a repo whose workspace in a subfolder is the one checked', () => {
    const repo = checkout({
      'package.json': pkg('mono', { packageManager: 'yarn@4.1.0', workspaces: ['apps/*'] }), 'yarn.lock': '__metadata:\n', '.pnp.cjs': '', '.pnp.loader.mjs': '',
      'apps/web/package.json': pkg('web', { dependencies: { lodash: '^4' } }),
    });
    expect(installHealth(join(repo, 'apps', 'web'))).toEqual({ state: 'unchecked' });
  });

  it('yarn PnP of a repo whose subfolder workspace holds only tools\' caches in a node_modules', () => {
    for (const cache of ['node_modules/.vite/deps/_metadata.json', 'node_modules/.cache/x']) {
      const repo = checkout({
        'package.json': pkg('mono', { packageManager: 'yarn@4.5.0', workspaces: ['apps/*'] }), 'yarn.lock': '__metadata:\n', '.pnp.cjs': '',
        'apps/web/package.json': pkg('web', { dependencies: { react: '^18' } }), [`apps/web/${cache}`]: '{}',
      });
      expect(installHealth(join(repo, 'apps', 'web'))).toEqual({ state: 'unchecked' });
    }
  });

  it('yarn PnP of a repo whose subfolder workspace has any node_modules: empty, or holding .tmp, .astro or .prisma', () => {
    for (const extra of [{ 'node_modules': 'dir/' }, { 'node_modules/.tmp/tsconfig.app.tsbuildinfo': '{}', 'node_modules/.vite/x': '' }, { 'node_modules/.astro/x': '' }, { 'node_modules/.prisma/client/x': '' }]) {
      const repo = checkout({
        'package.json': pkg('mono', { packageManager: 'yarn@4.5.0', workspaces: ['apps/*'] }), 'yarn.lock': '__metadata:\n', '.pnp.cjs': '', '.pnp.loader.mjs': '',
        'apps/web/package.json': pkg('web', { dependencies: { react: '^18', 'react-dom': '^18' }, devDependencies: { vite: '^5', typescript: '^5' } }),
        ...Object.fromEntries(Object.entries(extra).map(([rel, content]) => [`apps/web/${rel}`, content])),
      });
      expect(installHealth(join(repo, 'apps', 'web'))).toEqual({ state: 'unchecked' });
    }
  });

  it('nothing installed and no lockfile, with a lockfile in a folder above whose workspaces do not hold it', () => {
    const home = checkout({
      'package-lock.json': '{}', 'code/proj/package.json': pkg('proj', { dependencies: { lodash: '1' } }),
      'mono/package.json': pkg('mono', { workspaces: ['apps/*'] }), 'mono/package-lock.json': '{}', 'mono/tools/x/package.json': pkg('x', { dependencies: { lodash: '1' } }),
    });
    expect(installHealth(join(home, 'code', 'proj'))).toEqual({ state: 'unchecked' });
    expect(installCommand(join(home, 'code', 'proj'))).toBe('npm install');
    expect(installHealth(join(home, 'mono', 'tools', 'x'))).toEqual({ state: 'unchecked' });
  });

  it('workspaces hoisted to the root, one with an empty node_modules and one with none', () => {
    whole({
      'package.json': pkg('app', { workspaces: ['packages/*'] }), 'package-lock.json': '{}', ...installed('a', 'b'),
      'packages/x/package.json': pkg('x', { dependencies: { a: '^1' } }), 'packages/x/node_modules': 'dir/',
      'packages/y/package.json': pkg('y', { dependencies: { b: '^1', x: '*' } }),
      'node_modules/x': 'link:../packages/x',
    });
  });

  it('workspace:, file: and link: dependencies resolving through links, and an npm-linked one', () => {
    const elsewhere = checkout({ 'package.json': pkg('linked') });
    whole({
      'package.json': pkg('app', { workspaces: { packages: ['packages/*'] }, dependencies: { x: 'workspace:*', local: 'file:./local', ln: 'link:./ln', linked: '^1' } }),
      'packages/x/package.json': pkg('x'), 'node_modules/x': 'link:../packages/x',
      'local/package.json': pkg('local'), 'node_modules/local': 'link:../local',
      'ln/package.json': pkg('ln'), 'node_modules/ln': 'link:../ln',
      'node_modules/linked': `link:${elsewhere}`,
    });
  });

  it('npm aliases, overrides and bundled dependencies, checked by the key they install under', () => {
    whole({
      'package.json': pkg('app', { dependencies: { 'old-a': 'npm:a@^1', b: '^1' }, overrides: { c: '1.0.0' }, bundleDependencies: ['b'] }),
      ...installed('old-a', 'b'),
    });
  });

  it('yarn nohoist: a dependency in the package\'s own node_modules only', () => {
    whole({
      'package.json': pkg('app', { workspaces: { packages: ['packages/*'], nohoist: ['**/a'] } }), ...installed('b'),
      'packages/x/package.json': pkg('x', { dependencies: { a: '^1' } }), 'packages/x/node_modules/a/package.json': pkg('a'),
    });
  });

  it('a package whose exports map hides its package.json', () => {
    whole({ 'package.json': pkg('app', { dependencies: { a: '^1' } }), 'node_modules/a/package.json': pkg('a', { exports: { '.': './index.js' } }) });
  });

  it('no node_modules and no lockfile, no package.json, or one that does not parse', () => {
    whole({ 'package.json': pkg('app', { dependencies: { a: '^1' } }) });
    whole({ 'README.md': 'hi' });
    whole({ 'package.json': '{ not json', 'package-lock.json': '{}', 'node_modules': 'dir/' });
  });

  it('a workspace that is a subfolder of its repo, its dependencies hoisted to the repo\'s root as Node finds them', () => {
    const repo = checkout({
      'package.json': pkg('app', { workspaces: ['packages/*'], dependencies: { a: '^1' } }), 'package-lock.json': '{}', ...installed('a', 'd', 'q'),
      'packages/p/package.json': pkg('p', { dependencies: { a: '^2', d: '^1', q: '*' } }), 'packages/p/node_modules/a/package.json': pkg('a'),
      'packages/r/package.json': pkg('r', { dependencies: { d: '^1' } }),
    });
    expect(installHealth(join(repo, 'packages', 'p')).state).toBe('whole');
    expect(installHealth(join(repo, 'packages', 'r')).state).toBe('whole');
  });

  it('tools\' dot entries beside the packages', () => {
    whole({ 'package.json': pkg('app', { dependencies: { a: '^1' } }), ...installed('a'), 'node_modules/.vite/x': '', 'node_modules/.cache/y': '' });
  });
});

describe('installHealth: what must be flagged', () => {
  it('an empty node_modules with dependencies declared', () => {
    const root = checkout({ 'package.json': pkg('app', { dependencies: { a: '^1' }, devDependencies: { b: '^1' } }), 'package-lock.json': '{}', 'node_modules': 'dir/' });
    expect(installHealth(root)).toEqual({ state: 'incomplete', missing: ['a', 'b'], declared: 2, command: 'npm ci' });
  });

  it('the skeleton a stopped `npm ci` leaves: folders with no package.json', () => {
    const root = checkout({ 'package.json': pkg('app', { dependencies: { a: '^1', b: '^1' } }), 'package-lock.json': '{}', 'node_modules/a/dist/x.js': '', 'node_modules/b/node_modules': 'dir/' });
    expect(installHealth(root)).toMatchObject({ state: 'incomplete', missing: ['a', 'b'], declared: 2 });
  });

  it('a pnpm top-level link that dangles', () => {
    const root = checkout({ 'package.json': pkg('app', { dependencies: { a: '^1' } }), 'pnpm-lock.yaml': '', 'node_modules/a': 'link:.pnpm/a@1.0.0/node_modules/a', 'node_modules/.modules.yaml': '' });
    expect(installHealth(root)).toEqual({ state: 'incomplete', missing: ['a'], declared: 1, command: 'pnpm install --frozen-lockfile' });
  });

  it('one dependency missing out of many', () => {
    const many = Array.from({ length: 40 }, (_, i) => `p${i}`);
    const root = checkout({ 'package.json': pkg('app', { dependencies: Object.fromEntries(many.map((n) => [n, '^1'])) }), ...installed(...many.filter((n) => n !== 'p17')) });
    expect(installHealth(root)).toMatchObject({ state: 'incomplete', missing: ['p17'], declared: 40 });
  });

  it('a workspace\'s dependency, whether or not it has a node_modules of its own, from npm or pnpm workspaces', () => {
    const npm = checkout({ 'package.json': pkg('app', { workspaces: ['packages/*'] }), ...installed('a'), 'packages/x/package.json': pkg('x', { dependencies: { a: '^1', gone: '^1' } }) });
    expect(installHealth(npm)).toMatchObject({ state: 'incomplete', missing: ['gone'], declared: 2 });
    const pnpm = checkout({
      'package.json': pkg('app'), 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - \"!packages/skip\"\n", 'pnpm-lock.yaml': '', 'node_modules': 'dir/',
      'packages/x/package.json': pkg('x', { dependencies: { gone: '^1' } }), 'packages/skip/package.json': pkg('skip', { dependencies: { other: '^1' } }),
    });
    expect(installHealth(pnpm)).toMatchObject({ state: 'incomplete', missing: ['gone'], declared: 1 });
  });

  // Each lists packages/* and apps/*, and leaves packages/skip out.
  it.each([
    ['a comment after the key and after items', "packages: # all of them\n  # the libraries\n  - 'packages/*' # but one\n  - \"!packages/skip\" # broken\n\n  - apps/* # no quotes\n"],
    ['a flow list', "packages: ['packages/*', \"!packages/skip\", apps/*]\n"],
    ['a flow list over several lines, with comments', "packages: [ # all\n  'packages/*', # one, two ]\n  '!packages/skip',\n  apps/* # last\n]\n"],
    ['a flow list under its key', "packages:\n  # all\n  ['packages/*', '!packages/skip', 'apps/*']\n"],
    ['Windows line ends', "packages: # all\r\n  - 'packages/*' # one\r\n  - '!packages/skip'\r\n  - apps/*\r\n"],
  ])('a pnpm workspace\'s dependency, its packages listed with %s', (_form, yaml) => {
    const needs = (name: string) => pkg(name, { dependencies: { [`${name}-dep`]: '^1' } });
    const root = checkout({
      'package.json': pkg('app'), 'pnpm-workspace.yaml': `catalog:\n  react: ^18\n${yaml}onlyBuiltDependencies:\n  - tools/*\n`, 'pnpm-lock.yaml': '', 'node_modules': 'dir/',
      'packages/x/package.json': needs('x'), 'packages/skip/package.json': needs('skip'), 'apps/web/package.json': needs('web'), 'tools/t/package.json': needs('t'),
    });
    const health = installHealth(root);
    expect(health).toMatchObject({ state: 'incomplete', declared: 2 });
    expect(health.state === 'incomplete' && [...health.missing].sort()).toEqual(['web-dep', 'x-dep']);
  });

  it('a workspace in a subfolder of its repo missing one: the command is the repo\'s lockfile\'s', () => {
    const repo = checkout({
      'package.json': pkg('app', { workspaces: ['packages/*'] }), 'package-lock.json': '{}', ...installed('d'),
      'packages/p/package.json': pkg('p', { dependencies: { d: '^1', gone: '^1' } }),
    });
    expect(installHealth(join(repo, 'packages', 'p'))).toEqual({ state: 'incomplete', missing: ['gone'], declared: 2, command: 'npm ci' });
  });

  it('a workspace nested under a `**` glob of its repo, its hoisted dependency gone', () => {
    const repo = checkout({
      'package.json': pkg('mono'), 'pnpm-workspace.yaml': "packages:\n  - 'packages/**'\n", 'pnpm-lock.yaml': '', '.npmrc': 'node-linker=hoisted\n', 'node_modules/.modules.yaml': '',
      'packages/group/a/package.json': pkg('a', { dependencies: { lodash: '^4' } }),
    });
    expect(installHealth(join(repo, 'packages', 'group', 'a'))).toEqual({ state: 'incomplete', missing: ['lodash'], declared: 1, command: 'pnpm install --frozen-lockfile' });
  });

  it('a lockfile and no node_modules at all: not installed', () => {
    const root = checkout({ 'package.json': pkg('app', { dependencies: { a: '^1' } }), 'yarn.lock': '# yarn lockfile v1\n' });
    expect(installHealth(root)).toEqual({ state: 'not-installed', lockfile: 'yarn.lock', command: 'yarn install --frozen-lockfile' });
  });
});

describe('installHealth: its cost', () => {
  const counting = (): { io: ProbeFs; calls: () => number } => {
    let calls = 0;
    const io: ProbeFs = {
      existsSync: (p) => { calls++; return fs.existsSync(p); },
      readFileSync: (p, enc) => { calls++; return fs.readFileSync(p, enc); },
      readdirSync: (p) => { calls++; return fs.readdirSync(p); },
      readlinkSync: (p) => { calls++; return fs.readlinkSync(p); },
    };
    return { io, calls: () => calls };
  };

  it('checks a hoisted workspace install in about one call per declared name', () => {
    const names = Array.from({ length: 300 }, (_, i) => `p${i}`);
    const root = checkout({
      'package.json': pkg('app', { workspaces: ['packages/*'], dependencies: Object.fromEntries(names.map((n) => [n, '^1'])) }),
      'package-lock.json': '{}', ...installed(...names),
      'packages/x/package.json': pkg('x', { dependencies: Object.fromEntries(names.slice(0, 100).map((n) => [n, '^1'])) }),
    });
    const { io, calls } = counting();

    expect(installHealth(root, io).state).toBe('whole');
    // 300 at the root, 100 from the workspace looked for in its own folder first; the root's answers are reused.
    expect(calls()).toBeLessThanOrEqual(300 + 2 * 100 + 20);
  });

  /** What the command alone costs at `root`: read after the checks, once something is missing. */
  const commandCalls = (root: string): number => {
    const { io, calls } = counting();
    installCommand(root, io);
    return calls();
  };

  it('stops after 5,000 checks and reports what it found by then', () => {
    const names = Array.from({ length: 6_000 }, (_, i) => `p${i}`);
    const root = checkout({ 'package.json': pkg('app', { dependencies: Object.fromEntries(names.map((n) => [n, '^1'])) }), 'node_modules': 'dir/' });
    const { io, calls } = counting();

    const health = installHealth(root, io);

    expect(calls()).toBeLessThanOrEqual(5_000 + commandCalls(root));
    expect(health).toMatchObject({ state: 'incomplete', declared: 6_000 });
    expect(health.state === 'incomplete' && health.missing.length).toBeGreaterThan(0);
    expect(health.state === 'incomplete' && health.missing.length).toBeLessThan(6_000);
  });

  it('holds the bound for one name many workspaces declare, their manifests\' reads included', () => {
    const root = checkout({
      'package.json': pkg('app', { workspaces: ['packages/*'] }), 'package-lock.json': '{}', ...installed('dep0'),
      ...Object.fromEntries(Array.from({ length: 6_000 }, (_, i) => [`packages/w${i}/package.json`, pkg(`w${i}`, { dependencies: { dep0: '^1' } })])),
    });
    const { io, calls } = counting();

    // A thousand manifests were never read: what they declare is not known.
    expect(installHealth(root, io).state).toBe('unchecked');
    // And one lookup more, that finds the root's package-lock.json: the install is made there.
    expect(calls()).toBeLessThanOrEqual(5_000 + 1);
  });

  it('never says an install it ran out of reads on is whole, its workspaces\' globs expanded within the bound', () => {
    const root = checkout({
      'package.json': pkg('app', { workspaces: ['pkgs/*/x'] }), 'package-lock.json': '{}', 'node_modules': 'dir/',
      ...Object.fromEntries(Array.from({ length: 4_990 }, (_, i) => [`pkgs/w${i}/x/package.json`, pkg(`w${i}`, { dependencies: { [`d${i}`]: '^1' } })])),
    });
    const { io, calls } = counting();

    expect(installHealth(root, io).state).not.toBe('whole');
    expect(calls()).toBeLessThanOrEqual(5_000 + commandCalls(root));
  });
});

describe('installCommand: what the user runs to make the install whole', () => {
  const cases: Array<[string, Record<string, string | object>, string]> = [
    ['packageManager first', { 'package.json': pkg('app', { packageManager: 'pnpm@9.1.0' }), 'package-lock.json': '{}' }, 'pnpm install --frozen-lockfile'],
    ['yarn 1 by packageManager', { 'package.json': pkg('app', { packageManager: 'yarn@1.22.19' }) }, 'yarn install --frozen-lockfile'],
    ['yarn berry by packageManager', { 'package.json': pkg('app', { packageManager: 'yarn@4.1.0' }) }, 'yarn install --immutable'],
    ['bun by packageManager', { 'package.json': pkg('app', { packageManager: 'bun@1.1.0' }) }, 'bun install --frozen-lockfile'],
    ['npm by packageManager, without a lockfile', { 'package.json': pkg('app', { packageManager: 'npm@11.0.0' }) }, 'npm install'],
    ['package-lock.json', { 'package.json': pkg('app'), 'package-lock.json': '{}' }, 'npm ci'],
    ['npm-shrinkwrap.json', { 'package.json': pkg('app'), 'npm-shrinkwrap.json': '{}' }, 'npm ci'],
    ['pnpm-lock.yaml', { 'package.json': pkg('app'), 'pnpm-lock.yaml': '' }, 'pnpm install --frozen-lockfile'],
    ['yarn.lock of berry', { 'package.json': pkg('app'), 'yarn.lock': '__metadata:\n  version: 8\n' }, 'yarn install --immutable'],
    ['yarn.lock of classic', { 'package.json': pkg('app'), 'yarn.lock': '# yarn lockfile v1\n' }, 'yarn install --frozen-lockfile'],
    ['bun.lock', { 'package.json': pkg('app'), 'bun.lock': '{}' }, 'bun install --frozen-lockfile'],
    ['bun.lockb', { 'package.json': pkg('app'), 'bun.lockb': '' }, 'bun install --frozen-lockfile'],
    ['no lockfile', { 'package.json': pkg('app') }, 'npm install'],
  ];
  it.each(cases)('%s', (_name, files, command) => {
    expect(installCommand(checkout(files))).toBe(command);
  });
});

describe('install files saved with a byte-order mark', () => {
  it('still names the manager package.json declares', () => {
    const root = checkout({ 'package.json': `\uFEFF${JSON.stringify({ packageManager: 'pnpm@9.1.0' })}` });
    expect(installCommand(root)).toBe('pnpm install --frozen-lockfile');
  });

  it.each([
    ['package.json', `\uFEFF${JSON.stringify({ workspaces: ['packages/*'] })}`],
    ['pnpm-workspace.yaml', '\uFEFFpackages:\n  - packages/*\n'],
  ])('finds the installs of the packages %s lists', (file, text) => {
    const root = checkout({ [file]: text, 'node_modules': 'dir/', 'packages/a/node_modules': 'dir/' });
    expect(installDirs(root)).toEqual(['node_modules', 'packages/a/node_modules']);
  });
});

describe('installHealth: a pnpm install a task\'s own pnpm harmed (#756)', () => {
  /** pnpm's layout: `a` declared, `b` only hoisted, for what loads it without declaring it. */
  const pnpm = (hoisted: string, files: Record<string, string | object> = {}) => checkout({
    'package.json': pkg('app', { dependencies: { a: '^1' } }), 'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'node_modules/.pnpm/a@1.0.0/node_modules/a/package.json': pkg('a'), 'node_modules/a': 'link:.pnpm/a@1.0.0/node_modules/a',
    'node_modules/.pnpm/b@1.0.0/node_modules/b/package.json': pkg('b'), 'node_modules/.pnpm/node_modules/b': `link:${hoisted}`,
    'node_modules/.pnpm/@s+c@1.0.0/node_modules/@s/c/package.json': pkg('@s/c'),
    'node_modules/.pnpm/node_modules/@s/c': 'link:../../@s+c@1.0.0/node_modules/@s/c',
    ...files,
  });

  it('is whole while every hoisted link leads to a package of its own store, or to a workspace package', () => {
    expect(installHealth(pnpm('../b@1.0.0/node_modules/b'))).toEqual({ state: 'whole' });
    expect(installHealth(pnpm('../../../packages/b', { 'packages/b/package.json': pkg('b') }))).toEqual({ state: 'whole' });
  });

  it('is harmed by a link into a task worktree, removed or still there, and by one that leads nowhere', () => {
    const into = '../../../.ordewell/worktrees/run/1-t/node_modules/.pnpm/b@1.0.0/node_modules/b';
    const harmed = (at: string) => ({ state: 'harmed', at, links: ['b'], command: 'pnpm install --frozen-lockfile' });
    for (const root of [
      pnpm(into),
      pnpm(into, { '.ordewell/worktrees/run/1-t/node_modules/.pnpm/b@1.0.0/node_modules/b/package.json': pkg('b') }),
      pnpm('../b@0.9.0/node_modules/b'),
      pnpm('../../../packages/gone'),
    ]) expect(installHealth(root)).toEqual(harmed(root));
    // Seen from a workspace in a folder of the repository, the install to repair is still the repository's.
    const above = pnpm(into, { 'pnpm-workspace.yaml': 'packages:\n  - web\n', 'web/package.json': pkg('web', { dependencies: { a: '^1' } }), 'web/node_modules/a': 'link:../../node_modules/.pnpm/a@1.0.0/node_modules/a' });
    expect(installHealth(join(above, 'web'))).toEqual(harmed(above));
  });

  it('looks into a scope, and says once in a run how to repair it', () => {
    const root = pnpm('../b@1.0.0/node_modules/b', { 'node_modules/.pnpm/node_modules/@s/d': 'link:../../../../.ordewell/worktrees/run/1-t/node_modules/.pnpm/@s+d@1/node_modules/@s/d' });
    const watch = new InstallWatch();
    const at = join(root, 'node_modules');
    expect(watch.start([root], [])).toEqual([
      `\`${at}\` is damaged: 1 link that pnpm made there leads nowhere or into a task's worktree (@s/d). To repair it, delete \`${at}\` and run \`pnpm install --frozen-lockfile\` in \`${root}\` (it uses the network) when no task is running.`,
    ]);
    expect(watch.after([root], [], '#1 (codex)')).toEqual([]);
  });
});

describe('InstallWatch: one warning per change from whole to incomplete', () => {
  const app = join(tmpdir(), 'app');
  const incomplete: InstallHealth = { state: 'incomplete', missing: ['vitest', 'tsup', 'eslint', 'typescript', 'zod', 'react'], declared: 120, command: 'npm ci' };
  const scripted = (states: Record<string, InstallHealth[]>) => {
    const probed: string[] = [];
    const probe = (root: string): InstallHealth => {
      probed.push(root);
      const queue = states[root];
      return queue.length > 1 ? queue.shift()! : queue[0];
    };
    return { watch: new InstallWatch(probe), probed };
  };

  it('says at a run\'s start which install is incomplete, what is missing and what to run, and nothing of a whole one', () => {
    const other = join(tmpdir(), 'other');
    const { watch } = scripted({ [app]: [incomplete], [other]: [{ state: 'whole' }] });

    expect(watch.start([app, other], ['#3 (codex)'])).toEqual([
      `\`${join(app, 'node_modules')}\` is incomplete: 6 of 120 declared packages are missing (vitest, tsup, eslint, typescript, zod, …). Tasks build and test against this install, so theirs will fail. Run \`npm ci\` in \`${app}\` (it uses the network) when no task is running. Ordewell does not install it for you.`,
    ]);
  });

  it('says a lockfile with nothing installed is no install at all', () => {
    const { watch } = scripted({ [app]: [{ state: 'not-installed', lockfile: 'pnpm-lock.yaml', command: 'pnpm install --frozen-lockfile' }] });

    expect(watch.start([app], [])).toEqual([
      `\`${app}\` has a pnpm-lock.yaml but no node_modules, so tasks have no dependencies. Run \`pnpm install --frozen-lockfile\` in \`${app}\` (it uses the network).`,
    ]);
  });

  it('after an attempt, names every task running since the install was last whole and blames none, once', () => {
    const { watch } = scripted({ [app]: [{ state: 'whole' }, { state: 'whole' }, { ...incomplete, missing: ['vitest'] }, { ...incomplete, missing: ['vitest'] }] });
    expect(watch.start([app], ['#1 (claude-code)'])).toEqual([]);
    expect(watch.after([app], ['#1 (claude-code)', '#2 (opencode)'])).toEqual([]);

    // #1 ended unseen; #2 is the one whose end this is, #4 is still running.
    expect(watch.after([app], ['#2 (opencode)', '#4 (codex)'])).toEqual([
      `\`${join(app, 'node_modules')}\` became incomplete during this run (1 of 120 declared packages missing: vitest). Tasks running since it was last whole: #1 (claude-code), #2 (opencode), #4 (codex). An install you ran yourself does this too. Run \`npm ci\` in \`${app}\` once no task is running.`,
    ]);
    expect(watch.after([app], ['#4 (codex)'])).toEqual([]);
  });

  it('leaves out a task whose end found the install whole: it had ended before it went', () => {
    const { watch } = scripted({ [app]: [{ state: 'whole' }, { state: 'whole' }, incomplete] });
    watch.start([app], ['#1 (codex)', '#2 (opencode)']);
    expect(watch.after([app], ['#2 (opencode)', '#3 (claude)'], '#1 (codex)')).toEqual([]);

    expect(watch.after([app], ['#3 (claude)'], '#2 (opencode)')).toEqual([expect.stringContaining('Tasks running since it was last whole: #2 (opencode), #3 (claude).')]);
  });

  it('warns again once the install was whole in between, and afresh at the next run\'s start', () => {
    const { watch } = scripted({ [app]: [{ state: 'whole' }, incomplete, { state: 'whole' }, incomplete, incomplete] });
    watch.start([app], []);

    expect(watch.after([app], ['#1 (pi)'])).toHaveLength(1);
    expect(watch.after([app], [])).toEqual([]);
    expect(watch.after([app], ['#2 (pi)'])).toEqual([expect.stringContaining('Tasks running since it was last whole: #2 (pi).')]);
    expect(watch.start([app], [])).toEqual([expect.stringContaining('is incomplete: 6 of 120')]);
  });

  it('treats an install first seen after an attempt as at a start: it cannot say when it went', () => {
    const { watch } = scripted({ [app]: [incomplete] });

    expect(watch.after([app], ['#1 (codex)'])).toEqual([expect.stringContaining('is incomplete: 6 of 120 declared packages are missing')]);
  });
});
