import * as fs from 'fs';
import * as path from 'path';

/** How a path from the real workspace was made to appear in a task workspace. Only `copy` is not live. */
export type LinkKind = 'symlink' | 'junction' | 'hardlink' | 'copy';

/**
 * Make `source` appear at `target`, live where the platform allows it without
 * privilege (ADR-0010): symlinks on POSIX; on Windows a junction for a
 * directory and a hard link for a file, since a symlink needs Developer Mode or
 * admin there. A hard link cannot cross volumes, so that case falls back to a
 * copy, which the caller must report because edits to it stay in the task.
 */
export function linkPath(
  source: string,
  target: string,
  platform: NodeJS.Platform,
  hardLink: (existing: string, link: string) => void = fs.linkSync,
): LinkKind {
  const isDir = fs.statSync(source).isDirectory();
  if (platform !== 'win32') {
    fs.symlinkSync(source, target, isDir ? 'dir' : 'file');
    return 'symlink';
  }
  if (isDir) {
    fs.symlinkSync(source, target, 'junction');
    return 'junction';
  }
  try {
    hardLink(source, target);
    return 'hardlink';
  } catch {
    fs.copyFileSync(source, target);
    return 'copy';
  }
}

/**
 * Remove the link at `target`, never what it leads to. A directory junction or
 * symlink goes with unlink, or with rmdir where the platform reports a link to
 * a directory as one; `fs.rm` is not used, which may treat the link as the
 * directory it stands for.
 */
