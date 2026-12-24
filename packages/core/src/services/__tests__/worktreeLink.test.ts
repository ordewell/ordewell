import { describe, it, expect, afterEach } from 'vitest';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { linkPath, mirrorDir, unlinkLink } from '../worktreeLink';
import { removeDir } from '../../testing';

const dirs: string[] = [];
function scratch(): { source: string; file: string; dir: string; out: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-link-')));
  dirs.push(root);
  const source = join(root, 'real');
  mkdirSync(join(source, 'state'), { recursive: true });
  writeFileSync(join(source, 'terraform.tfstate'), '{"v":1}\n');
  writeFileSync(join(source, 'state', 'inner.txt'), 'inner\n');
  const out = join(root, 'task');
  mkdirSync(out);
  return { source, file: join(source, 'terraform.tfstate'), dir: join(source, 'state'), out };
}
function lexists(p: string): boolean {
  try { lstatSync(p); return true; } catch { return false; }
}
afterEach(async () => { while (dirs.length) await removeDir(dirs.pop()!); });

describe('linkPath', () => {
  it('symlinks files and directories on POSIX', () => {
    const { file, dir, out } = scratch();
    expect(linkPath(file, join(out, 'terraform.tfstate'), 'linux')).toBe('symlink');
    expect(linkPath(dir, join(out, 'state'), 'darwin')).toBe('symlink');
    expect(lstatSync(join(out, 'terraform.tfstate')).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(out, 'state'))).toBe(dir);
  });

  it('uses a junction for a directory on Windows', () => {
    const { dir, out } = scratch();
    expect(linkPath(dir, join(out, 'state'), 'win32')).toBe('junction');
    expect(readFileSync(join(out, 'state', 'inner.txt'), 'utf8')).toBe('inner\n');
  });

  it('hard-links a file on Windows, so an edit through it lands in the real file', () => {
    const { file, out } = scratch();
    const target = join(out, 'terraform.tfstate');
    expect(linkPath(file, target, 'win32')).toBe('hardlink');
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(statSync(target).ino).toBe(statSync(file).ino);
    writeFileSync(target, '{"v":2}\n');
    expect(readFileSync(file, 'utf8')).toBe('{"v":2}\n');
  });

  it('copies a file on Windows when a hard link is impossible, and says so', () => {
    const { file, out } = scratch();
    const target = join(out, 'terraform.tfstate');
    const crossVolume = () => { throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }); };
    expect(linkPath(file, target, 'win32', crossVolume)).toBe('copy');
    expect(readFileSync(target, 'utf8')).toBe('{"v":1}\n');
    expect(statSync(target).ino).not.toBe(statSync(file).ino);
  });
});

