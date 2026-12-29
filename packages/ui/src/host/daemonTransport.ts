import { DaemonRefusal, refusalOf, type DaemonRouteId, type RouteBody, type RouteResponse } from '@ordewell/core/plan-utils';

/**
 * How a host reaches the daemon that runs its sessions: one call to a named
 * route, and one session's socket. The session logic in {@link DaemonSessionHost}
 * sees only this, so each host is an adapter: the desktop renderer over IPC to
 * main's proxy, the phone over its encrypted relay, VS Code over its own client.
 * A route is only ever its id, with its parameters: the transport turns it into
 * a request, so a host that keeps an allowlist (main does) keeps it there.
 */
export interface DaemonTransport {
  /** One route's answer as JSON, or why it failed. Never throws for a daemon's refusal: {@link daemonCall} reads it. */
  call(route: DaemonRouteId, params?: DaemonRouteParams, body?: unknown): Promise<DaemonCallResult>;
  /** The session's socket: each frame as it comes, then `closed` once. Returns the unsubscribe. */
  subscribe(sessionId: string, listener: (event: StreamEvent) => void): () => void;
  /**
   * A child plan's own socket, `/ws/session/:root/child/:childId`: each frame as
   * it comes, then `closed` once. Returns the unsubscribe. Absent from a host
   * that cannot open one, whose chat then reads a child plan once and says so.
   */
  subscribeChild?(rootId: string, childId: string, listener: (event: StreamEvent) => void): () => void;
  /** Whether the daemon answers now. Only `connected` is read: any other state is "not yet". */
  status(): Promise<DaemonConnection>;
  /** Each change of {@link status}. Returns the unsubscribe. */
  onStatus(listener: (status: DaemonConnection) => void): () => void;
  /**
   * Drive a session another daemon holds through that daemon (ADR-0063 H8):
   * the transport routes the session's calls and socket there until
   * {@link leave}. A host that cannot reach another daemon answers
   * `{ ok: false, reason: 'no-host' }`, and the session is shown read-only.
   */
  join(sessionId: string): Promise<JoinResult>;
  leave(sessionId: string): Promise<void>;
}

/** A route's path segments and query, by name; the transport encodes them. */
export type DaemonRouteParams = Readonly<Record<string, string>>;

export type DaemonCallResult =
  | { ok: true; status: number; data: unknown }
  /**
   * `status` is absent when no response came back at all. `lost` is a transport
   * whose connection went under a call that changes something, saying what it
   * knows of it: it was never made, or it left and may have been carried out.
   */
  | { ok: false; status?: number; error: string; data?: unknown; lost?: LostKind };

export type LostKind = 'not-made' | 'unanswered';

/** A call the connection was lost under. Nothing asks it again by itself: only a person does, once they see what the session holds. */
export class LostCall extends DaemonRefusal {
  constructor(message: string, readonly lost: LostKind) {
    super(message);
    this.name = 'LostCall';
  }
}

/** Refused by a computer whose Ordewell is older than the route: it refuses a phone every path it does not know. */
export function isUnknownRoute(error: unknown): boolean {
  return error instanceof DaemonRefusal && !error.code && (error.status === 403 || error.status === 404);
}

export type StreamEvent =
  | { kind: 'frame'; frame: unknown }
  | { kind: 'closed'; code: number; reason: string };

/** The connection as the transport sees it: a host's own states carry more, which the session logic does not read. */
export interface DaemonConnection {
  state: string;
}

/** The daemon that holds a session this host joined (ADR-0063 H8), for the joined chip and status bar. */
export interface HolderView {
  port: number;
  /** The daemon's process. */
  pid: number;
  /** The TUI the daemon serves, when it is a TUI's private daemon. */
  ownerPid?: number;
  version?: string;
  /** Absent when the holder is known only from the lease, as after it exited. */
  contract?: number;
  /** When it took the session. */
  since: string;
}

/**
 * Why a held session was not joined: `free`, nothing holds it any longer;
 * `vscode`, its host runs it in-process with nothing to join; `own`, this
 * host's daemon is the holder; the rest are each a reason the join failed.
 */
export type JoinRefusal = 'free' | 'vscode' | 'own' | 'no-host' | 'token' | 'unreachable' | 'mismatch';

export type JoinResult =
  | { ok: true; holder: HolderView }
  /** `recheckMs`: how soon to ask again, where asking is a login to another machine (ADR-0084). */
  | { ok: false; reason: JoinRefusal; message: string; recheckMs?: number };

/**
 * One call to the daemon, answered with its JSON or thrown as a
 * `DaemonRefusal`. The daemon's own `error` wins over the transport's summary
 * of it: a refusal is the seam's sentence, and that is what is shown. The body
 * and the answer are the route row's own types (core's `DAEMON_ROUTES`).
 */
export async function daemonCall<Id extends DaemonRouteId>(transport: DaemonTransport, route: Id, params?: DaemonRouteParams, body?: RouteBody<Id>): Promise<RouteResponse<Id>> {
  const result = await transport.call(route, params, body);
  // The transport hands back JSON it did not parse into a type; the table is what says which type this id answers with.
  if (result.ok) return result.data as RouteResponse<Id>;
  if (result.lost) throw new LostCall(result.error, result.lost);
  throw refusalOf(result.status, result.data, result.error);
}

/** {@link daemonCall} over the transport a host holds: the same rows, the same refusals. */
export type DaemonCall = <Id extends DaemonRouteId>(route: Id, params?: DaemonRouteParams, body?: RouteBody<Id>) => Promise<RouteResponse<Id>>;

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
