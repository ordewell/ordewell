import path from 'node:path';
import { SEARCH_EXCLUSIONS, type GrepOptions, type ToolOutcome } from '../interfaces/IFileSystem';
import { gitIgnored, globRefusal, ripgrepScope, runSearch, searchTarget, startOf, withinSearch, type ExecResult } from './harness/ordewell/tools/search';
import { childEnv } from './harness/childEnv';
import { applyHeadLimit, buildFallbackGrepArgs, buildGlobArgs, buildGrepArgs, globMatcher, globReadings, printedRows, searchOutcome, type GrepRegex } from './ripgrepArgs';

/*
 * The planner's glob and grep, for every host. What `.gitignore` hides stays
 * hidden, which rg's `--glob` would undo, so rg is scoped as the built-in
 * agent's search is (`ripgrepScope`), and what stands in for rg is filtered by
 * git. Reading a file named by its path is not a search, and still works.
 */

const SEARCH_TIMEOUT_MS = 20_000;

export interface PlannerSearchHost {
  /** The folder the planner works in: nothing above a task's own worktree is read for ignore rules. */
  workspace: string;
  env: NodeJS.ProcessEnv | undefined;
  /** Whether rg is installed. */
  ripgrep: boolean;
  /** The host's own way to run a search all of whose rows are wanted. */
  run: (file: string, args: string[], opts: { cwd: string; timeout: number; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>;
}

type Target = { root: string; anchor: string };
type Keep = (row: string) => boolean;

async function targetOf(abs: string): Promise<Target> {
  try {
    return await searchTarget(abs);
  } catch {
    // Not there: rg and grep say so in their own words.
    return { root: abs, anchor: abs };
  }
}

/** Never with a provider key Ordewell saved, as the hosts' own runners start theirs. */
const options = (host: PlannerSearchHost, cwd: string) => ({ cwd, env: childEnv('research shell', { host: host.env ?? process.env }), signal: new AbortController().signal, timeout: SEARCH_TIMEOUT_MS });

/** With `keep` the rows are sifted as they arrive, so that the others cannot fill the buffer. */
function search(host: PlannerSearchHost, file: string, args: string[], cwd: string, keep?: Keep): Promise<ExecResult> {
  return keep
    ? runSearch(file, args, { ...options(host, cwd), keep })
    : host.run(file, args, { cwd, timeout: SEARCH_TIMEOUT_MS, env: host.env });
}

/** An empty glob is none, as it is to rg. */
const scopeOf = (host: PlannerSearchHost, target: Target, glob: string | undefined) =>
  // Dot folders are searched only for a glob that takes any name, as rg's own `--glob` walked them.
  ripgrepScope(target, host.workspace, glob || undefined, { hidden: !!glob && globMatcher(glob)('.x') });

const failed = (output: string): ToolOutcome => ({ success: false, output, truncated: false });
const errored = (result: ExecResult) => result.code !== 0 && result.code !== 1 && !result.stdout;

export async function plannerGlob(host: PlannerSearchHost, pattern: string, absRoot: string, headLimit: number): Promise<ToolOutcome> {
  const target = await targetOf(absRoot);
  const answer = { emptyMessage: 'No files matched.', hint: 'Narrow the pattern.' };

  if (host.ripgrep) {
    const scope = scopeOf(host, target, pattern);
    const refused = await globRefusal(scope, pattern, options(host, target.anchor));
    if (refused) return failed(`Glob failed: ${refused}`);
    const { wanted } = scope;
    // rg resolves an anchored glob against its cwd, not the search path.
    const result = await search(host, 'rg', [...scope.args, ...buildGlobArgs(scope.glob, target.root)], target.anchor,
      wanted && ((file) => wanted(withinSearch(target.root, file))));
    // rg exits 1 for "no files matched", which is a valid empty answer.
    if (errored(result)) return failed(`Glob failed: ${result.stderr.trim() || 'ripgrep error'}`);
    return searchOutcome(applyHeadLimit(printedRows(result), headLimit, result.timedOut), target.anchor, answer);
  }

  // `find -path` treats `*` as crossing `/`, so `**` is not recursive there.
  // Translating to `-name` on the basename keeps the common cases honest
  // rather than silently returning a different result set than ripgrep would.
  const basename = pattern.split('/').pop() || pattern;
  // By name from the folder searched down: matched against the whole path, a
  // folder above it, as `.ordewell` is above every task's worktree, hid every file.
  const excluded = SEARCH_EXCLUSIONS.flatMap((dir, i) => [...(i > 0 ? ['-o'] : []), '-name', dir]);
  // Git for Windows' find.exe is an MSYS program, and the MSYS runtime
  // expands an unquoted `*` or `?` in its command line against the cwd before
  // find sees it ("-name *" became "-name LICENSE"). `MSYS=noglob` hands the
  // pattern to find's own `-name` matching; POSIX ignores the variable.
  const env = { ...(host.env ?? process.env) };
  env.MSYS = [env.MSYS, 'noglob'].filter(Boolean).join(' ');
  const names = globReadings(basename).flatMap((name, i) => [...(i > 0 ? ['-o'] : []), '-name', name]);
  const result = await host.run('find', [startOf(target), '-type', 'd', '(', ...excluded, ')', '-prune', '-o', '-type', 'f', '(', ...names, ')', '!', '-name', '.git', '-print'], { cwd: target.anchor, timeout: SEARCH_TIMEOUT_MS, env });
  if (result.code !== 0 && !result.stdout && !result.timedOut) return failed(`Glob failed: ${result.stderr.trim() || 'find error'}`);
  const rows = await withoutIgnored(host, target, printedRows(result).split('\n'), (row) => row);
  return searchOutcome(applyHeadLimit(rows.join('\n'), headLimit, result.timedOut), target.root, answer);
}

/** Which of `files`, absolute paths, git ignores: for a host whose own file search reads no `.gitignore`. */
export function plannerIgnored(files: string[], workspace: string, env: NodeJS.ProcessEnv | undefined): Promise<Set<string>> {
  return gitIgnored(files, workspace, childEnv('research shell', { host: env ?? process.env }), new AbortController().signal);
}

/** `rows` less those of a file git ignores, for a program that reads no `.gitignore`. A file searched by name is read, as rg reads it. */
async function withoutIgnored(host: PlannerSearchHost, target: Target, rows: string[], fileOf: (row: string) => string | undefined): Promise<string[]> {
  if (target.root !== target.anchor) return rows;
  const named = new Set(rows.flatMap((row) => fileOf(row) || []));
  const ignored = await plannerIgnored([...named], host.workspace, host.env);
  if (ignored.size === 0) return rows;
  const hidden = new Set([...named].filter((file) => ignored.has(path.resolve(file))));
  return rows.filter((row) => !hidden.has(fileOf(row) ?? ''));
}

/** The file a row of grep's or rg's output names. Content rows name theirs when asked for `--null`, which no file name can be taken for. */
function fileIn(outputMode: GrepOptions['outputMode']): (row: string) => string | undefined {
  if (outputMode === 'files') return (row) => row.replace(/\r$/, '') || undefined;
  if (outputMode === 'count') return (row) => /^(.*):\d+\r?$/.exec(row)?.[1];
  return (row) => {
    const end = row.indexOf('\0');
    // BSD grep and Git's print this line for a binary file, whatever is asked.
    return end >= 0 ? row.slice(0, end) : /^Binary file (.*) matches\r?$/.exec(row)?.[1];
  };
}

/** Content rows as they print without `--null`, and no `--` left where the rows it divided are gone. */
function asPrinted(rows: string[]): string[] {
  const kept = rows.filter((row, i) => row !== '--' || (i > 0 && rows[i - 1] !== '--'));
  while (kept[kept.length - 1] === '--' || kept[kept.length - 1] === '') kept.pop();
  return kept.map((row) => row.replace(/\0(\d+)([:-])/, '$2$1$2'));
}

export async function plannerGrep(
  host: PlannerSearchHost & { fallbackRegex: () => Promise<GrepRegex> },
  pattern: string,
  absRoot: string,
  opts: GrepOptions,
): Promise<ToolOutcome> {
  const target = await targetOf(absRoot);
  const fileOf = fileIn(opts.outputMode);
  const content = opts.outputMode !== 'files' && opts.outputMode !== 'count';
  /** Keeps the rows of the files `wanted` takes, by their path in the folder searched. */
  const keeping = (wanted: ((file: string) => boolean) | undefined): Keep | undefined => wanted && ((row) => {
    const file = fileOf(row);
    return row === '--' || (file !== undefined && wanted(withinSearch(target.anchor, file)));
  });

  let result: ExecResult;
  let rows: string[];
  if (host.ripgrep) {
    const scope = scopeOf(host, target, opts.include);
    const refused = await globRefusal(scope, opts.include, options(host, target.anchor));
    if (refused) return failed(`Search failed: ${refused}`);
    const keep = keeping(scope.wanted);
    const built = buildGrepArgs(pattern, { ...opts, include: scope.glob }, target.root);
    result = await search(host, 'rg', [...(keep && content ? ['--null'] : []), ...scope.args, ...built.args], target.anchor, keep);
    rows = printedRows(result).split('\n');
  } else {
    // GNU grep's `--include` only matches a basename, so an anchored pattern
    // like `subdir/*.txt` never matches there — strip it from the grep call
    // and filter matches by relative path instead.
    const anchored = opts.include?.includes('/') ? opts.include : undefined;
    const args = buildFallbackGrepArgs(pattern, anchored ? { ...opts, include: undefined } : opts, startOf(target), await host.fallbackRegex());
    // Only a folder's rows are sifted, and only those name their file.
    const named = content && target.root === target.anchor ? ['--null'] : [];
    result = await search(host, 'grep', [...named, ...args], target.anchor, keeping(anchored ? globMatcher(anchored) : undefined));
    const printed = printedRows(result).split('\n');
    // Counting, grep also names every file without a match, as rg does not.
    rows = await withoutIgnored(host, target, opts.outputMode === 'count' ? printed.filter((row) => !/:0\r?$/.test(row)) : printed, fileOf);
  }
  // Exit 1 is "no matches" for both tools — a successful search with an empty
  // result, not a failure. Anything else with no stdout is a real error.
  if (errored(result)) return failed(`Search failed: ${result.stderr.trim() || 'search error'}`);

  const capped = applyHeadLimit((content ? asPrinted(rows) : rows).join('\n'), opts.headLimit ?? 100, result.timedOut);
  // find_symbol passes a stopped search's message on, and takes a path but no include or output_mode.
  const hint = result.timedOut
    ? 'Narrow with path.'
    : opts.outputMode === 'content'
      ? 'Re-run with output_mode="files" to see the full breadth, or narrow with include/path.'
      : 'Narrow with include/path.';
  return searchOutcome(capped, target.anchor, { emptyMessage: 'No matches found.', hint });
}
