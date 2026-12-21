import { useEffect, useRef, useState } from 'react';
import type { DaemonCallResult } from '../../../shared/bridge';
import { parseSessions, type SessionRow } from '../../sessions';

/** How soon the list is read again while a row it speaks for has a run or its planner live, or a wait: its row should settle soon after the run or the wait does. */
export const LIVE_LIST_MS = 5_000;
/** How soon otherwise: a run another window or host starts in a session not open here sends this one no frame to say so. */
export const IDLE_LIST_MS = 15_000;

/** The rows, or why there are none to show; undefined until the first answer. */
export type SessionList = SessionRow[] | string | undefined;

const UNREADABLE = 'The daemon sent a session list this app cannot read.';

/**
 * Each workspace's last rows, for a list drawn again (a sidebar docked by a
 * wider window): it starts from them rather than from a wait, and reads
 * afresh at once as any list does.
 */
const lastRows = new Map<string, SessionRow[]>();

function withoutRun(row: SessionRow): SessionRow {
  const saved = { ...row };
  delete saved.run;
  delete saved.planner;
  delete saved.needsYou;
  return saved;
}

export interface SessionListSnapshot {
  /** Rows or error string for the sidebar list (drops live fields on a failed read). */
  sidebar: SessionList;
  /** Last successfully parsed rows; kept across transient read failures. */
  rows: SessionRow[] | undefined;
  /** Whether the latest settled read succeeded. */
  ok: boolean;
}

export interface SessionListSubscriberOptions {
  /** Session whose live run this subscriber already tracks over its own socket (undefined when read-only or none). */
  ownId?: string;
  /** Keep polling at IDLE_LIST_MS while the window is hidden (used by background attention). */
  pollWhenHidden?: boolean;
  /** Optional poll interval override for tests. */
  pollMs?: number;
  /** Called whenever a read settles. */
  onChange: (snapshot: SessionListSnapshot) => void;
}

export interface SessionListSubscription {
  setOwnId(ownId: string | undefined): void;
  refresh(): void;
  unsubscribe(): void;
}

interface SubscriberEntry {
  ownId: string | undefined;
  pollWhenHidden: boolean;
  pollMs: number | undefined;
  onChange: (snapshot: SessionListSnapshot) => void;
}

/**
 * One shared `sessions.list` poller per workspace so the sidebar and background
 * attention share a single timer and request stream (one read at a time).
 */
class WorkspaceSessionPoller {
  private readonly subscribers = new Set<SubscriberEntry>();
  private disposed = false;
  private inFlight = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private otherLive = false;
  private sidebar: SessionList;
  private rows: SessionRow[] | undefined;
  private ok = false;

  constructor(
    private readonly workspace: string,
    private readonly onEmpty: () => void,
  ) {
    const cached = lastRows.get(workspace);
    this.sidebar = cached;
    this.rows = cached;
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  private readonly onVisibility = (): void => {
    if (this.disposed) return;
    if (document.visibilityState === 'visible') this.read();
    else this.schedule();
  };

  private customPollMs(): number | undefined {
    let min: number | undefined;
    for (const sub of this.subscribers) {
      if (sub.pollMs !== undefined) min = min === undefined ? sub.pollMs : Math.min(min, sub.pollMs);
    }
    return min;
  }

  private anyPollWhenHidden(): boolean {
    for (const sub of this.subscribers) {
      if (sub.pollWhenHidden) return true;
    }
    return false;
  }

  private recomputeOtherLive(): void {
    if (!this.rows) {
      this.otherLive = false;
      return;
    }
    this.otherLive = this.rows.some((s) => {
      if (!(s.run || s.planner || s.needsYou)) return false;
      for (const sub of this.subscribers) {
        if (s.id !== sub.ownId) return true;
      }
      return false;
    });
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || this.subscribers.size === 0) return;
    const hidden = document.visibilityState === 'hidden';
    if (hidden && !this.anyPollWhenHidden()) return;
    const custom = this.customPollMs();
    // While hidden, poll only at the idle cadence for attention's badge and notifications.
    const delay = custom ?? (hidden ? IDLE_LIST_MS : this.otherLive ? LIVE_LIST_MS : IDLE_LIST_MS);
    this.timer = setTimeout(() => this.read(), delay);
  }

