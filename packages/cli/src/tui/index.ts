import { spawn } from 'child_process';
import { hostname, userInfo } from 'os';
import { resolve } from 'path';
import { activityTeller, assertWorkspaceExists, augmentedPath, claimDaemon, claimFirstRunFeedback, claimShareHint, createSkillsService, delegationOffered, childEnv, EnvConfig, loginEndOf, mintSessionId, planDirectLaunch, SettingsService, systemSsh, workspaceEnvOf, type Ssh } from '@ordewell/core';
import { ensureDaemonOwned, findFreePort, resolvePort, stopDaemon, tuiDaemonOutlives } from '../daemon';
import { daemonHasLiveRun, findLeftDaemon } from '../leftDaemon';
import { ApiClient } from '../apiClient';
import { askYesNo } from '../commands/shared';
import { flag, saveLastSession } from '../utils';
import { saveEnvVar, shellEnvValue } from '../utils/env';
import { createApp } from './app';
import { runEffect } from './effects';
import { followSessionList, pollSessionList } from './sessionListFollow';
import { registerSkillCommands } from './slash';
import { openTerminal, windowsInputNotice } from './terminal';
import { openRemoteFolder, parseRemoteArgs, remoteEffects, type RemoteFolderLink } from './remote';
import { cliVersion } from '../version';
import { startCliVersionCheck } from '../versionCheck';
import { openLink } from '../openLink';
import { carryOutUpdate, ownCommand, planUpdate, updateHint, type SelfUpdateDeps, type UpdatePlan } from '../selfUpdate';

/** Past the stop's own two-second check that the port's daemon is the one it means to signal. */
const DAEMON_STOP_GRACE_MS = 3000;

/** The one child-process seam a login needs, so a test drives it instead of starting an agent. */
export type LoginSpawn = typeof spawn;

/**
 * Run a runner's login command on this tty and settle when it exits. A missing
 * binary rejects, because nothing was started; a non-zero exit is an answer.
 * The launch plan is the same one every other agent spawn uses, so a Windows
 * `.cmd`/`.ps1` shim that `planDirectLaunch` knows how to start does not fail
 * here with an ENOENT the probe never reported.
 */
