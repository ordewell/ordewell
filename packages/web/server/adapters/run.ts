import { execFile } from 'child_process';
import { childEnv } from '@ordewell/core';

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  /** The child was killed at the call's time limit, rather than exiting on its own. */
  timedOut: boolean;
  /** The signal that ended the child, if one did. */
  signal: NodeJS.Signals | null;
}

/**
 * Cap on a single child's buffered output. Above this, Node kills the child
 * and invokes the callback with `err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'`
 * — a string, so the coercion below maps it to `1` (see `run`).
 */
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** How long a sealed run's output may trail its exit. */
const SEALED_OUTPUT_GRACE_MS = 1_000;

/**
 * The single primitive every search/inspection adapter in this package is
 * built on: spawn a child, never reject. Kept in its own module so the
 * contract that the planner depends on — synchronous spawn failures degrade
 * to a failed tool call, never a rejected promise that aborts the whole
 * planner turn — can be pinned by a focused test rather than exercised only
 * incidentally through the public adapter API.
 *
 * Node hands only ENOENT/EAGAIN/EMFILE/ENFILE from spawn(2) to the
 * callback; every other errno — ENOTDIR for a `cwd` that is a file, EACCES
 * for one it cannot enter — is thrown synchronously. Thrown in here that
 * rejects the promise, and no caller of `run` catches, so a single bad
 * search argument aborted the entire planner turn as "Plan generation
 * failed: spawn ENOTDIR". A failed spawn is a failed tool call, never a
 * failed plan.
 */
export function run(
  file: string,
  args: string[],
  opts: { cwd?: string; timeout: number; shell?: boolean; env?: NodeJS.ProcessEnv; signal?: AbortSignal; sealed?: boolean },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    try {
      const child = execFile(file, args, {
        cwd: opts.cwd,
        timeout: opts.timeout,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: 'utf8',
        shell: opts.shell,
        windowsHide: true,
        // The host's, or the one handed, as any shell Ordewell starts gets it: never with a provider key Ordewell saved (#511).
        env: childEnv('research shell', { host: opts.env ?? process.env }),
        // A sealed run's wall-time limit is a kill, not a request it may trap
        // (ADR-0036 S1); the sandbox takes the processes it started down with it.
        ...(opts.sealed ? { killSignal: 'SIGKILL' as const } : {}),
        // Node kills the child when this aborts, and calls back with an
        // ABORT_ERR — which lands on the `code: 1` branch below, i.e. a
        // failed tool call, exactly like any other command that did not
        // finish. Stopping the planner must not leave a research `bash`
        // running out its own timeout on the server.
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
      // `code: null` rather than 1 on purpose: the search adapters read 0 and 1
      // as "ran, possibly no matches", so a 1 here would report a confident
      // "No matches found." for a search that never executed.
      resolve({ stdout: '', stderr: (err as Error).message, code: null, timedOut: false, signal: null });
    }
  });
}