import { createServer } from 'net';
import { DEFAULT_DAEMON_PORT, probeForwardedDaemon, type DaemonIdentity, type DaemonProbe } from '../utils/daemonProcess';
import { parseSshTarget } from './sshArgs';
import { POSIX_INSTALL_COMMANDS, POSIX_SHELL, parseConnectOutput, parseFolderOutput, parseStopOutput, type ConnectOutput, type RemoteInstallOffer, type RemoteOs, type RemoteShell } from './remoteShell';
import { sshProblem, type Ssh, type SshProblemKind, type SshRun } from './ssh';
import { WINDOWS_SHELL, remoteShellFor } from './windowsShell';

/**
 * The remote's shared daemon is on the default port, as `ordewell web
 * --daemon` starts it there; its own `ORDEWELL_PORT` is not read, since a
 * non-login ssh shell seldom sets it.
 */
export const REMOTE_DAEMON_PORT = DEFAULT_DAEMON_PORT;

export const INSTALL_COMMAND = POSIX_INSTALL_COMMANDS.install;

/** Where a connect is: ssh and the remote daemon's start, the forward, the H3 handshake. */
export type ConnectStep = 'ssh' | 'forward' | 'contract';

export type RemoteProblemKind =
  | SshProblemKind
  | 'target'
  | 'not-installed'
  | 'daemon-failed'
  | 'forward-failed'
  | 'unauthorized'
  | 'mismatch'
  /** Ordewell's install or update there, run after the person asked for it, failed (install.ts). */
  | 'install-failed';

export interface RemoteProblem {
  kind: RemoteProblemKind;
  /** Short and plain, for the person connecting. */
  message: string;
  /** The one command that puts it right, run where the message says. */
  command?: string;
  /** Restarting that machine's daemon puts it right (`restartRemoteDaemon`). */
  restartable?: boolean;
  /** Running `command` there over ssh, after asking, puts it right (`installRemote`). */
  install?: RemoteInstallOffer;
}

/** A remote daemon reached through a forward: one more client of it (ADR-0084 M1). */
export interface RemoteDaemon {
  target: string;
  /** This machine's end of the forward. */
  localPort: number;
  /** The daemon's own port there, which `Host` names (M3). */
  remotePort: number;
  /** That port's token, read over ssh. Main holds it, never a renderer (ADR-0063 H4). */
  token: string;
  identity: DaemonIdentity;
  /** The remote user's home, where a folder picker starts. */
  home: string;
  /** Which commands that machine takes (`remoteShellFor`). A Windows one is a preview. */
  os: RemoteOs;
  /** A Windows sshd's DefaultShell, where one is set: it decides how a terminal's command is worded (`remoteShellFor`). */
  defaultShell?: string;
  /** Ends the forward. The remote daemon, and any run in it, keeps going (M4). */
  close(): void;
  /** Settles when the forward ends: undefined after `close()`, else why it dropped. */
  readonly closed: Promise<string | undefined>;
}

export interface RemoteConnectDeps {
  ssh: Ssh;
  /** The daemon contract this client speaks (ADR-0063 H3). */
  contract: number;
  /** This client's version, for the words of a mismatch. */
  appVersion: string;
  /** What a mismatch calls the connecting client, and what updates it; the desktop app unless named. */
  client?: { name: string; updateCommand?: string };
  /** The machine's shell, where a test fixes it; found out by connecting otherwise. */
  shell?: RemoteShell;
  freePort?: () => Promise<number>;
  probe?: (localPort: number, remotePort: number, token: string) => Promise<DaemonProbe>;
  onStep?: (step: ConnectStep) => void;
  /** How long ssh may take to log in and start the daemon there, which may itself take 15 s. */
  runTimeoutMs?: number;
  forwardTimeoutMs?: number;
  pollMs?: number;
}

export type RemoteConnectResult =
  | { ok: true; connection: RemoteDaemon }
  | { ok: false; step: ConnectStep; problem: RemoteProblem };

