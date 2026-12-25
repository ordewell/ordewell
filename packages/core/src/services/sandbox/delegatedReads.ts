import * as fs from 'fs';
import * as path from 'path';
import type { DelegatedFrom } from '../../interfaces/IFileSystem';
import { STATE_DIR } from '../../utils/fsHelpers';
import { asPlumbing, execFileWithTimeout, tryGit } from '../gitExec';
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

/** Installs a worktree holds as one link, at a repository's root. */
const WHOLE_LINKS = ['.venv', 'vendor'] as const;

/**
 * Seatbelt compiles its profile again for every command, in a time that grows
 * with the square of the folders named: a tenth of a second for this many, and
 * a minute for a thousand. A package past it resolves what its repository's own
 * install holds.
 */
const MAX_INSTALLS = 128;

/** Asked before each sealed run: a repository that cannot answer promptly gives it no installs. */
const readGit = { exec: asPlumbing(execFileWithTimeout(10_000)), resolvePath: async () => process.env.PATH ?? '' };

/**
 * Named from the state root down and never by following a link or a `.git`
 * file, either of which a repository or a task may have written: a link
 * anywhere on the way, the last name included, leaves the folder out. The
 * checkout itself is never among them, nor anything under its `.ordewell/`,
 * which holds saved sessions and every other task's worktree.
 */
export async function delegatedReads(codeRoot: string, { stateRoot, repos }: DelegatedFrom): Promise<DelegatedReads> {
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
  // A folder that is a repository is somebody's work, whatever it is called.
  const install = (rel: string): string[] => own(rel).filter((at) => !fs.existsSync(path.join(at, '.git')));

  // One the delegated task does not declare is a link to a snapshot, or not there.
  const held = repos().filter((repo) => {
    try { return fs.lstatSync(path.join(codeRoot, repo)).isDirectory(); } catch { return false; }
  });
  const found = await Promise.all(held.map(async (repo) => {
    const names = [...new Set([...installDirs(path.join(root, repo)), ...WHOLE_LINKS])].filter((name) => install(path.join(repo, name)).length > 0);
    const tracked = await trackedUnder(path.join(root, repo), names);
    return names.filter((name) => !tracked(name)).map((name) => path.join(repo, name));
  }));
  // A group's root is no repository, and may hold the install of a workspace its repositories are packages of.
  const shared = held.includes(SELF_REPO) ? [] : ['node_modules'];
  // Each repository's own before its packages', so the limit never costs one of those.
  const installs = [...shared, ...found.flat()].sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
  return {
    git: held.flatMap((repo) => own(path.join(repo, '.git'))),
    installs: installs.flatMap(install).slice(0, MAX_INSTALLS),
  };
}

/**
 * Which of `names` the user's checkout tracks anything under. That is source,
 * with whatever of it is not committed yet, and never what bootstrap linked;
 * a task that deletes the folder in its own worktree does not make it an
 * install. Every one where git cannot say.
 */
async function trackedUnder(repoRoot: string, names: readonly string[]): Promise<(name: string) => boolean> {
  if (names.length === 0) return () => true;
  // Without regard to case, which a file system may not keep and git does.
  const listed = await tryGit(readGit, repoRoot, ['ls-files', '-z', '--', ...names.map((name) => `:(literal,icase)${name.split(path.sep).join('/')}`)]);
  if (!listed.ok) return () => true;
  const files = listed.stdout.split('\0').filter(Boolean).map((file) => file.toLowerCase());
  return (name) => {
    const at = name.split(path.sep).join('/').toLowerCase();
    return files.some((file) => file === at || file.startsWith(`${at}/`));
  };
}
