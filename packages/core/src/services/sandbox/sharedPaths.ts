import * as fs from 'fs';
import * as path from 'path';
import type { DelegatedFrom } from '../../interfaces/IFileSystem';
import { STATE_DIR } from '../../utils/fsHelpers';
import { SELF_REPO } from '../repoPath';

/** Seatbelt compiles its profile for every command, in a time that grows with the square of the paths named (`delegatedReads`). */
const MAX_SHARED = 64;

/**
 * What a child plan may read of the folders and files its workspace shares
 * live with every task (ADR-0014), canonical (ADR-0046). They lie in the
 * user's checkout, the tree's state root, and its own worktree holds links to
 * them, so by its worktree alone they are outside its workspace.
 *
 * Named from the state root down, never from where a link leads, since a
 * repository can commit a link and a task can make one: a loose entry of the
 * state root, in no repository of its group, that the child's worktree links
 * at the same place. One that is itself a link is left out, wherever it
 * leads, and so are an environment file, whose values a child plan's sealed
 * runs never read (ADR-0036 S1), and an Ordewell workspace, which holds saved
 * sessions. Empty where the state root is one repository.
 */
export function sharedPaths(codeRoot: string, { stateRoot, workspaceRepos }: DelegatedFrom): string[] {
  const repos = workspaceRepos?.() ?? [SELF_REPO];
  const root = real(stateRoot);
  if (root === undefined || repos.includes(SELF_REPO)) return [];
  const folders: string[] = [];
  const files: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of entriesOf(path.join(root, rel))) {
      const name = entry.name.toLowerCase();
      if (name === STATE_DIR || name === '.git' || name.startsWith('.env')) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (repos.includes(child)) continue;
      if (entry.isDirectory() && repos.some((repo) => repo.startsWith(`${child}/`))) {
        walk(child);
        continue;
      }
      const at = path.join(root, child);
      if (!(entry.isDirectory() || entry.isFile()) || real(at) !== at || real(path.join(codeRoot, child)) !== at) continue;
      if (entry.isFile()) files.push(at);
      else if (!fs.existsSync(path.join(at, STATE_DIR))) folders.push(at);
    }
  };
  walk('');
  return [...folders, ...files].slice(0, MAX_SHARED);
}

/** Whether a read of `target`, a link on its way followed, lands in one of `shared`. One whose end is not there yet is judged by the folder that is. */
export function readsShared(target: string, shared: readonly string[]): boolean {
  if (shared.length === 0) return false;
  let at = path.resolve(target);
  const missing: string[] = [];
  for (;;) {
    const found = real(at);
    if (found !== undefined) return shared.some((root) => within(path.join(found, ...missing), root));
    // Something is there that leads nowhere: a dangling link, whose end may be filled in later.
    if (fs.lstatSync(at, { throwIfNoEntry: false })) return false;
    if (path.dirname(at) === at) return false;
    missing.unshift(path.basename(at));
    at = path.dirname(at);
  }
}

function real(p: string): string | undefined {
  try { return fs.realpathSync.native(p); } catch { return undefined; }
}

function entriesOf(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    return [];
  }
}

function within(abs: string, root: string): boolean {
  const rel = path.relative(root, abs);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
