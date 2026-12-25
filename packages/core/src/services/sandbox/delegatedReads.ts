import * as fs from 'fs';
import * as path from 'path';
import type { DelegatedFrom } from '../../interfaces/IFileSystem';
import { STATE_DIR } from '../../utils/fsHelpers';
import { asPlumbing, execFileWithTimeout, tryGit, type GitInvoker } from '../gitExec';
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

/**
 * Asked before each sealed run, outside the seal, of a repository that may be
 * hostile: no lazy fetch, which starts what its config names as a remote's
 * program.
 */
const readGit: GitInvoker = {
  exec: (file, args, opts) => exec(file, args, { ...opts, env: { ...opts.env, GIT_NO_LAZY_FETCH: '1' } }),
  resolvePath: async () => process.env.PATH ?? '',
};
const exec = asPlumbing(execFileWithTimeout(10_000));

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
    // A name on POSIX may hold a backslash, and git would be asked about that one.
    if (path.sep === '/' && rel.includes('\\')) return [];
    const parts = partsOf(rel);
    if (parts.length === 0 || parts.some((part) => part === '..' || part.toLowerCase() === STATE_DIR)) return [];
    const at = path.join(root, ...parts);
    try {
      return fs.realpathSync.native(at) === at && fs.statSync(at).isDirectory() ? [at] : [];
    } catch {
      return [];
    }
  };

  // One the delegated task does not declare is a link to a snapshot, or not there.
  const held = repos().filter((repo) => {
    try { return fs.lstatSync(path.join(codeRoot, repo)).isDirectory(); } catch { return false; }
  });
  const found = await Promise.all(held.map(async (repo) => {
    const repoRoot = path.join(root, repo);
    const names = [...new Set([...installDirs(repoRoot), ...WHOLE_LINKS])].filter((name) => own(path.join(repo, name)).length > 0 && !insideRepository(repoRoot, name));
    return (await installsAmong(repoRoot, names)).map((name) => path.join(repo, name));
  }));
  // A group's root is no repository, and may hold the install of a workspace its repositories are packages of.
  const shared = held.includes(SELF_REPO) || insideRepository(root, 'node_modules') ? [] : ['node_modules'];
  // Each repository's own before its packages', so the limit never costs one of those.
  const installs = [...shared, ...found.flat()].sort((a, b) => partsOf(a).length - partsOf(b).length);
  return {
    git: held.flatMap((repo) => own(path.join(repo, '.git'))),
    installs: installs.flatMap(own).slice(0, MAX_INSTALLS),
  };
}

const partsOf = (rel: string): string[] => rel.split(/[\\/]/).filter((part) => part !== '' && part !== '.');

/**
 * Whether the folder `name`, or one between it and `repoRoot`, is a
 * repository: a submodule or a clone, whose files the outer index says nothing
 * of. A folder linked whole is somebody's work too with a clone or an Ordewell
 * workspace just inside it, as a package manager lays packages out.
 */
function insideRepository(repoRoot: string, name: string): boolean {
  const parts = partsOf(name);
  if (parts.some((_, i) => fs.existsSync(path.join(repoRoot, ...parts.slice(0, i + 1), '.git')))) return true;
  const holdsWork = (at: string, depth: number): boolean => fs.readdirSync(at, { withFileTypes: true }).some((entry) =>
    ['.git', STATE_DIR].includes(entry.name.toLowerCase()) || (depth > 0 && entry.isDirectory() && holdsWork(path.join(at, entry.name), depth - 1)));
  try {
    return WHOLE_LINKS.some((whole) => whole === name) && holdsWork(path.join(repoRoot, name), 2);
  } catch {
    return true;
  }
}

/**
 * Those of `names` that are installs, whatever they are called: git ignores
 * what is put in the folder, and the user's checkout tracks nothing there. One
 * it tracks is source, with whatever of it is not committed yet, and a task
 * that deletes it in its own worktree does not make it an install. None where
 * git does not say.
 */
async function installsAmong(repoRoot: string, names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return [];
  // Asked of a path inside, since a virtual environment ignores itself by a file of its own there.
  // From `./`, so that a name git would read as a pattern is a name.
  const inside = (name: string): string => ['.', ...partsOf(name), '.ordewell-install'].join('/');
  const [ignored, index] = await Promise.all([
    tryGit(readGit, repoRoot, ['check-ignore', '-z', '--no-index', '--stdin'], names.map((name) => `${inside(name)}\0`).join('')),
    // A sparse index names a folder it holds no entries of, with a slash at its end, rather than fetch them.
    tryGit(readGit, repoRoot, ['ls-files', '-z', '--sparse']),
  ]);
  const listed = index.stdout.split('\0').filter(Boolean);
  if (!ignored.ok || !index.ok || index.stderr.trim() !== '' || listed.length === 0) return [];
  const ignores = new Set(ignored.stdout.split('\0'));
  const tracked = trackedFolders(repoRoot, listed);
  return names.filter((name) => ignores.has(inside(name)) && !tracked(partsOf(name)));
}

const PLAIN = /^[ -~]*$/;

/**
 * Whether the index's entries lie in a folder. Compared as the file system
 * does, which past ASCII may fold case and accents where git does not, so a
 * folder tracked under another spelling is still the same one.
 */
function trackedFolders(repoRoot: string, listed: readonly string[]): (parts: readonly string[]) => boolean {
  const identity = (rel: string): string | undefined => {
    try {
      const { dev, ino } = fs.statSync(path.join(repoRoot, rel), { bigint: true });
      return `${dev}:${ino}`;
    } catch {
      return undefined;
    }
  };
  const among = (folders: Iterable<string>): ((rel: string) => boolean) => {
    const all = [...new Set(folders)];
    const plain = new Set(all.filter((rel) => PLAIN.test(rel)).map((rel) => rel.toLowerCase()));
    const odd = new Set(all.filter((rel) => !PLAIN.test(rel)).map(identity));
    let every: Set<string | undefined> | undefined;
    return (rel) => {
      if (PLAIN.test(rel) && plain.has(rel.toLowerCase())) return true;
      const at = identity(rel);
      if (at === undefined || odd.has(at)) return true;
      if (PLAIN.test(rel)) return false;
      every ??= new Set(all.map(identity));
      return every.has(at);
    };
  };
  const collapsed = among(listed.filter((entry) => entry.endsWith('/')).map((entry) => entry.slice(0, -1)));
  const atDepth = new Map<number, (rel: string) => boolean>();
  return (parts) => {
    const depth = parts.length;
    let holds = atDepth.get(depth);
    if (!holds) {
      const folders = new Set<string>();
      for (const entry of listed) {
        let end = -1;
        for (let i = 0; i < depth; i += 1) {
          end = entry.indexOf('/', end + 1);
          if (end < 0) break;
        }
        // An entry that is the folder's own name is a submodule or a link git keeps there.
        if (end >= 0) folders.add(entry.slice(0, end));
        else if (entry.split('/').length === depth) folders.add(entry);
      }
      holds = among(folders);
      atDepth.set(depth, holds);
    }
    return holds(parts.join('/')) || parts.some((_, i) => collapsed(parts.slice(0, i + 1).join('/')));
  };
}
