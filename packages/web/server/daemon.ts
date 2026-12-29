import { createApp, attachWsHandler } from './app';
import { createRequestListener } from './nodeAdapter';
import { OrchestratorPool } from './pool/orchestratorPool';
import { exitWhenIdle } from './idleExit';
import { startRelayLink } from './phone/start';
import { createServer } from 'http';
import { mkdirSync, unlinkSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { clearDaemonToken, daemonClaimedBy, ensureSealKey, gitConfigsSettled, globalEnvFile, mintDaemonToken, moveAutonomyToSettings, processAlive, processLeaseHost, releaseDaemonClaim, StructuredRunner, type LeaseHostKind } from '@ordewell/core';
import { loadSavedCredentials, loadSavedPlannerChoice, loadSavedSettings } from './utils/savedCredentials';

/** A few git calls: past this something holds them, and the shutdown goes on. */
const CONFIG_WAIT_MS = 3_000;

/**
 * What another host's refusal names this one as, and the surface its planner
 * is told its user has (ADR-0049). Only a TUI starts a daemon it watches, as
 * its private one; the desktop app marks the one it forks.
 */
export function daemonHostKind(args: readonly string[], port: number): LeaseHostKind {
  const watchParentIdx = args.indexOf('--watch-parent');
  const ownerPid = watchParentIdx !== -1 ? parseInt(args[watchParentIdx + 1], 10) : undefined;
  return {
    kind: 'daemon',
    port,
    ...(ownerPid ? { ownerPid } : {}),
    ...(args.includes('--desktop-app') ? { app: 'desktop' as const } : {}),
  };
}

/**
 * What the daemon reads from `~/.ordewell/.env`, loaded into its own
 * environment before anything reads a setting. A daemon the desktop app forks
 * inherited the app's environment, which never loaded the file: the CLI loads
 * it for a daemon it starts (ADR-0087).
 */
export function loadDaemonEnv(): void {
  // First, as the CLI runs it: a level left in the file would load as an
  // environment override and hide every later Settings change.
  try {
    moveAutonomyToSettings();
  } catch (err) {
    console.error(`[web] could not move the autonomy level out of ${globalEnvFile()}: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Saved keys, and the planner the user saved: without it the desktop's
  // daemon plans with the detected default, and every settings read waits on
  // that detection as if none were named.
  loadSavedCredentials();
  loadSavedPlannerChoice();
  // Then every other line, past the keys those two own.
  loadSavedSettings();
}

/**
 * The daemon: the API server the CLI, the TUI and the desktop app drive over
 * 127.0.0.1. `main.ts` runs it with its own argv; the standalone CLI binary
 * runs it in-process as `ordewell __daemon ...`, having no server file to
 * spawn (ADR-0065). It owns the process from here on: its signal handlers end it.
 */
export function runDaemon(args: string[]): void {
  // Before anything makes Ordewell's folder (the pool's machine id does): the seal key's time is then the first run's.
  ensureSealKey();
  let port = 3742;

  const portIdx = args.indexOf('--port');
  if (portIdx !== -1 && args[portIdx + 1]) {
    port = parseInt(args[portIdx + 1], 10) || 3742;
  }

  // Set only for a daemon one `ordewell tui` started. With `--exit-when-idle`
  // it is detached and outlives that TUI, to finish its run, and goes once
  // nothing uses it (ADR-0084 M7). Without (Windows) it shares the TUI's
  // console and dies with it: this poll covers a caller killed by PID, which no
  // terminal signal reaches. Either way no daemon is left over for good.
  const watchParentIdx = args.indexOf('--watch-parent');
  const watchParentPid = watchParentIdx !== -1 ? parseInt(args[watchParentIdx + 1], 10) : undefined;
  const outlivesParent = args.includes('--exit-when-idle');

  // Written by the daemon itself only once it is listening, and removed on
  // shutdown, so `ordewell stop --server` never reads an entry belonging to a
  // process that failed to bind or a daemon that is already gone.
  const pidFileIdx = args.indexOf('--pid-file');
  const pidFile = pidFileIdx !== -1 ? args[pidFileIdx + 1] : undefined;
  let ownsPidFile = false;

  processLeaseHost().describe(daemonHostKind(args, port));

  // Before anything reads a setting.
  loadDaemonEnv();

  // Tasks run on the structured transport (ADR-0018) as plain child processes,
  // so one runner serves every plan whatever the host has.
  const pool = new OrchestratorPool({ runner: new StructuredRunner() });
  // Before listening, so the first request already finds the probe in flight
  // and waits on it rather than reading the openrouter fallback (ADR-0009).
  void pool.detectInstalledPlanner();
  const server = createServer();
  // Longer than a client keeps an idle connection (Node's 5 s) plus any while
  // this process is too busy to read: ended here, a call already on it is reset.
  server.keepAliveTimeout = 65_000;
  let ownsToken = false;
  let relay: ReturnType<typeof startRelayLink> | undefined;

  server.listen(port, '127.0.0.1', () => {
    // A losing startup must not replace the listening daemon's credential.
    // This callback installs admission before the event loop can serve a request.
    const { token, file: tokenFile } = mintDaemonToken(port);
    ownsToken = true;
    // A claim left from an earlier daemon on this port says nothing of this one.
    releaseDaemonClaim(port);
    if (pidFile) {
      mkdirSync(dirname(pidFile), { recursive: true });
      writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
      ownsPidFile = true;
    }
    const admission = { port, token, tokenFile };
    relay = startRelayLink(server, admission, (folder) => pool.isProject(folder));
    pool.followSessions(relay.notices);
    const app = createApp(pool, admission, undefined, undefined, shutdown, relay.phones);
    app.get('/', (c) => c.json({ message: 'Ordewell API', docs: '/api/workspaces' }));
    server.on('request', createRequestListener(app, admission));
    const sockets = attachWsHandler(server, pool, admission);
    if (watchParentPid && outlivesParent) {
      exitWhenIdle({
        inUse: () => {
          const claimedBy = daemonClaimedBy(port);
          return processAlive(watchParentPid)
            || (claimedBy !== undefined && processAlive(claimedBy))
            || sockets() > 0
            || pool.workLive()
            || relay?.notices.holdsBack() === true;
        },
        exit: shutdown,
      });
    }
    // A desktop window asks for its workspace's models itself. Warming the
    // daemon's home catalog starts every agent again under a different scope,
    // competing with that first project load and doing unused work on welcome.
    if (!args.includes('--desktop-app')) {
      pool.getProviderModels().catch((err) => {
        console.error(`[web] model discovery warmup failed: ${err?.message ?? err}`);
      });
    }
    console.error(`[web] Ordewell API server: http://localhost:${port}`);
  });

  function shutdown(): void {
    if (ownsToken) {
      clearDaemonToken(port);
      releaseDaemonClaim(port);
    }
    if (ownsPidFile && pidFile) {
      try { unlinkSync(pidFile); } catch { /* already gone */ }
    }
    relay?.notices.stop();
    pool.destroyAll();
    server.close();
    // With a link, the phones are told and another daemon may take it.
    // The tasks just ended may have left something in the user's git config, which is put back first, for as long as a stop is waited on.
    const configs = gitConfigsSettled();
    if (!relay && !configs) process.exit(0);
    const bound = new Promise((resolve) => setTimeout(resolve, CONFIG_WAIT_MS));
    void Promise.allSettled([relay?.stop(), configs && Promise.race([configs, bound])]).finally(() => process.exit(0));
  }

  // A stray rejection in one session's background work must not take every
  // session's runners down with the daemon.
  process.on('unhandledRejection', (reason) => {
    console.error(`[web] unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });

  // A daemon a TUI owns on Windows shares its console. Ctrl-C while a
  // login child holds the terminal is a SIGINT to that whole group, and the TUI
  // ignores it so the child alone is cancelled; shutting down here would take
  // every in-memory session with it. The owner stops us with SIGTERM, and the
  // parent watch below still catches an owner that dies.
  process.on('SIGINT', () => { if (!watchParentPid) shutdown(); });
  process.on('SIGTERM', () => { shutdown(); });
  process.on('SIGHUP', () => { shutdown(); });

  if (watchParentPid && !outlivesParent) {
    const parentCheck = setInterval(() => {
      try {
        process.kill(watchParentPid, 0);
      } catch {
        clearInterval(parentCheck);
        shutdown();
      }
    }, 5000);
  }
}
