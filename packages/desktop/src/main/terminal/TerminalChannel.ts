import { accountEnv, childEnv, clearAugmentedPathCache, isAccountRunnerId, planDirectLaunch, remoteLoginArgv, runnerSignIn, sshTerminalArgs, workspaceEnvOf, type RemoteLogin, type RemoteShell } from '@ordewell/core';
import type { TerminalEvent, TerminalOpenResult } from '../../shared/bridge';
import type { RouteId, RouteParams } from '../../shared/routes';
import { TerminalHost, validSize, type WordChannel } from './TerminalHost';
import type { SetupTerminalStep } from '../remote/MachineSetup';
import { placeTerminal, remotePlacement, type PlacementDeps } from './placement';
import { shellFor, shellName, terminalEnv } from './shellChoice';

/**
 * The narrow channel behind `window.ordewell.terminal` (ADR-0062 G11): the four
 * calls a page may make about terminals, each re-checked, and the one thing
 * main sends back, tagged with the terminal's number. It holds no Electron
 * object; `ipc.ts` supplies the caller's window number, workspace and a way to
 * send, so these rules run under a plain test.
 */

export interface TerminalChannelDeps {
  host: TerminalHost;
  placement: PlacementDeps;
  platform: NodeJS.Platform;
  /** The environment a terminal inherits, with the PATH main resolved at start. */
  env(): Promise<NodeJS.ProcessEnv>;
  /** Where a login runs when the window has no checkout: the launcher's window. */
  home: string;
  /** A word link for a shell that can take one (ADR-0069); absent, Option+Left/Right does nothing. */
  words?(file: string, env: Record<string, string>): Promise<(WordChannel & { env: Record<string, string> }) | undefined>;
  /** The program the setup helper's current step runs for a window (ADR-0084 M13). */
  setupStep?(owner: number): Promise<SetupTerminalStep>;
  /** A window on another machine: what runs there, and that machine's daemon (ADR-0084). */
  remote: {
    /** The shell of the machine the folder is on (`remoteShellForPath`), worded for the default shell of `host`'s sshd. */
    shellFor(host: string, workspace: string): Pick<RemoteShell, 'terminal' | 'login'>;
    call(host: string, routeId: RouteId, params: RouteParams): Promise<{ ok: boolean; data?: unknown; error?: string }>;
  };
}

export interface Caller {
  /** The window's number: terminals are reachable by the window that opened them. */
  owner: number;
  /** The window's own workspace, never one the page named; absent for the launcher window. */
  workspace?: string;
  /** The machine that folder is on, when not this one (ADR-0084 M5). */
  host?: string;
  send(id: number, event: TerminalEvent): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function loginOf(raw: Record<string, unknown>): { runner: string } | null {
  const login = raw.login;
  if (typeof login !== 'object' || login === null) return null;
  const runner = Reflect.get(login, 'runner');
  return typeof runner === 'string' && runner !== '' && runner.length < 128 ? { runner } : null;
}

export class TerminalChannel {
  constructor(private readonly deps: TerminalChannelDeps) {}

