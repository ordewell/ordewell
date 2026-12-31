import * as fs from 'fs';
import * as path from 'path';
import { groupAlive, processAlive } from './processTree';
import { STATE_DIR } from './fsHelpers';
import { SESSIONS_SUBDIR, getSessionsDir, idSegment } from './sessionDir';

/**
 * A session's lease file as any process reads it (ADR-0049): the record a
 * host writes, and the judgement of whether that host still lives. The hosts
 * themselves take and refresh it in `services/sessionLease`; this half is
 * apart so a client that is no host can read it through `daemon-client`.
 */

/**
 * A lease not refreshed for this long is stale: its holder is gone, or its pid
 * now names another process. Several heartbeats, so a host whose event loop is
 * busy for a moment keeps its session.
 */
export const LEASE_STALE_MS = 60_000;

/**
 * What kind of process a host is, for the words a refusal names it in and the
 * surface the planner is told its user has. `ownerPid` is the TUI a private
 * daemon serves; `app` marks the daemon the desktop app forked.
 */
export type LeaseHostKind =
  | { kind: 'daemon'; port: number; ownerPid?: number; app?: 'desktop' }
  | { kind: 'vscode' };

/** A session's lease as its file records it. */
export interface SessionLeaseRecord {
  /** Minted once per host, so a restarted process at a reused pid is not mistaken for the holder. */
  hostId: string;
  pid: number;
  host?: LeaseHostKind;
  /** When this host took the lease. */
  since: string;
  /** Refreshed every heartbeat; stale past {@link LEASE_STALE_MS}. */
  heartbeatAt: string;
  /**
   * The process groups of the runners the holder had started and not seen
   * end. A host killed outright cannot stop them, and they go on writing in
   * the session's worktrees, so a takeover waits for them.
   */
  runnerGroups: number[];
  /**
   * Whether the holder's run is live: an attempt at work, a start pending, a
   * landing or Merge all under way. Much of that is only in the holder's
   * memory, so it says it here, for another host's landing interlock
   * (ADR-0062 G7). Absent from a holder that predates it.
   */
  runLive?: boolean;
  /**
   * The session was deleted by the host this record names, while another live
   * one held it: what tells that one to close it rather than save it back
   * (ADR-0049 L9). To a holder that predates this it reads as a takeover,
   * which stops its saves too.
   */
  deleted?: true;
}

const LEASE_FILE = 'lease.json';

/** Where a session's lease file is in its workspace, as parts: a client reading another machine's joins them its way. */
export function leaseParts(sessionId: string): string[] {
  return [STATE_DIR, SESSIONS_SUBDIR, idSegment(sessionId), LEASE_FILE];
}

/** A root session's lease file; a child writes none (ADR-0055 D13). */
export function leaseFile(sessionId: string, workspace?: string): string {
  return path.join(getSessionsDir(workspace), idSegment(sessionId), LEASE_FILE);
}

/** A refusal offers `kill -- -<group>` for these, and a file can come with a folder: 0, 1 or less there means far more than one group. */
const isRunnerGroup = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 1;

function isRecord(value: unknown): value is SessionLeaseRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return typeof r.hostId === 'string' && typeof r.pid === 'number' && typeof r.since === 'string'
    && typeof r.heartbeatAt === 'string' && Array.isArray(r.runnerGroups) && r.runnerGroups.every(isRunnerGroup);
}

/** The record a lease file's text holds; null for text no host could have written. */
export function parseLeaseRecord(raw: string): SessionLeaseRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The record on disk; null when there is none, or none any host could have written (every write is a rename). */
export function readLeaseRecord(file: string): SessionLeaseRecord | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  return parseLeaseRecord(raw);
}

/** Whether the host that wrote `record` lives, judged by its heartbeat and its pid. */
export function holderLives(record: SessionLeaseRecord, now: number, alive: (pid: number) => boolean): boolean {
  const beat = Date.parse(record.heartbeatAt);
  if (Number.isNaN(beat) || now - beat > LEASE_STALE_MS) return false;
  return alive(record.pid);
}

/** This far from now either way, a heartbeat says nothing of the pid it came with, which is another process's by then: a live host writes the time of its own clock within seconds, whatever it was before. */
const LEASE_ABANDONED_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether anything of the host that wrote `record` may still run, for a
 * clean-up that must not take what it works on. Wider than {@link holderLives},
 * which a takeover goes by: a computer that just woke, or whose clock moved,
 * has a stale heartbeat and a live host, and a dead host's runners go on.
 */
export function holderMayLive(record: SessionLeaseRecord): boolean {
  if (record.deleted) return false;
  if (record.runnerGroups.some((group) => groupAlive(group))) return true;
  return processAlive(record.pid) && Math.abs(Date.now() - Date.parse(record.heartbeatAt)) <= LEASE_ABANDONED_MS;
}

export interface LiveHolderProbes {
  now?: () => number;
  alive?: (pid: number) => boolean;
}

/**
 * The host that holds `sessionId` in `workspace` now, or null when none does.
 * For a client that holds no lease of its own and only needs to know whom to
 * reach: it does not weigh orphaned runners, which only a host taking over must.
 */
export function readLiveHolder(sessionId: string, workspace: string, probes: LiveHolderProbes = {}): SessionLeaseRecord | null {
  const record = readLeaseRecord(leaseFile(sessionId, workspace));
  if (!record || record.deleted) return null;
  return holderLives(record, (probes.now ?? Date.now)(), probes.alive ?? processAlive) ? record : null;
}

/** The id a session directory is named for: `idSegment` read backwards. */
function sessionIdOf(segment: string): string {
  return segment.startsWith('~') ? Buffer.from(segment.slice(1), 'hex').toString('utf-8') : segment;
}

/** Every session of `workspace` that a live host holds now, for a client looking for one to reach. */
export function listLiveHolders(workspace: string, probes: LiveHolderProbes = {}): Array<{ sessionId: string; record: SessionLeaseRecord }> {
  return leasedSessions(workspace, (sessionId) => readLiveHolder(sessionId, workspace, probes));
}

/** Every lease in `workspace`, whether or not its host lives. */
export function listLeases(workspace: string): Array<{ sessionId: string; record: SessionLeaseRecord }> {
  return leasedSessions(workspace, (sessionId) => readLeaseRecord(leaseFile(sessionId, workspace)));
}

function leasedSessions(workspace: string, read: (sessionId: string) => SessionLeaseRecord | null): Array<{ sessionId: string; record: SessionLeaseRecord }> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(getSessionsDir(workspace), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    const sessionId = sessionIdOf(entry.name);
    const record = read(sessionId);
    return record ? [{ sessionId, record }] : [];
  });
}
