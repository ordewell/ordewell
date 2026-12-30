import { homedir } from 'os';
import { sep } from 'path';
import {
  DAEMON_CONTRACT, connectRemote, folderWord, installRemote, isWindowsPath, listRemoteFolder, parseSshTarget,
  psQuote, remoteLoginArgv, remoteShellFor, shQuote, type RemoteConnectDeps, type RemoteDaemon, type RemoteInstallResult, type RemoteProblem, type Ssh,
} from '@ordewell/core';
import type { ApiClient, ForwardedDaemon } from '../apiClient';
import { flag, flagGiven, positionals } from '../utils/args';
import type { EffectDeps } from './effects';

/**
 * `ordewell tui --ssh <host> [path]` (ADR-0084 M12): this terminal drives a
 * folder on another machine, as one more client of that machine's shared
 * daemon. The daemon is never stopped from here (M4).
 */

export interface RemoteArgs {
  target: string;
  /** The folder there; its home when none is named. */
  path?: string;
}

const USAGE = 'Usage: ordewell tui --ssh <host> [path]';

export function parseRemoteArgs(args: string[]): { ok: true; remote?: RemoteArgs } | { ok: false; message: string } {
  if (!flagGiven(args, '--ssh')) return { ok: true };
  let host: string | undefined;
  try {
    host = flag(args, '--ssh');
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
  if (!host || host.startsWith('--')) return { ok: false, message: USAGE };
  const parsed = parseSshTarget(host);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const local = ['--port', '--workspace'].find((name) => flagGiven(args, name));
  if (local) {
    return { ok: false, message: `${local} does not apply with --ssh, which uses the other machine's shared server. Give the folder there after the host.` };
  }
  const [path, ...more] = positionals(args);
  if (more.length > 0) return { ok: false, message: USAGE };
  return { ok: true, remote: { target: parsed.target, ...(path ? { path } : {}) } };
}

export interface RemoteFolderLink {
  readonly host: string;
  /** The folder there, by its real path. */
  readonly workspace: string;
  /** This machine's end of the forward. A reconnect keeps it, so every client built on it carries on. */
  readonly port: number;
  readonly daemon: ForwardedDaemon;
  /** Connect again after the forward dropped; one attempt however many callers ask. */
  reconnect(): Promise<boolean>;
  /** What to say of a request that found no connection. */
  unreachable(): string;
  onDrop(listener: (message: string) => void): void;
  /** End the forward. The server there, and any run in it, keeps going. */
  close(): void;
}

export interface RemoteDeps {
  ssh: Ssh;
  appVersion: string;
  say(line: string): void;
  /** A yes or no from the person at this terminal; absent where nobody can answer, so nothing is installed. */
  confirm?(question: string): Promise<boolean>;
}

/** A problem as the terminal prints it, with what to run set apart to copy. */
function describeProblem(problem: RemoteProblem, remote: RemoteArgs): string {
  if (problem.kind === 'prompt') {
    const again = ['ordewell tui --ssh', remote.target, ...(remote.path !== undefined ? [folderWord(remote.path)] : [])].join(' ');
    return [
      problem.message,
      '',
      `  1. Run: ssh ${remote.target}`,
      '     Accept the host key if it asks, check that you get a shell, then type exit.',
      '  2. If ssh asked for a password or a passphrase, set up a key, or add yours to the ssh agent (ssh-add).',
      `  3. Run: ${again}`,
    ].join('\n');
  }
  return problem.command !== undefined ? `${problem.message}\n\n  ${problem.command}` : problem.message;
}

function connectDeps(deps: RemoteDeps, localPort?: number): RemoteConnectDeps {
  return {
    ssh: deps.ssh,
    contract: DAEMON_CONTRACT,
    appVersion: deps.appVersion,
    client: { name: 'this Ordewell', updateCommand: 'ordewell update' },
    ...(localPort !== undefined ? { freePort: async () => localPort } : {}),
  };
}

function dial(target: string, deps: RemoteDeps, localPort?: number) {
  return connectRemote(target, connectDeps(deps, localPort));
}

/**
 * The install or update a failed connect offers (#374): asked first, naming the
 * host and the exact command, then run with its output printed as it comes. A
 * no, or nobody to ask, leaves the problem as it was, printed with the command.
 */
async function offerInstall(problem: RemoteProblem, remote: RemoteArgs, deps: RemoteDeps): Promise<RemoteInstallResult | undefined> {
  const { install, command } = problem;
  if (!install || command === undefined || !deps.confirm) return undefined;
  const { target } = remote;
  const verb = install.action === 'install' ? 'Install' : 'Update';
  const question = [
    problem.message,
    '',
    `  ${command}`,
    '',
    ...(install.os === 'windows' ? ['This may need checking on Windows.', ''] : []),
    `${verb} Ordewell on ${target} by running that there?`,
  ].join('\n');
  if (!(await deps.confirm(question))) return undefined;
  deps.say(`${install.action === 'install' ? 'Installing' : 'Updating'} Ordewell on ${target}...`);
  return installRemote(target, install, { ...connectDeps(deps), onOutput: (line) => deps.say(`  ${line}`) });
}

function installed(done: Extract<RemoteInstallResult, { ok: true }>, target: string): string {
  if (done.action === 'install') return `Ordewell ${done.version} is installed on ${target}.`;
  return done.previousVersion !== undefined
    ? `Ordewell on ${target} is updated from ${done.previousVersion} to ${done.version}.`
    : `Ordewell on ${target} is updated to ${done.version}.`;
}

function link(first: RemoteDaemon, workspace: string, deps: RemoteDeps): RemoteFolderLink {
  const host = first.target;
  let current = first;
  let closed = false;
  let pending: Promise<boolean> | undefined;
  let why = '';
  let dropped: (message: string) => void = () => {};

  const watch = (connection: RemoteDaemon): void => {
    void connection.closed.then((reason) => {
      if (reason === undefined || closed || connection !== current) return;
      why = reason;
      dropped(`Lost the connection to ${host}: ${reason} Any run there keeps going. Type /refresh to connect again.`);
    });
  };
  watch(first);

  const again = async (): Promise<boolean> => {
    current.close();
    // The old ssh must let go of the local port before the new one binds it.
    await current.closed;
    if (closed) return false;
    const result = await dial(host, deps, first.localPort);
    if (!result.ok) {
      why = result.problem.message;
      return false;
    }
    if (closed) {
      result.connection.close();
      return false;
    }
    current = result.connection;
    watch(current);
    return true;
  };

  return {
    host,
    workspace,
    port: first.localPort,
    daemon: { hostPort: first.remotePort, token: () => current.token },
    reconnect: () => {
      if (closed) return Promise.resolve(false);
      pending ??= again().finally(() => { pending = undefined; });
      return pending;
    },
    unreachable: () => `Not connected to ${host}.${why ? ` ${why}` : ''}`,
    onDrop: (listener) => { dropped = listener; },
    close: () => {
      closed = true;
      current.close();
    },
  };
}

/** What this computer's shell may have done to a folder that was not found there. */
function pathHint({ target, path }: RemoteArgs): string {
  if (path === undefined) return '';
  // `~/app` unquoted reaches us already expanded to a home on this machine.
  if (path === homedir() || path.startsWith(`${homedir()}${sep}`)) {
    return `\nYour shell may have turned ~ into this computer's home folder. Write the path without it: a relative path starts from your home on ${target}.`;
  }
  // `C:\Users\you` unquoted reaches us as `C:Usersyou`.
  if (/^[A-Za-z]:[^\\/]/.test(path)) return '\nYour shell may have removed the backslashes. Write the path with forward slashes, as C:/Users/you, or in quotes.';
  return '';
}

/**
 * Connect to the host, start its shared daemon if none runs, check its contract
 * and resolve the folder there. Every failure comes back worded to print.
 */
export async function openRemoteFolder(
  remote: RemoteArgs,
  deps: RemoteDeps,
): Promise<{ ok: true; link: RemoteFolderLink } | { ok: false; message: string }> {
  deps.say(`Connecting to ${remote.target}...`);
  let result = await dial(remote.target, deps);
  if (!result.ok) {
    const done = await offerInstall(result.problem, remote, deps);
    if (done === undefined) return { ok: false, message: describeProblem(result.problem, remote) };
    if (!done.ok) return { ok: false, message: describeProblem(done.problem, remote) };
    deps.say(installed(done, remote.target));
    result = { ok: true, connection: done.connection };
  }

  const folder = await listRemoteFolder(deps.ssh, remote.target, remote.path ?? '~', remoteShellFor(result.connection.os));
  if (!folder.ok) {
    result.connection.close();
    return { ok: false, message: `${folder.message}${pathHint(remote)}` };
  }
  return { ok: true, link: link(result.connection, folder.path, deps) };
}

const BARE_WORD = /^[A-Za-z0-9_./:@=+-]+$/;

/** One word of the other machine's `sh`, quoted only where it needs to be. */
const word = (value: string): string => (BARE_WORD.test(value) ? value : shQuote(value));

/** A command as it is typed on the machine `workspace` is on. A Windows one may open cmd, which sets no variable this way. */
function typedThere(workspace: string, command: readonly string[], env: Record<string, string>): string {
  const variables = Object.entries(env);
  if (!isWindowsPath(workspace)) {
    return `\`${[...variables.map(([name, value]) => `${name}=${word(value)}`), ...command.map(word)].join(' ')}\``;
  }
  const line = [...variables.map(([name, value]) => `$env:${name}=${psQuote(value)};`), ...command.map((part) => (BARE_WORD.test(part) ? part : psQuote(part)))].join(' ');
  return variables.length > 0 ? `\`powershell\`, then \`${line}\`` : `\`${line}\``;
}

/**
 * What a TUI on another machine's folder does in place of what a local one does
 * to this computer (ADR-0084 M10): its settings and keys are the other
 * machine's, kept by that daemon, and nothing here signs in or updates for it.
 * The mouse is this terminal's, so its choice stays here.
 */
export function remoteEffects(
  link: RemoteFolderLink,
  api: Pick<ApiClient, 'updateSettings'>,
  setLocalEnvVar: EffectDeps['setEnvVar'],
): Pick<EffectDeps, 'setEnvVar' | 'saveAutonomy' | 'reviveDaemon' | 'lost' | 'login' | 'loginArgv' | 'hasLiveRun' | 'update'> {
  const { host } = link;
  return {
    setEnvVar: (key, value) => {
      if (key === 'ORDEWELL_TUI_MOUSE') setLocalEnvVar(key, value);
    },
    saveAutonomy: async (enabled) => ({ overridden: (await api.updateSettings({ autonomousMode: enabled })).autonomousMode !== enabled }),
    reviveDaemon: () => link.reconnect(),
    lost: { unreachable: () => link.unreachable(), revived: `Connected to ${host} again and retried.` },
    // The browser is on this computer, so a login there that waits for a localhost callback never ends.
    loginArgv: remoteLoginArgv,
    login: async (command, env) => {
      throw new Error(`Sign in on ${host} itself: run \`ssh -t ${host}\`, then ${typedThere(link.workspace, command, env ?? {})} there. Then type /refresh here.`);
    },
    // The server there goes on without this TUI, so quitting asks nothing.
    hasLiveRun: async () => false,
    update: {
      plan: () => ({
        kind: 'none',
        message: `/update would update this computer. To update Ordewell on ${host}, run \`ordewell update\` there. To update this one, quit and run \`ordewell update\`.`,
        status: 0,
      }),
      run: async () => {},
    },
  };
}
