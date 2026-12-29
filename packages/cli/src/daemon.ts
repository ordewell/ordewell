import { spawn } from 'child_process';
import { existsSync, mkdirSync, openSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { createServer } from 'net';
import {
  DAEMON_CONTRACT,
  DAEMON_STILL_WAITING_MS,
  DEFAULT_DAEMON_PORT,
  daemonLogPath,
  daemonStillWaitingLine,
  daemonPidFilePath,
  ensureSealKey,
  globalDataDir,
  isDaemonRunning,
  isSea,
  probeDaemon,
  readPidFile,
  resolveDaemonPort,
  stopDaemonAt,
  type DaemonProbe,
  childEnv,
} from '@ordewell/core';
import { flag } from './utils/args';
import { cliVersion } from './version';

// The probe, token and PID-file helpers live in core so the desktop app reads
// the same files the same way (ADR-0063 H2); this module keeps the CLI's
// spawning and its wording.
export const DEFAULT_PORT = DEFAULT_DAEMON_PORT;
export { isConnectionRefused, isDaemonRunning } from '@ordewell/core';

// The server ships as its own package (`@ordewell/web`) that this CLI depends
// on, so the installed layout resolves it like any other dependency. The
// relative path is the source-checkout case, where nothing is in node_modules
// yet — it is a fallback, not the primary, because it silently resolves to the
// wrong scope directory under a non-flat install.
function getWebServerPath(): string {
  const candidates: string[] = [];
  try {
    candidates.push(join(dirname(require.resolve('@ordewell/web/package.json')), 'dist', 'server', 'main.js'));
  } catch {
    // Not installed as a dependency — a source checkout, handled below.
  }
  candidates.push(resolve(__dirname, '..', '..', 'web', 'dist', 'server', 'main.js'));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Ordewell server not found (looked in: ${candidates.join(', ')}). `
    + `In a source checkout, run: npm run build -w packages/web`
  );
}

/**
 * The process that runs a daemon with `daemonArgs`. Outside the binary that is
 * the web package's server file under this Node. The standalone binary has no
 * server file and no Node beside it: it is its own daemon, entered as
 * `<binary> __daemon ...` (ADR-0065), so `serverPath` is never consulted there.
 */
export function daemonCommand(
  daemonArgs: string[],
  serverPath: () => string,
  sea: boolean = isSea(),
): { file: string; args: string[] } {
  return { file: process.execPath, args: sea ? ['__daemon', ...daemonArgs] : [serverPath(), ...daemonArgs] };
}

/** The poll (of 500 ms each) after which a start that has not answered says so: about five seconds in, as the desktop app's card. */
const STILL_WAITING_POLL = DAEMON_STILL_WAITING_MS / 500;

export interface StartOptions {
  /** A TUI's private daemon, which watches the TUI that starts it. */
  tui?: boolean;
  quiet?: boolean;
  /** Where the start's notes go. Stdout, for the command whose own result they are. */
  say?: (msg: string) => void;
  cwd?: string;
  platform?: NodeJS.Platform;
}

/**
 * Whether a TUI's daemon keeps its run going without the TUI (ADR-0084 M7).
 * Not on Windows: a daemon with no console opened a window for every runner it
 * started. They are hidden now, but a run without its TUI is untried there.
 */
export function tuiDaemonOutlives(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32';
}

export async function startDaemon(port: number = DEFAULT_PORT, opts?: StartOptions): Promise<void> {
  // A raw-mode full-screen client cannot afford stray writes to stdout: they
  // land inside the frame it is painting. `quiet` is for a revive that happens
  // while the TUI is on screen, not for startup, where the messages are useful.
  const say = opts?.quiet ? () => {} : opts?.say ?? ((msg: string) => console.log(msg));
  if (await isDaemonRunning(port)) {
    say(`Server already running on http://127.0.0.1:${port}`);
    return;
  }

  const pidFile = daemonPidFilePath(port);
  // Detached, the daemon leads a session of its own, which a terminal hangup
  // does not reach. Every daemon is, but a TUI's on a platform where it dies
  // with the TUI: there it shares the TUI's process group and polls for it.
  const outlives = !opts?.tui || tuiDaemonOutlives(opts.platform);

  const command = daemonCommand([
    '--port', String(port),
    // The daemon writes the file itself once it is listening, and removes it
    // on shutdown. A CLI-side write before the bind would leave the loser of a
    // two-CLI race owning the winner's entry, or a dead PID after a crash.
    '--pid-file', pidFile,
    ...(opts?.tui ? ['--watch-parent', String(process.pid)] : []),
    ...(opts?.tui && outlives ? ['--exit-when-idle'] : []),
  ], getWebServerPath);

  // Before the folder it would otherwise make first: the seal key's time is then the first run's.
  ensureSealKey();
  const dir = globalDataDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const logFd = openSync(daemonLogPath(), 'a');
  const child = spawn(command.file, command.args, {
    detached: outlives,
    stdio: ['ignore', logFd, logFd],
    // Without the keys this process loaded from ~/.ordewell/.env: the daemon loads them itself,
    // and only so knows them for Ordewell's own, which no agent it starts inherits (ADR-0087).
    env: childEnv('daemon', { host: process.env }),
    // A daemon owned by a workspace client must ask that workspace's account
    // about a login (ADR-0016), not the directory the client was launched from.
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
  });

  if (outlives) child.unref();

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isDaemonRunning(port)) {
      // The daemon's own PID, not the child's: a child that lost the bind race
      // has exited, and the winner is what the message must name.
      say(`Server started on http://127.0.0.1:${port} (PID ${readPidFile(pidFile) ?? child.pid})`);
      return;
    }
    // A cold start can take a while, and the terminal UI draws nothing until
    // it answers: past a few seconds, say what the wait is and where to look.
    if (i === STILL_WAITING_POLL) say(daemonStillWaitingLine(port, daemonLogPath()));
  }

  const failure = `Server did not respond within 15s. Check logs: ${daemonLogPath()}`;
  // A quiet caller is a live TUI: killing its process would drop the user out
  // of a full-screen app with a half-restored terminal, so it gets a throw to
  // handle instead. Every other caller keeps the exit it has always had.
  if (opts?.quiet) throw new Error(failure);
  console.error(failure);
  process.exit(1);
}

