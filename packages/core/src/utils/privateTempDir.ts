import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, isAbsolute, join, relative, sep } from 'path';

/** A directory a runner process is handed its files in: owner-only, outside any repository. */
export interface PrivateTempDir {
  path: string;
  /** `contents` as `fileName` in the directory, readable by its owner alone, with any folder its name has made its owner's alone; the file's path. */
  write(fileName: string, contents: string): string;
  /** An empty directory `name` in the directory, its owner's alone; its path. */
  subdir(name: string): string;
  /** Remove the directory and all it holds. Idempotent, and never throws. */
  remove(): void;
}

/**
 * A new directory in `parent`, `ordewell-<kind>-<pid>-XXXXXX`, owner-only, for a
 * caller that removes it itself. An Ordewell that is killed removes nothing, so
 * what such a one left of this kind there is swept first: only directories
 * named as this kind names them, made by this user, whose maker is no longer
 * running. Its maker's process id is in the name so a sweep can tell those from
 * one still in use. Every temp directory the product makes is made here.
 */
export function scratchDir(kind: string, parent: string = tmpdir()): string {
  return makersDir(parent, `ordewell-${kind}-`);
}

/**
 * A {@link scratchDir} for a path that has to stay short: `/tmp/ow-s<pid>-XXXXXX`,
 * under thirty bytes on macOS too, where `/tmp` is `/private/tmp`. The `s` tells
 * it from an `ow-<number>-XXXXXX` a person made by hand, which no sweep may take.
 */
export function shortScratchDir(): string {
  return makersDir('/tmp', 'ow-s');
}

function makersDir(parent: string, prefix: string): string {
  sweepLeftovers(parent, prefix);
  return mkdtempSync(join(parent, `${prefix}${process.pid}-`));
}

/**
 * A {@link scratchDir} a runner is handed its files in: what it holds can carry
 * a token (ADR-0022 A5, ADR-0060 R4) or a whole system prompt.
 */
export function privateTempDir(kind: string): PrivateTempDir {
  const path = scratchDir(kind);
  return {
    path,
    write(fileName, contents) {
      const file = join(path, fileName);
      const inside = relative(path, file);
      // A name that leaves the directory, or names the directory itself, would write past what is owner-only.
      if (isAbsolute(fileName) || !inside || isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
        throw new Error(`${fileName} is not a file name inside the private directory.`);
      }
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, contents, { mode: 0o600 });
      return file;
    },
    subdir(name) {
      const sub = join(path, name);
      mkdirSync(sub, { mode: 0o700 });
      return sub;
    },
    remove: () => {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // Windows will not remove a directory a live process has as its cwd,
        // or a file it holds open, and a dispose frees what the process owns
        // before it kills it: the removal is retried while the process exits,
        // rather than throwing out of the dispose before the kill. The sweep
        // is the last resort.
        void rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
      }
    },
  };
}

function sweepLeftovers(parent: string, prefix: string): void {
  // `mkdtemp` ends the name with six characters of this set.
  const ours = new RegExp(`^${prefix}(\\d+)-[A-Za-z0-9]{6}$`);
  let names: string[];
  try { names = readdirSync(parent); } catch { return; }
  const uid = process.getuid?.();
  for (const name of names) {
    const pid = ours.exec(name)?.[1];
    if (pid === undefined || running(Number(pid))) continue;
    const path = join(parent, name);
    try {
      // A link is never followed: the name alone does not make the target ours.
      const entry = lstatSync(path);
      if (!entry.isDirectory() || (uid !== undefined && entry.uid !== uid)) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {
      // Gone already, or not ours to remove: a sweep never fails a start.
    }
  }
}

/** Whether `pid` may be a running process; anything but a plain "no such process" counts as running. */
function running(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