  private settle(answer: SessionRow[] | string): void {
    this.inFlight = false;
    // Another workspace's list, or one read after every subscriber left, is no answer for this one.
    if (this.disposed) return;
    if (Array.isArray(answer)) {
      this.sidebar = answer;
      this.rows = answer;
      this.ok = true;
      lastRows.set(this.workspace, answer);
    } else {
      this.ok = false;
      // A read that failed keeps the sidebar's rows as saved (without stale live markers), while keeping `rows` for attention.
      this.sidebar = Array.isArray(this.sidebar) ? this.sidebar.map(withoutRun) : answer;
    }
    this.recomputeOtherLive();
    const snapshot: SessionListSnapshot = { sidebar: this.sidebar, rows: this.rows, ok: this.ok };
    for (const sub of [...this.subscribers]) {
      if (!this.disposed && this.subscribers.has(sub)) sub.onChange(snapshot);
    }
    if (this.disposed) return;
    if (this.again) {
      this.again = false;
      this.read();
    } else {
      this.schedule();
    }
  }

  read(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;
    const daemon = window.ordewell?.daemon;
    if (!daemon?.call) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    this.inFlight = true;
    void daemon.call('sessions.list', { workspace: this.workspace }).then(
      (result: DaemonCallResult) => this.settle(result.ok ? parseSessions(result.data) ?? UNREADABLE : result.error),
      (err: unknown) => this.settle(err instanceof Error ? err.message : String(err)),
    );
  }

  subscribe(options: SessionListSubscriberOptions): SessionListSubscription {
    const entry: SubscriberEntry = {
      ownId: options.ownId,
      pollWhenHidden: options.pollWhenHidden ?? false,
      pollMs: options.pollMs,
      onChange: options.onChange,
    };
    const wasEmpty = this.subscribers.size === 0;
    this.subscribers.add(entry);
    this.recomputeOtherLive();
    if (this.ok && this.rows !== undefined) {
      entry.onChange({ sidebar: this.sidebar, rows: this.rows, ok: this.ok });
    }
    // First subscriber starts polling immediately; later subscribers piggyback on an in-flight read or kick one off when idle.
    if (wasEmpty || (!this.inFlight && !this.ok)) {
      this.read();
    } else if (!this.inFlight) {
      this.schedule();
    }
    return {
      setOwnId: (ownId: string | undefined) => {
        if (entry.ownId === ownId) return;
        entry.ownId = ownId;
        this.recomputeOtherLive();
      },
      refresh: () => {
        if (!this.disposed && this.subscribers.has(entry)) this.read();
      },
      unsubscribe: () => {
        if (!this.subscribers.delete(entry)) return;
        if (this.subscribers.size === 0) {
          this.dispose();
          this.onEmpty();
        } else {
          this.recomputeOtherLive();
          if (!this.inFlight) this.schedule();
        }
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.subscribers.clear();
    document.removeEventListener('visibilitychange', this.onVisibility);
  }
}

const pollers = new Map<string, WorkspaceSessionPoller>();

/** Subscribe to a workspace's shared `sessions.list` poller; the poller lives while at least one subscriber holds it. */
export function subscribeSessionList(workspace: string, options: SessionListSubscriberOptions): SessionListSubscription {
  let poller = pollers.get(workspace);
  if (!poller) {
    const created = new WorkspaceSessionPoller(workspace, () => {
      if (pollers.get(workspace) === created) pollers.delete(workspace);
    });
    pollers.set(workspace, created);
    poller = created;
  }
  return poller.subscribe(options);
}

/** Tests start from no list read and no active pollers. */
export function forgetSessionLists(): void {
  lastRows.clear();
  for (const poller of pollers.values()) poller.dispose();
  pollers.clear();
}

/**
 * The workspace's sessions, as GET /api/sessions lists them, kept fresh for
 * every row but `ownId`'s, the session whose run this window hears over its
 * own socket (undefined when the open one is read-only). Shares one poller per
 * workspace with background attention so the daemon answers one list per
 * interval. `changed` is the open session's own news (a new id, a goal, a plan
 * status) and reads again at once.
 */
export function useSessionList(workspace: string, connected: boolean, ownId: string | undefined, changed: string): SessionList {
  const [listed, setListed] = useState<{ workspace: string; sessions: SessionList } | undefined>(() => {
    const rows = lastRows.get(workspace);
    return rows ? { workspace, sessions: rows } : undefined;
  });
  const ownRef = useRef(ownId);
  const subRef = useRef<SessionListSubscription>();

  useEffect(() => {
    if (!connected) return;
    const sub = subscribeSessionList(workspace, {
      ownId: ownRef.current,
      onChange: (snapshot) => {
        setListed({ workspace, sessions: snapshot.sidebar });
      },
    });
    subRef.current = sub;
    return () => {
      subRef.current = undefined;
      sub.unsubscribe();
    };
  }, [workspace, connected]);

  const seen = useRef(changed);
  useEffect(() => {
    ownRef.current = ownId;
    subRef.current?.setOwnId(ownId);
    if (seen.current === changed) return;
    seen.current = changed;
    subRef.current?.refresh();
  }, [ownId, changed]);

  return listed?.workspace === workspace ? listed.sessions : undefined;
}
