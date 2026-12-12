import type { DaemonProbe, SessionLeaseRecord } from '@ordewell/core/daemon-client';
import type { DaemonCallResult, HolderView, JoinResult, StreamEvent } from '../../shared/bridge';
import type { DaemonRequest } from '../../shared/routes';

/** What a joined session's calls and socket go through: a {@link DaemonProxy} at the holder's port. */
export interface HolderProxy {
  call(request: DaemonRequest): Promise<DaemonCallResult>;
  stream(path: string, onEvent: (event: StreamEvent) => void): () => void;
}

export interface HolderDeps {
  /** The daemon contract this app speaks (ADR-0063 H3). */
  contract: number;
  /** The app's own daemon, which never needs joining. */
  ownPort(): number;
  /** The live holder of a session, from its lease file; null when none holds it. */
  readHolder(sessionId: string, workspace: string): SessionLeaseRecord | null;
  readToken(port: number): string | undefined;
  probe(port: number): Promise<DaemonProbe>;
  /** A proxy at `port` that reads `token` at each call, as a restarted daemon mints a new one. */
  connect(port: number, token: () => string | undefined): HolderProxy;
}

/** What a machine says of a session's lease; `token` reads the token of the daemon on a port there. */
export type HolderRead =
  | { ok: true; record: SessionLeaseRecord | null; token(port: number): string | undefined }
  /** The machine could not be asked, which says nothing of the session. */
  | { ok: false; message: string };

/** The way to one daemon: this machine's loopback, or a forward to another's. */
export interface HolderLink {
  /** Who answers there now. */
  probe(token: () => string | undefined): Promise<DaemonProbe>;
  proxy(token: () => string | undefined): HolderProxy;
  /** False once the way there is gone, so the next join opens another. */
  alive(): boolean;
  close(): void;
}

/** A machine whose sessions are joined: this one, or one reached over ssh (ADR-0084 M6). */
export interface HolderSite {
  /** Tells one machine's ports from another's; empty for this one. */
  id: string;
  /** The daemon the window already talks to there, which never needs joining. */
  ownPort(): number;
  read(sessionId: string, workspace: string): Promise<HolderRead>;
  reach(port: number, token: () => string | undefined): Promise<HolderLink>;
  /** Where asking costs a login and not a file read: how soon a refusal is worth asking again. */
  recheckMs?: number;
}

interface Connection {
  link: HolderLink;
  proxy: HolderProxy;
  /** Reads the holder's token as the latest join found how to. */
  token: () => string | undefined;
  /** The joins using it, as `owner\0sessionId`. */
  users: Set<string>;
  /** Every socket opened through it and not yet closed. */
  streams: Set<() => void>;
}

const joinKey = (owner: number, sessionId: string): string => `${owner}\0${sessionId}`;

type Refusal = Extract<JoinResult, { ok: false }>;

function holderName(record: SessionLeaseRecord, port: number): string {
  return record.host?.kind === 'daemon' && record.host.ownerPid !== undefined ? "The TUI's daemon" : `The daemon on :${port}`;
}

/**
 * The desktop app's connections to the daemons that hold sessions it shows
 * (ADR-0063 H8). A session another Ordewell daemon holds is joined, not taken:
 * that daemon stays its one live host (ADR-0049) and the app is one more of
 * its clients, as the TUI that started it is.
 *
 * Main decides what to join from the lease file, never from a port the page
 * names, and presents the holder's token itself, so the renderer sees neither.
 * A daemon is joined only once it proves it is the lease's own process and
 * speaks this app's contract. One connection serves every window and session
 * held by that daemon, and closes, with its sockets, when the last leaves.
 *
 * A window on another machine joins the same way at that machine's
 * {@link HolderSite}: lease and token read there, the holder reached through a
 * forward (ADR-0084 M6).
 */
