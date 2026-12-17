import type * as vscode from 'vscode';
import { accountEnv, describeSignInOutcome, describeSignInWays, inProcessProvider, isAccountRunnerId, providerRunnerLoginNote, runnerForProvider, runnerSignInChecks, TERMINAL_UI_SIGN_IN, waitForSignIn, withAccountEnv, withPath, workspaceEnvOf, type INotification, type LaunchDeps, type LoginEnd, type ModelResolver, type PlannerBackendId, type RunnerInstallation, type RunnerRegistry, type SignInOutcome } from '@ordewell/core';
import type { HostToWebview } from '@ordewell/ui/protocol';
import { buildLoginTerminal, resolveLoginLaunch, type LoginTerminal } from './loginTerminal';

const TERMINAL_FAILED_MESSAGE = 'The login terminal could not be opened.';
const TERMINAL_LOST_MESSAGE = 'The login terminal stopped before sign-in finished.';
const PROBE_FAILED_MESSAGE = "The sign-in could not be checked: the agent's status probe failed.";

export interface PlannerLoginDeps {
  runnerInstallation: Pick<RunnerInstallation, 'runnerUsability' | 'refresh' | 'recheck'>;
  /** The workspace's catalog, whose ACP handshake rechecks an agent with no status command (ADR-0052). */
  modelResolver?: Pick<ModelResolver, 'rediscoverRunner'>;
  /** Only to name the agent and refuse an id the host does not know. */
  runnerRegistry: Pick<RunnerRegistry, 'getManifest'>;
  config: { readonly aiProvider: PlannerBackendId };
  workspaceRoot: () => string;
  /**
   * The workspace's own variables (ADR-0016), for the terminal the login runs
   * in. Injectable so a test needs no `.envrc` on disk.
   */
  env?: (root: string) => Promise<Record<string, string>>;
  /** Push the fresh planner list, so the pill and the empty state redraw without the flag. */
  sendState: () => Promise<void>;
  post: (msg: HostToWebview) => void;
  notifications: Pick<INotification, 'info' | 'warn'>;
  /** The terminal to run the login in, and the word that the user closed it. */
  window: Pick<typeof vscode.window, 'createTerminal' | 'onDidCloseTerminal'>;
  /** Awaited between polls; injectable so tests never wait real seconds. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock the timeout is measured against; injectable with `sleep`. */
  now?: () => number;
  /** The poll interval and the budget, each overridable by a test. */
  pollMs?: number;
  timeoutMs?: number;
  /** The host OS, which picks how the login is started; a test pins either from any host. */
  platform?: NodeJS.Platform;
  /**
   * How the agent's file is found, as its probe and spawn find it; a test
   * points it at stand-ins. Off Windows, `exists` is whether a file may be run.
   */
  launch?: Omit<LaunchDeps, 'platform'>;
  /**
   * Root for the login wrapper's status dir, which a test pins to observe that
   * every attempt cleans up after itself. Defaults to `os.tmpdir()`.
   */
  loginTempRoot?: () => string;
  log?: (msg: string) => void;
}

/**
 * Sign a coding agent in from the chat (ADR-0009): run the runner's own login
 * in an integrated terminal, because every one of them is interactive — a
 * browser, a device code, a pasted one — and none can run in the extension
 * host's stdio.
 *
 * The login belongs to an agent, not to the planner choice: a named runner is
 * signed in without switching to it, and no path writes `config.aiProvider`.
 * The wait is core's {@link waitForSignIn}, as on every host: only fresh
 * evidence decides it worked, the agent's status command while it runs, then
 * its recheck once the login exits 0. Five minutes without an end closes the
 * login, and every end other than a confirmed sign-in is a failure the surface
 * shows inline, never a silent success.
 *
 * A wrapper shell runs the login and holds the terminal open after a failure,
 * so the error stays on screen, and writes the real exit code to a status file
 * the host reads — VS Code sets no exitStatus while that shell is held open.
 */
