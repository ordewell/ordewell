import {
  BaseFileSystem,
  buildGrepArgs,
  buildGlobArgs,
  buildFallbackGrepArgs,
  GREP_PCRE_PROBE_ARGS,
  grepRegexFromProbe,
  listTree,
  type GrepRegex,
  filterFallbackByAnchoredInclude,
  applyHeadLimit,
  printedRows,
  searchOutcome,
  headLines,
  researchToolsPath,
  withPath,
  SEARCH_EXCLUSIONS,
  STOPPED_TOOL_RESULT,
  type GrepOptions,
  type ReadFileOpts,
  type ShellLaunch,
  type ToolOutcome,
  type DelegatedFrom,
} from '@ordewell/core';
import { promises as fs } from 'fs';
import * as path from 'path';
import { run } from './run';

/**
 * Everything here is async. It used to be `execSync`/`readFileSync`, which on
 * the web server blocked the entire Node event loop: one session running
 * `tree -L 4` over a monorepo stalled every other session's WebSocket
 * streaming, HTTP API, and plan-token delivery. It also makes the parallel
 * tool-round pre-pass in BaseAiService pointless, since concurrent calls into
 * a synchronous adapter still serialize.
 */

const SEARCH_TIMEOUT_MS = 20_000;
/** Generous, because an approved `bash` call may legitimately be a test suite. */
const BASH_TIMEOUT_MS = 120_000;

export class PoolFileSystem extends BaseFileSystem {
  constructor(private workspaceRoot: string, from?: DelegatedFrom) { super(undefined, undefined, from); }
  getWorkspaceRoot(): string { return this.workspaceRoot; }
  rootedAt(workspace: string, from?: DelegatedFrom): PoolFileSystem { return new PoolFileSystem(workspace, from); }

  /**
   * PATH for the search subprocesses. `execFile` starts them with no shell, so
   * on a Windows box whose POSIX tools live in the Git tree (`grep.exe` beside
   * the research shell) they are only resolvable with that directory prepended.
   * Identity on POSIX, where `utilsDir` is null. Kept in step with
   * VsCodeFileSystem.searchEnv.
   */
  private searchEnv(): NodeJS.ProcessEnv | undefined {
    const resolved = researchToolsPath(this.researchShell, process.env.PATH);
    // `withPath`, not a `PATH:` spread: on Windows the spread of `process.env`
    // carries `Path`, so adding `PATH` hands the child two and lets the OS pick.
    return resolved === (process.env.PATH ?? '') ? undefined : withPath(process.env, resolved);
  }

  private grepRegex: Promise<GrepRegex> | null = null;
  private fallbackGrepRegex(): Promise<GrepRegex> {
    this.grepRegex ??= run('grep', GREP_PCRE_PROBE_ARGS, { timeout: 5_000, env: this.searchEnv() })
      .then((r) => grepRegexFromProbe(r.code))
      .catch(() => 'ere' as const);
    return this.grepRegex;
  }

  private rgAvailable: Promise<boolean> | null = null;
  private hasRg(): Promise<boolean> {
    this.rgAvailable ??= run('rg', ['--version'], { timeout: 5_000, env: this.searchEnv() }).then((r) => r.code === 0).catch(() => false);
    return this.rgAvailable;
  }

  protected async readFileImpl(absPath: string, opts?: ReadFileOpts): Promise<ToolOutcome> {
    try {
      const stat = await fs.stat(absPath);
      if (!stat.isFile()) return { success: false, output: `Not a file: ${absPath}`, truncated: false };

      // Hard file-size cap — return an actionable error so the model switches to grep
      const maxBytes = opts?.maxBytes ?? 1024;
      if (stat.size > maxBytes * 1024) {
        const sizeMB = (stat.size / (1024 * 1024)).toFixed(1);
        return {
          success: true,
          output: `File too large (${sizeMB} MB). Maximum is ${maxBytes} KB. Use grep to search for specific patterns instead.`,
          truncated: false,
        };
      }

      const content = await fs.readFile(absPath, 'utf8');
      const allLines = content.split('\n');
      // Discard the empty element from a trailing newline
      if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop();
      const totalLines = allLines.length;

      const startLine = opts?.offset ?? 0;
      const maxLines = opts?.limit ?? 2000;

      if (startLine >= totalLines) return { success: true, output: '', truncated: false };

      const selectedLines = allLines.slice(startLine, startLine + maxLines);
      const truncated = (startLine + maxLines) < totalLines;

      // Right-align line numbers so columns stay aligned across calls
      const lineWidth = String(totalLines).length;
      let output = selectedLines.map((line, i) => {
        const lineNum = String(startLine + i + 1).padStart(lineWidth);
        return `${lineNum}|${line}`;
      }).join('\n');

      // Actionable hint so the model knows how to continue
      if (truncated) {
        const nextOffset = startLine + maxLines;
        output += `\n\n(File has more lines — use offset=${nextOffset} to read beyond line ${nextOffset})\n`;
      }

      return { success: true, output, truncated };
    } catch (err) {
      return { success: false, output: `Error reading ${absPath}: ${(err as Error).message}`, truncated: false };
    }
  }

