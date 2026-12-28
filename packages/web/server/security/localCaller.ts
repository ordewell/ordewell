import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { RUNNER_MARKER_VARIABLE, callerAncestry, callerInRunnerGroup, liveRunnerGroups, watchedRunnerGroups } from '@ordewell/core';

/** The two ports of the connection a request came over. */
interface Caller { from: number; to: number }

/** The connection each request was read from; undefined for one that had closed by then. */
const callers = new WeakMap<object, Caller | undefined>();

/** Remembers which connection `request` was read from. One made in this process, as a phone's is, is never noted. */
export function noteCaller(request: Request, { remotePort, localPort }: Socket): void {
  callers.set(request, remotePort === undefined || localPort === undefined ? undefined : { from: remotePort, to: localPort });
}

/** How old a runner is, in seconds, by when the watch its host starts right after it is there, on a busy computer too. */
const WATCHED_BY_S = 2;

/** `runner` is a process of a run, `unknown` one the system could not name. */
export type Asker = 'person' | 'runner' | 'unknown';

/**
 * Whether a request comes from a process of a run: a task's agent or a planner,
 * or anything one started. The daemon's token cannot say, since those may read
 * it too. So the system is asked which process holds the other end of the
 * connection, and that one and its ancestors are looked for among the runners
 * the live hosts of `workspaces` record (ADR-0083 S4). A host elsewhere, or one
 * that started a runner since its last heartbeat, is not among those: its
 * runners are known by the watch it keeps beside each, and by the marker each
 * was started with. The marker alone is not enough: macOS shows nobody the
 * environment of its own programs, and a script task may run nothing else. So
 * there the watch is looked for again before a program that has only just
 * started is taken for a person's. Nor is a chain in which nothing shows its
 * environment a person's: so looks the system's curl once the agent that
 * started it is over.
 *
 * A caller that waits for its answer is found, and is still there afterwards,
 * so one that is not is `unknown` and no person's. On Windows, which makes no
 * process groups, everybody is taken for a person, and so is a process with a
 * session of its own and no marker once its runner is over, meant or not. Such
 * a process can also write Ordewell's own files, so this is no wall against it
 * (SECURITY.md, "What a task's agent can reach").
 */
export async function whoAsked(request: Request, workspaces: () => Iterable<string>): Promise<Asker> {
  if (process.platform === 'win32' || !callers.has(request)) return 'person';
  const caller = callers.get(request);
  const asked = performance.now();
  // Read before the caller is looked for: all of its chain still running at the end was then there throughout, and so were the group, the watch and the marker of any runner in it.
  const [table, watched] = await Promise.all([ps('-A', '-o', 'pid=,ppid=,pgid='), watchedRunnerGroups()]);
  const pids = caller ? await (process.platform === 'linux' ? linuxHolders(caller) : lsofHolders(caller)) : [];
  const chains = await Promise.all(pids.map((pid) => callerAncestry({ pid, ps: () => Promise.resolve(table ?? '') })));
  const groups = [...liveRunnerGroups(workspaces()), ...(watched ?? [])];
  if (chains.some((chain) => callerInRunnerGroup(chain, groups))) return 'runner';
  if (!watched || chains.length === 0 || chains.some((chain) => chain.length === 0)) return 'unknown';
  const pidsAbove = [...new Set(chains.flat().map(({ pid }) => pid))];
  const marked = await anyMarked(pidsAbove);
  if (marked) return 'runner';
  if (marked === undefined) return 'unknown';
  const age = process.platform === 'darwin' ? await youngest(pidsAbove) : Infinity;
  // Its age as the watches were read, not now: the lookup in between may have been slow.
  if (age - (performance.now() - asked) / 1000 < WATCHED_BY_S) {
    await sleep(Math.max(0, WATCHED_BY_S - age) * 1000);
    const watchedSince = await watchedRunnerGroups();
    if (!watchedSince) return 'unknown';
    if (chains.some((chain) => callerInRunnerGroup(chain, watchedSince))) return 'runner';
  }
  return await allRunning(pidsAbove) ? 'person' : 'unknown';
}

