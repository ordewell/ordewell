/**
 * Installing or updating Ordewell on another machine over SSH (ADR-0084, #374):
 * the one command a failed connect showed, run there with the system's `ssh`
 * in BatchMode, only once the person asked for it in a surface, then the
 * connect again. Ordewell never answers a prompt or uses sudo here: what the
 * command cannot do alone fails, and the person runs it by hand.
 */
import { connectRemote, type ConnectStep, type RemoteConnectDeps, type RemoteDaemon, type RemoteProblem } from './connect';
import { isMarkedLine, parseInstallOutput, type RemoteInstallAction, type RemoteInstallOffer, type RemoteShell } from './remoteShell';
import { sshProblem, type SshRun } from './ssh';
import { parseSshTarget } from './sshArgs';
import { remoteShellFor } from './windowsShell';

export interface RemoteInstallDeps extends RemoteConnectDeps {
  /** Each line the command prints there, as it prints it. */
  onOutput?: (line: string) => void;
  /** How long the install may take before ssh is stopped; ten minutes unless named. */
  installTimeoutMs?: number;
}

/** Where an install is: running the command there, then the connect's own steps. */
export type InstallStep = 'install' | ConnectStep;

export type RemoteInstallResult =
  /** `previousVersion` is what an update replaced. */
  | { ok: true; action: RemoteInstallAction; version: string; previousVersion?: string; connection: RemoteDaemon }
  /** `version` is set when the install itself worked and the connect after it did not. */
  | { ok: false; action: RemoteInstallAction; step: InstallStep; problem: RemoteProblem; version?: string };

const INSTALL_TIMEOUT_MS = 10 * 60_000;

const ACTIONS: readonly RemoteInstallAction[] = ['install', 'update'];

/** Hands `onLine` each whole line of a stream that arrives in pieces, without the script's own answers. */
function lineReader(onLine: ((line: string) => void) | undefined): { push(chunk: string): void; end(): void } {
  let pending = '';
  const say = (line: string): void => {
    const text = line.replace(/\r$/, '');
    if (onLine && !isMarkedLine(text)) onLine(text);
  };
  return {
    push(chunk) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop() ?? '';
      lines.forEach(say);
    },
    end() {
      if (pending !== '') say(pending);
      pending = '';
    },
  };
}

/** The last thing the command said, to name why it failed. */
function lastSaid(stdout: string): string {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !isMarkedLine(line));
  return lines[lines.length - 1] ?? '';
}

/**
 * Run `offer`'s command on `target` and connect again (ADR-0084, #374). The
 * command is the one the shell for `offer.os` shows, never one a caller
 * passes, and the target reaches only ssh's argument list, as connecting's
 * does. Every failure comes back as a problem holding the command to run by
 * hand, never thrown.
 */
export async function installRemote(target: string, offer: RemoteInstallOffer, deps: RemoteInstallDeps): Promise<RemoteInstallResult> {
  const action = offer.action;
  if (!ACTIONS.includes(action) || (offer.os !== 'posix' && offer.os !== 'windows')) {
    return { ok: false, action, step: 'install', problem: { kind: 'install-failed', message: 'That is not an install Ordewell offers.' } };
  }
  const parsed = parseSshTarget(target);
  if (!parsed.ok) return { ok: false, action, step: 'ssh', problem: { kind: 'target', message: parsed.message } };
  const host = parsed.target;
  const shell: RemoteShell = deps.shell ?? remoteShellFor(offer.os);
  const command = shell.installCommands[action];
  const failed = (why: string, manual = command): RemoteInstallResult => ({
    ok: false,
    action,
    step: 'install',
    problem: { kind: 'install-failed', message: `${why} Run this on ${host} yourself, then connect again.`, command: manual },
  });

  const lines = lineReader(deps.onOutput);
  const timeoutMs = deps.installTimeoutMs ?? INSTALL_TIMEOUT_MS;
  const run: SshRun = await deps.ssh.run(host, shell.install(action), { timeoutMs, command: shell.command, onOutput: (chunk) => lines.push(chunk) });
  lines.end();

  const doing = action === 'install' ? 'Installing' : 'Updating';
  if (run.timedOut) {
    return failed(`${doing} Ordewell on ${host} did not finish within ${Math.round(timeoutMs / 60_000)} minutes, and may still be running there.`);
  }
  const answer = parseInstallOutput(run.stdout);
  if (answer.kind === 'windows') return failed(`${host} is a Windows machine.`, remoteShellFor('windows').installCommands[action]);
  if (answer.kind === 'unreadable') return failed(sshProblem(host, run).message);
  if (answer.kind === 'missing') {
    return {
      ok: false,
      action,
      step: 'install',
      problem: {
        kind: 'not-installed',
        message: `Ordewell is not installed on ${host}, so there is nothing to update. Install it there, then connect again.`,
        command: shell.installCommands.install,
        install: { action: 'install', os: shell.os },
      },
    };
  }
  if (answer.status !== 0) {
    const said = lastSaid(run.stdout);
    return failed(`${doing} Ordewell on ${host} failed (exit ${answer.status})${said ? `: ${said.replace(/[.!?]?$/, '.')}` : '.'}`);
  }
  if (answer.version === undefined) return failed(`${doing} Ordewell on ${host} finished, but no ordewell answers there.`);
  if (action === 'update' && answer.before === answer.version) {
    return failed(`Ordewell on ${host} is still ${answer.version} after the update.`);
  }

  const connected = await connectRemote(host, deps);
  const previous = answer.before !== undefined ? { previousVersion: answer.before } : {};
  if (!connected.ok) return { ok: false, action, step: connected.step, problem: connected.problem, version: answer.version };
  return { ok: true, action, version: answer.version, ...previous, connection: connected.connection };
}