describe('mirrorDir', () => {
  // A main checkout and a task checkout of the same repository, the main one with an installed node_modules.
  function checkouts(): { main: string; task: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-mirror-')));
    dirs.push(root);
    const main = join(root, 'main');
    const task = join(root, 'task');
    for (const checkout of [main, task]) {
      mkdirSync(join(checkout, 'packages', 'a'), { recursive: true });
      writeFileSync(join(checkout, 'packages', 'a', 'index.js'), `module.exports = '${checkout === main ? 'main' : 'task'}';\n`);
    }
    mkdirSync(join(main, 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(main, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
    return { main, task };
  }

  it('links a real package to the main copy and recreates a relative link so it resolves inside the task checkout', () => {
    const { main, task } = checkouts();
    symlinkSync('../packages/a', join(main, 'node_modules', 'a'));

    mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: 'linux', from: main, to: task });

    expect(lstatSync(join(task, 'node_modules')).isSymbolicLink()).toBe(false);
    expect(realpathSync(join(task, 'node_modules', 'left-pad'))).toBe(join(main, 'node_modules', 'left-pad'));
    expect(readlinkSync(join(task, 'node_modules', 'a'))).toBe(join('..', 'packages', 'a'));
    expect(realpathSync(join(task, 'node_modules', 'a'))).toBe(join(task, 'packages', 'a'));
  });

  it("leaves tools' caches out, so a worktree makes its own instead of writing the main checkout's (ADR-0013)", () => {
    const { main, task } = checkouts();
    const caches = ['.cache', '.vite', '.vite-temp', '.vitest'];
    for (const cache of caches) mkdirSync(join(main, 'node_modules', cache, 'vitest'), { recursive: true });

    mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: 'linux', from: main, to: task });

    expect(readdirSync(join(task, 'node_modules'))).toEqual(['left-pad']);
  });

  it("leaves package managers' records of the install out, so an install in the worktree cannot rewrite the main checkout's (ADR-0013)", () => {
    const { main, task } = checkouts();
    // Any file of a manager's own: the last two are what pnpm 10 and later and Yarn 4's pnpm linker write.
    const records = ['.package-lock.json', '.modules.yaml', '.yarn-integrity', '.yarn-state.yml', '.pnpm-workspace-state-v1.json', '.package-map.json'];
    for (const record of records) writeFileSync(join(main, 'node_modules', record), 'record\n');

    mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: 'linux', from: main, to: task });

    expect(readdirSync(join(task, 'node_modules'))).toEqual(['left-pad']);
  });

  // pnpm's layout, Yarn's and npm's linked one and Bun's isolated one: the packages in a store, and links into it.
  it.each([
    ['pnpm', '.pnpm', 'a@1.0.0/node_modules/a'],
    ["Yarn's pnpm linker and npm's linked strategy", '.store', 'a-npm-1.0.0/package'],
    ['Bun', '.bun', 'a@1.0.0/node_modules/a'],
  ])('leaves the store %s keeps packages in out, and links each package to the main copy (ADR-0013, #756)', (_manager, store, inside) => {
    const { main, task } = checkouts();
    const real = join(main, 'node_modules', store, ...inside.split('/'));
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, 'index.js'), 'module.exports = 1;\n');
    symlinkSync(join(store, ...inside.split('/')), join(main, 'node_modules', 'a'));
    mkdirSync(join(main, 'packages', 'a', 'node_modules'));
    symlinkSync(join('..', '..', '..', 'node_modules', store, ...inside.split('/')), join(main, 'packages', 'a', 'node_modules', 'a'));

    for (const platform of ['linux', 'win32'] as const) {
      for (const dir of ['node_modules', join('packages', 'a', 'node_modules')]) {
        mirrorDir(join(main, dir), join(task, platform, dir), { platform, from: main, to: join(task, platform) });
        expect(readdirSync(join(task, platform, dir)).filter((name) => name.startsWith('.'))).toEqual([]);
        expect(readlinkSync(join(task, platform, dir, 'a'))).toBe(real);
      }
    }
  });

  it('gives a command whose shim leads into the store a shim of its own that runs the main one, and links any other', () => {
    const { main, task } = checkouts();
    const bin = join(main, 'node_modules', '.bin');
    const tool = join(main, 'node_modules', '.pnpm', 'tool@1.0.0', 'node_modules', 'tool');
    mkdirSync(bin, { recursive: true });
    mkdirSync(tool, { recursive: true });
    writeFileSync(join(tool, 'cli.js'), 'console.log(JSON.stringify([__dirname, process.argv.slice(2)])); process.exit(3);\n');
    // The lines pnpm 12's shims start the command with, whose base is the folder the shim is called in.
    writeFileSync(join(bin, 'tool'), `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node  "$basedir"/'../.pnpm/tool@1.0.0/node_modules/tool/cli.js' "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'tool.cmd'), '@node  "%~dp0\\..\\.pnpm\\tool@1.0.0\\node_modules\\tool\\cli.js" %*\r\n');
    writeFileSync(join(bin, 'tool.ps1'), '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "node$exe"  "$basedir/../.pnpm/tool@1.0.0/node_modules/tool/cli.js" $args\nexit $LASTEXITCODE\n');
    // A workspace package's command, which must run the task's own: only its NODE_PATH names the store.
    writeFileSync(join(bin, 'own'), `#!/bin/sh\nexport NODE_PATH="$basedir"/'../.pnpm/node_modules'\nexec node  "$basedir"/'../../packages/a/index.js' "$@"\n`, { mode: 0o755 });
    const before = Object.fromEntries(readdirSync(bin).map((name) => [name, readFileSync(join(bin, name), 'utf8')]));

    mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: process.platform, from: main, to: task });

    const mirrored = join(task, 'node_modules', '.bin');
    expect(readdirSync(mirrored).sort()).toEqual(['own', 'tool', 'tool.cmd', 'tool.ps1']);
    const calls: Array<[string, string[]]> = process.platform === 'win32'
      ? [['cmd.exe', ['/d', '/c', join(mirrored, 'tool.cmd')]], ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(mirrored, 'tool.ps1')]], ['sh', [join(mirrored, 'tool').replace(/\\/g, '/')]]]
      : [[join(mirrored, 'tool'), []]];
    for (const [command, args] of calls) {
      const ran = spawnSync(command, [...args, 'a b', '--c'], { encoding: 'utf8' });
      expect([command, ran.status, ran.stderr]).toEqual([command, 3, '']);
      const [dir, argv] = JSON.parse(ran.stdout) as [string, string[]];
      expect(realpathSync.native(dir)).toBe(realpathSync.native(tool));
      expect(argv).toEqual(['a b', '--c']);
    }
    // A manager that rewrites a shim in place reaches only the task's.
    for (const name of ['tool', 'tool.cmd', 'tool.ps1']) writeFileSync(join(mirrored, name), 'rewritten\n');
    expect(Object.fromEntries(readdirSync(bin).map((name) => [name, readFileSync(join(bin, name), 'utf8')]))).toEqual(before);
    expect(readFileSync(join(mirrored, 'own'), 'utf8')).toBe(before.own);
  });

  // The incident's shape with a real npm, offline: a task upgrades a package in
  // its mirror, and the main checkout's hidden lockfile must not learn of it, or
  // the user's install after the merge trusts a tree that is not on disk.
  it("keeps the main checkout's hidden lockfile byte-identical through a real `npm install` in the mirror", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-npm-mirror-')));
    dirs.push(root);
    // Nothing of the host's npm configuration: only this test's own, with a cache of its own.
    writeFileSync(join(root, '.npmrc'), '');
    const host = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));
    const env = { ...host, npm_config_userconfig: join(root, '.npmrc'), npm_config_cache: join(root, 'cache'), npm_config_update_notifier: 'false' };
    const npm = (cwd: string, ...args: string[]): string => {
      const done = spawnSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd, env, encoding: 'utf8', shell: process.platform === 'win32' });
      if (done.status !== 0) throw new Error(`npm ${args.join(' ')}: ${done.stderr}`);
      return done.stdout.trim();
    };
    const src = join(root, 'src');
    for (const version of ['1.0.0', '2.0.0']) {
      const pkg = join(src, `a-${version}`);
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'a', version }));
      writeFileSync(join(pkg, 'index.js'), `module.exports = '${version}';\n`);
      npm(pkg, 'pack', '--pack-destination', src);
    }
    const main = join(root, 'main');
    const task = join(root, 'task');
    mkdirSync(main);
    writeFileSync(join(main, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true }));
    npm(main, 'install', join('..', 'src', 'a-1.0.0.tgz'));
    const hidden = join(main, 'node_modules', '.package-lock.json');
    const before = readFileSync(hidden);
    // The task's checkout holds what the main one committed.
    mkdirSync(task);
    for (const file of ['package.json', 'package-lock.json']) writeFileSync(join(task, file), readFileSync(join(main, file)));
    mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: process.platform, from: main, to: task });

    npm(task, 'install', join('..', 'src', 'a-2.0.0.tgz'));

    expect(JSON.parse(readFileSync(join(task, 'node_modules', 'a', 'package.json'), 'utf8')).version).toBe('2.0.0');
    expect(readFileSync(hidden).equals(before)).toBe(true);
    expect(JSON.parse(readFileSync(join(main, 'node_modules', 'a', 'package.json'), 'utf8')).version).toBe('1.0.0');
  }, 60_000);

  it('goes one level into scope and .bin directories, so a scoped workspace link and a bin link resolve through the task checkout', () => {
    const { main, task } = checkouts();
    mkdirSync(join(main, 'node_modules', '@scope', 'real', 'nested'), { recursive: true });
    mkdirSync(join(main, 'node_modules', 'left-pad', 'bin'));
    writeFileSync(join(main, 'node_modules', 'left-pad', 'bin', 'pad'), '#!/bin/sh\n');
    symlinkSync('../../packages/a', join(main, 'node_modules', '@scope', 'a'));
    mkdirSync(join(main, 'node_modules', '.bin'));
    symlinkSync('../left-pad/bin/pad', join(main, 'node_modules', '.bin', 'pad'));

    mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: 'linux', from: main, to: task });

    expect(lstatSync(join(task, 'node_modules', '@scope')).isSymbolicLink()).toBe(false);
    expect(realpathSync(join(task, 'node_modules', '@scope', 'a'))).toBe(join(task, 'packages', 'a'));
    expect(lstatSync(join(task, 'node_modules', '@scope', 'real')).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(task, 'node_modules', '@scope', 'real'))).toBe(join(main, 'node_modules', '@scope', 'real'));
    expect(lstatSync(join(task, 'node_modules', '.bin')).isSymbolicLink()).toBe(false);
    expect(readlinkSync(join(task, 'node_modules', '.bin', 'pad'))).toBe(join('..', 'left-pad', 'bin', 'pad'));
    expect(readFileSync(join(task, 'node_modules', '.bin', 'pad'), 'utf8')).toBe('#!/bin/sh\n');
  });

  it('points an absolute link into the main checkout at the same path in the task checkout, unless it leads into a node_modules', () => {
    const { main, task } = checkouts();
    const elsewhere = join(main, '..', 'global-cache');
    mkdirSync(elsewhere);
    symlinkSync(join(main, 'packages', 'a'), join(main, 'node_modules', 'a'));
    symlinkSync(join(main, 'node_modules', 'left-pad'), join(main, 'node_modules', 'pad-alias'));
    symlinkSync(elsewhere, join(main, 'node_modules', 'cached'));

    mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: 'linux', from: main, to: task });

    expect(readlinkSync(join(task, 'node_modules', 'a'))).toBe(join(task, 'packages', 'a'));
    expect(readlinkSync(join(task, 'node_modules', 'pad-alias'))).toBe(join(main, 'node_modules', 'left-pad'));
    expect(readlinkSync(join(task, 'node_modules', 'cached'))).toBe(elsewhere);
  });

  it('on Windows makes a relative workspace link an absolute junction into the task checkout, and a bin link a hard link', () => {
    const { main, task } = checkouts();
    mkdirSync(join(main, 'node_modules', '@scope'));
    symlinkSync('../../packages/a', join(main, 'node_modules', '@scope', 'a'));
    mkdirSync(join(main, 'node_modules', 'left-pad', 'bin'));
    writeFileSync(join(main, 'node_modules', 'left-pad', 'bin', 'pad'), '#!/bin/sh\n');
    mkdirSync(join(main, 'node_modules', '.bin'));
    symlinkSync('../left-pad/bin/pad', join(main, 'node_modules', '.bin', 'pad'));
    symlinkSync('../../packages/gone', join(main, 'node_modules', '@scope', 'gone'));

    const copied = mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: 'win32', from: main, to: task });

    // Junctions are symlinks with an absolute target as far as a POSIX test host can make one.
    expect(readlinkSync(join(task, 'node_modules', '@scope', 'a'))).toBe(join(task, 'packages', 'a'));
    expect(lstatSync(join(task, 'node_modules', '.bin', 'pad')).isSymbolicLink()).toBe(false);
    expect(statSync(join(task, 'node_modules', '.bin', 'pad')).ino).toBe(statSync(join(main, 'node_modules', 'left-pad', 'bin', 'pad')).ino);
    expect(lexists(join(task, 'node_modules', '@scope', 'gone'))).toBe(false);
    expect(copied).toEqual([]);
  });

  it('on Windows reports a bin link it had to copy', () => {
    const { main, task } = checkouts();
    mkdirSync(join(main, 'node_modules', '.bin'));
    symlinkSync('../left-pad/index.js', join(main, 'node_modules', '.bin', 'pad'));
    const crossVolume = () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); };

    const copied = mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: 'win32', from: main, to: task, hardLink: crossVolume });

    expect(copied).toEqual([join('.bin', 'pad')]);
    expect(readFileSync(join(task, 'node_modules', '.bin', 'pad'), 'utf8')).toBe('module.exports = 1;\n');
  });

  it('repoints a workspace link to a package the main checkout no longer has, so the task resolves its own code', () => {
    const { main, task } = checkouts();
    // The link was installed when the package lived in the main checkout; the task has since moved it.
    symlinkSync('../packages/a', join(main, 'node_modules', 'a'));
    rmSync(join(main, 'packages', 'a'), { recursive: true });
    mkdirSync(join(task, 'packages', 'a'), { recursive: true });
    writeFileSync(join(task, 'packages', 'a', 'index.js'), 'module.exports = \'task\';\n');

    mirrorDir(join(main, 'node_modules'), join(task, 'node_modules'), { platform: 'linux', from: main, to: task });

    expect(realpathSync(join(task, 'node_modules', 'a'))).toBe(join(task, 'packages', 'a'));
    expect(readFileSync(join(task, 'packages', 'a', 'index.js'), 'utf8')).toBe('module.exports = \'task\';\n');
  });
});

describe('unlinkLink', () => {
  it('removes a directory link and leaves what it leads to', () => {
    const { dir, out } = scratch();
    const link = join(out, 'state');
    linkPath(dir, link, process.platform);

    unlinkLink(link);

    expect(lexists(link)).toBe(false);
    expect(readFileSync(join(dir, 'inner.txt'), 'utf8')).toBe('inner\n');
  });

  it('refuses a real directory instead of emptying it', () => {
    const { dir } = scratch();
    expect(() => unlinkLink(dir)).toThrow();
    expect(readFileSync(join(dir, 'inner.txt'), 'utf8')).toBe('inner\n');
  });
});