export async function stopDaemon(port: number = DEFAULT_PORT): Promise<boolean> {
  const outcome = await stopDaemonAt(port);
  switch (outcome.kind) {
    case 'no-pid-file':
      console.error(`No server PID file found for port ${port}. Is the server running?`);
      return false;
    case 'unreadable-pid-file':
      console.error(`Removed an unreadable PID file for port ${port}. Is the server running?`);
      return false;
    case 'unverifiable':
      console.error(
        `A server owns port ${port} but could not name its own process (it may predate this check, or the token file is stale). `
        + `Not signalling PID ${outcome.filePid}. Stop it yourself with: kill ${outcome.filePid}`,
      );
      return false;
    case 'stale':
      console.log('Server was not running (stale PID removed).');
      return true;
    case 'not-permitted':
      console.error(
        `The server on port ${port} (PID ${outcome.pid}) runs elevated or as another account, so this session may not stop it, and it did not stop when asked. `
        + `On Windows a server started over ssh by an administrator runs elevated. Stop it from that ssh session or an elevated terminal with: ${stopServerCommand(port)}`,
      );
      return false;
    case 'stopped':
      console.log(outcome.pid === outcome.filePid
        ? `Server stopped (PID ${outcome.pid}).`
        : `Server stopped (PID ${outcome.pid}); its PID file named the stale ${outcome.filePid}.`);
      return true;
  }
}

export async function ensureDaemon(port?: number): Promise<number> {
  const { port: p } = await ensureDaemonOwned(port);
  return p;
}

/**
 * Like `ensureDaemon`, but also reports whether this call spawned a fresh
 * daemon vs. found one already running. Callers that want to tie the
 * daemon's life to their own (e.g. the TUI) must only do so when `owned` is
 * true — otherwise they'd kill a daemon some other client (a concurrent
 * `ordewell web` or `ordewell tui`) is relying on.
 */
