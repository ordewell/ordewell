import path from 'node:path';
import { buildFallbackGrepArgs, buildGrepArgs, GREP_PCRE_PROBE_ARGS, grepRegexFromProbe, applyHeadLimit, globMatcher, printedRows, SEARCH_TIMED_OUT } from '../../../ripgrepArgs';
import { resolveResearchShell } from '../../../researchShell';
import { display, PathRefusal, resolveReadable } from './paths';
import { gitIgnored, globRefusal, hasRipgrep, ripgrepScope, runSearch, searchTarget, startOf, withinSearch, type ExecResult } from './search';
import { buildToolEnv } from './shellEnv';
import type { OrdewellTool, ToolContext } from './types';

const MAX_ROWS = 200;

/** The file a `path:line:text` row names. */
const fileOf = (row: string): string | undefined => /^(.*?):\d+:/.exec(row)?.[1];

/** `path:line:text` rows from rg or grep, as `relative/path:line: text`. */
function formatRows(rows: string[], context: ToolContext): string[] {
  return rows.map((row) => {
    // `s`: a line may hold a lone `\r` or U+2028, which `.` leaves out.
    const match = row.match(/^(.*?):(\d+):(.*)$/s);
    if (!match) return row;
    // Both programs were given an absolute root; the model sees paths it can hand back to read.
    const file = path.isAbsolute(match[1]) ? display(context, match[1]) : match[1];
    return `${file.split(path.sep).join('/')}:${match[2]}: ${match[3]}`;
  });
}

export const grepTool: OrdewellTool = {
  name: 'grep',
  description: `Search file contents with a regular expression (ripgrep). Returns "path:line: text" rows, most recently modified files first, at most ${MAX_ROWS}. Honours .gitignore and skips dependency and build folders. Narrow with path and glob.`,
  effect: 'read',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'File or folder to search, relative to the worktree. Default: the worktree.' },
      glob: { type: 'string', description: 'Only search files matching this glob, such as "*.ts" or "src/**/*.tsx".' },
      ignoreCase: { type: 'boolean', description: 'Match case-insensitively. Default false.' },
      literal: { type: 'boolean', description: 'Treat pattern as plain text, not a regular expression. Default false.' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  async execute(args, context) {
    const pattern = String(args.pattern);
    if (pattern === '') return { text: 'pattern is empty.', isError: true };
    let target: { root: string; anchor: string };
    try {
      target = await searchTarget(resolveReadable(context, typeof args.path === 'string' ? args.path : '.'));
    } catch (err) {
      if (err instanceof PathRefusal) return { text: err.message, isError: true };
      return { text: `${String(args.path ?? '.')} does not exist.`, isError: true };
    }
    const options = {
      include: typeof args.glob === 'string' && args.glob !== '' ? args.glob : undefined,
      caseInsensitive: args.ignoreCase === true,
      literal: args.literal === true,
    };
    const env = buildToolEnv(context.env, resolveResearchShell());
    const run = { cwd: target.anchor, env, signal: context.signal };
    /** `wanted` for a row of a search, by the file it names. */
    const keeping = (wanted: ((file: string) => boolean) | undefined) => wanted && ((row: string) => {
      const file = fileOf(row);
      return file !== undefined && wanted(withinSearch(target.anchor, file));
    });

    const useRg = await hasRipgrep(env, target.anchor);
    let result: ExecResult;
    let engine: string;
    if (useRg) {
      engine = 'ripgrep';
      const scope = ripgrepScope(target, context.worktree, options.include);
      const refused = await globRefusal(scope, options.include, run);
      if (refused) return { text: `Search failed: ${refused}`, isError: true };
      // --with-filename: rg leaves the name off when it is given exactly one file.
      const built = buildGrepArgs(pattern, { ...options, include: scope.glob, outputMode: 'content' }, target.root);
      result = await runSearch('rg', ['--with-filename', ...scope.args, ...built.args], { ...run, keep: keeping(scope.wanted) });
      // 1 is "no match" for rg and grep alike.
      if (result.code !== 0 && result.code !== 1 && !result.stdout) return { text: `Search failed: ${result.stderr.trim() || 'ripgrep error'}`, isError: true };
    } else {
      engine = 'grep (ripgrep is not installed)';
      const probe = await runSearch('grep', GREP_PCRE_PROBE_ARGS, run);
      // GNU grep's --include matches a basename only, so an anchored glob is filtered here instead.
      const anchored = options.include?.includes('/') ? options.include : undefined;
      const fallback = buildFallbackGrepArgs(pattern, anchored ? { ...options, include: undefined } : options, startOf(target), grepRegexFromProbe(probe.code));
      result = await runSearch('grep', ['-H', ...fallback], { ...run, keep: keeping(anchored ? globMatcher(anchored) : undefined) });
      if (result.code === null) return { text: 'Neither ripgrep (rg) nor grep could be started, so the search cannot run. Use the shell tool or read the files directly.', isError: true };
      if (result.code !== 0 && result.code !== 1 && !result.stdout) return { text: `Search failed: ${result.stderr.trim() || 'grep error'}`, isError: true };
    }

    let printed = printedRows(result);
    // grep reads no .gitignore. A file it is given by name is read, as rg reads it.
    if (!useRg && target.root === target.anchor) {
      const rows = printed.split('\n');
      const named = new Set(rows.flatMap((row) => fileOf(row) ?? []));
      const ignored = await gitIgnored([...named].map((file) => path.resolve(file)), context.worktree, env, context.signal);
      if (ignored.size > 0) {
        printed = rows.filter((row) => {
          const file = fileOf(row);
          return file === undefined || !ignored.has(path.resolve(file));
        }).join('\n');
      }
    }
    const capped = applyHeadLimit(printed, MAX_ROWS, result.timedOut);
    if (capped.rows.length === 0 && capped.timedOut) return { text: `${SEARCH_TIMED_OUT} Narrow with path or glob.`, isError: true };
    if (capped.rows.length === 0) return { text: 'No matches found.', isError: false, details: { matches: 0, engine } };
    const rows = formatRows(capped.rows, context);
    const count = capped.timedOut
      ? `${capped.rows.length} of the ${capped.total} matches found before the search was stopped at its time limit; there may be more`
      : `the first ${MAX_ROWS} of ${capped.total} matches`;
    const note = capped.truncated ? `\n(Showing ${count}. Narrow with path or glob.)` : '';
    return { text: rows.join('\n') + note, isError: false, details: { matches: capped.total, engine } };
  },
};
