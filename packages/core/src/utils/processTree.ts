import { ChildProcess, execFile, spawn as spawnProcess, spawnSync } from 'child_process';
import type { Socket } from 'net';

/**
 * Stopping an agent process, on every platform.
 *
 * POSIX gets SIGTERM, then SIGKILL after a grace period — sent to the runner's
 * whole process group when it was started by {@link spawnInOwnGroup}, because
 * the direct child is a CLI and what kept running after Stop was everything it
 * had started: shells, MCP servers, test runs, dev servers. Windows has no signals — `ChildProcess.kill` calls TerminateProcess
 * on the direct child only — and on Windows the direct child is frequently not
 * the agent. A `claude.cmd` shim launched through cmd.exe puts an interpreter
 * between Ordewell and the `node cli.js` doing the work, so terminating the child
 * left the real agent running: still holding the workspace, still spending the
 * user's subscription, invisible to the surface that thought it had stopped.
 * `taskkill /T` walks the tree instead.
 *
 * Both paths are best-effort and idempotent by construction. A process that has
 * already exited is not an error here — every caller is on a dispose path.
 */

/** Grace period between the polite stop and the forced one. */
const HARD_KILL_DELAY_MS = 5000;

function isNoSuchProcess(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ESRCH';
}

/**
 * Whether `proc` has reported its own end. A process killed by a signal
 * reports `exitCode` null and `signalCode` set, and is as gone as one that
 * exited with a code. Only a reported value counts: an object that reports
 * neither is treated as running — the cost of a redundant kill is nothing,
 * the cost of skipping a live one is an orphaned agent.
 */
function hasExited(proc: ChildProcess): boolean {
  return typeof proc.exitCode === 'number' || typeof proc.signalCode === 'string';
}

export interface KillTreeDeps {
  platform?: NodeJS.Platform;
  /** Runs `taskkill`. Injected so the Windows path is testable off Windows. */
  execFileImpl?: (file: string, args: string[], cb: (err: Error | null) => void) => void;
  /** Schedules the forced kill. Injected so tests need no timers. */
  setTimeoutImpl?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimeoutImpl?: (handle: unknown) => void;
  /** Signals a pid, or a process group as its negated id. Injected so the group path needs no real processes. */
  killImpl?: (pid: number, signal: NodeJS.Signals | 0) => void;
}

/** Processes {@link spawnInOwnGroup} made group leaders. */
const groupLeaders = new WeakSet<ChildProcess>();
/** Leaders already signalled: a group signal leaves `proc.killed` false, so it cannot say. */
const stopping = new WeakSet<ChildProcess>();
/**
 * Groups led by a runner, by id, for the host's teardown. Kept while the group
 * still has members, which a leader's exit does not end: a runner that crashes
 * leaves its shells and dev servers behind, and those are what teardown has to
 * reach. Dropped when the group is empty (its id is recyclable then, and no
 * longer ours to vouch for) or when {@link killTree} takes it over.
 */
const ownGroups = new Map<number, ChildProcess>();
let hostTeardownHooked = false;
/** Runners still running on Windows, which has no groups: see {@link endTreesOnExit}. */
const windowsTrees = new Set<ChildProcess>();
let windowsExitHooked = false;
/** What stops each runner group if the host dies without running any of its code; see {@link watchForHostDeath}. */
const hostWatches = new Map<number, ChildProcess>();
/** Told of each runner group as it starts, so a session lease records it at once (ADR-0049). */
const groupStartListeners = new Set<() => void>();
/** What else goes with the host: see {@link onHostTeardown}. */
const teardownListeners = new Set<() => void>();

/**
 * Start a runner as the leader of a new process group, so {@link killTree}
 * reaches everything it starts. `spawn` is handed the `detached` flag to pass
 * to Node, which on POSIX is what makes a child a group (and session) leader.
 * Stdio pipes and the host's event loop are unaffected; only `unref` changes
 * the latter, and nothing here calls it.
 *
 * Not on Windows: there `detached` gives the child a console of its own, and
 * `taskkill /T` already walks the tree.
 */