export async function ensureDaemonOwned(
  port?: number,
  opts?: StartOptions,
): Promise<{ port: number; owned: boolean }> {
  const p = port || DEFAULT_PORT;
  const note = opts?.quiet ? () => {} : (msg: string) => console.error(msg);
  if (await isDaemonRunning(p)) {
    const found = await probeDaemon(p);
    if (drivable(found)) return { port: p, owned: false };
    await stopIdleDaemon(p, found);
    note(`Stopped the idle server on port ${p}, which ran ${ranBy(found)}. Starting one for Ordewell ${cliVersion()}...`);
  } else {
    note(`Server not running. Starting daemon on port ${p}...`);
  }
  // The command wants the daemon only as a means: stdout is its own, and with `--json` one document.
  await startDaemon(p, { ...opts, say: note });
  return { port: p, owned: true };
}

/**
 * A daemon this CLI may drive: one with the contract it was built against
 * (ADR-0063 H3). A refused token says nothing of the version, and the next
 * request names the token file; a daemon gone since the first probe leaves
 * the port to the start that follows.
 */
function drivable(found: DaemonProbe): boolean {
  return found.kind === 'unauthorized' || found.kind === 'unreachable'
    || (found.kind === 'daemon' && found.identity.contract === DAEMON_CONTRACT);
}

function ranBy(found: DaemonProbe): string {
  return found.kind === 'daemon' && found.identity.version ? `Ordewell ${found.identity.version}` : 'an older Ordewell';
}

/** How long a stopped daemon may take to let go of its port. */
const PORT_RELEASE_MS = 10_000;

/**
 * After an upgrade the daemon left on a port may be an older one this CLI
 * cannot drive (ADR-0048). One idle there is stopped, so a new one can take
 * the port. One with work under way, or too old to say, is left running: a
 * stop would cut that work off, so the user is told how to go on instead.
 */
function stopServerCommand(port: number): string {
  return `ordewell stop --server${port === DEFAULT_PORT ? '' : ` --port ${port}`}`;
}

async function stopIdleDaemon(port: number, found: DaemonProbe): Promise<void> {
  const stopCommand = stopServerCommand(port);
  const cannotDrive = `The server on port ${port} runs ${ranBy(found)}, which this Ordewell ${cliVersion()} cannot drive.`;
  const goOn = `Once nothing runs there, stop it with \`${stopCommand}\` and run this again.`;
  const live = found.kind === 'daemon' ? found.identity.live : undefined;
  if (live !== false) {
    const why = live ? 'It has work under way' : 'It cannot say whether work is under way there';
    throw new Error(`${cannotDrive} ${why}, so it was left running. ${goOn}`);
  }
  const outcome = await stopDaemonAt(port);
  if (outcome.kind !== 'stopped' && outcome.kind !== 'stale') {
    throw new Error(`${cannotDrive} It could not be stopped from here (${outcome.kind}), so it was left running. ${goOn}`);
  }
  for (const until = Date.now() + PORT_RELEASE_MS; await isDaemonRunning(port);) {
    if (Date.now() > until) throw new Error(`${cannotDrive} It was asked to stop, but still holds the port after ${PORT_RELEASE_MS / 1000}s. ${goOn}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * What to tell a user whose daemon is not there. Node's own wording — `connect
 * ECONNREFUSED 127.0.0.1:3742` — names a socket, not a thing they can act on.
 */
export function describeConnectionRefused(port: number): string {
  return `No Ordewell server is listening on port ${port}. `
    + `It may have stopped or crashed: check ${daemonLogPath()}. `
    + `Start one with \`ordewell web --daemon\`.`;
}

/**
 * An OS-assigned free port, so a caller that wants a private daemon doesn't
 * have to guess one that's actually unused.
 */
export function findFreePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolvePromise(port));
    });
  });
}

/**
 * Which daemon a command should talk to: explicit `--port`, else ORDEWELL_PORT,
 * else the default. Lets a CLI invocation target an isolated second daemon
 * instead of whatever is already on 3742.
 */
export function resolvePort(args: string[] = []): number {
  return resolveDaemonPort(flag(args, '--port'));
}
