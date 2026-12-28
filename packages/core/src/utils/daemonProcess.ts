/**
 * How a client finds, probes and stops the local daemon: its port, its PID
 * file, its log, and the `GET /api/server` handshake. The CLI and the desktop
 * app both read these files, and they must read them the same way, or one of
 * them stops a daemon the other cannot see (ADR-0063 H2).
 *
 * Starting a daemon is not here: the CLI spawns its own Node binary and the
 * desktop app forks a utility process, and neither can do the other's.
 */

import http from 'http';
import { existsSync, readFileSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { ownConnection } from './daemonCall';
import { globalDataDir } from './globalDataDir';
import { bearerHeaderValue, clearDaemonToken, readDaemonToken } from './daemonToken';
import { ensurePrivateDir, writePrivateFile } from './privateFile';
import { withFileLock } from './fileLock';
import { processAlive } from './processTree';

export const DEFAULT_DAEMON_PORT = 3742;

/**
 * How long a client waits on a daemon call that is not a planner turn before
 * it gives up: the socket's idle bound. A call that starts work, such as
 * `POST /execute`, answers only once the starts are done, and opening a
 * worktree may run its setup command for minutes.
 */
export const DAEMON_CALL_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * The daemon contract's number, answered by `GET /api/server` and compared by
 * a client before it drives a daemon it did not start (ADR-0063 H3). Raise it
 * whenever a body in `daemonContract.ts` or a socket frame changes in a way an
 * older client or daemon would misread, and whenever a client comes to need a
 * route, or a value on an existing route, that an older daemon lacks or
 * refuses: the same contract attaches, so such a client would drive that
 * daemon into a 404 or a refusal it cannot tell from a real one. A field only
 * added, which an older side ignores or does without, need not.
 *
 * 2: the desktop's card edits go to `plans.cardEdit`, which no contract-1
 * daemon serves.
 * 3: the desktop's Explorer reads the workspace folder itself, as repo `.`,
 * which a contract-2 daemon refuses in a folder that is not a repository.
 * 4: any folder is a workspace (ADR-0071); a contract-3 daemon refuses one
 * with no project marker, which no client asks it to initialize any more.
 * 5: `ordewell mcp`'s start_plan starts planning through `plans.start`, which
 * no contract-4 daemon serves (ADR-0083).
 * 6: a message typed behind a planner turn goes to `plans.queueMessage`, which
 * no contract-5 daemon serves (ADR-0084).
 * 7: every surface's session pins and opens go to `sessions.pins`,
 * `sessions.pin`, `sessions.unpin`, `sessions.migratePins` and
 * `sessions.open`, which no contract-6 daemon serves.
 * 8: each session holds its own planner choice (ADR-0085): `settings.get`,
 * `settings.update` and `models.list` answer and change the planner of the
 * session they name, where a contract-7 daemon answers and changes one
 * planner for every session.
 * 9: each session holds its own enabled-runner list (ADR-0086):
 * `runners.list` answers and `runners.setEnabled` changes the list of the
 * session they name, where a contract-8 daemon ignores the `sessionId` and
 * switches a runner for every session. A switch-on held for a session the
 * daemon does not hold yet is judged by `runners.judgePick`, which no
 * contract-8 daemon serves.
 * 10: `ordewell plan` names the shell's planner only as the new session's
 * `inheritedPlanner` on `plans.converseStart` and `plans.generate` (ADR-0085),
 * which a contract-9 daemon drops without a word, planning with the saved
 * default: another planner, and maybe another account billed.
 * 11: a surface's Resume run goes to `plans.resumeRun`, or `resume_run` on
 * `plans.executeCommand` (ADR-0081), which no contract-10 daemon serves.
 * 12: `ordewell pair` and Desktop's Phones go to `phones.list`, `phones.pair`
 * and `phones.remove` (ADR-0088), which no contract-11 daemon serves.
 * 13: a phone starts a session in one of `workspaces.projects`, which no
 * contract-12 daemon serves, and counts on an id being started once.
 */
export const DAEMON_CONTRACT = 13;

/**
 * The oldest contract of a phone app this daemon still answers (ADR-0090). A
 * phone can neither replace the daemon nor be updated with it, so it is not
 * held to the same number: raise this with {@link DAEMON_CONTRACT} only when
 * an app built for the last one would misread this daemon, never for a route
 * or a value only added.
 */
export const OLDEST_PHONE_CONTRACT = 11;

// Paths are read at call time, not import time: a test (and a shell that
// re-exports HOME) changes the home directory after this module loads.

/**
 * One PID file per port so a second daemon doesn't clobber the first one's
 * entry (and `stop --server --port N` kills the daemon the user meant).
 */
export function daemonPidFilePath(port: number): string {
  return pidFileIn(globalDataDir(), port);
}

/**
 * Pre-`.ordewell` install: a daemon spawned by old code wrote its PID file
 * here, so a stop falls back to it rather than orphaning that daemon behind a
 * path it doesn't know moved.
 */
export function legacyDaemonPidFilePath(port: number): string {
  return pidFileIn(join(homedir(), '.config', 'ordewell'), port);
}

function pidFileIn(dir: string, port: number): string {
  return port === DEFAULT_DAEMON_PORT ? join(dir, 'server.pid') : join(dir, `server-${port}.pid`);
}

function claimFile(port: number): string {
  return join(globalDataDir(), `server-${port}.tui`);
}

/**
 * A TUI that rejoins a daemon an earlier one left names itself here: it is
 * not the daemon's parent, so this is how the daemon knows someone is at it,
 * and how a third TUI knows not to take it too (ADR-0084). False, with the
 * claim left as it is, while another live process holds it: of two TUIs that
 * found the daemon together, one takes it.
 */
export function claimDaemon(port: number, pid: number): boolean {
  const file = claimFile(port);
  ensurePrivateDir(globalDataDir());
  return withFileLock(file, () => {
    const holder = readPidFile(file);
    if (holder !== undefined && holder !== pid && processAlive(holder)) return false;
    writePrivateFile(file, String(pid));
    return true;
  }, "claim the terminal UI's server");
}

export function daemonClaimedBy(port: number): number | undefined {
  return readPidFile(claimFile(port));
}

export function releaseDaemonClaim(port: number): void {
  removeQuietly(claimFile(port));
}

export function daemonLogPath(): string {
  return join(globalDataDir(), 'server.log');
}

/** The PID a file names, or undefined when it is missing or not a positive integer. */
export function readPidFile(file: string): number | undefined {
  try {
    const pid = parseInt(readFileSync(file, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which daemon a client should talk to: an explicit port, else ORDEWELL_PORT,
 * else the default. Lets a client target an isolated second daemon instead of
 * whatever is already on 3742.
 */
export function resolveDaemonPort(
  explicit?: string | number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const parsedArg = typeof explicit === 'number' ? explicit : parseInt(explicit ?? '', 10);
  if (Number.isInteger(parsedArg) && parsedArg > 0) return parsedArg;
  const fromEnv = parseInt(env.ORDEWELL_PORT ?? '', 10);
  if (!isNaN(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_DAEMON_PORT;
}

/**
 * True when this error means "nothing was listening", as opposed to "the
 * server answered badly" or "the connection broke mid-flight".
 *
 * The distinction is what makes an automatic retry safe. ECONNREFUSED is
 * refused at the TCP handshake, so the request was never delivered and cannot
 * have been half-applied — replaying it is not a second execution. ECONNRESET
 * and EPIPE are deliberately *not* included: those can arrive after the server
 * read the request, so a retry could start a second plan or a second run.
 */
export function isConnectionRefused(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ECONNREFUSED') return true;
  // The code survives a normal reject, but not every layer preserves it —
  // `String(err)` through a worker boundary keeps only the message.
  const message = err instanceof Error ? err.message : String(err ?? '');
  return message.includes('ECONNREFUSED');
}

export interface DaemonHttpResponse {
  status: number;
  data: string;
}

/**
 * A GET to the daemon on `port`, carrying the token file's bearer when there
 * is one. No `Origin` is ever sent: admission refuses any request with one.
 */
export function daemonHttpGet(
  port: number,
  path: string,
  timeoutMs: number = 2000,
): Promise<DaemonHttpResponse> {
  return httpGetWithToken(port, path, timeoutMs, readDaemonToken(port));
}

function httpGetWithToken(port: number, path: string, timeoutMs: number, token: string | undefined, hostPort?: number): Promise<DaemonHttpResponse> {
  return httpRequestWithToken('GET', port, path, timeoutMs, token, hostPort);
}

function httpRequestWithToken(method: 'GET' | 'POST', port: number, path: string, timeoutMs: number, token: string | undefined, hostPort?: number): Promise<DaemonHttpResponse> {
  const headers: Record<string, string> = token ? { Authorization: bearerHeaderValue(token) } : {};
  // Admission wants loopback at the daemon's own port: through a forward
  // that is the remote port, not the one connected to (ADR-0084 M3).
  if (hostPort !== undefined) headers.Host = `127.0.0.1:${hostPort}`;
  return new Promise((resolvePromise, reject) => {
    // On a connection of its own: a reset of one left over from the last probe says nothing about the daemon.
    const req = http.request({ method, host: '127.0.0.1', port, path, timeout: timeoutMs, headers, agent: ownConnection }, (res) => {
      // Decoded once the body is whole: a multi-byte character split across two
      // chunks would otherwise turn into U+FFFD at the seam.
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => resolvePromise({ status: res.statusCode || 0, data: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

export async function isDaemonRunning(port: number = DEFAULT_DAEMON_PORT): Promise<boolean> {
  try {
    const res = await daemonHttpGet(port, '/api/workspaces');
    // 401 still means a daemon owns this port. Reporting it as absent would
    // send a caller to spawn a second one that cannot bind; reporting it as
    // present lets the next real request answer with the token-file message.
    return res.status === 200 || res.status === 401;
  } catch {
    return false;
  }
}

/** What `GET /api/server` said about the process that owns the port. */
export interface DaemonIdentity {
  pid: number;
  /** The daemon's package version; absent from a daemon older than the field. */
  version?: string;
  /** The daemon contract it speaks (ADR-0063 H3); absent from a daemon older than the field. */
  contract?: number;
  /** Work is under way in a session it holds; absent from a daemon older than the field, which cannot say. */
  live?: boolean;
  /** A run is live in a session it holds, a planner turn not counted; absent from a daemon older than the field. */
  runLive?: boolean;
}

export type DaemonProbe =
  | { kind: 'daemon'; identity: DaemonIdentity }
  /** Nothing owns the port: a stale PID file and token are safe to remove. */
  | { kind: 'unreachable' }
  /**
   * The daemon's own refusal of the token presented, or of none: it runs, but
   * for another user or install, or its token file has gone stale.
   */
  | { kind: 'unauthorized'; tokenPresented: boolean }
  /** Something owns the port, but it cannot prove which process it is. Never signal it. */
  | { kind: 'unverifiable' };

// The daemon's 401 body names its token file; a stranger's 401 does not. That
// is what tells "a daemon that refuses us" from "some other server".
const DAEMON_REFUSAL_MARK = 'bearer token';

/**
 * Ask the daemon on `port` which process it is. A daemon older than this
 * route answers 404, and anything that is not a daemon answers whatever it
 * answers: both are `unverifiable`.
 */
export async function probeDaemon(port: number, timeoutMs: number = 2000): Promise<DaemonProbe> {
  let res: DaemonHttpResponse;
  let token = readDaemonToken(port);
  try {
    res = await httpGetWithToken(port, '/api/server', timeoutMs, token);
    if (res.status === 401 && res.data.includes(DAEMON_REFUSAL_MARK)) {
      const fresh = readDaemonToken(port);
      // A startup can bind between reading the old credential and sending
      // this request. Recheck once with a changed token; a stable refusal stays one.
      if (fresh !== undefined && fresh !== token) {
        token = fresh;
        res = await httpGetWithToken(port, '/api/server', timeoutMs, token);
      }
    }
  } catch (err) {
    return isConnectionRefused(err) ? { kind: 'unreachable' } : { kind: 'unverifiable' };
  }
  return judgeProbe(res, token);
}

function judgeProbe(res: DaemonHttpResponse, token: string | undefined): DaemonProbe {
  if (res.status === 401 && res.data.includes(DAEMON_REFUSAL_MARK)) {
    return { kind: 'unauthorized', tokenPresented: token !== undefined };
  }
  if (res.status !== 200) return { kind: 'unverifiable' };
  const identity = parseIdentity(res.data);
  return identity ? { kind: 'daemon', identity } : { kind: 'unverifiable' };
}

/**
 * The same handshake with a daemon on another machine, through a forward
 * from `localPort` to its loopback `remotePort` (ADR-0084): its token was
 * read over ssh, since no file here holds it.
 */
export async function probeForwardedDaemon(localPort: number, remotePort: number, token: string, timeoutMs: number = 2000): Promise<DaemonProbe> {
  let res: DaemonHttpResponse;
  try {
    res = await httpGetWithToken(localPort, '/api/server', timeoutMs, token, remotePort);
  } catch (err) {
    // A reset is ssh finding nothing on the far port: this end took the connection, and the forward dropped it.
    const nothingThere = isConnectionRefused(err) || (err as NodeJS.ErrnoException).code === 'ECONNRESET';
    return nothingThere ? { kind: 'unreachable' } : { kind: 'unverifiable' };
  }
  return judgeProbe(res, token);
}

function parseIdentity(body: string): DaemonIdentity | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const fields = parsed as Partial<Record<'pid' | 'version' | 'contract' | 'live' | 'runLive', unknown>>;
  const { pid, version, contract, live, runLive } = fields;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
  return {
    pid,
    ...(typeof version === 'string' ? { version } : {}),
    ...(typeof contract === 'number' && Number.isInteger(contract) ? { contract } : {}),
    ...(typeof live === 'boolean' ? { live } : {}),
    ...(typeof runLive === 'boolean' ? { runLive } : {}),
  };
}

export type DaemonStopOutcome =
  | { kind: 'no-pid-file' }
  /** The file named no PID; it and the token were removed. */
  | { kind: 'unreadable-pid-file' }
  /** Something owns the port but cannot name itself: nothing was signalled. */
  | { kind: 'unverifiable'; filePid: number }
  /** Nothing was running; the stale PID file (and token) were removed. */
  | { kind: 'stale' }
  | { kind: 'stopped'; pid: number; filePid: number }
  /**
   * The OS refused the signal (a daemon started elevated, as an ssh session
   * of an administrator starts it on Windows, or another account's), and the
   * daemon did not stop when asked either: it is left running, files and all.
   */
  | { kind: 'not-permitted'; pid: number; filePid: number };

/** How long a stop waits for the daemon to exit before it leaves its token alone. */
const STOP_EXIT_MS = 5_000;

/**
 * Stop the daemon on `port` the way `ordewell stop --server` does: signal the
 * PID the daemon itself reports, and only when the PID file can be checked
 * against it, so a stale file never terminates an unrelated process. A signal
 * the OS refuses becomes a request to the daemon itself, with its token.
 */
export async function stopDaemonAt(port: number = DEFAULT_DAEMON_PORT): Promise<DaemonStopOutcome> {
  let pidFile = daemonPidFilePath(port);
  if (!existsSync(pidFile) && existsSync(legacyDaemonPidFilePath(port))) pidFile = legacyDaemonPidFilePath(port);
  if (!existsSync(pidFile)) return { kind: 'no-pid-file' };

  const filePid = readPidFile(pidFile);
  if (!filePid) {
    removeQuietly(pidFile);
    clearDaemonToken(port);
    return { kind: 'unreadable-pid-file' };
  }

  const probe = await probeDaemon(port);
  if (probe.kind === 'unreachable') {
    removeQuietly(pidFile);
    // A daemon killed outright never ran its own shutdown, so its token file
    // may still be sitting there looking usable.
    clearDaemonToken(port);
    return { kind: 'stale' };
  }
  if (probe.kind !== 'daemon') {
    // A PID from an unverified file may now belong to any process the OS has
    // recycled it for. Refuse rather than risk killing something unrelated.
    return { kind: 'unverifiable', filePid };
  }

  const pid = probe.identity.pid;
  const token = readDaemonToken(port);
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    const code = (err as Error & { code?: string }).code;
    if (code === 'ESRCH') {
      removeQuietly(pidFile);
      return { kind: 'stale' };
    }
    if (code !== 'EPERM') throw err;
    if (!(await requestShutdown(port, token)) || !(await exited(port, pid))) return { kind: 'not-permitted', pid, filePid };
  }
  removeQuietly(pidFile);
  // On Windows the signal is TerminateProcess, so the daemon's own shutdown
  // never cleared its token. Only the one read before the stop goes: a daemon
  // that has taken the port since minted its own.
  if (token !== undefined && await exited(port, pid)) clearDaemonToken(port, token);
  return { kind: 'stopped', pid, filePid };
}

/**
 * Ask the daemon to shut itself down. A connection cut before the answer is
 * a daemon that went at once, which `exited` then confirms.
 */
async function requestShutdown(port: number, token: string | undefined): Promise<boolean> {
  try {
    const res = await httpRequestWithToken('POST', port, '/api/server/shutdown', 2000, token);
    return res.status >= 200 && res.status < 300;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ECONNRESET' || code === 'EPIPE';
  }
}

/**
 * Whether `pid` has gone, or at least let go of the port. The port counts
 * because a caller the OS refused a signal may also be refused the look at
 * the process (EPERM reads as alive) for as long as a handle keeps it open.
 */
async function exited(port: number, pid: number): Promise<boolean> {
  for (const until = Date.now() + STOP_EXIT_MS; ;) {
    if (!processAlive(pid) || (await probeDaemon(port, 500)).kind === 'unreachable') return true;
    if (Date.now() > until) return false;
    await new Promise((resolveTick) => setTimeout(resolveTick, 50));
  }
}

function removeQuietly(file: string): void {
  try { unlinkSync(file); } catch { /* already gone */ }
}
