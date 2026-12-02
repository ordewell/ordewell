import { spawn } from 'child_process';
import { Socket } from 'net';

/**
 * A POSIX discovery probe runs under a supervisor shell that leads the probe's
 * process group and outlives the command it runs (ADR-0080). While the host has
 * not reaped it, its PID holds the group's ID, so a signal to the group reaches
 * only what the probe started and still has in it. A second member, the
 * watcher, waits on a pipe only the host holds; the host closing it, or dying,
 * makes the watcher end its own group. The command runs as a child with fd 3
 * closed, and its exit status comes back on fd 3, so the host learns that the
 * command is done even while a descendant still holds stdout.
 */
const SUPERVISOR = [
  'exec 4<&0',
  '(read _ <&3; kill -s KILL 0) </dev/null >/dev/null 2>&1 &',
  // An asynchronous list gets /dev/null as stdin; fd 4 gives the command the
  // host's pipe, as `exec` would.
  '/bin/sh -c "$1" <&4 3>&- 4<&- &',
  'wait "$!"',
  'echo "$?" >&3',
  'wait',
].join('\n');

const activeProbes = new Set<() => void>();
const stopOnExit = () => { for (const stop of activeProbes) stop(); };
function watchProbe(stop: () => void): void {
  if (activeProbes.size === 0) process.once('exit', stopOnExit);
  activeProbes.add(stop);
}
function unwatchProbe(stop: () => void): void {
  activeProbes.delete(stop);
  if (activeProbes.size === 0) process.removeListener('exit', stopOnExit);
}

export interface PosixProbeOptions { timeout?: number; env: NodeJS.ProcessEnv; maxBuffer: number; signal?: AbortSignal }

export function runPosixProbe(command: string, options: PosixProbeOptions): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let stdout = '';
    let stderr = '';
    let report = '';
    let status: number | undefined;
    const child = spawn('/bin/sh', ['-c', SUPERVISOR, 'ordewell-probe', command], { env: options.env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    const control = child.stdio[3] as Socket;
    const overflow = () => {
      endGroup(); finish(); releasePipes();
      if (!settled) { settled = true; reject(new Error('Discovery output exceeded maxBuffer')); }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      stdout += data;
      if (Buffer.byteLength(stdout) > options.maxBuffer) overflow();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data: string) => {
      stderr += data;
      if (Buffer.byteLength(stderr) > options.maxBuffer) overflow();
    });
    control.setEncoding('utf8');
    control.on('error', () => undefined);
    control.on('data', (data: string) => {
      report += data;
      if (status !== undefined || !report.includes('\n')) return;
      status = Number(report.trim());
      // The command is done: whatever it left in the group goes with the
      // supervisor, and the output still in the pipes is read to the end.
      endGroup();
    });
    child.on('error', error => {
      finish();
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on('close', (code, signal) => {
      finish();
      control.destroy();
      if (settled) return;
      settled = true;
      if (status === 0) resolve({ stdout });
      else if (status !== undefined) reject(Object.assign(new Error(`Discovery command exited with ${status}`), { code: status, signal: null, killed: false, stdout, stderr }));
      else reject(Object.assign(new Error(`Discovery command exited with ${code}`), { code, signal, killed: false, stdout, stderr }));
    });
    const endGroup = () => {
      // Closing the watcher's pipe ends the group from inside it, which needs no
      // proof of whose group it is.
      control.destroy();
      if (!child.pid) return;
      // Until the host reaps the supervisor its PID holds the group's ID. Once
      // it is reaped the ID may be a stranger's, so the host sends nothing.
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
    };
    const releasePipes = () => {
      for (const stream of [child.stdout, child.stderr]) {
        stream.removeAllListeners('data');
        stream.resume();
        if (stream instanceof Socket) stream.unref();
      }
      child.stdin.destroy();
    };
    const cancel = () => { if (settled) return; settled = true; endGroup(); finish(); releasePipes(); reject(new Error('Discovery cancelled')); };
    const finish = () => { if (timer) clearTimeout(timer); unwatchProbe(endGroup); options.signal?.removeEventListener('abort', cancel); };
    options.signal?.addEventListener('abort', cancel, { once: true });
    watchProbe(endGroup);
    if (options.timeout) timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      endGroup();
      finish();
      releasePipes();
      reject(Object.assign(new Error(`Discovery command timed out after ${options.timeout}ms`), { killed: true, signal: 'SIGKILL' }));
    }, options.timeout);
  });
}
