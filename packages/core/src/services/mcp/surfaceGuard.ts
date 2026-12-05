import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { holderLives, readLeaseRecord, type LiveHolderProbes } from '../../utils/leaseRecord';
import { processAlive, runnerGroups } from '../../utils/processTree';
import { getSessionsDir } from '../../utils/sessionDir';

/**
 * The second layer of `ordewell mcp`'s recursion guard (ADR-0083 S4). Codex
 * gives a stdio server only a whitelisted environment, so the runner marker
 * never reaches an `ordewell mcp` it starts; what does reach the daemon is the
 * caller's ancestry, and a runner is the leader of a process group a live host
 * records in its session lease (ADR-0049).
 *
 * Only groups are compared, never a host's pid: a VS Code Copilot server may
 * share the Ordewell extension's host process, and a person's own client is
 * not a runner. On Windows `spawnInOwnGroup` makes no groups, so nothing is
 * recorded and this layer holds nothing there: layers 1 and 3 carry the guard.
 */

/** One process of the caller's chain, as `ps` reports it. */
export interface CallerProcess {
  pid: number;
  pgid: number;
}

/** What a runner that reached start_plan is told: it never starts a plan of its own. */
export const RUNNER_PLAN_REFUSAL = 'start_plan is refused inside an Ordewell run: a runner never starts a plan of its own. '
  + 'If this work needs a plan of its own, say so in your handoff, and the plan above can delegate it as a child plan (ADR-0055). '
  + 'The read tools stay available.';

const MAX_DEPTH = 64;

export interface AncestryOptions {
  platform?: NodeJS.Platform;
  pid?: number;
  /** Every process as `pid ppid pgid` lines. */
  ps?: () => Promise<string>;
}

function psTable(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/**
 * This process and each ancestor up to the root, with its process group.
 * Empty on Windows, and when `ps` cannot answer, which `ordewell mcp` then
 * refuses to plan on (ADR-0083 S4.2).
 */
export async function callerAncestry({ platform = process.platform, pid = process.pid, ps = psTable }: AncestryOptions = {}): Promise<CallerProcess[]> {
  if (platform === 'win32') return [];
  let table: string;
  try {
    table = await ps();
  } catch {
    return [];
  }
  const rows = new Map<number, { ppid: number; pgid: number }>();
  for (const line of table.split('\n')) {
    const [p, pp, pg] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(p) && Number.isInteger(pp) && Number.isInteger(pg)) rows.set(p, { ppid: pp, pgid: pg });
  }
  const chain: CallerProcess[] = [];
  for (let at: number | undefined = pid; at !== undefined && chain.length < MAX_DEPTH;) {
    const row = rows.get(at);
    if (!row) break;
    chain.push({ pid: at, pgid: row.pgid });
    at = row.ppid > 0 && row.ppid !== at ? row.ppid : undefined;
  }
  return chain;
}

/** The caller's ancestry as a request body carries it: anything else is dropped. */
export function parseCallerAncestry(value: unknown): CallerProcess[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const { pid, pgid } = (entry ?? {}) as Record<string, unknown>;
    return Number.isInteger(pid) && Number.isInteger(pgid) ? [{ pid: pid as number, pgid: pgid as number }] : [];
  }).slice(0, MAX_DEPTH);
}

export interface RunnerGroupProbes extends LiveHolderProbes {
  /** The groups this host's own runners lead, which its lease records only at the next heartbeat. */
  own?: () => number[];
}

/** A folder and each folder above it: a task's worktree and a subfolder both sit under the workspace whose sessions they belong to. */
function* withAncestors(folder: string): Generator<string> {
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    yield at;
    if (path.dirname(at) === at) return;
  }
}

/**
 * The runner groups every live host records for a session in `workspaces`
 * or a folder above one, with this host's own. A host's lease lists all its
 * runner groups, whichever session started them.
 */
export function liveRunnerGroups(workspaces: Iterable<string>, probes: RunnerGroupProbes = {}): Set<number> {
  const now = (probes.now ?? Date.now)();
  const alive = probes.alive ?? processAlive;
  const groups = new Set((probes.own ?? runnerGroups)());
  for (const workspace of new Set([...workspaces].flatMap((w) => [...withAncestors(w)]))) {
    const dir = getSessionsDir(workspace);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let record;
      try {
        record = readLeaseRecord(path.join(dir, entry.name, 'lease.json'));
      } catch {
        continue;
      }
      if (record && holderLives(record, now, alive)) for (const group of record.runnerGroups) groups.add(group);
    }
  }
  return groups;
}

/** Whether a process of the caller's chain leads or sits in one of `groups`. Always false on Windows (see above). */
export function callerInRunnerGroup(ancestry: readonly CallerProcess[], groups: Iterable<number>, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return false;
  const runners = new Set(groups);
  return ancestry.some(({ pid, pgid }) => runners.has(pid) || runners.has(pgid));
}
