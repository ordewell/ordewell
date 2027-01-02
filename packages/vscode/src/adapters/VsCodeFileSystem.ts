import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as path from 'path';
import {
  BaseFileSystem,
  plannerGlob,
  plannerGrep,
  plannerIgnored,
  globReadings,
  GREP_PCRE_PROBE_ARGS,
  grepRegexFromProbe,
  listTree,
  type GrepRegex,
  failedStreams,
  researchToolsPath,
  withPath,
  SEARCH_EXCLUSIONS,
  STOPPED_TOOL_RESULT,
  type GrepOptions,
  type PlannerSearchHost,
  type ReadFileOpts,
  type ShellLaunch,
  type ToolOutcome,
  type DelegatedFrom,
} from '@ordewell/core';
import { workspaceFolderRoot } from './workspaceFolder';

/**
 * The root of a window that has never had a folder: inside this module's own
 * file, so it names no directory anyone has and none can be made there. Core's
 * session needs a root to be built, and the host admits nothing that would
 * write under it (`admitWorkspaceFolder`); anything that slipped past would
 * fail on ENOTDIR instead of writing into the extension host's cwd (task #47).
 */
const NO_FOLDER_ROOT = path.join(__filename, 'no-workspace-folder');

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Generous, because an approved `bash` call may legitimately be a test suite. */
const BASH_TIMEOUT_MS = 120_000;

interface ExecResult { stdout: string; stderr: string; code: number | null; timedOut: boolean; signal: NodeJS.Signals | null }

/** How long a sealed run's output may trail its exit. */
const SEALED_OUTPUT_GRACE_MS = 1_000;

function run(
  file: string,
  args: string[],
  opts: { cwd?: string; timeout: number; shell?: boolean | string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; sealed?: boolean },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    // Node hands only ENOENT/EAGAIN/EMFILE/ENFILE from spawn(2) to the
    // callback; every other errno — ENOTDIR for a `cwd` that is a file, EACCES
    // for one it cannot enter — is thrown synchronously, which would reject
    // this promise and abort the whole planner turn instead of the one tool
    // call. Kept in step with PoolFileSystem.run, which had the same defect.
    try {
      const child = execFile(file, args, {
        cwd: opts.cwd,
        timeout: opts.timeout,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: 'utf8',
        shell: opts.shell,
        windowsHide: true,
        env: opts.env,
        // A sealed run's wall-time limit is a kill, not a request it may trap
        // (ADR-0036 S1); the sandbox takes the processes it started down with
        // it. Kept in step with PoolFileSystem's run.
        ...(opts.sealed ? { killSignal: 'SIGKILL' as const } : {}),
        // Node kills the child when this aborts and calls back with an
        // ABORT_ERR, which lands on the `code: 1` branch below — a failed
        // tool call, like any command that did not finish. Stopping the
        // planner must not leave a research `bash` running to term.
        signal: opts.signal,
      }, (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
        // Only Node's own timeout sets `killed`; an abort and a stdout overflow do not, so this names the limit exactly.
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code, timedOut: err?.killed === true, signal: err?.signal ?? null });
      });
      // A process that left a sealed run's process group can hold its output
      // open after the run has ended: the result is what arrived by then.
      if (opts.sealed) child.once('exit', () => setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, SEALED_OUTPUT_GRACE_MS).unref());
    } catch (err) {
      // `code: null` rather than 1: the search adapters read 0 and 1 as "ran,
      // possibly no matches", so a 1 would surface a confident "No matches
      // found." for a search that never executed.
      resolve({ stdout: '', stderr: (err as Error).message, code: null, timedOut: false, signal: null });
    }
  });
}

/**
 * The VS Code adapter keeps using workspace APIs where they are genuinely
 * better (`workspace.fs` respects remote/virtual filesystems, `findFiles`
 * the open folders), and shells out for content search exactly like the web
 * adapter — through core's planner search, so the two surfaces cannot drift
 * on what is hidden, exclusions, result caps, or ordering.
 *
 * All paths arriving at `*Impl` are absolute and already approved by
 * `BaseFileSystem`; the adapter never re-derives containment.
 */
export class VsCodeFileSystem extends BaseFileSystem {
  /** The folder this window last had open: the project a session it already holds is bound to. */
  private boundRoot: string | undefined;

  constructor(private readonly fixedRoot?: string, from?: DelegatedFrom) { super(undefined, undefined, from); }

  /**
   * The open folder, read live. Once the last folder is removed, the one it
   * last had: what the host still saves for the session it holds stays with
   * that session's project rather than moving anywhere else, and new turns
   * are refused at the host's boundary.
   */
  getWorkspaceRoot(): string {
    if (this.fixedRoot !== undefined) return this.fixedRoot;
    const live = workspaceFolderRoot();
    if (live !== undefined) this.boundRoot = live;
    return this.boundRoot ?? NO_FOLDER_ROOT;
  }

  rootedAt(workspace: string, from?: DelegatedFrom): VsCodeFileSystem { return new VsCodeFileSystem(workspace, from); }

