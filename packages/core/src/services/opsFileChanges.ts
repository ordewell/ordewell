import * as path from 'path';
import { briefNamesPaths, type BriefText } from './briefNames';
import { SELF_REPO } from './repoPath';
import { throughLinks } from './callWrites';

/**
 * What an ops attempt's tracked changes come to at Act (ADR-0020): the tree
 * check compares every repo of the workspace group, so a write another session
 * or process made in a repo beside it trips it too. Only a change the attempt
 * can have made is its own; of those, what its brief names is kept and the
 * rest goes back to what it held before the attempt.
 *
 * A repo is the attempt's when its working directory is inside it, or its
 * path is spelled out (as a path, relative or absolute) in a tool call it
 * made, a request it asked, the script it ran or its brief. A file in such a
 * repo is the attempt's only when a call it made that ran, or a request it
 * asked that was allowed, is shaped as writing that file (`callWrites`,
 * `WriteLedger`): the person, or another
 * session, may be editing the same checkout while it runs, and a file an ops
 * task reads (`cat package.json`) is one they may well edit. Anything less is
 * doubt, and a change in doubt is foreign: never reverted, never held on.
 */
export interface OpsChangeInput {
  /** Changed tracked files, from the workspace root, as the tree check lists them. */
  changed: readonly string[];
  /** The repos the snapshot covered, from the workspace root (`.` for the workspace's own). */
  repos: readonly string[];
  workspaceRoot: string;
  /** Where the attempt ran; null when it never opened. */
  cwd: string | null;
  brief: BriefText;
  /** What the attempt asked to run, as its log keeps each: tool calls' and requests' arguments, a script's body. */
  calls: readonly string[];
  /** What those calls are shown to write, as `callWrites` reads them once each settled (`WriteLedger`): absolute, links resolved. */
  writes: readonly string[];
}

export interface OpsChanges {
  /** In a repo the attempt never reached, or a file it is not shown to have touched: left as they are, with a notice. */
  foreign: string[];
  /** The attempt's own, named in its brief: kept. */
  named: string[];
  /** The attempt's own, which its brief does not name: reverted. */
  unrequested: string[];
}

export function sortOpsChanges(input: OpsChangeInput): OpsChanges {
  const repos = [...input.repos].sort((a, b) => b.length - a.length);
  const own = new Map<string, boolean>();
  const result: OpsChanges = { foreign: [], named: [], unrequested: [] };
  for (const file of input.changed) {
    const repo = repoOf(file, repos);
    if (repo === undefined) {
      result.foreign.push(file);
      continue;
    }
    let reached = own.get(repo);
    if (reached === undefined) {
      reached = reaches(input, repo);
      own.set(repo, reached);
    }
    if (!reached) {
      result.foreign.push(file);
      continue;
    }
    const inRepo = repo === SELF_REPO ? file : file.slice(repo.length + 1);
    const repoDir = repo === SELF_REPO ? '' : repo;
    if (briefNamesPaths(input.brief, [inRepo], { repoDir }).named.length > 0) result.named.push(file);
    else (writes(input, file) ? result.unrequested : result.foreign).push(file);
  }
  return result;
}

/** The deepest repo holding `file`; a repo below another owns its own files. */
function repoOf(file: string, deepestFirst: readonly string[]): string | undefined {
  return deepestFirst.find((repo) => repo === SELF_REPO || file.startsWith(`${repo}/`));
}

function reaches(input: OpsChangeInput, repo: string): boolean {
  const root = repo === SELF_REPO ? input.workspaceRoot : path.join(input.workspaceRoot, repo);
  if (input.cwd !== null && inside(root, input.cwd)) return true;
  // A repo that is the workspace holds its root, which no text has to spell out.
  if (repo === SELF_REPO) return false;
  // A command may say `cd app`; prose that says "the app" names no folder, so a brief must write a path.
  const prose = [input.brief.title, input.brief.description, input.brief.prompt];
  return input.calls.some((text) => spellsAbsolute(text, root) || spellsRelative(text, repo, true))
    || prose.some((text) => spellsAbsolute(text, root) || spellsRelative(text, repo, false));
}

/** A call of the attempt is shaped as writing `file`. */
function writes(input: OpsChangeInput, file: string): boolean {
  return input.writes.includes(throughLinks(path.join(input.workspaceRoot, ...file.split('/'))));
}

function inside(root: string, dir: string): boolean {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The repo's root as a path, however the call wrote it: native, with forward slashes, or escaped in JSON. */
function spellsAbsolute(text: string, root: string): boolean {
  const forward = root.replace(/\\/g, '/');
  const spellings = [root, forward, JSON.stringify(root).slice(1, -1)];
  const flat = text.replace(/\\\\/g, '\\');
  return spellings.some((s) => pathAt(text, s) || pathAt(flat, s) || pathAt(flat.replace(/\\/g, '/'), forward));
}

/** `at` occurs in `text` as a whole path: what follows it ends the path or goes below it, not on into a longer name. */
function pathAt(text: string, at: string): boolean {
  for (let i = text.indexOf(at); i !== -1; i = text.indexOf(at, i + 1)) {
    const next = text[i + at.length];
    if (next === undefined || /[\s/\\"'`;:,)|&]/.test(next)) return true;
  }
  return false;
}

/** Quotes, brackets, operators and list punctuation end a word: what is left is a path, or no path. */
const SEPARATORS = /[\s`'"()[\]<>{},;|&=]+/;

/** The repo's path relative to the workspace, as the start of a path below it (`app/x.ts`, `./app/`) or, with `bare`, a word of its own (`cd app`). */
function spellsRelative(text: string, repo: string, bare: boolean): boolean {
  return text.split(SEPARATORS).some((raw) => {
    let word = raw.replace(/\\/g, '/');
    while (word.startsWith('./')) word = word.slice(2);
    return (bare && word === repo) || word.startsWith(`${repo}/`);
  });
}
