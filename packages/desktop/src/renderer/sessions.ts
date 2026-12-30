import type { ConnectedMachine, SessionHolder, SessionNeedsYou, SessionPlannerActivity, SessionRunActivity } from '@ordewell/core';
import { parseMachines } from '@ordewell/ui/host';

export interface SessionRow {
  id: string;
  goal: string;
  status: string;
  taskCount: number;
  updatedAt: string;
  /** The daemon's word that the session's run is at work now; absent when it is not, or the daemon predates saying so. */
  run?: SessionRunActivity;
  /** The daemon's word that the session's planner is at work now; absent when it is not, or the daemon predates saying so. */
  planner?: SessionPlannerActivity;
  /** The daemon's word that something in the session waits on the user; absent when nothing does, or the daemon predates saying so. */
  needsYou?: SessionNeedsYou;
  /** Its run landed work that is not in the user's branch, by its saved record; absent from a daemon that predates saying so. */
  unmerged?: true;
  /** Beside `unmerged`: how far its run came where it was cut off, in core's words. */
  interrupted?: string;
  /** The other machines on it, as the daemon tells the machine doing the work (ADR-0084 M9). */
  connected?: ConnectedMachine[];
  /** The live host that has it open, when that is not the daemon listing it. */
  heldBy?: SessionHolder;
  /** What its data dir holds on disk, as the daemon measured it; absent from a daemon older than that. */
  dataBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** A listed run's activity; its counts only as a pair, since "Running 3/" says nothing. */
function parseRun(value: unknown): SessionRunActivity | undefined {
  if (!isRecord(value) || value.live !== true) return undefined;
  return isCount(value.done) && isCount(value.total) ? { live: true, done: value.done, total: value.total } : { live: true };
}

/** A listed wait: its count, at least one, and whether one of them is a failure. */
function parseNeedsYou(value: unknown): SessionNeedsYou | undefined {
  if (!isRecord(value) || !isCount(value.count) || value.count === 0) return undefined;
  return value.failed === true ? { count: value.count, failed: true } : { count: value.count };
}

/** A listed holder: its pid, and what kind of host where it says; a kind this window cannot read is left out. */
function parseHolder(value: unknown): SessionHolder | undefined {
  if (!isRecord(value) || !isCount(value.pid)) return undefined;
  const { pid, host } = value;
  if (isRecord(host) && host.kind === 'vscode') return { pid, host: { kind: 'vscode' } };
  if (isRecord(host) && host.kind === 'daemon' && isCount(host.port)) {
    return { pid, host: { kind: 'daemon', port: host.port, ...(isCount(host.ownerPid) ? { ownerPid: host.ownerPid } : {}) } };
  }
  return { pid };
}

// A row's machines read as a `presence` frame's do: the session host reads those.
export { parseMachines };

/** Sessions other than the open one whose finished run waits to be merged: Needs you lists them, since their own list is not drawn. */
export function waitingToMerge(rows: readonly SessionRow[], openId: string | undefined): SessionRow[] {
  return rows.filter((row) => row.id !== openId && row.unmerged && row.needsYou && !row.run);
}

/** GET /api/sessions's `SessionListEntry[]`, newest first and one per id; undefined when the answer is not that list. */
export function parseSessions(data: unknown): SessionRow[] | undefined {
  if (!Array.isArray(data)) return undefined;
  const rows: SessionRow[] = [];
  for (const meta of data) {
    if (!isRecord(meta) || typeof meta.id !== 'string') return undefined;
    const run = parseRun(meta.run);
    const planner = isRecord(meta.planner) && meta.planner.live === true ? { live: true as const } : undefined;
    const needsYou = parseNeedsYou(meta.needsYou);
    const connected = parseMachines(meta.connected);
    const heldBy = parseHolder(meta.heldBy);
    rows.push({
      id: meta.id,
      goal: typeof meta.goal === 'string' ? meta.goal : '',
      status: typeof meta.status === 'string' ? meta.status : 'unknown',
      taskCount: typeof meta.taskCount === 'number' ? meta.taskCount : 0,
      updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : typeof meta.createdAt === 'string' ? meta.createdAt : '',
      ...(run ? { run } : {}),
      ...(planner ? { planner } : {}),
      ...(needsYou ? { needsYou } : {}),
      ...(meta.unmerged === true ? { unmerged: true as const, ...(typeof meta.interrupted === 'string' ? { interrupted: meta.interrupted } : {}) } : {}),
      ...(connected.length > 0 ? { connected } : {}),
      ...(heldBy ? { heldBy } : {}),
      ...(isCount(meta.dataBytes) ? { dataBytes: meta.dataBytes } : {}),
    });
  }
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // One row per id, the newest: a daemon from before one file per session can list an id twice.
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

/** The Sessions list's order once the pins are laid over it, as the TUI's and VS Code's pickers order theirs. */
export { pinnedFirst } from '@ordewell/core/plan-utils';
