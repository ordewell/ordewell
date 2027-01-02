import {
  BaseFileSystem,
  plannerGlob,
  plannerGrep,
  GREP_PCRE_PROBE_ARGS,
  grepRegexFromProbe,
  listTree,
  type GrepRegex,
  failedStreams,
  researchToolsPath,
  withPath,
  STOPPED_TOOL_RESULT,
  type GrepOptions,
  type PlannerSearchHost,
  type ReadFileOpts,
  type ShellLaunch,
  type ToolOutcome,
  type DelegatedFrom,
} from '@ordewell/core';
import { promises as fs } from 'fs';
import { run } from './run';

/**
 * Everything here is async. It used to be `execSync`/`readFileSync`, which on
 * the web server blocked the entire Node event loop: one session running
 * `tree -L 4` over a monorepo stalled every other session's WebSocket
 * streaming, HTTP API, and plan-token delivery. It also makes the parallel
 * tool-round pre-pass in BaseAiService pointless, since concurrent calls into
 * a synchronous adapter still serialize.
 */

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

  private async searchHost(): Promise<PlannerSearchHost> {
    return { workspace: this.workspaceRoot, env: this.searchEnv(), ripgrep: await this.hasRg(), run };
  }

  protected async globImpl(pattern: string, absRoot: string, headLimit: number): Promise<ToolOutcome> {
    return plannerGlob(await this.searchHost(), pattern, absRoot, headLimit);
  }

  protected async grepImpl(pattern: string, absRoot: string, opts: GrepOptions): Promise<ToolOutcome> {
    return plannerGrep({ ...await this.searchHost(), fallbackRegex: () => this.fallbackGrepRegex() }, pattern, absRoot, opts);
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
      // A failing command is still research: the model asked to diagnose, and
      // the failure output is usually the answer. Report it, do not swallow it.
      // Whole lines only: executeTool redacts what this returns, and a cut inside
      // a line can leave a credential's value with no name to recognise it by.
      const detail = failedStreams(out, err, 20_000);
      return { success: false, output: `Command exited ${result.code}:\n${detail.text || `exited with code ${result.code}`}`, truncated: detail.truncated, ...(result.timedOut ? { timedOut: true } : {}), ...(result.signal ? { signal: result.signal } : {}) };
    }

    const combined = err ? `${out}\n[stderr]\n${err}` : out;
    return { success: true, output: combined || '(no output)', truncated: combined.length > 20_000 };
  }
}