export async function loginPlanner(deps: PlannerLoginDeps, runnerId?: string): Promise<void> {
  const runner = runnerId ?? runnerForProvider(deps.config.aiProvider) ?? undefined;
  // A webview names a runner in free text: only one the registry holds is a
  // login Ordewell may run.
  const manifest = runner === undefined ? undefined : deps.runnerRegistry.getManifest(runner);
  if (!runner || !manifest) {
    // A planner setting or a stale button can still name a removed account:
    // say which, since its start says the same (ADR-0082).
    if (runner && isAccountRunnerId(runner)) {
      const message = missingAccount(runner);
      deps.post({ type: 'plannerLoginEnded', ok: false, message });
      deps.notifications.info(message);
      return;
    }
    if (runnerId !== undefined) {
      deps.log?.(`Ignored a login for the unknown coding agent "${runnerId}".`);
      return;
    }
    // The active planner is a vendor: `/login` has nothing to hand a terminal.
    const message = 'The active planner is not a coding agent; there is no login to run.';
    deps.post({ type: 'plannerLoginEnded', ok: false, message });
    deps.notifications.info(message);
    return;
  }

  const label = manifest.displayName;
  let usability: Awaited<ReturnType<PlannerLoginDeps['runnerInstallation']['runnerUsability']>>;
  try {
    usability = await deps.runnerInstallation.runnerUsability(runner);
  } catch (err) {
    // A webview clears its pending button only on `plannerLoginEnded`; a throw
    // here would leave it waiting until a reload.
    deps.log?.(`The ${label} status probe failed before login: ${err instanceof Error ? err.message : String(err)}`);
    deps.post({ type: 'plannerLoginEnded', runner, ok: false, message: PROBE_FAILED_MESSAGE });
    deps.notifications.warn(`Ordewell could not check the ${label} login. ${PROBE_FAILED_MESSAGE}`);
    return;
  }
  if (!usability.usable) {
    // The CLI exists but cannot be spawned (a Windows `.cmd` shim, for one).
    // Saying it has no login would be false: the reason is the real answer.
    const message = usability.reason ?? `${label} is not usable.`;
    deps.post({ type: 'plannerLoginEnded', runner, ok: false, message });
    deps.notifications.info(message);
    return;
  }
  // A provider runner is signed in by the key that lists it (ADR-0070), so the way to change it is the key.
  const provider = inProcessProvider(manifest);
  if (provider) {
    const message = providerRunnerLoginNote(provider);
    deps.post({ type: 'plannerLoginEnded', runner, ok: false, message });
    deps.notifications.info(message);
    return;
  }
  const command = usability.auth?.loginCommand ?? [];
  if (command.length === 0) {
    // Nothing to run: say so, with the ways in it does have, as the terminal
    // UI's /login does (ADR-0052), and still close the surface's pending state.
    const ways = usability.auth?.signIn ? describeSignInWays(usability.auth.signIn, TERMINAL_UI_SIGN_IN) : '';
    const message = ways ? `${label} has no login Ordewell can run. ${ways}` : `Ordewell has no login for ${label}.`;
    deps.post({ type: 'plannerLoginEnded', runner, ok: false, message });
    deps.notifications.info(message);
    return;
  }

  const root = deps.workspaceRoot();
  const platform = deps.platform ?? process.platform;
  let launch;
  try {
    launch = await resolveLoginLaunch(command, platform, deps.launch ?? {});
  } catch (err) {
    // Not found, or a Windows shim that cannot carry the arguments: nothing
    // started, so the reason is the answer. Only its first line: the rest
    // lists every PATH folder searched, which is the log's to keep.
    const why = err instanceof Error ? err.message : String(err);
    deps.log?.(`Could not start the ${label} login: ${why}`);
    const message = `The ${label} login could not be started. ${why.split('\n')[0]}`;
    deps.post({ type: 'plannerLoginEnded', runner, ok: false, message });
    deps.notifications.warn(message);
    return;
  }
  deps.log?.(`Login launch: runner=${runner} platform=${platform}`);

  // The wrapper owns a status file for the login's real exit code and holds the
  // terminal open after a failure. Allocate it before the terminal exists, and
  // clean it up on every path below.
  let loginTerminal: LoginTerminal;
  try {
    loginTerminal = buildLoginTerminal(launch, {
      runner,
      label,
      name: `${label} login`,
      cwd: root,
      // The agent's own account is chosen by the workspace environment
      // (ADR-0016), so the login must see the same one a spawn would, on the
      // PATH its file was found on: an agent run by `env node` finds that too.
      // A runner account's folder goes over that, as on its spawns (ADR-0082).
      env: withPath({}, launch.PATH, withAccountEnv(manifest, await (deps.env ? deps.env(root) : workspaceEnvOf(root, { root })))) as Record<string, string>,
      platform,
      ...(deps.launch?.comSpec ? { comSpec: deps.launch.comSpec } : {}),
      ...(deps.loginTempRoot ? { tempRoot: deps.loginTempRoot } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
  } catch (err) {
    // Nothing started: the status file or the Windows wrapper could not be made.
    deps.log?.(`Could not prepare the ${label} login terminal: ${err instanceof Error ? err.message : String(err)}`);
    deps.post({ type: 'plannerLoginEnded', runner, ok: false, message: TERMINAL_FAILED_MESSAGE });
    deps.notifications.info(`Could not open a terminal to sign in to ${label}.`);
    return;
  }

  let terminal: vscode.Terminal;
  try {
    terminal = deps.window.createTerminal(loginTerminal.options);
  } catch (err) {
    loginTerminal.cleanup();
    // The one failure the row cannot explain by itself: nothing opened to run
    // the login in, so the reason is the host's to say.
    deps.log?.(`Could not open a ${label} login terminal: ${err instanceof Error ? err.message : String(err)}`);
    deps.post({ type: 'plannerLoginEnded', runner, ok: false, message: TERMINAL_FAILED_MESSAGE });
    deps.notifications.info(`Could not open a terminal to sign in to ${label}.`);
    return;
  }
  let closed = false;
  let hostDone = false;
  let closedNow: (end: LoginEnd) => void = () => {};
  const closedEnd = new Promise<LoginEnd>((resolve) => { closedNow = resolve; });
  // The login's real exit is read from the wrapper's status file; the terminal's
  // own exitStatus is a fallback for a wrapper that ended on its own (success),
  // and `closed` for a terminal the person closed.
  const loginEnd = (): LoginEnd | undefined => {
    const code = loginTerminal.exitCode() ?? terminal.exitStatus?.code;
    if (code !== undefined) return { kind: 'exited', code };
    return closed || terminal.exitStatus !== undefined ? { kind: 'closed' } : undefined;
  };
  // VS Code fires terminal close events asynchronously, so this listener is
  // fully assigned before the callback that disposes it can ever run.
  const closedListener = deps.window.onDidCloseTerminal((t) => {
    if (t !== terminal) return;
    closed = true;
    closedNow(loginEnd() ?? { kind: 'closed' });
    // Once the host has read the verdict, a close that arrives later — the
    // person dismissing a held-open failed login — removes the status dir.
    // Not before: deleting it mid-wait would hide the exit code (or, on
    // Windows, a batch file cmd.exe still has open).
    if (hostDone && loginTerminal.cleanup()) closedListener.dispose();
  });

  const installation = deps.runnerInstallation;
  const checks = runnerSignInChecks(runner, {
    installation: { refresh: () => installation.refresh(), recheck: (r) => installation.recheck(r), runnerUsability: (r) => installation.runnerUsability(r) },
    ...(deps.modelResolver ? { resolver: deps.modelResolver } : {}),
    manifests: deps.runnerRegistry,
  });
  const failed = (what: string) => (err: unknown): never => {
    deps.log?.(`The ${label} ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  };
  let rechecked = false;

  let outcome: SignInOutcome | undefined;
  try {
    // In view and focused: the login's prompts, device code or browser link
    // are the user's to read and answer.
    terminal.show();
    const { signedIn } = checks;
    outcome = await waitForSignIn({
      ended: closedEnd,
      // The status file has no event: it is read before every look.
      hasEnded: loginEnd,
      // A probe that fails while the login runs is no answer: the next look asks again.
      ...(signedIn ? { signedIn: () => signedIn().catch(failed('status probe during login')) } : {}),
      recheck: async () => {
        const verdict = await checks.recheck().catch(failed('recheck after login'));
        rechecked = true;
        return verdict;
      },
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    });
    const end = loginEnd();
    if (end) deps.log?.(`Login exit: runner=${runner} code=${end.kind === 'exited' ? end.code : 'unknown'}`);
    // A login left waiting is ended with its terminal, so nothing outlives
    // the attempt that started it.
    if (outcome.kind === 'timed-out') terminal.dispose();
  } catch (err) {
    // A terminal disposed between create and show must still end the attempt:
    // the webview clears its pending button only on `plannerLoginEnded`, and
    // would leave it disabled until a reload.
    deps.log?.(`The ${label} login terminal failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    hostDone = true;
    // Clean up only after the status verdict has been read. A failed cleanup
    // (Windows still holding the batch file) leaves the close listener to retry.
    if (loginTerminal.cleanup()) closedListener.dispose();
  }

  if (outcome?.kind === 'signed-in') {
    // The probe cached its verdict; the login just changed it.
    deps.runnerInstallation.refresh();
    await pushState(deps, `Planner state refresh after signing in to ${label}`);
    deps.post({ type: 'plannerLoginEnded', runner, ok: true });
    deps.notifications.info(describeSignInOutcome(outcome, { runner, label }));
    return;
  }
  // What the recheck recorded changed what both roles show, signed in or not.
  if (rechecked) await pushState(deps, `Planner state refresh after the ${label} recheck`);
  const message = outcome ? describeSignInOutcome(outcome, { runner, label, syntax: TERMINAL_UI_SIGN_IN }) : TERMINAL_LOST_MESSAGE;
  deps.post({ type: 'plannerLoginEnded', runner, ok: false, message });
  deps.notifications.warn(`Ordewell could not confirm the ${label} login. ${message}`);
}

/** Core's own words for an account's runner this machine holds no account for. */
function missingAccount(runnerId: string): string {
  try {
    accountEnv(runnerId);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return `No runner is registered for "${runnerId}".`;
}

/**
 * Push the fresh planner list. A failure is logged only: the login's verdict
 * stands, and the next state push redraws the pill.
 */
async function pushState(deps: PlannerLoginDeps, what: string): Promise<void> {
  try {
    await deps.sendState();
  } catch (err) {
    deps.log?.(`${what} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