export function spawnInOwnGroup(spawn: (detached: boolean) => ChildProcess, platform: NodeJS.Platform = process.platform): ChildProcess {
  if (platform === 'win32') {
    const child = spawn(false);
    if (child instanceof ChildProcess && child.pid !== undefined) endTreesOnExit(child);
    return child;
  }
  const proc = spawn(true);
  const pgid = proc.pid;
  // No pid: the spawn failed, and its 'error' event reports that.
  // Nor is 1 or less a group of ours, and signalling it reaches every process there is.
  if (typeof pgid !== 'number' || pgid <= 1) return proc;
  groupLeaders.add(proc);
  ownGroups.set(pgid, proc);
  if (proc instanceof ChildProcess) watchForHostDeath(pgid);
  // The leader's exit does not end the group: the shells, MCP servers and dev
  // servers it started outlive it, and those are exactly what Stop and host
  // teardown still have to reach. The entry is dropped only once the group is
  // empty — an id with no members left can be recycled, and is no longer ours
  // to signal.
  proc.once('exit', () => { if (!groupHasMembers(pgid)) forgetGroup(proc, pgid); });
  hookHostTeardown();
  for (const listener of groupStartListeners) listener();
  return proc;
}

/**
 * End `proc`'s whole tree when this host exits on Windows. Its console is
 * hidden and its own, so closing the terminal no longer ends what it started,
 * and Windows ends only the direct child with its parent. A {@link killTree} on
 * the way out cannot do it either: its forced pass waits for an answer that
 * comes after the exit. On the exit alone, not on a signal: a daemon there
 * shares the terminal's Ctrl-C, and ignores one meant for a login.
 */