async function runLogin(
  start: LoginSpawn,
  command: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const plan = await planDirectLaunch(command[0], command.slice(1));
  return new Promise((resolve, reject) => {
    const child = start(plan.file, plan.args, {
      stdio: 'inherit',
      cwd,
      env,
      ...(plan.verbatim ? { windowsVerbatimArguments: true } : {}),
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

export interface HandleTuiOptions {
  /** Injected so a test drives the login without starting a real coding agent. */
  spawn?: LoginSpawn;
  /** Injected so a test drives `/update` without updating this machine's Ordewell. */
  selfUpdate?: SelfUpdateDeps;
  /** Injected so a test connects without a second machine; the system's `ssh` otherwise. */
  ssh?: Ssh;
}

/** The connection `--ssh` asks for, or none; a refusal or a failure is printed and ends the process. */
async function connectIfRemote(subArgs: string[], ssh: Ssh | undefined): Promise<RemoteFolderLink | undefined> {
  const parsed = parseRemoteArgs(subArgs);
  if (parsed.ok && !parsed.remote) return undefined;
  const opened = parsed.ok
    ? await openRemoteFolder(parsed.remote!, { ssh: ssh ?? systemSsh(), appVersion: cliVersion(), say: (line) => console.log(line), confirm: askYesNo })
    : parsed;
  if (opened.ok) return opened.link;
  console.error(opened.message);
  process.exit(1);
}

function localWorkspace(subArgs: string[]): string {
  // Resolved once: the daemon is started with this as its cwd, so a relative
  // `--workspace` sent on every request would be resolved again against it.
  const workspace = resolve(flag(subArgs, '--workspace') || process.cwd());
  try {
    assertWorkspaceExists(workspace);
  } catch {
    // A shell whose own cwd was deleted still reports the stale path here —
    // `process.cwd()` returns a string, not a live handle — so this is the
    // one place that catches it before it turns into a pile of unrelated
    // ENOENTs from every tool the TUI tries to use.
    console.error(
      `Workspace "${workspace}" does not exist.\n\n` +
      `cd into a directory that exists, or pass --workspace <path> naming one that does.`,
    );
    process.exit(1);
  }
  return workspace;
}

function userName(): string {
  try {
    return userInfo().username;
  } catch {
    return '';
  }
}

/**
 * What happens to the daemon as the TUI goes. `default` is the answer nobody
 * was there to give: a live run is kept (ADR-0084 M7).
 */
type Leaving = 'stop' | 'keep' | 'default' | 'hangup';

/**
 * `ordewell tui` — the full-screen terminal client. By default each launch
 * gets its own private daemon, so two terminals never share a session list,
 * unless an earlier one left its daemon running in this folder: that one is
 * rejoined.
 * Pass `--port`/`ORDEWELL_PORT` to instead drive the well-known daemon other
 * CLI invocations use, so a plan started here can be picked up from another
 * terminal. (The VS Code extension runs core's `Session` in-process; a plan
 * travels between it and the terminal through the saved-session store, not the
 * daemon.)
 * With `--ssh <host> [path]` it drives that machine's shared daemon instead,
 * which it leaves running (ADR-0084).
 */
export async function handleTui(subArgs: string[], options: HandleTuiOptions = {}): Promise<void> {
  if (!process.stdin.isTTY) {
    console.error('The TUI needs an interactive terminal. Use `ordewell plan` for scripted runs.');
    process.exit(1);
  }

  // `--ssh` drives a folder on another machine through its shared daemon
  // (ADR-0084): nothing below starts, stops or reads anything of one here.
  const link = await connectIfRemote(subArgs, options.ssh);
  // Whatever ends this process, the forward's `ssh` must not outlive it.
  if (link) process.once('exit', () => link.close());
  const workspace = link ? link.workspace : localWorkspace(subArgs);

  // Two `tui` instances that both defaulted to DEFAULT_PORT would share one
  // daemon's process-wide session map, so a task added in one shows up live
  // in the other. Each unflagged launch instead gets its own daemon on a
  // free port, private by construction; `--port`/`ORDEWELL_PORT` opts back
  // into the shared daemon (e.g. to pick up a plan from another CLI or TUI).
  const explicitPort = flag(subArgs, '--port') || process.env.ORDEWELL_PORT;
  // Whether this TUI's daemon keeps its run going without it (ADR-0084 M7).
  const outlives = !link && tuiDaemonOutlives();
  let port: number;
  let startedHere = false;
  let left: Awaited<ReturnType<typeof findLeftDaemon>> = null;
  if (link) {
    port = link.port;
  } else {
    const found = outlives ? await findLeftDaemon(workspace).catch(() => null) : null;
    const wanted = explicitPort ? resolvePort(subArgs) : undefined;
    left = found && (wanted === undefined || wanted === found.port) ? found : null;
    // Claimed before anything else is asked of it: unclaimed, it may go as idle.
    // Refused, another TUI that found it too has it, and this one starts its own.
    if (left && !claimDaemon(left.port, process.pid)) left = null;
    const targetPort = left?.port ?? wanted ?? await findFreePort();
    ({ port, owned: startedHere } = await ensureDaemonOwned(targetPort, { tui: true, cwd: workspace }));
  }
  // Not const: a daemon we did not start can die and be replaced by one we
  // did. Only the one we started, or rejoined as ours, may be stopped on the
  // way out.
  let owned = startedHere || left !== null;
  const api = link ? new ApiClient(port, workspace, 'tui', link.daemon) : new ApiClient(port, workspace, 'tui');
  // The other machine's daemon says what its own settings are.
  const there = link ? await api.getSettings().catch(() => undefined) : undefined;

  // Skills become slash commands for this run: completions, Tab, and dispatch
  // all read from the one registry in slash.ts (registerSkillCommands).
  const discoveredSkills = link
    ? await api.listSkills().then((answer) => answer.skills, () => [])
    : createSkillsService(workspace, new EnvConfig().workspaceRepos).listSkills();
  registerSkillCommands(discoveredSkills);
  // A user-only skill is still attachable by hand, so no userInvocable filter.
  const taskSkills = discoveredSkills
    .filter((s) => s.appliesTo === 'task')
    .map((s) => ({ name: s.name, description: s.description }));

  // eslint-disable-next-line prefer-const
  let terminal: ReturnType<typeof openTerminal> | undefined;
  // While a login's child runs it owns the tty, and the Ctrl-C that cancels the
  // login is the child's too: the parent must not exit on it.
  let loginRunning = false;
  const spawnLogin = options.spawn ?? spawn;
  // Set once the TUI is on its way out, by a quit or by `/update`; nothing
  // after that may start a daemon again.
  let exiting = false;
  // While `/update` runs it owns the tty, and its Ctrl-C is its own, as a login's is.
  let updating = false;
  const selfUpdate = options.selfUpdate ?? {};
  let updatePlan: UpdatePlan | undefined;

  // On unless explicitly refused. It used to be opt-in, but the opt-in was
  // persisted per workspace (`.env`), so the wheel died again in every other
  // project — a setting nobody can keep track of. `/mouse off` still hands the
  // mouse back for drag-select, and this env var makes that stick.
  const mouseCapture = process.env.ORDEWELL_TUI_MOUSE !== 'false' && process.env.ORDEWELL_TUI_MOUSE !== '0';

  // Started once the daemon is up, with nothing awaited between here and
  // `createApp`: the notice is synchronous and lands in the first frame. The
  // update line comes at once for a newer version an earlier ping remembered,
  // and on every start while it is newer (ADR-0048), or with a later ping. The
  // transcript line waits for the app to start, so the transcript it lands in
  // is the one shown; the version itself seeds the first frame, so the status
  // row's indicator is there from the start, and a later ping's answer
  // reaches it as an action.
  let versionCheckNotice = '';
  let appStarted = false;
  let startupUpdateLine: string | undefined;
  // Assigned in a callback, which narrowing cannot see.
  let knownUpdate = null as { latest: string; line: string } | null;
  startCliVersionCheck(
    {
      onNotice: (text) => { versionCheckNotice = text; },
      onUpdate: (line, latest) => {
        if (appStarted) {
          app.dispatch({ type: 'updateKnown', latest, line });
          app.dispatch({ type: 'notice', message: line });
        } else {
          knownUpdate = { latest, line };
          startupUpdateLine = line;
        }
      },
    },
    { howToUpdate: updateHint(link ? 'quit and run `ordewell update`' : 'type /update', selfUpdate) },
    selfUpdate,
  );

  const settings = new SettingsService();
  // A pin made on another surface, heard with no session's socket open. The
  // files are on the other machine for a remote TUI, so its open picker reads
  // its list again on a timer instead.
  const sessionList = link ? undefined : followSessionList(workspace, (action) => app.dispatch(action));
  const sessionListPoll = link ? pollSessionList((action) => app.dispatch(action)) : undefined;
  const app = createApp({
    // The level the daemon plans with: the saved one, unless the environment overrides it (ADR-0030).
    // The run settings are seeded from the same file because the first frame is
    // drawn before the daemon answers, and the welcome's autorun line is only
    // truthful once they are known. That holds only for a daemon this process
    // spawned, which inherits its settings path; an attached one may read a
    // different file (ORDEWELL_SETTINGS_PATH), and nothing it reports names that
    // file, so the welcome stays silent until its own settings arrive.
    initial: {
      workspace,
      autonomous: link ? there?.autonomousMode ?? false : settings.autonomousMode(),
      plannerEnvOverride: link ? '' : shellEnvValue('AI_PROVIDER') ?? '',
      customEndpoint: link ? '' : new EnvConfig().openaiCompatibleBaseUrl,
      ...(startedHere ? { runSettings: settings.getRunSettings(), runSettingsKnown: true } : {}),
      ...(there?.run ? { runSettings: there.run, runSettingsKnown: true } : {}),
      // A daemon this process spawned runs under its environment; any other, local
      // or remote, offers nothing until it says so (ADR-0055 D21).
      delegationOffered: startedHere ? delegationOffered() : there?.delegationOffered === true,
      remoteHost: link?.host ?? '',
      demoCommand: `${ownCommand(selfUpdate)} demo`,
      reachedAs: { platform: process.platform, user: userName(), hostname: hostname(), port },
      mouseCapture,
      taskSkills,
      versionCheckNotice,
      knownUpdate,
      quitAsks: link ? false : outlives ? 'keep' : 'stop',
    },
    draw: (frame) => terminal?.draw(frame),
    perform: (effect) =>
      runEffect(effect, {
        api,
        workspace,
        port,
        dispatch: (action) => app.dispatch(action),
        newSessionId: () => mintSessionId(),
        setEnvVar: saveEnvVar,
        saveAutonomy: (enabled) => {
          const settings = new SettingsService();
          settings.setAutonomousMode(enabled);
          return { overridden: settings.autonomousModeOverridden() };
        },
        setMouseCapture: (enabled) => terminal?.setMouse(enabled),
        // A login is the one effect that needs the tty itself: the runner's own
        // command prompts for credentials, and nothing here may read or keep
        // them. The workspace env is resolved before the hand-over so a slow
        // direnv does not leave the user looking at a blank screen; then
        // suspend so the child owns every byte, and resume in a `finally` so a
        // missing binary or a throw cannot leave the alt screen and raw mode
        // behind.
        login: async (command, accountEnv) => {
          let handedOver = false;
          try {
            // The same PATH the probe and the planner spawn with, so a runner
            // found in ~/.local/bin can also run its login here.
            // An account's folder goes over the workspace's own variables (ADR-0082 A5), and a
            // provider key Ordewell saved stays out, as from a probe.
            const env = childEnv('login terminal', { host: process.env, workspace: await workspaceEnvOf(workspace, { root: workspace }), launch: accountEnv, path: await augmentedPath() });
            loginRunning = true;
            handedOver = true;
            terminal?.suspend();
            const { code, signal } = await runLogin(spawnLogin, command, workspace, env);
            // How it ended, for core's sign-in wait to word; never the verdict itself.
            return loginEndOf(code, signal);
          } catch (err) {
            // Nothing ran: no wait to word, so the effect fails with the reason.
            throw new Error(`Could not run ${command[0]}: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            loginRunning = false;
            if (handedOver) {
              terminal?.resume();
              if (terminal) app.dispatch({ type: 'resize', ...terminal.size() });
            }
          }
        },
        // The alt screen is up with the cursor hidden, so an OSC 52 write shows
        // nothing — the terminal reads it and answers by taking the clipboard.
        writeTerminal: (data) => process.stdout.write(data),
        reviveDaemon: async () => {
          // A stream the stop cut off asks for a daemon again: on the way out,
          // a fresh one would only outlive the TUI, or run beside an update.
          if (exiting) return false;
          // `quiet`, because this runs with the full-screen frame on the
          // terminal — the usual "Starting daemon..." lines would be painted
          // into it.
          const { owned: freshlyOwned } = await ensureDaemonOwned(port, { tui: true, quiet: true, cwd: workspace });
          if (freshlyOwned) owned = true;
          return true;
        },
        exit: () => quit(),
        // A daemon this TUI did not start goes on without it either way.
        hasLiveRun: async () => owned && daemonHasLiveRun(port),
        // A TUI has a person at its keyboard, or it would not have started;
        // piped output is still no place for the notice (ADR-0075).
        claimFirstRunFeedback: () => claimFirstRunFeedback({ interactive: process.stdin.isTTY === true && process.stdout.isTTY === true }),
        claimShareHint: (workspace) => claimShareHint({ workspace, interactive: process.stdin.isTTY === true && process.stdout.isTTY === true }),
        claimSubplannerNote: async (runners) => process.stdin.isTTY === true && process.stdout.isTTY === true && api.claimSubplannerNote(runners),
        openLink: (url) => openLink(url),
        ...(sessionList ? { followSessionList: () => sessionList.ensure() } : {}),
        ...(sessionListPoll ? { sessionListRead: () => sessionListPoll.ensure() } : {}),
        update: {
          plan: () => {
            updatePlan = planUpdate(selfUpdate);
            return updatePlan.kind === 'run' ? { kind: 'run', shown: updatePlan.shown } : updatePlan;
          },
          run: runSelfUpdate,
        },
        ...(link ? remoteEffects(link, api, saveEnvVar) : {}),
      }),
    onExit: () => quit(),
    // The same pointer `ordewell plan` leaves, so `ordewell merge`,
    // The one-shot commands act on the session this
    // TUI is showing instead of saying there is none.
    onSessionChange: (sessionId, state) => {
      // The pointer is a file in the workspace, which is on the other machine.
      if (link) return;
      try {
        saveLastSession(sessionId, state.goal, state.runners.filter((r) => r.enabled).map((r) => r.id), workspace);
      } catch {
        /* a read-only workspace only costs the CLI its default */
      }
    },
  });

  const used = activityTeller(() => api.noteActive());
  terminal = openTerminal({
    mouse: mouseCapture,
    onKey: (key) => {
      used();
      app.dispatch({ type: 'key', key });
    },
    onFocus: () => app.dispatch({ type: 'windowFocused' }),
    onResize: (rows, cols) => app.dispatch({ type: 'resize', rows, cols }),
    onRepaint: () => {
      if (terminal) app.dispatch({ type: 'resize', ...terminal.size() });
    },
  });

  // The runners and the allowlist are saved in a file the extension host and
  // other TUIs write too; without this a toggle made there would flag tasks
  // here, and tick the pickers, against the old list until the next /refresh.
  // This machine's file says nothing of another's settings.
  const watchingSettings = link ? undefined : settings.watch(() => app.dispatch({ type: 'sharedSettingsChanged' }));

  const { rows, cols } = terminal.size();
  app.dispatch({ type: 'resize', rows, cols });
  app.start();
  appStarted = true;
  if (left) app.dispatch({ type: 'rejoin', sessionId: left.sessionId });
  link?.onDrop((message) => app.dispatch({ type: 'notice', message }));
  // Again, though `initial` carried it: an answer that came between `createApp`
  // and here would otherwise reach neither.
  if (knownUpdate) app.dispatch({ type: 'updateKnown', ...knownUpdate });
  if (startupUpdateLine) app.dispatch({ type: 'notice', message: startupUpdateLine });
  const inputNotice = windowsInputNotice();
  if (inputNotice) app.dispatch({ type: 'notice', message: inputNotice });

  function quit(): void {
    shutdown(0, app.getState().keepRunOnExit ? 'keep' : 'stop');
  }

  // A daemon that is stopped abandons its tasks mid-flight, not reconciled;
  // the next launch respawns a fresh one and reloads the saved plan, which
  // fails any still-'in_progress' task as interrupted, so the inbox lists it
  // and a retry or Execute reruns it from scratch. One that is kept finishes
  // its run and then goes by itself.
  // The stop is awaited: exiting in the same tick abandons it before its first
  // request. A daemon that does not answer only gets the grace below, and a
  // second signal while it is out exits at once.
  function shutdown(code: number, how: Leaving): void {
    if (exiting) return process.exit(code);
    leaveTerminal();
    // The server over there is never this TUI's to stop (ADR-0084 M4).
    if (link && how !== 'hangup') console.log(`Disconnected from ${link.host}. Ordewell keeps running there.`);
    // A terminal that went away always keeps the run, and has no one to tell.
    if (!owned || (outlives && how === 'hangup')) return process.exit(code);
    void leaveDaemon(how).then(() => process.exit(code));
  }

  async function leaveDaemon(how: Leaving): Promise<void> {
    const keep = outlives && (how === 'keep' || (how === 'default' && await daemonHasLiveRun(port)));
    if (!keep) return stopOwnedDaemon();
    console.log('The run keeps going in the background. Run `ordewell tui` in this folder to see it again.');
  }

  function leaveTerminal(): void {
    exiting = true;
    watchingSettings?.dispose();
    sessionList?.dispose();
    sessionListPoll?.dispose();
    link?.close();
    terminal?.close();
  }

  /** Settles once the daemon this TUI started has stopped, or the grace is out. */
  function stopOwnedDaemon(): Promise<void> {
    return new Promise((done) => {
      const grace = setTimeout(done, DAEMON_STOP_GRACE_MS);
      void stopDaemon(port).catch(() => {}).finally(() => {
        clearTimeout(grace);
        done();
      });
    });
  }

  /**
   * `/update`, once confirmed: the TUI gives the terminal to the update and
   * exits with its status rather than carry on as the old version over files
   * the update replaced. The daemon it started stops first, since the update
   * may replace the files that daemon runs from; the reducer has already
   * refused while a run or a planner turn needed it.
   */
  async function runSelfUpdate(): Promise<void> {
    const plan = updatePlan;
    if (!plan || exiting) return;
    updating = true;
    leaveTerminal();
    if (owned) await stopOwnedDaemon();
    const status = await carryOutUpdate(plan, selfUpdate);
    (selfUpdate.say ?? ((line: string) => console.log(line)))(status === 0 && plan.kind === 'run'
      ? 'Start ordewell again to use the new version.'
      : 'Start ordewell again to carry on with this version.');
    process.exit(status);
  }

  // Restore the terminal even if something below us throws, the shell kills
  // us, or the terminal itself closes (SIGHUP). None of these is a person
  // choosing to stop a run.
  process.on('SIGINT', () => {
    // A login's Ctrl-C is the child's: the tty sent it to the whole foreground
    // group, and quitting here would take the TUI down with a login the user
    // only meant to cancel. The child exits and `/login` resumes the screen.
    // An update's Ctrl-C is its own the same way, and the TUI exits with its status.
    if (loginRunning || updating) return;
    shutdown(0, 'default');
  });
  process.on('SIGTERM', () => shutdown(0, 'default'));
  process.on('SIGHUP', () => shutdown(0, 'hangup'));
  // Ctrl-Z then `fg`: the shell had the terminal in between and handed back a
  // plain one — main screen, cursor shown, none of our modes, and in particular
  // no mouse tracking, which is why the wheel died until `/mouse` was toggled.
  // `reset()` owns the escapes; this only has to ask for them and repaint.
  process.on('SIGCONT', () => {
    terminal?.reset();
    const { rows: r, cols: c } = terminal?.size() ?? { rows: 24, cols: 80 };
    app.dispatch({ type: 'resize', rows: r, cols: c });
  });
  process.on('uncaughtException', (err) => {
    // Printed on the alternate screen the message would be wiped by the
    // ALT_SCREEN_OFF that close() sends; leave the screen first.
    terminal?.close();
    console.error(`Fatal: ${err.message}`);
    shutdown(1, 'default');
  });

  // Hold the process open; the key listener drives everything from here.
  await new Promise<never>(() => {});
}
