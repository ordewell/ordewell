import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { sshForwardArgs, sshRunArgs } from './sshArgs';

export interface SshRun {
  /** ssh's exit status, 255 for its own failure; null when it was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** ssh could not be started at all, as when it is not installed. */
  spawnError?: string;
  timedOut?: boolean;
}

export interface SshForward {
  /** Settles once ssh exits, by `close()` or on its own, with what it said. */
  readonly exited: Promise<SshRun>;
  /** End the forward. The remote daemon keeps running (ADR-0084 M4). */
  close(): void;
}

export interface SshRunOptions {
  timeoutMs?: number;
  /** What reads the script on the remote; `sh -s` unless named. */
  command?: readonly string[];
  /** Have ssh say on stderr how the connection went, the server's own name among it. */
  verbose?: boolean;
  /** Each piece of the script's stdout as it arrives, for a run the person watches. */
  onOutput?: (chunk: string) => void;
}

/** The system's `ssh`, behind a seam a test fills with a fake. */
export interface Ssh {
  /** Run a script on the remote, given on stdin to `command`. */
  run(target: string, script: string, options?: SshRunOptions): Promise<SshRun>;
  forward(target: string, localPort: number, remotePort: number): SshForward;
}

export interface SystemSshOptions {
  /** The program; `ssh` on PATH by default. */
  command?: string;
  /** An ssh config file in place of the user's (`-F`), for a test against a throwaway sshd. */
  configFile?: string;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

/** Past this much output a remote's answer is not one Ordewell asked for. */
const MAX_OUTPUT = 1024 * 1024;

function collect(child: ChildProcess, timeoutMs: number | undefined, onOutput?: (chunk: string) => void): Promise<SshRun> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk;
      onOutput?.(chunk);
    });
    child.stderr?.on('data', (chunk: string) => { if (stderr.length < MAX_OUTPUT) stderr += chunk; });
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    const finish = (run: SshRun): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(run);
    };
    child.once('error', (err) => finish({ code: null, stdout, stderr, spawnError: err.message }));
    child.once('close', (code) => finish({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) }));
  });
}

export function systemSsh(options: SystemSshOptions = {}): Ssh {
  const command = options.command ?? 'ssh';
  const start = options.spawn ?? spawn;
  const config = options.configFile !== undefined ? ['-F', options.configFile] : [];
  return {
    run(target, script, runOptions = {}) {
      const verbose = runOptions.verbose ? ['-v'] : [];
      const child = start(command, [...config, ...verbose, ...sshRunArgs(target, runOptions.command)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const done = collect(child, runOptions.timeoutMs, runOptions.onOutput);
      child.stdin?.on('error', () => { /* ssh exited before reading the script; its status says why */ });
      child.stdin?.end(script);
      return done;
    },
    forward(target, localPort, remotePort) {
      const child = start(command, [...config, ...sshForwardArgs(target, localPort, remotePort)], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      const exited = collect(child, undefined);
      return {
        exited,
        close: () => { if (child.exitCode === null && child.signalCode === null) child.kill(); },
      };
    },
  };
}

export type SshProblemKind =
  /** ssh would have asked for something: a password, a passphrase, a new host key (M2). */
  | 'prompt'
  /** The host key differs from the one known: a reinstalled machine, or someone in between. */
  | 'host-key-changed'
  | 'unresolved'
  | 'unreachable'
  | 'no-ssh'
  | 'ssh';

export interface SshProblem {
  kind: SshProblemKind;
  message: string;
  /** What to run in a terminal to put it right, when there is one thing to run. */
  command?: string;
}

function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('@'));
  return lines[lines.length - 1] ?? '';
}

/** A line ssh printed, ended as a sentence so the next one reads apart from it. */
function sentence(line: string): string {
  return line === '' || /[.!?]$/.test(line) ? line : `${line}.`;
}

/** What a failed ssh means, in words a person can act on, from what ssh printed. */
export function sshProblem(target: string, run: SshRun): SshProblem {
  const connectOnce = `ssh ${target}`;
  if (run.spawnError !== undefined) {
    return { kind: 'no-ssh', message: `Could not run ssh on this computer: ${run.spawnError}. Install OpenSSH, then try again.` };
  }
  const said = run.stderr;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/i.test(said)) {
    return {
      kind: 'host-key-changed',
      message: `The host key of ${target} has changed since you last connected. That happens when the machine is reinstalled, or when someone is in between. Check with whoever runs it, then fix your known_hosts from a terminal.`,
      command: connectOnce,
    };
  }
  if (/Host key verification failed|No \S+ host key is known|authenticity of host/i.test(said)) {
    return {
      kind: 'prompt',
      message: `ssh does not know ${target} yet and needs you to accept its host key. Connect once from a terminal, then try again.`,
      command: connectOnce,
    };
  }
  if (/Permission denied|Too many authentication failures|passphrase/i.test(said)) {
    return {
      kind: 'prompt',
      message: `ssh needs a password or a key passphrase for ${target}, and Ordewell never asks for one. Connect once from a terminal, or add your key to the ssh agent, then try again.`,
      command: connectOnce,
    };
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(said)) {
    return { kind: 'unresolved', message: `Could not find a machine named ${target}. Check the name, or add it to ~/.ssh/config.` };
  }
  if (/Connection refused|timed out|No route to host|Network is unreachable|Connection closed|Connection reset/i.test(said) || run.timedOut) {
    const why = sentence(lastLine(said));
    return { kind: 'unreachable', message: `${target} did not answer${why ? `: ${why}` : '.'}${/refused/i.test(said) ? ' Is SSH turned on there?' : ''}` };
  }
  const why = sentence(lastLine(said));
  return { kind: 'ssh', message: `ssh could not connect to ${target}${why ? `: ${why}` : ` (exit ${run.code ?? 'killed'}).`}` };
}
