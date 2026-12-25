import * as fs from 'fs';
import * as path from 'path';
import type { DelegatedFrom } from '../../interfaces/IFileSystem';
import { STATE_DIR } from '../../utils/fsHelpers';
import { SELF_REPO } from '../repoPath';
import { installDirs } from '../worktreeBootstrap';

/**
 * What a child plan's sealed runs read outside its code root (ADR-0036 S1).
 * That root is its delegated task's worktree, whose git directory and
 * installed packages stay in the user's checkout, the tree's state root.
 */
export interface DelegatedReads {
  /** Each repository's own git directory, which a worktree's `.git` file leads to. */
  readonly git: readonly string[];
  /** The install folders a task's worktree holds links into. */
  readonly installs: readonly string[];
}

/** Installs a worktree holds as one link, where the repository does not track a folder of that name. */
const WHOLE_LINKS = ['.venv', 'vendor'] as const;

/**
 * Named from the state root down and never by following a link or a `.git`
 * file, either of which a repository or a task may have written: a link
 * anywhere on the way, the last name included, leaves the folder out. The
 * checkout itself is never among them, nor anything under its `.ordewell/`,
 * which holds saved sessions and every other task's worktree.
 */
export function delegatedReads(codeRoot: string, { stateRoot, repos }: DelegatedFrom): DelegatedReads {
  let root: string;
  try {
    root = fs.realpathSync.native(stateRoot);
  } catch {
    return { git: [], installs: [] };
  }
  const own = (rel: string): string[] => {
    const parts = rel.split(/[\\/]/).filter((part) => part !== '' && part !== '.');
    if (parts.length === 0 || parts.some((part) => part === '..' || part.toLowerCase() === STATE_DIR)) return [];
    const at = path.join(root, ...parts);
    try {
      return fs.realpathSync.native(at) === at && fs.statSync(at).isDirectory() ? [at] : [];
    } catch {
      return [];
    }
  };
  // A group's root may hold the install of a workspace its repositories are packages of.
  const places = [...new Set([SELF_REPO, ...repos()])];
  const linkedWhole = (rel: string): boolean => {
    try { return !fs.lstatSync(path.join(codeRoot, rel)).isDirectory(); } catch { return true; }
  };
  return {
    git: repos().flatMap((repo) => own(path.join(repo, '.git'))),
    installs: places.flatMap((place) => [
      ...installDirs(path.join(root, place)),
      ...WHOLE_LINKS.filter((name) => linkedWhole(path.join(place, name))),
    ].flatMap((name) => own(path.join(place, name)))),
  };
}