  protected async globImpl(pattern: string, absRoot: string, headLimit: number): Promise<ToolOutcome> {
    if (await this.hasRg()) {
      // ripgrep resolves a `--glob` pattern that contains a `/` against its own
      // cwd, not the `--` search path — without this, a daemon started outside
      // the workspace silently drops every anchored pattern ("src/**/*") to a
      // false "No files matched.".
      const { root, anchor } = await this.searchTarget(absRoot);
      const result = await run('rg', buildGlobArgs(pattern, root), { timeout: SEARCH_TIMEOUT_MS, cwd: anchor, env: this.searchEnv() });
      // rg exits 1 for "no files matched", which is a valid empty answer.
      if (result.code !== 0 && result.code !== 1 && !result.stdout) {
        return { success: false, output: `Glob failed: ${result.stderr.trim() || 'ripgrep error'}`, truncated: false };
      }
      const capped = applyHeadLimit(printedRows(result), headLimit, result.timedOut);
      return searchOutcome(capped, anchor, { emptyMessage: 'No files matched.', hint: 'Narrow the pattern.' });
    }

    // `find -path` treats `*` as crossing `/`, so `**` is not recursive there.
    // Translating to `-name` on the basename keeps the common cases honest
    // rather than silently returning a different result set than ripgrep would.
    const basename = pattern.split('/').pop() || pattern;
    const excludeArgs = SEARCH_EXCLUSIONS.flatMap((dir) => ['-not', '-path', `*/${dir}/*`]);
    const { root: findRoot } = await this.searchTarget(absRoot);
    // Git for Windows' find.exe is an MSYS program, and the MSYS runtime
    // expands an unquoted `*` or `?` in its command line against the cwd before
    // find sees it ("-name *" became "-name LICENSE"). `MSYS=noglob` hands the
    // pattern to find's own `-name` matching; POSIX ignores the variable.
    const env = { ...(this.searchEnv() ?? process.env) };
    env.MSYS = [env.MSYS, 'noglob'].filter(Boolean).join(' ');
    const result = await run('find', [findRoot, '-type', 'f', '-name', basename, ...excludeArgs], { timeout: SEARCH_TIMEOUT_MS, env });
    if (result.code !== 0 && !result.stdout && !result.timedOut) {
      return { success: false, output: `Glob failed: ${result.stderr.trim() || 'find error'}`, truncated: false };
    }
    const capped = applyHeadLimit(printedRows(result), headLimit, result.timedOut);
    return searchOutcome(capped, findRoot, { emptyMessage: 'No files matched.' });
  }

  /**
   * The search path and a directory to anchor it in. `cwd` exists only so
   * anchored `--glob`/`--include` patterns resolve against the search root, and
   * spawn(2) rejects a `cwd` that is a file with ENOTDIR.
   *
   * `grep`'s `path` is documented as a directory, but the tool description
   * tells the model to survey with output_mode="files" and then re-run "on a
   * narrower path" — and what that survey hands back are files. rg and grep
   * both search a single file happily, so anchor at the parent rather than
   * failing a legitimately file-scoped search.
   *
   * The root is resolved through symlinks because the OS reports a child's cwd
   * as the resolved path (macOS tmpdir is `/var/...` -> `/private/var/...`),
   * and ripgrep matches an anchored glob against the search path as written: a
   * root that goes through a link never matches and yields a false empty
   * result. Result rows then carry the resolved prefix, which is why callers
   * strip `anchor` rather than the path they were handed.
   */
  private async searchTarget(absRoot: string): Promise<{ root: string; anchor: string }> {
    try {
      const root = await fs.realpath(absRoot);
      return { root, anchor: (await fs.stat(root)).isDirectory() ? root : path.dirname(root) };
    } catch {
      return { root: absRoot, anchor: absRoot };
    }
  }