/** The age of the youngest of `pids` in whole seconds, a minute at most; 0 when the system does not answer. */
async function youngest(pids: number[]): Promise<number> {
  // [[days-]hours:]minutes:seconds
  const ages = (await ps('-o', 'etime=', '-p', pids.join(',')))?.split('\n').map((line) => line.trim()).filter(Boolean) ?? [];
  return ages.length === 0 ? 0 : Math.min(...ages.map((age) => Number(/^00:(\d\d)$/.exec(age)?.[1] ?? 60)));
}

/** What `ps` prints; undefined when it does not answer. */
function ps(...args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('ps', args, { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? undefined : stdout));
  });
}

/** Whether every one of `pids` still runs: one that is ending, or ended and was not collected yet, has a pid, and nothing else left to know it by. */
async function allRunning(pids: number[]): Promise<boolean> {
  const states = (await ps('-o', 'stat=', '-p', pids.join(',')))?.split('\n').map((line) => line.trim()).filter(Boolean);
  return states?.length === pids.length && !states.some((state) => /[ZE]/.test(state));
}

/** Whether one of `pids` was started with the runner marker; undefined when none of them shows its environment, or the system does not answer. */
async function anyMarked(pids: number[]): Promise<boolean | undefined> {
  const mark = `${RUNNER_MARKER_VARIABLE}=`;
  if (process.platform === 'linux') {
    const shown = pids.flatMap((pid) => {
      try {
        return [readFileSync(`/proc/${pid}/environ`, 'utf8')].filter(Boolean);
      } catch {
        // Another user's, or gone.
        return [];
      }
    });
    return shown.length === 0 ? undefined : shown.some((environment) => environment.split('\0').some((entry) => entry.startsWith(mark)));
  }
  // Each line is a command and its arguments, and with -E then its environment, where that is shown.
  const [bare, full] = await Promise.all([ps('-ww', '-o', 'command=', '-p', pids.join(',')), ps('-E', '-ww', '-o', 'command=', '-p', pids.join(','))]);
  if (bare === undefined || full === undefined) return undefined;
  if (full.split(/\s/).some((word) => word.startsWith(mark))) return true;
  return full.length > bare.length ? false : undefined;
}

function lsofHolders({ from, to }: Caller): Promise<number[]> {
  return new Promise((resolve) => {
    // It exits with 1 when it finds nothing, or could not look at everything.
    execFile('lsof', ['-nP', '-a', `-iTCP@127.0.0.1:${from}`, '-Fpn'], { timeout: 5_000 }, (_err, stdout) => {
      const pids = new Set<number>();
      let pid = 0;
      for (const line of stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line === `n127.0.0.1:${from}->127.0.0.1:${to}`) pids.add(pid);
      }
      resolve([...pids]);
    });
  });
}

function linuxHolders({ from, to }: Caller): number[] {
  const port = (n: number): string => n.toString(16).toUpperCase().padStart(4, '0');
  try {
    const row = readFileSync('/proc/net/tcp', 'utf8').split('\n').map((line) => line.trim().split(/\s+/))
      .find(([, local, remote]) => local?.endsWith(`:${port(from)}`) && remote?.endsWith(`:${port(to)}`));
    const held = row && `socket:[${row[9]}]`;
    if (!held) return [];
    return readdirSync('/proc').filter((name) => /^\d+$/.test(name) && holds(name, held)).map(Number);
  } catch {
    return [];
  }
}

function holds(pid: string, held: string): boolean {
  try {
    return readdirSync(`/proc/${pid}/fd`).some((fd) => {
      try {
        return readlinkSync(`/proc/${pid}/fd/${fd}`) === held;
      } catch {
        return false;
      }
    });
  } catch {
    // Another user's, or gone.
    return false;
  }
}