export class HolderConnections {
  private readonly connections = new Map<string, Connection>();
  private readonly joins = new Map<string, string>();
  /** Another machine's daemon refused for its contract: its pid cannot change that, so it is not asked again. */
  private readonly mismatched = new Map<string, { pid: number; refusal: Refusal }>();
  /** Counts each window's departures, so a join it left behind keeps nothing open. */
  private readonly departed = new Map<number, number>();
  private readonly here: HolderSite;

  constructor(private readonly deps: HolderDeps) {
    this.here = {
      id: '',
      ownPort: () => deps.ownPort(),
      read: async (sessionId, workspace) => ({ ok: true, record: deps.readHolder(sessionId, workspace), token: (port) => deps.readToken(port) }),
      reach: async (port) => ({
        probe: () => deps.probe(port),
        proxy: (token) => deps.connect(port, token),
        alive: () => true,
        close: () => {},
      }),
    };
  }

  async join(owner: number, workspace: string, sessionId: string, site: HolderSite = this.here): Promise<JoinResult> {
    const result = await this.attempt(owner, workspace, sessionId, site);
    return result.ok || site.recheckMs === undefined ? result : { ...result, recheckMs: site.recheckMs };
  }

  private async attempt(owner: number, workspace: string, sessionId: string, site: HolderSite): Promise<JoinResult> {
    const departures = this.departed.get(owner);
    const read = await site.read(sessionId, workspace);
    if (!read.ok) return { ok: false, reason: 'unreachable', message: read.message };
    const record = read.record;
    if (!record) return { ok: false, reason: 'free', message: 'Nothing holds this session now.' };
    const host = record.host;
    if (host?.kind === 'vscode') {
      return { ok: false, reason: 'vscode', message: "VS Code runs this session inside its own window, so the app can't join it." };
    }
    if (!host) {
      return { ok: false, reason: 'no-host', message: `Held by an older Ordewell process (pid ${record.pid}) that doesn't say how to reach it.` };
    }
    const { port } = host;
    if (port === site.ownPort()) return { ok: false, reason: 'own', message: "This app's own daemon holds the session." };
    const tokenless = { ok: false, reason: 'token', message: `Can't read the token of the daemon on :${port}.` } as const;
    const token = (): string | undefined => read.token(port);
    if (token() === undefined) return tokenless;

    const at = `${site.id}\0${port}`;
    const known = this.mismatched.get(at);
    if (known?.pid === record.pid) return known.refusal;
    const open = this.connections.get(at)?.link;
    const reused = open?.alive() ? open : undefined;
    const link = reused ?? await site.reach(port, token);
    // Only a way opened for this join is this join's to close.
    const refuse = (refusal: Refusal): Refusal => {
      if (link !== reused) link.close();
      return refusal;
    };

    const probe = await link.probe(token);
    if (probe.kind === 'unauthorized') return refuse(tokenless);
    if (probe.kind === 'unverifiable') {
      // Before /api/server a daemon could not name itself: joining it would
      // drive a contract nobody checked.
      const who = host.ownerPid !== undefined ? "The TUI's daemon" : 'The daemon';
      return refuse({ ok: false, reason: 'mismatch', message: `${who} on :${port} can't say which Ordewell it is, likely an older version, so the app can't join it.` });
    }
    if (probe.kind !== 'daemon' || probe.identity.pid !== record.pid) {
      return refuse({ ok: false, reason: 'unreachable', message: `The daemon that holds this session no longer answers on :${port}.` });
    }
    const { version, contract } = probe.identity;
    if (contract !== this.deps.contract) {
      const refusal = refuse(this.mismatch(record, port, version, contract));
      if (site.id !== '') this.mismatched.set(at, { pid: record.pid, refusal });
      return refusal;
    }

    if (this.departed.get(owner) !== departures) {
      return refuse({ ok: false, reason: 'unreachable', message: 'The window left before the session was joined.' });
    }
    const key = joinKey(owner, sessionId);
    const previous = this.joins.get(key);
    if (previous !== undefined && previous !== at) this.leave(owner, sessionId);
    this.adopt(at, link, token);
    this.connections.get(at)?.users.add(key);
    this.joins.set(key, at);
    const holder: HolderView = {
      port,
      pid: record.pid,
      ...(host.ownerPid !== undefined ? { ownerPid: host.ownerPid } : {}),
      ...(version !== undefined ? { version } : {}),
      contract,
      since: record.since,
    };
    return { ok: true, holder };
  }