/** A loopback port nothing holds now; ssh binds it a moment later, and says so if another took it first. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function versionOf(identity: DaemonIdentity): string {
  return identity.version ?? 'an older version';
}

/**
 * A daemon this client cannot drive, and which side to update (open question
 * 18): a newer remote asks for this app's update; an older one for the
 * remote's, or, when Ordewell there is already newer than its daemon, for
 * that daemon to stop so the next connect starts the new one.
 */
function mismatch(target: string, connection: Pick<RemoteDaemon, 'identity' | 'os'>, remoteCli: string | undefined, deps: RemoteConnectDeps): RemoteProblem {
  const { identity, os } = connection;
  const client = deps.client ?? { name: 'this app' };
  const app = `${client.name} (${deps.appVersion})`;
  if (identity.contract !== undefined && identity.contract > deps.contract) {
    return {
      kind: 'mismatch',
      message: `${target} runs Ordewell ${versionOf(identity)}, which is newer than ${app}. Update ${client.name}, then connect again.`,
      ...(client.updateCommand !== undefined ? { command: client.updateCommand } : {}),
    };
  }
  if (remoteCli !== undefined && identity.version !== undefined && remoteCli !== identity.version) {
    return {
      kind: 'mismatch',
      message: `The daemon on ${target} still runs Ordewell ${versionOf(identity)}, which ${app} cannot drive. Once no run is live there, stop it, then connect again.`,
      command: 'ordewell stop --server',
      restartable: true,
    };
  }
  return {
    kind: 'mismatch',
    message: `${target} runs Ordewell ${versionOf(identity)}, which ${app} cannot drive. Update Ordewell there, then connect again.`,
    command: remoteShellFor(os).installCommands.update,
    install: { action: 'update', os },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface ForwardDeps {
  ssh: Ssh;
  freePort?: () => Promise<number>;
  probe?: (localPort: number, remotePort: number, token: string) => Promise<DaemonProbe>;
  forwardTimeoutMs?: number;
  pollMs?: number;
}

/** A forward to one daemon's loopback port there, and what answered through it. */
export interface DaemonForward {
  localPort: number;
  /** `unreachable` or `unverifiable` when no daemon had answered by the deadline. */
  found: DaemonProbe;
  /** Why ssh ended before anything answered. */
  failed?: string;
  alive(): boolean;
  /** Ends the forward. The daemon there keeps running (M4). */
  close(): void;
  /** Settles when the forward ends: undefined after `close()`, else why it dropped. */
  readonly closed: Promise<string | undefined>;
}

/** Open a forward to the daemon on `remotePort` there and ask it who it is, waiting for ssh to come up. */
export async function forwardToDaemon(host: string, remotePort: number, token: string, deps: ForwardDeps): Promise<DaemonForward> {
  const probe = deps.probe ?? probeForwardedDaemon;
  const localPort = await (deps.freePort ?? freeLoopbackPort)();
  const forward = deps.ssh.forward(host, localPort, remotePort);
  let ended: string | undefined;
  let closing = false;
  const closed = forward.exited.then((exit) => {
    ended = exit.stderr.trim().split(/\r?\n/).filter(Boolean).pop() ?? `ssh exited (${exit.code ?? 'killed'}).`;
    return closing ? undefined : ended;
  });
  const opened = (found: DaemonProbe, failed?: string): DaemonForward => ({
    localPort,
    found,
    ...(failed !== undefined ? { failed } : {}),
    alive: () => !closing && ended === undefined,
    close: () => {
      closing = true;
      forward.close();
    },
    closed,
  });

  const deadline = Date.now() + (deps.forwardTimeoutMs ?? 15_000);
  for (;;) {
    const found = await probe(localPort, remotePort, token);
    // Until ssh listens nothing answers, and until its channel opens the
    // connection is dropped: both are a forward still coming up.
    if (found.kind !== 'unreachable' && found.kind !== 'unverifiable') return opened(found);
    await Promise.race([sleep(deps.pollMs ?? 150), closed]);
    if (ended !== undefined) return opened(found, ended);
    if (Date.now() >= deadline) return opened(found);
  }
}

/** A daemon there that answered through a forward with its token, whatever contract it speaks. */
interface Reached {
  connection: RemoteDaemon;
  /** The version of the `ordewell` there, which an old daemon may lag. */
  remoteCli?: string;
}

/** ssh logged in and ran something there: 255 is ssh's own failure. */
function loggedIn(run: SshRun): boolean {
  return run.spawnError === undefined && !run.timedOut && run.code !== null && run.code !== 255;
}

interface Started {
  shell: RemoteShell;
  run: SshRun;
  answer: ConnectOutput;
}

/**
 * Run the connect script with the shell the machine has. `sh` is asked first;
 * where ssh logged in and no `sh` answered, or a Windows `sh` did, the machine
 * is Windows if PowerShell answers there, whether its OpenSSH server hands
 * commands to cmd or to PowerShell.
 */
async function startThere(host: string, deps: RemoteConnectDeps): Promise<Started> {
  const attempt = async (shell: RemoteShell): Promise<Started> => {
    const run = await deps.ssh.run(host, shell.connect(REMOTE_DAEMON_PORT), { timeoutMs: deps.runTimeoutMs ?? 60_000, command: shell.command });
    return { shell, run, answer: parseConnectOutput(run.stdout) };
  };
  if (deps.shell) return attempt(deps.shell);
  const posix = await attempt(POSIX_SHELL);
  const { kind } = posix.answer;
  if (kind !== 'windows' && !(kind === 'unreadable' && loggedIn(posix.run))) return posix;
  const windows = await attempt(WINDOWS_SHELL);
  return windows.answer.kind === 'unreadable' && kind === 'unreadable' ? posix : windows;
}

/** Start the remote's shared daemon if none runs, forward to it and ask who it is. */
async function reachDaemon(host: string, deps: RemoteConnectDeps): Promise<{ ok: true; reached: Reached } | Extract<RemoteConnectResult, { ok: false }>> {
  const fail = (step: ConnectStep, problem: RemoteProblem) => ({ ok: false as const, step, problem });

  deps.onStep?.('ssh');
  const { shell, run, answer } = await startThere(host, deps);
  if (answer.kind === 'unreadable' || answer.kind === 'windows') return fail('ssh', sshProblem(host, run));
  if (answer.kind === 'missing') {
    return fail('ssh', {
      kind: 'not-installed',
      message: `Ordewell is not installed on ${host}. Install it there, then connect again.`,
      command: shell.installCommands.install,
      install: { action: 'install', os: shell.os },
    });
  }
  if (answer.kind === 'daemon-failed') {
    const why = answer.output !== '' ? `: ${answer.output}` : '.';
    return fail('ssh', { kind: 'daemon-failed', message: `Ordewell on ${host} could not start its daemon${why}` });
  }

  deps.onStep?.('forward');
  const forward = await forwardToDaemon(host, REMOTE_DAEMON_PORT, answer.token, deps);
  const { found, localPort, close, closed } = forward;
  if (forward.failed !== undefined) {
    return fail('forward', { kind: 'forward-failed', message: `Could not forward a port to ${host}: ${forward.failed}` });
  }
  if (found.kind === 'unreachable' || found.kind === 'unverifiable') {
    close();
    const what = found.kind === 'unverifiable' ? `something that is not Ordewell answers on port ${REMOTE_DAEMON_PORT} there` : 'nothing answered through it';
    return fail('forward', { kind: 'forward-failed', message: `Could not reach the daemon on ${host}: ${what}.` });
  }

  deps.onStep?.('contract');
  if (found.kind === 'unauthorized') {
    close();
    return fail('contract', {
      kind: 'unauthorized',
      message: `The daemon on ${host} refused its own token. Connect again; if it keeps failing, stop that daemon and connect again.`,
      command: 'ordewell stop --server',
    });
  }
  return {
    ok: true,
    reached: {
      connection: {
        target: host,
        localPort,
        remotePort: REMOTE_DAEMON_PORT,
        token: answer.token,
        identity: found.identity,
        home: answer.home,
        os: shell.os,
        ...(answer.defaultShell !== undefined ? { defaultShell: answer.defaultShell } : {}),
        close,
        closed,
      },
      ...(answer.version !== undefined ? { remoteCli: answer.version } : {}),
    },
  };
}

/**
 * Connect to `target`'s shared daemon (ADR-0084 M2 to M4): over the system's
 * ssh, start it if none runs, read its token, forward a loopback port to it,
 * and drive it only when it speaks this client's contract. Every failure comes
 * back as a problem worded for the person, never thrown.
 */
export async function connectRemote(target: string, deps: RemoteConnectDeps): Promise<RemoteConnectResult> {
  const parsed = parseSshTarget(target);
  if (!parsed.ok) return { ok: false, step: 'ssh', problem: { kind: 'target', message: parsed.message } };
  const result = await reachDaemon(parsed.target, deps);
  if (!result.ok) return result;
  const { connection, remoteCli } = result.reached;
  if (connection.identity.contract !== deps.contract) {
    connection.close();
    return { ok: false, step: 'contract', problem: mismatch(parsed.target, connection, remoteCli, deps) };
  }
  return { ok: true, connection };
}

/**
 * Restart `target`'s shared daemon and connect to the new one (ADR-0084 M10),
 * where a restart is still what would let this client drive it: the daemon is
 * asked again, since what offered the restart may be old. It is asked too
 * whether work is under way: stopping one stops its runs, so it is stopped
 * only when it says there is none. The stop
 * is the remote's own `ordewell stop --server`, over ssh; nothing on this
 * machine is signalled.
 */
export async function restartRemoteDaemon(target: string, deps: RemoteConnectDeps): Promise<RemoteConnectResult> {
  const parsed = parseSshTarget(target);
  if (!parsed.ok) return { ok: false, step: 'ssh', problem: { kind: 'target', message: parsed.message } };
  const host = parsed.target;
  const result = await reachDaemon(host, deps);
  if (!result.ok) return result;
  const { connection, remoteCli } = result.reached;
  if (connection.identity.contract === deps.contract) return { ok: true, connection };
  connection.close();
  const problem = mismatch(host, connection, remoteCli, deps);
  if (!problem.restartable) return { ok: false, step: 'contract', problem };
  const { pid, live } = connection.identity;
  const refused = (message: string): RemoteConnectResult => ({ ok: false, step: 'contract', problem: { kind: 'daemon-failed', message, restartable: true } });
  if (live !== false) {
    return refused(live
      ? `Work is under way on ${host} (a run or a planner turn), so its daemon was left running.`
      : `The daemon on ${host} cannot say whether work is under way there, so it was left running.`);
  }

  const shell = deps.shell ?? remoteShellFor(connection.os);
  const run = await deps.ssh.run(host, shell.stopDaemon(REMOTE_DAEMON_PORT, pid), { timeoutMs: deps.runTimeoutMs ?? 60_000, command: shell.command });
  const stopped = parseStopOutput(run.stdout);
  if (stopped.kind === 'unreadable') return { ok: false, step: 'ssh', problem: sshProblem(host, run) };
  if (stopped.kind === 'still-running') return refused(`The daemon on ${host} was asked to stop and is still running.`);
  if (stopped.kind === 'failed') return refused(`Could not stop the daemon on ${host}: ${stopped.output}`);
  // No `ordewell` there now is said by the connect below, with how to install it.
  return connectRemote(host, deps);
}

export type RemoteFolder = { ok: true; path: string; folders: string[] } | { ok: false; message: string };

/** A folder on the remote, by its real path, with the folders in it: the remote folder picker's one read (open question 12). */
export async function listRemoteFolder(ssh: Ssh, target: string, path: string, shell: RemoteShell = POSIX_SHELL): Promise<RemoteFolder> {
  const parsed = parseSshTarget(target);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const run = await ssh.run(parsed.target, shell.listFolder(path), { timeoutMs: 30_000, command: shell.command });
  const listed = parseFolderOutput(run.stdout);
  if (listed.ok) return listed;
  if (listed.reason === 'missing') return { ok: false, message: `There is no folder ${path} on ${parsed.target}.` };
  return { ok: false, message: sshProblem(parsed.target, run).message };
}
