import { runPosixProbe } from './posixProbeSupervisor';
import { runWindowsProbe } from './windowsProbeSupervisor';

/**
 * Run a discovery probe through the shell and end everything it started when
 * it times out, is cancelled, overflows its buffer, answers or outlives its
 * host. Nothing is ever killed by PID or name.
 *
 * POSIX runs it under a supervisor shell that leads the probe's process group
 * and stays until the probe is over (ADR-0080, `posixProbeSupervisor`): what
 * the command leaves in the group ends with it, even after the command has
 * exited, and so does the group when the host dies, however it dies. A
 * descendant that leaves the group (`setsid`) is out of reach and survives.
 *
 * Windows runs it in a kill-on-close job of its own, which the host's one
 * long-lived supervisor creates and holds (ADR-0078, `windowsProbeSupervisor`):
 * closing that job ends every process the probe started, a `.cmd` shim's
 * included, and so does the shell's own exit, so a probe that answers and
 * leaves a child behind loses that child. If the job cannot be set up the
 * probe fails, and the command never runs.
 */
export function discoveryExec(command: string, options: { timeout?: number; env: NodeJS.ProcessEnv; maxBuffer?: number; signal?: AbortSignal }): Promise<{ stdout: string }> {
  if (options.signal?.aborted) return Promise.reject(new Error('Discovery cancelled'));
  const limit = options.maxBuffer ?? 1024 * 1024;
  if (process.platform === 'win32') return runWindowsProbe(command, { ...options, maxBuffer: limit });
  return runPosixProbe(command, { ...options, maxBuffer: limit });
}
