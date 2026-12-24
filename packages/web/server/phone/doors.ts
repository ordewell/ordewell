import type { Duplex } from 'node:stream';
import {
  DAEMON_CONTRACT, DAEMON_ROUTES, probeDaemon, readDaemonToken, readLiveHolder, type DaemonProbe, type RouteSpec, type SessionLeaseRecord,
} from '@ordewell/core';

/** The way to one daemon on this computer, and what it admits a client by. */
export interface Door {
  port: number;
  token: string;
  /** A connection in memory to this process's own server; absent, its loopback port is dialled. */
  connect?: () => Duplex;
}

/** Where a phone's request names a session: what decides which daemon answers it. */
export interface SessionRef {
  sessionId: string;
  workspace: string;
}

export interface DoorProbes {
  holder(ref: SessionRef): SessionLeaseRecord | null;
  token(port: number): string | undefined;
  probe(port: number): Promise<DaemonProbe>;
}

const PROBES: DoorProbes = {
  holder: ({ sessionId, workspace }) => readLiveHolder(sessionId, workspace),
  token: (port) => readDaemonToken(port),
  probe: (port) => probeDaemon(port),
};

/** How long a daemon that proved itself is taken at its word: a screen's burst of calls asks once. */
const PROVED_MS = 5_000;

/**
 * Which daemon answers a phone: this one, or for a session another holds, that
 * one, as the desktop app joins it (ADR-0063 H8). The holder keeps the session,
 * and is reached only once it proves to be the lease's own process and speaks
 * this contract. Any other, a VS Code window or an older daemon, leaves the
 * session to this daemon, which shows it read-only and says who holds it.
 */
export class Doors {
  private readonly proved = new Map<number, { pid: number; at: number }>();

  constructor(private readonly own: Door, private readonly probes: DoorProbes = PROBES) {}

  /** The daemon to ask, or undefined when the one that holds the session does not answer. */
  async for(ref: SessionRef | undefined): Promise<Door | undefined> {
    if (!ref) return this.own;
    let record: SessionLeaseRecord | null;
    try {
      record = this.probes.holder(ref);
    } catch {
      // The daemon's own answer says what is wrong with the folder.
      return this.own;
    }
    if (record?.host?.kind !== 'daemon' || record.host.port === this.own.port) return this.own;
    const { port } = record.host;
    const token = this.probes.token(port);
    if (token === undefined) return this.own;
    const known = this.proved.get(port);
    if (known?.pid === record.pid && Date.now() - known.at < PROVED_MS) return { port, token };
    const probe = await this.probes.probe(port);
    if (probe.kind !== 'daemon' || probe.identity.pid !== record.pid) return probe.kind === 'unauthorized' ? this.own : undefined;
    if (probe.identity.contract !== DAEMON_CONTRACT) return this.own;
    this.proved.set(port, { pid: record.pid, at: Date.now() });
    return { port, token };
  }
}

const ROWS: readonly RouteSpec[] = Object.values(DAEMON_ROUTES);

/** The session a call answers for, by its row: in the path, or as `sessionId` in the query or the body. */
export function sessionOfCall(method: string, target: URL, body: unknown): SessionRef | undefined {
  const segments = target.pathname.split('/');
  const fields = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  for (const row of ROWS) {
    if (row.method !== method || (!row.live && !row.sessionIn)) continue;
    const pattern = row.path.split('/');
    if (pattern.length !== segments.length || !pattern.every((part, i) => part.startsWith(':') || part === segments[i])) continue;
    const named = row.live ? decoded(segments[pattern.indexOf(`:${row.live}`)]) : row.sessionIn === 'query' ? target.searchParams.get('sessionId') : fields.sessionId;
    return refOf(named, target.searchParams.get('workspace') ?? fields.workspace);
  }
  return undefined;
}

/** The session a stream follows: a child plan is held by the daemon that holds its root. */
export function sessionOfStream(target: URL): SessionRef | undefined {
  return refOf(decoded(target.pathname.split('/')[3]), target.searchParams.get('workspace'));
}

function refOf(sessionId: unknown, workspace: unknown): SessionRef | undefined {
  // A lease is a file in its workspace: without one named, only this daemon can know the session.
  return typeof sessionId === 'string' && sessionId && typeof workspace === 'string' && workspace ? { sessionId, workspace } : undefined;
}

function decoded(segment: string | undefined): string | undefined {
  try {
    return segment === undefined ? undefined : decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}
