import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import type { Socket } from 'node:net';
import { callerAncestry, callerInRunnerGroup, liveRunnerGroups } from '@ordewell/core';

/** The two ports of the connection a request came over. */
interface Caller { from: number; to: number }

const callers = new WeakMap<object, Caller>();

/** Remembers which connection `request` was read from. One made in memory, as a phone's is, has no ports. */
export function noteCaller(request: Request, { remotePort, localPort }: Socket): void {
  if (remotePort !== undefined && localPort !== undefined) callers.set(request, { from: remotePort, to: localPort });
}

/**
 * Whether a request comes from a process of a run: a task's agent or a planner,
 * or anything one started. The daemon's token cannot say, since those may read
 * it too. So the system is asked which process holds the other end of the
 * connection, and that one's ancestors are looked for among the runners the
 * live hosts of `workspaces` record (ADR-0083 S4).
 *
 * It answers false where it cannot tell: on Windows, which makes no process
 * groups, for a process of another user, and for one that cut itself loose from
 * its runner on purpose. Such a process can also write Ordewell's own files, so
 * this is no wall against it (SECURITY.md, "What a task's agent can reach").
 */
export async function askedByRunner(request: Request, workspaces: () => Iterable<string>): Promise<boolean> {
  const caller = callers.get(request);
  if (!caller || process.platform === 'win32') return false;
  const pids = await (process.platform === 'linux' ? linuxHolders(caller) : lsofHolders(caller));
  if (pids.length === 0) return false;
  const groups = liveRunnerGroups(workspaces());
  for (const pid of pids) if (callerInRunnerGroup(await callerAncestry({ pid }), groups)) return true;
  return false;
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