  async open(caller: Caller, raw: unknown): Promise<TerminalOpenResult> {
    if (typeof raw !== 'object' || raw === null) return { ok: false, message: 'open takes { id, repo, scope, cols, rows }.' };
    const { id, repo, scope, cols, rows } = raw as Record<string, unknown>;
    const size = validSize(cols, rows);
    if (!validNumber(id) || !size) return { ok: false, message: 'open takes { id, repo, scope, cols, rows }.' };
    if ((raw as Record<string, unknown>).setup === true) return this.openSetup(caller, size, id);

    const login = (raw as Record<string, unknown>).login === undefined ? null : loginOf(raw as Record<string, unknown>);
    if ((raw as Record<string, unknown>).login !== undefined && !login) return { ok: false, message: 'login takes { runner }.' };
    // Asked first: a window on another machine runs nothing here but ssh to it (ADR-0084 M10).
    if (caller.host !== undefined) return this.openRemote(caller, caller.host, login?.runner, repo, scope, size, id);
    if (login) return this.openLogin(caller, login.runner, repo, size, id);
    // A shell needs a checkout: the launcher may only open a login, in home.
    if (!caller.workspace) return { ok: false, message: 'Refused: this window has no workspace.' };

    const placed = await placeTerminal(this.deps.placement, caller.workspace, repo, scope);
    if (!placed.ok) return placed;

    const env = await this.deps.env();
    const shell = shellFor(this.deps.platform, env);
    const shellEnv = terminalEnv(env);
    const words = await this.deps.words?.(shell.file, shellEnv);
    try {
      this.deps.host.start({
        id,
        owner: caller.owner,
        file: shell.file,
        args: shell.args,
        cwd: placed.cwd,
        env: words ? { ...shellEnv, ...words.env } : shellEnv,
        ...size,
        send: caller.send,
        ...(words ? { words } : {}),
      });
    } catch (err) {
      words?.dispose();
      return { ok: false, message: `Could not start ${shellName(shell.file)}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true, id, cwd: placed.cwd, shell: shellName(shell.file) };
  }

  /**
   * A shell, or a runner's sign-in, on the machine the window's folder is on:
   * `ssh -t` in the pty, with the command that runs there worded by the remote
   * shell. The folder is that machine's, so nothing of this one's file system,
   * environment or accounts is read for it.
   */
  private async openRemote(
    caller: Caller, host: string, runner: string | undefined, repo: unknown, scope: unknown, size: { cols: number; rows: number }, id: number,
  ): Promise<TerminalOpenResult> {
    if (!caller.workspace) return { ok: false, message: 'Refused: this window has no workspace.' };
    let login: RemoteLogin | undefined;
    if (runner !== undefined) {
      const found = await this.remoteLogin(host, caller.workspace, runner);
      if (!found.ok) return found;
      login = found.login;
    }

    const placed = await placeTerminal(
      { ...remotePlacement, call: (routeId, params) => this.deps.remote.call(host, routeId, params) },
      caller.workspace, repo, login ? { kind: 'checkout' } : scope,
    );
    if (!placed.ok) return placed;

    try {
      const shell = this.deps.remote.shellFor(host, caller.workspace);
      const command = login ? shell.login(placed.cwd, login) : shell.terminal(placed.cwd);
      const plan = await planDirectLaunch('ssh', sshTerminalArgs(host, command));
      this.deps.host.start({
        id,
        owner: caller.owner,
        file: plan.file,
        args: plan.args,
        cwd: this.deps.home,
        env: terminalEnv(await this.deps.env()),
        ...size,
        send: caller.send,
        remote: true,
      });
    } catch (err) {
      return { ok: false, message: `Could not start a terminal on ${host}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true, id, cwd: placed.cwd, shell: login?.argv[0] ?? 'ssh' };
  }

  /** A runner's sign-in on that machine: an account's folder is the one its daemon names, never one of this machine's. */
  private async remoteLogin(host: string, workspace: string, runner: string): Promise<{ ok: true; login: RemoteLogin } | { ok: false; message: string }> {
    const argv = remoteLoginArgv(runner);
    const none = { ok: false as const, message: `Ordewell has no login to run for ${runner}.` };
    if (!argv) return none;
    if (!isAccountRunnerId(runner)) return { ok: true, login: { argv } };
    const answer = await this.deps.remote.call(host, 'accounts.list', { workspace });
    const accounts: unknown = isRecord(answer.data) ? answer.data.accounts : undefined;
    const account = answer.ok && Array.isArray(accounts) ? accounts.find((entry: unknown) => isRecord(entry) && entry.runnerId === runner) : undefined;
    if (!isRecord(account) || typeof account.home !== 'string' || typeof account.homeVariable !== 'string') {
      return { ok: false, message: `No account ${runner} on ${host}.` };
    }
    return { ok: true, login: { argv, account: { variable: account.homeVariable, home: account.home } } };
  }

  /**
   * A coding agent's own login (ADR-0052): the argv core declares for it, run
   * directly rather than through a shell, in the window's checkout or, for the
   * launcher, in home. Every login flow is interactive, so the pty is the UI.
   */
  private async openLogin(caller: Caller, runner: string, repo: unknown, size: { cols: number; rows: number }, id: number): Promise<TerminalOpenResult> {
    const argv = runnerSignIn(runner)?.login;
    if (!argv || argv.length === 0) return { ok: false, message: `Ordewell has no login to run for ${runner}.` };
    // A runner account signs in under its own folder (ADR-0082), over whatever the directory's variables name.
    let account: Record<string, string>;
    try {
      account = accountEnv(runner);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }

    let cwd = this.deps.home;
    if (caller.workspace) {
      const placed = await placeTerminal(this.deps.placement, caller.workspace, repo, { kind: 'checkout' });
      if (!placed.ok) return placed;
      cwd = placed.cwd;
    }

    let plan;
    try {
      // This process has held its PATH since launch, and the agent may have been installed since.
      clearAugmentedPathCache();
      plan = await planDirectLaunch(argv[0], argv.slice(1));
    } catch (err) {
      return { ok: false, message: `Could not start ${argv[0]}: ${err instanceof Error ? err.message : String(err)}` };
    }
    // The directory's own variables choose the account a runner signs in to
    // (ADR-0016), exactly as its status probe and spawn do.
    let workspaceEnv: Record<string, string> = {};
    try {
      workspaceEnv = await workspaceEnvOf(cwd);
    } catch {
      // An unreadable environment is no reason to refuse the login.
    }
    try {
      this.deps.host.start({
        id,
        owner: caller.owner,
        file: plan.file,
        args: plan.args,
        cwd,
        // What any sign-in Ordewell starts gets of this app's environment, then the terminal's own.
        env: terminalEnv(childEnv('login terminal', { host: await this.deps.env(), workspace: workspaceEnv, launch: account, platform: this.deps.platform })),
        ...size,
        send: caller.send,
      });
    } catch (err) {
      return { ok: false, message: `Could not start ${argv[0]}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true, id, cwd, shell: argv[0] };
  }

  /**
   * The setup helper's ssh-keygen or ssh-copy-id, run directly so that the
   * passphrase and the password are typed into their own prompts. Main chose
   * the program, and hears how it ended before the page does.
   */
  private async openSetup(caller: Caller, size: { cols: number; rows: number }, id: number): Promise<TerminalOpenResult> {
    // It runs ssh-keygen and ssh-copy-id here, which a window on another machine may not start (M10).
    if (caller.host !== undefined) return { ok: false, message: 'The setup runs from a window on this computer.' };
    const step = await this.deps.setupStep?.(caller.owner);
    if (!step) return { ok: false, message: 'There is no setup to run.' };
    if (!step.ok) return step;
    const name = shellName(step.file);
    try {
      const plan = await planDirectLaunch(step.file, step.args);
      this.deps.host.start({
        id,
        owner: caller.owner,
        file: plan.file,
        args: plan.args,
        cwd: this.deps.home,
        env: terminalEnv(await this.deps.env()),
        ...size,
        send: (terminal, event) => {
          if (event.kind === 'exit') step.exited(event.exitCode, event.signal);
          caller.send(terminal, event);
        },
      });
    } catch (err) {
      return { ok: false, message: `Could not start ${name}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true, id, cwd: this.deps.home, shell: name };
  }

  write(caller: Caller, id: unknown, data: unknown): void {
    this.deps.host.write(caller.owner, id, data);
  }

  word(caller: Caller, id: unknown, direction: unknown): void {
    this.deps.host.word(caller.owner, id, direction);
  }

  resize(caller: Caller, id: unknown, cols: unknown, rows: unknown): void {
    this.deps.host.resize(caller.owner, id, cols, rows);
  }

  close(caller: Caller, id: unknown): void {
    this.deps.host.close(caller.owner, id);
  }
}