function endTreesOnExit(proc: ChildProcess): void {
  windowsTrees.add(proc);
  proc.once('exit', () => { windowsTrees.delete(proc); });
  if (windowsExitHooked) return;
  windowsExitHooked = true;
  process.on('exit', () => {
    const pids = [...windowsTrees].filter((tree) => !hasExited(tree)).flatMap((tree) => ['/pid', String(tree.pid)]);
    // Windows gives a host whose terminal closed five seconds in all.
    if (pids.length > 0) spawnSync('taskkill', [...pids, '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 4_000 });
  });
}

/** How a watch's script opens, up to the group it watches: {@link watchedRunnerGroups} knows it by these words, so a host of another version does too. */
const WATCH_OPENS = 'read _ || kill -s TERM -- -';

/**
 * Stop `pgid` when this host is gone, however it went. SIGKILL and a crash run
 * none of its code, so nothing in it can do this, and a runner in a group of
 * its own would go on editing, committing and spending with nobody to see
 * (ADR-0049 L3). A shell waits on a pipe only this host writes: the kernel
 * closes that as the host dies, and the shell stops the group as `killTree`
 * would. A line down the pipe is a host going politely, which has asked already
 * and cannot stay for the forced stop, so that one is all the shell owes. Started
 * in `/` so no worktree is held open.
 */
function watchForHostDeath(pgid: number): void {
  const group = `-- -${pgid}`;
  const seconds = HARD_KILL_DELAY_MS / 1000;
  const stop = `${WATCH_OPENS}${pgid} 2>/dev/null; i=0; while [ "$i" -lt ${seconds} ] && kill -s 0 ${group} 2>/dev/null; do sleep 1; i=$((i + 1)); done; kill -s 0 ${group} 2>/dev/null && kill -s KILL ${group} 2>/dev/null`;
  const watch = spawnProcess('/bin/sh', ['-c', stop], { detached: true, cwd: '/', stdio: ['pipe', 'ignore', 'ignore'] });
  // No shell to watch with leaves the runner as it was; the lease still names it.
  watch.on('error', () => { hostWatches.delete(pgid); });
  watch.stdin?.on('error', () => undefined);
  (watch.stdin as Socket | null)?.unref();
  watch.unref();
  hostWatches.set(pgid, watch);
}

function endHostWatch(pgid: number): void {
  hostWatches.get(pgid)?.kill('SIGKILL');
  hostWatches.delete(pgid);
}

/**
 * The process groups this host's runners lead that still have members. A
 * session lease records them (ADR-0049): the teardown below cannot run for a
 * host killed outright, and {@link watchForHostDeath} may not have finished as
 * a new host looks. Asked on every heartbeat, which is also where a group that
 * outlived its leader and has since emptied is let go.
 */
export function runnerGroups(): number[] {
  for (const [pgid, proc] of ownGroups) {
    if (hasExited(proc) && !groupHasMembers(pgid)) forgetGroup(proc, pgid);
  }
  return [...ownGroups.keys()];
}

/** Every process of this computer as `uid args` lines. */
function psArguments(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-A', '-ww', '-o', 'uid=,args='], { timeout: 5_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/**
 * The runner groups of every host this user runs here, whatever folder each
 * works in: a host keeps a watch beside each group ({@link watchForHostDeath}),
 * and its command line names the group. Undefined when `ps` does not answer;
 * empty on Windows, which has no groups.
 */
export async function watchedRunnerGroups(ps: () => Promise<string> = psArguments, platform: NodeJS.Platform = process.platform): Promise<Set<number> | undefined> {
  if (platform === 'win32') return new Set();
  let table: string;
  try {
    table = await ps();
  } catch {
    return undefined;
  }
  // Another user's watch says nothing of this one's runners.
  const opens = `${process.getuid?.()} /bin/sh -c ${WATCH_OPENS}`;
  return new Set(table.split('\n').map((line) => line.trimStart()).filter((line) => line.startsWith(opens))
    .map((line) => Number.parseInt(line.slice(opens.length), 10)).filter((pgid) => pgid > 1));
}

/** Hear of each runner group {@link spawnInOwnGroup} starts; the returned function stops it. */
export function onRunnerGroupStarted(listener: () => void): () => void {
  groupStartListeners.add(listener);
  return () => { groupStartListeners.delete(listener); };
}

/**
 * Stop something else as the host goes, with its runner groups but not among
 * them: {@link runnerGroups} never names it, so no lease is held by it. Here
 * rather than in a hook of the caller's, because two signal hooks would each
 * read the other as the host's own handler, and neither would end the host.
 * The returned function stops it being called. Nothing runs for a host killed
 * outright, as for the groups.
 */
export function onHostTeardown(stop: () => void): () => void {
  teardownListeners.add(stop);
  hookHostTeardown();
  return () => { teardownListeners.delete(stop); };
}

/** Whether a process answers to `pid`: one owned by another user, which refuses the signal, is alive too. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether any process is left in the group `pgid` leads. */
export function groupAlive(pgid: number): boolean {
  return groupHasMembers(pgid);
}

/** Whether any process still answers to `pgid`, as `kill(2)` sees it. */
function groupHasMembers(pgid: number, killImpl: (pid: number, signal: 0) => void = (pid, signal) => { process.kill(pid, signal); }): boolean {
  try {
    killImpl(-pgid, 0);
    return true;
  } catch (err) {
    return !isNoSuchProcess(err);
  }
}

/**
 * An empty group's id is recyclable, so it is no longer ours to signal: from
 * here on `proc` is an ordinary exited process to {@link killTree}.
 */
function forgetGroup(proc: ChildProcess, pgid: number): void {
  if (ownGroups.get(pgid) === proc) ownGroups.delete(pgid);
  groupLeaders.delete(proc);
  endHostWatch(pgid);
}

/**
 * A detached runner has left the terminal's foreground group, so Ctrl-C (or a
 * closed terminal) no longer reaches it — the host has to pass that on to the
 * groups it leads. Polite only, and not again to a group already asked: a
 * host disposing its sessions on the way out has just sent SIGTERM, and a
 * second one reads to some CLIs as "quit without cleaning up".
 */
function hookHostTeardown(): void {
  if (hostTeardownHooked) return;
  hostTeardownHooked = true;
  const stopAll = () => {
    for (const [pgid, leader] of ownGroups) {
      if (stopping.has(leader)) continue;
      if (hasExited(leader) && !groupHasMembers(pgid)) continue;
      try { process.kill(-pgid, 'SIGTERM'); } catch { /* already gone */ }
    }
    ownGroups.clear();
    for (const watch of hostWatches.values()) watch.stdin?.write('\n');
    hostWatches.clear();
    for (const stop of teardownListeners) {
      try { stop(); } catch { /* already gone */ }
    }
    teardownListeners.clear();
  };
  process.on('exit', stopAll);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const onSignal = () => {
      stopAll();
      // A host with a handler of its own decides how to exit. One without was
      // relying on the default, which listening has replaced, so this listener
      // steps aside and the signal is raised again to end the host as before.
      if (process.listenerCount(signal) > 1) return;
      process.removeListener(signal, onSignal);
      process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
}

function defaultExecFile(file: string, args: string[], cb: (err: Error | null) => void): void {
  execFile(file, args, { windowsHide: true }, (err) => cb(err ?? null));
}

/**
 * Terminate `proc` and everything it started.
 *
 * Returns immediately; the forced follow-up (SIGKILL, or `taskkill /F`) is
 * scheduled and unref'd, so a disposed session is never the reason the host
 * process refuses to exit.
 */
export function killTree(proc: ChildProcess | null, deps: KillTreeDeps = {}): void {
  if (!proc) return;

  const platform = deps.platform ?? process.platform;
  // A group leader is the exception: its group outlives it, so a crashed
  // runner's shells, dev servers and MCP servers are still there to stop even
  // though the runner is not. That case falls through to the group path below.
  if (!groupLeaders.has(proc) && (proc.killed || hasExited(proc))) return;
  // As a group, 1 is `kill(-1)`: every process this user may signal. 0 is this
  // process's own group, and no runner is ever either.
  if (typeof proc.pid === 'number' && proc.pid <= 1) return;

  const setTimeoutImpl = deps.setTimeoutImpl ?? ((fn, ms) => setTimeout(fn, ms) as unknown as { unref?: () => void });
  const clearTimeoutImpl = deps.clearTimeoutImpl ?? ((h) => clearTimeout(h as NodeJS.Timeout));

  if (platform === 'win32') {
    // No pid means the process never started; there is no tree to walk.
    if (typeof proc.pid !== 'number') return;
    const pid = proc.pid;
    const run = deps.execFileImpl ?? defaultExecFile;

    // `/T` is the whole point: without it this is the TerminateProcess call
    // that already failed to reach the agent. The unforced pass only asks a
    // window to close, so a console process — every runner — refuses it, and
    // is forced at once: left for the grace, it would go on writing to a
    // workspace the user has stopped it in, and holding it from removal.
    // `/F` follows on the timer too, for one that agreed and did not go.
    const force = () => run('taskkill', ['/pid', String(pid), '/T', '/F'], () => { /* already gone */ });
    // A pass that failed because the process had already gone forces nothing:
    // its pid may be another's by then.
    run('taskkill', ['/pid', String(pid), '/T'], (err) => { if (err && !hasExited(proc)) force(); });
    const hardKill = setTimeoutImpl(force, HARD_KILL_DELAY_MS);
    hardKill.unref?.();
    proc.once('exit', () => clearTimeoutImpl(hardKill));
    return;
  }

  if (groupLeaders.has(proc) && typeof proc.pid === 'number') {
    if (stopping.has(proc)) return;
    const pgid = proc.pid;
    const killImpl = deps.killImpl ?? ((pid: number, signal: NodeJS.Signals | 0) => { process.kill(pid, signal); });
    // Never signal a group we can't vouch for. While the leader lives its pid
    // holds the id; once it is gone, only a member still in the group does,
    // and an empty group's id may already be a stranger's. So once the leader
    // has exited, every signal is preceded by asking.
    const vouched = () => !hasExited(proc) || groupHasMembers(pgid, killImpl);
    if (!vouched()) {
      forgetGroup(proc, pgid);
      return;
    }
    stopping.add(proc);
    // Taken over here, so the host's teardown and this path do not both signal
    // it (from here on `stopping`, not `ownGroups`, is what says so).
    ownGroups.delete(pgid);
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        killImpl(-pgid, signal);
      } catch {
        try { proc.kill(signal); } catch { /* already gone */ }
      }
    };
    signalGroup('SIGTERM');
    // Survives the leader's exit: what it started can outlive it, and a
    // process ignoring SIGTERM is exactly the one that does. Asked again when
    // it fires, so a group that emptied during the grace period is left alone;
    // a stranger taking the id between that probe and the signal is the
    // residual risk.
    const hardKill = setTimeoutImpl(() => {
      if (vouched()) signalGroup('SIGKILL');
      endHostWatch(pgid);
    }, HARD_KILL_DELAY_MS);
    hardKill.unref?.();
    if (!hasExited(proc)) {
      proc.once('exit', () => { if (!groupHasMembers(pgid, killImpl)) clearTimeoutImpl(hardKill); });
    }
    return;
  }

  try {
    proc.kill('SIGTERM');
    const hardKill = setTimeoutImpl(() => {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    }, HARD_KILL_DELAY_MS);
    hardKill.unref?.();
    proc.once('exit', () => clearTimeoutImpl(hardKill));
  } catch {
    // Process already gone — nothing to clean up.
  }
}