  private mismatch(record: SessionLeaseRecord, port: number, version: string | undefined, contract: number | undefined): Refusal {
    // A release from before the contract existed (0.12.6 on main answers
    // /api/server with only {pid, port}) is not an older build of this app:
    // say what it lacks, and how the session can still go on here.
    if (contract === undefined) {
      const name = holderName(record, port);
      const started = version ? `${name} is Ordewell ${version}, started by` : `${name} was started by`;
      return {
        ok: false,
        reason: 'mismatch',
        message: `${started} a release without desktop join support, so this app can't join it. Quit it and choose Continue here to carry the session on, or update Ordewell.`,
      };
    }
    const speaks = `${version ?? 'an older version'} (contract ${contract})`;
    return {
      ok: false,
      reason: 'mismatch',
      message: `${holderName(record, port)} is ${speaks}; this app speaks contract ${this.deps.contract}, so it can't join.`,
    };
  }

  /** Keep the one connection to a daemon: a new one, or in place of one whose way there is gone. */
  private adopt(at: string, link: HolderLink, token: () => string | undefined): void {
    const kept = this.connections.get(at);
    if (!kept) {
      const connection: Connection = { link, token, proxy: link.proxy(() => connection.token()), users: new Set(), streams: new Set() };
      this.connections.set(at, connection);
      return;
    }
    kept.token = token;
    if (kept.link === link) return;
    // A join made beside this one got there first: its way is the one kept.
    if (kept.link.alive()) {
      link.close();
      return;
    }
    for (const close of [...kept.streams]) close();
    kept.link.close();
    kept.link = link;
    kept.proxy = link.proxy(() => kept.token());
  }

  /** The holder's proxy for a session this window joined; undefined sends it to the app's own daemon. */
  route(owner: number, sessionId: string | undefined): HolderProxy | undefined {
    if (sessionId === undefined) return undefined;
    const at = this.joins.get(joinKey(owner, sessionId));
    const connection = at === undefined ? undefined : this.connections.get(at);
    if (!connection) return undefined;
    return {
      call: (request) => connection.proxy.call(request),
      stream: (path, onEvent) => {
        let open = true;
        const closeSocket = connection.proxy.stream(path, (event) => {
          if (event.kind === 'closed') forget();
          onEvent(event);
        });
        const forget = (): void => { open = false; connection.streams.delete(close); };
        const close = (): void => {
          if (!open) return;
          forget();
          closeSocket();
        };
        connection.streams.add(close);
        return close;
      },
    };
  }

  leave(owner: number, sessionId: string): void {
    const key = joinKey(owner, sessionId);
    const at = this.joins.get(key);
    if (at === undefined) return;
    this.joins.delete(key);
    const connection = this.connections.get(at);
    if (!connection) return;
    connection.users.delete(key);
    if (connection.users.size > 0) return;
    this.connections.delete(at);
    for (const close of [...connection.streams]) close();
    connection.link.close();
  }

  /** A window that closes or navigates away leaves every session it joined, and any it is still joining. */
  leaveAll(owner: number): void {
    this.departed.set(owner, (this.departed.get(owner) ?? 0) + 1);
    const prefix = `${owner}\0`;
    for (const key of [...this.joins.keys()]) {
      if (key.startsWith(prefix)) this.leave(owner, key.slice(prefix.length));
    }
  }

  /** On quit: every socket and forward ends; every holder keeps its session. */
  closeAll(): void {
    for (const key of [...this.joins.keys()]) {
      const split = key.indexOf('\0');
      this.leave(Number(key.slice(0, split)), key.slice(split + 1));
    }
  }
}