  protected async grepImpl(pattern: string, absRoot: string, opts: GrepOptions): Promise<ToolOutcome> {
    const headLimit = opts.headLimit ?? 100;
    const useRg = await this.hasRg();
    // Same anchored-glob-vs-cwd hazard as globImpl: an `include` filter with a
    // `/` in it would otherwise resolve against the daemon's cwd, not absRoot.
    const { root, anchor } = await this.searchTarget(absRoot);
    // GNU grep's `--include` only matches a basename, so an anchored pattern
    // like `subdir/*.txt` never matches there — strip it from the grep call
    // and filter matches by relative path afterward instead.
    const anchoredInclude = !useRg && opts.include?.includes('/') ? opts.include : undefined;
    const result = useRg
      ? await run('rg', buildGrepArgs(pattern, opts, root).args, { timeout: SEARCH_TIMEOUT_MS, cwd: anchor, env: this.searchEnv() })
      : await run('grep', buildFallbackGrepArgs(pattern, anchoredInclude ? { ...opts, include: undefined } : opts, root, await this.fallbackGrepRegex()), { timeout: SEARCH_TIMEOUT_MS, cwd: anchor, env: this.searchEnv() });

    // Exit 1 is "no matches" for both tools — a successful search with an empty
    // result, not a failure. Anything else with no stdout is a real error.
    if (result.code !== 0 && result.code !== 1 && !result.stdout) {
      return { success: false, output: `Search failed: ${result.stderr.trim() || 'search error'}`, truncated: false };
    }

    const printed = printedRows(result);
    const filteredStdout = anchoredInclude
      ? filterFallbackByAnchoredInclude(printed, anchoredInclude, anchor, opts.outputMode)
      : printed;
    const capped = applyHeadLimit(filteredStdout, headLimit, result.timedOut);
    // find_symbol passes a stopped search's message on, and takes a path but no include or output_mode.
    const hint = result.timedOut
      ? 'Narrow with path.'
      : opts.outputMode === 'content'
        ? 'Re-run with output_mode="files" to see the full breadth, or narrow with include/path.'
        : 'Narrow with include/path.';
    return searchOutcome(capped, anchor, { emptyMessage: 'No matches found.', hint });
  }

  protected async listDirImpl(absPath: string, depth: number): Promise<ToolOutcome> {
    try {
      return await listTree(absPath, depth, async (abs) =>
        (await fs.readdir(abs, { withFileTypes: true })).map((e) => ({ name: e.name, directory: e.isDirectory() })));
    } catch (err) {
      return { success: false, output: `Error listing ${absPath}: ${(err as Error).message}`, truncated: false };
    }
  }

  protected async execBashImpl(command: string, shell: ShellLaunch, signal: AbortSignal | undefined, cwd: string): Promise<ToolOutcome> {
    // `shell: true` is required now that approved commands may legitimately
    // contain pipes; the tier classifier in core (not string filtering here)
    // is what decides whether this command was allowed to reach the shell.
    //
    // `file: null` is that host default, unchanged on POSIX where no sandbox
    // runs. A resolved file is the sandbox launcher around the POSIX shell, or
    // the POSIX shell found on a Windows box: either way the command goes last,
    // in the dialect `BaseFileSystem` classified it under.
    const { file, args, env, wallTimeMs } = shell;
    const result = file === null
      ? await run(command, [], { cwd, timeout: BASH_TIMEOUT_MS, shell: true, env, signal })
      : await run(file, [...args, command], { cwd, timeout: wallTimeMs ?? BASH_TIMEOUT_MS, env, signal, sealed: wallTimeMs !== undefined });
    const out = (result.stdout || '').trim();
    const err = (result.stderr || '').trim();

    // A stopped turn reports as a stop, not as a mysterious non-zero exit: the
    // child was killed on purpose and there is nothing here to diagnose.
    if (signal?.aborted) return { success: false, output: STOPPED_TOOL_RESULT, truncated: false };

    if (result.code !== 0) {
      // `cargo test` names the failing test on stdout, and says on stderr only that one failed.
      const detail = err && out ? `${err}\n[stdout]\n${out}` : err || out || `exited with code ${result.code}`;
      // A failing command is still research: the model asked to diagnose, and
      // the failure output is usually the answer. Report it, do not swallow it.
      // Whole lines only: executeTool redacts what this returns, and a cut inside
      // a line can leave a credential's value with no name to recognise it by.
      return { success: false, output: `Command exited ${result.code}:\n${headLines(detail, 20_000)}`, truncated: detail.length > 20_000, ...(result.timedOut ? { timedOut: true } : {}), ...(result.signal ? { signal: result.signal } : {}) };
    }

    const combined = err ? `${out}\n[stderr]\n${err}` : out;
    return { success: true, output: combined || '(no output)', truncated: combined.length > 20_000 };
  }
}
