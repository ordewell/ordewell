import { homedir } from 'os';
import { sep } from 'path';
import {
  DAEMON_CONTRACT, connectRemote, folderWord, listRemoteFolder, parseSshTarget,
  shQuote, type RemoteDaemon, type RemoteProblem, type Ssh,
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
  const host = flag(args, '--ssh');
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

function dial(target: string, deps: RemoteDeps, localPort?: number) {
  return connectRemote(target, {
    ssh: deps.ssh,
    contract: DAEMON_CONTRACT,
    appVersion: deps.appVersion,
    client: { name: 'this Ordewell', updateCommand: 'ordewell update' },
    ...(localPort !== undefined ? { freePort: async () => localPort } : {}),
  });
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

/**
 * Connect to the host, start its shared daemon if none runs, check its contract
 * and resolve the folder there. Every failure comes back worded to print.
 */
export async function openRemoteFolder(
  remote: RemoteArgs,
  deps: RemoteDeps,
): Promise<{ ok: true; link: RemoteFolderLink } | { ok: false; message: string }> {
  deps.say(`Connecting to ${remote.target}...`);
  const result = await dial(remote.target, deps);
  if (!result.ok) return { ok: false, message: describeProblem(result.problem, remote) };

  const folder = await listRemoteFolder(deps.ssh, remote.target, remote.path ?? '~');
  if (!folder.ok) {
    result.connection.close();
    // `~/app` unquoted reaches us already expanded to a home on this machine.
    const expanded = remote.path !== undefined && (remote.path === homedir() || remote.path.startsWith(`${homedir()}${sep}`));
    const hint = expanded ? `\nYour shell may have turned ~ into this computer's home folder. Write the path without it: a relative path starts from your home on ${remote.target}.` : '';
    return { ok: false, message: `${folder.message}${hint}` };
  }
  return { ok: true, link: link(result.connection, folder.path, deps) };
}

/** One word of the other machine's `sh`, quoted only where it needs to be. */
const word = (value: string): string => (/^[A-Za-z0-9_./:@=+-]+$/.test(value) ? value : shQuote(value));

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
): Pick<EffectDeps, 'setEnvVar' | 'saveAutonomy' | 'reviveDaemon' | 'lost' | 'login' | 'hasLiveRun' | 'update'> {
  const { host } = link;
  return {
    setEnvVar: (key, value) => {
      if (key === 'ORDEWELL_TUI_MOUSE') setLocalEnvVar(key, value);
    },
    saveAutonomy: async (enabled) => ({ overridden: (await api.updateSettings({ autonomousMode: enabled })).autonomousMode !== enabled }),
    reviveDaemon: () => link.reconnect(),
    lost: { unreachable: () => link.unreachable(), revived: `Connected to ${host} again and retried.` },
    login: async (command, env) => {
      const typed = [...Object.entries(env ?? {}).map(([name, value]) => `${name}=${word(value)}`), ...command.map(word)].join(' ');
      throw new Error(`Sign in on ${host} itself: run \`ssh -t ${host}\`, then \`${typed}\` there. Then type /refresh here.`);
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