  /**
   * PATH for the search subprocesses. `execFile` starts them with no shell, so
   * on a Windows box whose POSIX tools live in the Git tree (`grep.exe` beside
   * the research shell) they are only resolvable with that directory prepended.
   * Identity on POSIX, where `utilsDir` is null.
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
    this.rgAvailable ??= run('rg', ['--version'], { timeout: 5_000, env: this.searchEnv() })
      .then((r) => r.code === 0)
      .catch(() => false);
    return this.rgAvailable;
  }

  protected async readFileImpl(absPath: string, opts?: ReadFileOpts): Promise<ToolOutcome> {
    try {
      const uri = vscode.Uri.file(absPath);
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.type !== vscode.FileType.File) {
        return { success: false, output: `Not a file: ${absPath}`, truncated: false };
      }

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

      const data = await vscode.workspace.fs.readFile(uri);
      const content = Buffer.from(data).toString('utf-8');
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
        output += `\n\n(File has more lines: use offset=${nextOffset} to read beyond line ${nextOffset})\n`;
      }

      return { success: true, output, truncated };
    } catch (err) {
      return { success: false, output: `Error reading ${absPath}: ${err}`, truncated: false };
    }
  }

  private async searchHost(): Promise<PlannerSearchHost> {
    return { workspace: this.getWorkspaceRoot(), env: this.searchEnv(), ripgrep: await this.hasRg(), run };
  }

  protected async globImpl(pattern: string, absRoot: string, headLimit: number): Promise<ToolOutcome> {
    // `findFiles` given a bare glob searches the open folders, whatever this
    // adapter is rooted at, and leaves `.ordewell` out of them: only the open
    // folder itself is its to search. Any other root goes through ripgrep, as
    // in the web adapter, and through `findFiles` of that folder without it.
    const open = this.fixedRoot === undefined && absRoot === this.getWorkspaceRoot();
    if (!open && await this.hasRg()) return plannerGlob(await this.searchHost(), pattern, absRoot, headLimit);

    try {
      const exclude = `**/{${SEARCH_EXCLUSIONS.join(',')}}/**`;
      const search = async (max?: number) => {
        // The brackets as a name first, so that the other reading can't fill the limit before it.
        const found = await Promise.all(globReadings(pattern).reverse().map((glob) =>
          vscode.workspace.findFiles(open ? glob : new vscode.RelativePattern(vscode.Uri.file(absRoot), glob), exclude, max)));
        const uris = found.flat();
        // `findFiles` reads no `.gitignore`.
        const ignored = await plannerIgnored(uris.map((u) => u.fsPath), this.getWorkspaceRoot(), this.searchEnv());
        const kept = uris.filter((u) => !ignored.has(path.resolve(u.fsPath)));
        const files = [...new Set(kept.map((u) => open ? vscode.workspace.asRelativePath(u, false) : path.relative(absRoot, u.fsPath).split(path.sep).join('/')))];
        return { files, short: ignored.size > 0 && found.some((list) => list.length === max) };
      };
      let listed = await search(headLimit);
      // Ignored files took room in the list that others would have had.
      if (listed.short) listed = await search();
      const { files } = listed;
      return {
        success: true,
        output: files.length > 0 ? files.slice(0, headLimit).join('\n') : 'No files matched.',
        truncated: files.length >= headLimit,
      };
    } catch (err) {
      return { success: false, output: `Glob error: ${err}`, truncated: false };
    }
  }

  protected async grepImpl(pattern: string, absRoot: string, opts: GrepOptions): Promise<ToolOutcome> {
    return plannerGrep({ ...await this.searchHost(), fallbackRegex: () => this.fallbackGrepRegex() }, pattern, absRoot, opts);
  }

  protected async listDirImpl(absPath: string, depth: number): Promise<ToolOutcome> {
    try {
      return await listTree(absPath, depth, async (abs) =>
        (await vscode.workspace.fs.readDirectory(vscode.Uri.file(abs))).map(([name, type]) => ({ name, directory: type === vscode.FileType.Directory })));
    } catch (err) {
      return { success: false, output: `List error: ${err}`, truncated: false };
    }
  }

  protected async execBashImpl(command: string, shell: ShellLaunch, signal: AbortSignal | undefined, cwd: string): Promise<ToolOutcome> {
    // `file: null` means "host default", i.e. the `shell: true` this always
    // did, where no sandbox runs. A resolved file is the sandbox launcher
    // around the POSIX shell, or the POSIX shell found on a Windows box:
    // either way the command goes last, in the dialect `BaseFileSystem`
    // classified it under.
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
      // A failing command is still research — the failure output is usually
      // the answer the model was diagnosing toward.
      // Whole lines only: executeTool redacts what this returns, and a cut inside
      // a line can leave a credential's value with no name to recognise it by.
      const detail = failedStreams(out, err, 20_000);
      return { success: false, output: `Command exited ${result.code}:\n${detail.text || `exited with code ${result.code}`}`, truncated: detail.truncated, ...(result.timedOut ? { timedOut: true } : {}), ...(result.signal ? { signal: result.signal } : {}) };
    }

    const combined = err ? `${out}\n[stderr]\n${err}` : out;
    return { success: true, output: combined || '(no output)', truncated: combined.length > 20_000 };
  }
}
