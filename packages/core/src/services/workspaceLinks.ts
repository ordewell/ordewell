import * as fs from 'fs';
import * as path from 'path';
import type { FileLink } from '../daemonContract';
import { realPathOf } from '../utils/realPath';

/**
 * Where a symbolic link leads, for a person's surfaces (ADR-0064 R3). This
 * only describes a link: what a read or a save may touch is still judged on
 * the real path by the workspace reader, each time.
 */

/** As many links as Linux follows in one path before it calls them a loop. */
const MAX_HOPS = 40;

export function insideOf(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** A path as a person reads it from the workspace folder. */
function named(repo: string, file: string): string {
  if (repo === '.') return file === '' ? 'the workspace folder' : file;
  return file === '' ? repo : `${repo}/${file}`;
}

type DeadLink = Extract<FileLink, { why: string }>;

function dead(to: DeadLink['to'], file: string, text: string, where: string): DeadLink {
  const why = to === 'outside' ? `${file} is a link that leads out of ${where}, to ${text}, so it is not opened.`
    : to === 'refused' ? `${file} is a link to ${text}, which Ordewell does not show.`
    : `${file} is a link that leads nowhere: there is nothing at ${text}.`;
  return { to, text, why };
}

/** Why a link that does lead somewhere cannot be read as a file of its own scope. */
export function notReadHere(file: string, link: FileLink): string {
  if ('why' in link) return link.why;
  if (link.to === 'directory') return `${file} is a link to a folder, ${named(link.repo, link.path)}.`;
  return `${file} is a link to a file of another repository, ${named(link.repo, link.path)}: open it there.`;
}

/** A disk scope's root, and the wider place its links may name: the workspace and its repositories, for the checkout alone. */
export interface LinkRoots {
  repo: string;
  /** Spelled as `realPathOf` spells it, as every root here is: a link's file is compared with them in that spelling. */
  root: string;
  /** What the scope is called in a sentence: "the workspace", "the task's worktree". */
  where: string;
  /** Real paths. Absent for a task's worktree, whose links never lead to the user's checkout. */
  workspace?: { root: string; repos: ReadonlyArray<{ repo: string; root: string }> };
}

/** The repository of the workspace a real path is in, the deepest where one holds another. */
export function repoHolding(repos: ReadonlyArray<{ repo: string; root: string }>, real: string): { repo: string; path: string } | undefined {
  const [owner] = repos.filter((r) => insideOf(r.root, real)).sort((a, b) => b.root.length - a.root.length);
  return owner && { repo: owner.repo, path: slashed(path.relative(owner.root, real)) };
}

function slashed(file: string): string {
  return file.split(path.sep).join('/');
}

/** A link on disk at `file`, followed; undefined where `file` is no link itself. */
export function linkOnDisk(roots: LinkRoots, file: string, allowed: (rel: string) => boolean): FileLink | undefined {
  const full = path.join(roots.root, file);
  let text: string;
  try {
    if (!fs.lstatSync(full).isSymbolicLink()) return undefined;
    // As git stores it, which on Windows is not as the disk spells it.
    text = slashed(fs.readlinkSync(full));
  } catch {
    return undefined;
  }
  let real: string;
  let stat: fs.Stats;
  try {
    // As the disk spells it, whatever case the link's text is in.
    real = realPathOf(full);
    stat = fs.statSync(real);
  } catch {
    // Gone, or a loop: both lead nowhere.
    return dead('missing', file, text, roots.where);
  }
  const base = insideOf(roots.root, real) ? roots.root : roots.workspace?.root;
  if (base === undefined || !insideOf(base, real)) return dead('outside', file, text, roots.where);
  const rel = slashed(path.relative(base, real));
  if ((rel !== '' && !allowed(rel)) || !(stat.isFile() || stat.isDirectory())) return dead('refused', file, text, roots.where);
  const owner = (roots.workspace && repoHolding(roots.workspace.repos, real))
    ?? (base === roots.root ? { repo: roots.repo, path: rel } : { repo: '.', path: rel });
  return { to: stat.isFile() ? 'file' : 'directory', text, repo: owner.repo, path: owner.path };
}

/** One entry of a commit's tree, by its path from the scope root. */
export interface CommitEntry { mode: string; type: string; object: string }

export const LINK_MODE = '120000';

/**
 * A link of a commit, followed inside that commit's own tree and never on
 * disk, where the user's checkout holds another version of it.
 */
export function linkInCommit(
  at: { repo: string; where: string; entries: ReadonlyMap<string, CommitEntry>; textOf(object: string): string | undefined },
  file: string,
  allowed: (rel: string) => boolean,
): FileLink | undefined {
  const self = at.entries.get(file);
  if (self?.mode !== LINK_MODE) return undefined;
  const text = at.textOf(self.object) ?? '';
  const done: string[] = [];
  let todo = file.split('/');
  let hops = 0;
  let type = 'tree';
  while (todo.length > 0) {
    const [segment, ...rest] = todo;
    todo = rest;
    if (segment === '' || segment === '.') continue;
    if (type !== 'tree') return dead('missing', file, text, at.where);
    if (segment === '..') {
      if (done.length === 0) return dead('outside', file, text, at.where);
      done.pop();
      continue;
    }
    const here = [...done, segment].join('/');
    const entry = at.entries.get(here);
    if (!entry) return dead(allowed(here) ? 'missing' : 'refused', file, text, at.where);
    if (entry.mode === LINK_MODE) {
      const next = at.textOf(entry.object);
      if (!next || ++hops > MAX_HOPS) return dead('missing', file, text, at.where);
      if (next.startsWith('/') || path.win32.isAbsolute(next)) return dead('outside', file, text, at.where);
      todo = [...next.split('/'), ...todo];
      continue;
    }
    done.push(segment);
    type = entry.type;
  }
  const real = done.join('/');
  if (real !== '' && !allowed(real)) return dead('refused', file, text, at.where);
  return { to: type === 'blob' ? 'file' : 'directory', text, repo: at.repo, path: real };
}
