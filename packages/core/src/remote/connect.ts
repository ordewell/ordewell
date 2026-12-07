import { createServer } from 'net';
import { DEFAULT_DAEMON_PORT, probeForwardedDaemon, type DaemonIdentity, type DaemonProbe } from '../utils/daemonProcess';
import { parseSshTarget } from './sshArgs';
import { POSIX_SHELL, parseConnectOutput, parseFolderOutput, type RemoteShell } from './remoteShell';
import { sshProblem, type Ssh, type SshProblemKind } from './ssh';

/**
 * The remote's shared daemon is on the default port, as `ordewell web
 * --daemon` starts it there; its own `ORDEWELL_PORT` is not read, since a
 * non-login ssh shell seldom sets it.
 */
export const REMOTE_DAEMON_PORT = DEFAULT_DAEMON_PORT;

export const INSTALL_COMMAND = 'curl -fsSL https://ordewell.ai/install.sh | sh';

/** Where a connect is: ssh and the remote daemon's start, the forward, the H3 handshake. */
export type ConnectStep = 'ssh' | 'forward' | 'contract';

export type RemoteProblemKind =
  | SshProblemKind
  | 'target'
  | 'not-installed'
  | 'daemon-failed'
  | 'forward-failed'
  | 'unauthorized'
  | 'mismatch';

export interface RemoteProblem {
  kind: RemoteProblemKind;
  /** Short and plain, for the person connecting. */
  message: string;
  /** The one command that puts it right, run where the message says. */
  command?: string;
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
function mismatch(target: string, identity: DaemonIdentity, remoteCli: string | undefined, deps: RemoteConnectDeps): RemoteProblem {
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
    };
  }
  return {
    kind: 'mismatch',
    message: `${target} runs Ordewell ${versionOf(identity)}, which ${app} cannot drive. Update Ordewell there, then connect again.`,
    command: 'ordewell update',
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connect to `target`'s shared daemon (ADR-0084 M2 to M4): over the system's
 * ssh, start it if none runs, read its token, forward a loopback port to it,
 * and drive it only when it speaks this client's contract. Every failure comes
 * back as a problem worded for the person, never thrown.
 */
export async function connectRemote(target: string, deps: RemoteConnectDeps): Promise<RemoteConnectResult> {
  const parsed = parseSshTarget(target);
  if (!parsed.ok) return { ok: false, step: 'ssh', problem: { kind: 'target', message: parsed.message } };
  const host = parsed.target;
  const shell = deps.shell ?? POSIX_SHELL;
  const probe = deps.probe ?? probeForwardedDaemon;
  const fail = (step: ConnectStep, problem: RemoteProblem): RemoteConnectResult => ({ ok: false, step, problem });

  deps.onStep?.('ssh');
  const run = await deps.ssh.run(host, shell.connect(REMOTE_DAEMON_PORT), { timeoutMs: deps.runTimeoutMs ?? 60_000 });
  const answer = parseConnectOutput(run.stdout);
  if (answer.kind === 'unreadable') return fail('ssh', sshProblem(host, run));
  if (answer.kind === 'missing') {
    return fail('ssh', { kind: 'not-installed', message: `Ordewell is not installed on ${host}. Install it there, then connect again.`, command: INSTALL_COMMAND });
  }
  if (answer.kind === 'daemon-failed') {
    const why = answer.output !== '' ? `: ${answer.output}` : '.';
    return fail('ssh', { kind: 'daemon-failed', message: `Ordewell on ${host} could not start its daemon${why}` });
  }

  deps.onStep?.('forward');
  const localPort = await (deps.freePort ?? freeLoopbackPort)();
  const forward = deps.ssh.forward(host, localPort, REMOTE_DAEMON_PORT);
  let ended: string | undefined;
  let closing = false;
  const closed = forward.exited.then((exit) => {
    ended = exit.stderr.trim().split(/\r?\n/).filter(Boolean).pop() ?? `ssh exited (${exit.code ?? 'killed'}).`;
    return closing ? undefined : ended;
  });
  const close = (): void => {
    closing = true;
    forward.close();
  };

  const deadline = Date.now() + (deps.forwardTimeoutMs ?? 15_000);
  let found: DaemonProbe = { kind: 'unreachable' };
  for (;;) {
    found = await probe(localPort, REMOTE_DAEMON_PORT, answer.token);
    // Until ssh listens nothing answers, and until its channel opens the
    // connection is dropped: both are a forward still coming up.
    if (found.kind !== 'unreachable' && found.kind !== 'unverifiable') break;
    await Promise.race([sleep(deps.pollMs ?? 150), closed]);
    if (ended !== undefined) {
      return fail('forward', { kind: 'forward-failed', message: `Could not forward a port to ${host}: ${ended}` });
    }
    if (Date.now() >= deadline) {
      close();
      const what = found.kind === 'unverifiable' ? `something that is not Ordewell answers on port ${REMOTE_DAEMON_PORT} there` : 'nothing answered through it';
      return fail('forward', { kind: 'forward-failed', message: `Could not reach the daemon on ${host}: ${what}.` });
    }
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
  if (found.identity.contract !== deps.contract) {
    close();
    return fail('contract', mismatch(host, found.identity, answer.version, deps));
  }
  return {
    ok: true,
    connection: {
      target: host,
      localPort,
      remotePort: REMOTE_DAEMON_PORT,
      token: answer.token,
      identity: found.identity,
      home: answer.home,
      close,
      closed,
    },
  };
}

export type RemoteFolder = { ok: true; path: string; folders: string[] } | { ok: false; message: string };

/** A folder on the remote, by its real path, with the folders in it: the remote folder picker's one read (open question 12). */
export async function listRemoteFolder(ssh: Ssh, target: string, path: string, shell: RemoteShell = POSIX_SHELL): Promise<RemoteFolder> {
  const parsed = parseSshTarget(target);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const run = await ssh.run(parsed.target, shell.listFolder(path), { timeoutMs: 30_000 });
  const listed = parseFolderOutput(run.stdout);
  if (listed.ok) return listed;
  if (listed.reason === 'missing') return { ok: false, message: `There is no folder ${path} on ${parsed.target}.` };
  return { ok: false, message: sshProblem(parsed.target, run).message };
}