export function unlinkLink(target: string): void {
  try {
    fs.unlinkSync(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EISDIR') throw err;
    fs.rmdirSync(target);
  }
}

export interface MirrorOptions {
  platform: NodeJS.Platform;
  /** The checkout `source` lives in, and the one `target` stands in for it. */
  from: string;
  to: string;
  hardLink?: (existing: string, link: string) => void;
}

/**
 * What tools keep in an install's top level for themselves, which is no part
 * of the install. Vite takes `node_modules/.vite` under the nearest
 * `package.json` and reads no environment to say otherwise, so a link here
 * would have a task write the main checkout's cache, which a sealed run cannot
 * (ADR-0013). Left out, each tool makes its own in the worktree's real
 * directory.
 */
export const TOOL_CACHES: ReadonlySet<string> = new Set(['.cache', '.vite', '.vite-temp', '.vitest']);

/**
 * A package manager's record of the install it made, a file of its own at the
 * install's top level: `.package-lock.json`, `.modules.yaml`,
 * `.pnpm-workspace-state-v1.json`, `.yarn-integrity`, `.package-map.json` and
 * the next one to come. An install in the worktree rewrites it, and through a
 * link would rewrite the main checkout's, whose next install would then trust
 * a tree that is not on disk (ADR-0013). Left out, the manager reads the
 * worktree's tree from disk. A package is never a file there.
 */
const isInstallRecord = (entry: fs.Dirent): boolean => entry.isFile() && entry.name.startsWith('.');

/**
 * Where a package manager keeps the packages themselves, each beside links to
 * its dependencies: pnpm's `.pnpm`, `.store` of Yarn's pnpm linker and npm's
 * linked strategy, Bun's `.bun`; and the folder `pnpm patch` edits in. The
 * manager writes in there on any install, and pnpm 12 installs before a mere
 * `pnpm run`, so nothing in a worktree may be a way in (ADR-0013). Left out,
 * the links that led through it lead to the main checkout's packages one by
 * one, which a manager replaces and never writes through, and an install in
 * the worktree makes a store of its own.
 */
const PACKAGE_STORES: ReadonlySet<string> = new Set(['.pnpm', '.store', '.bun', '.pnpm_patches']);

const leftOut = (entry: fs.Dirent): boolean => TOOL_CACHES.has(entry.name) || PACKAGE_STORES.has(entry.name) || isInstallRecord(entry);

/** The line of a command's shim that starts it, `sh`'s, `cmd`'s or PowerShell's, leading from the shim's folder into a package store. */
const RUNS_FROM_STORE = /\.\.[\\/](?:[^\\/'"\s]+[\\/])*\.(?:pnpm|store|bun)[\\/].*(?:"\$@"|%\*|\$args)/;

/** No shim a manager writes comes near this; a larger file is a program. */
const MAX_SHIM_BYTES = 64 * 1024;

/**
 * Write at `target` a shim that runs the one at `source`, where that one leads
 * into a store by a path from its own folder, as pnpm 12's do: from the
 * worktree's `.bin` the store is not there. False when it is no such shim. The
 * way to `source` is relative in the Windows ones, which are not read as UTF-8.
 */
function forwardShim(source: string, target: string): boolean {
  if (fs.statSync(source).size > MAX_SHIM_BYTES || !RUNS_FROM_STORE.test(fs.readFileSync(source, 'utf8'))) return false;
  const rel = path.relative(path.dirname(target), source);
  const extension = path.extname(source).toLowerCase();
  const text = extension === '.cmd'
    ? `@"${path.isAbsolute(rel) ? '' : '%~dp0'}${rel.replace(/\//g, '\\').replace(/%/g, '%%')}" %*\r\n`
    : extension === '.ps1'
      ? [
        `$shim=${path.isAbsolute(rel) ? '' : '"$PSScriptRoot/"+'}'${rel.replace(/\\/g, '/').replace(/'/g, "''")}'`,
        'if ($MyInvocation.ExpectingInput) { $input | & $shim @args } else { & $shim @args }',
        'exit $LASTEXITCODE', '',
      ].join('\n')
      : `#!/bin/sh\nexec '${source.replace(/\\/g, '/').replace(/'/g, "'\\''")}' "$@"\n`;
  fs.writeFileSync(target, text, { mode: 0o755 });
  return true;
}

/**
 * Make `source`'s entries appear in a real directory at `target`, one link per
 * entry, going one level into `@scope` and `.bin` directories, and leaving out
 * {@link TOOL_CACHES}, {@link PACKAGE_STORES} and every {@link isInstallRecord}.
 * Returns the entries that had to be copied, relative to `target`.
 */
export function mirrorDir(source: string, target: string, opts: MirrorOptions): string[] {
  const copied: string[] = [];
  const links: Array<{ from: string; to: string; name: string }> = [];
  const mirror = (from: string, to: string, prefix: string, top: boolean): void => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (top && leftOut(entry)) continue;
      const name = path.join(prefix, entry.name);
      const at = { from: path.join(from, entry.name), to: path.join(to, entry.name), name };
      if (entry.isSymbolicLink()) links.push(at);
      else if (top && entry.isDirectory() && (entry.name.startsWith('@') || entry.name === '.bin')) mirror(at.from, at.to, name, false);
      else if (path.basename(from) === '.bin' && entry.isFile() && forwardShim(at.from, at.to)) continue;
      else if (linkPath(at.from, at.to, opts.platform, opts.hardLink) === 'copy') copied.push(name);
    }
  };
  mirror(source, target, '', true);

  // On Windows a link is made from what it leads to, which may be another
  // link not made yet, so the links go last and retry until none progresses.
  let pending = links;
  for (let before = Infinity; pending.length > 0 && pending.length < before;) {
    before = pending.length;
    pending = pending.filter((link) => {
      const kind = relink(link.from, link.to, opts);
      if (kind === 'copy') copied.push(link.name);
      return kind === null;
    });
  }
  return copied;
}

/**
 * Recreate the link at `from` at `to`. A relative one keeps its text, so a
 * workspace link such as `../../packages/core` resolves inside the task
 * checkout; an absolute one into the main checkout is moved to the same place
 * in the task checkout, except into a node_modules, which is the shared install.
 * A relative link leading nowhere in the task checkout gets the same place
 * there as the task has, since a package gone from the main checkout is not
 * something a task without it resolves anything through. One into a
 * {@link PACKAGE_STORES} store leads nowhere there and stays in the main
 * checkout's.
 */
function relink(from: string, to: string, opts: MirrorOptions): LinkKind | null {
  const text = fs.readlinkSync(from);
  const pointee = path.isAbsolute(text) ? rebased(text, opts) : text;
  if (opts.platform !== 'win32') {
    if (!fs.existsSync(path.resolve(path.dirname(to), pointee)) && fs.existsSync(path.resolve(path.dirname(from), pointee))) {
      fs.symlinkSync(rebased(path.resolve(path.dirname(from), pointee), opts), to);
      return 'symlink';
    }
    fs.symlinkSync(pointee, to);
    return 'symlink';
  }
  // A junction needs an absolute target, and whether it can be one at all
  // depends on what the link leads to, so resolve it where it will live. One
  // that leads nowhere there has nothing to share.
  const resolved = fs.existsSync(path.resolve(path.dirname(to), pointee))
    ? path.resolve(path.dirname(to), pointee)
    : rebased(path.resolve(path.dirname(from), pointee), opts);
  try { fs.statSync(resolved); } catch { return null; }
  return linkPath(resolved, to, opts.platform, opts.hardLink);
}

function rebased(pointee: string, opts: MirrorOptions): string {
  const rel = path.relative(opts.from, pointee);
  const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  return inside && !rel.split(/[\\/]/).includes('node_modules') ? path.join(opts.to, rel) : pointee;
}
