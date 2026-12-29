import type { Escalation } from '@ordewell/core';
import { EMPTY_RUN, onPerson } from '@ordewell/core/plan-utils';
import { escalationOrigin, type HostState } from '@ordewell/ui';
import type { NotificationClick } from '../../../shared/bridge';
import type { FrameApi, Unregister } from '../../frame/api';
import { PLANNER_TAB } from '../../frame/layout';
import type { DaemonHost } from '../../session/DaemonHost';
import type { SessionRow } from '../../sessions';
import {
  subscribeSessionList,
  type SessionListSnapshot,
  type SessionListSubscription,
} from '../plan/useSessionList';
import { showEscalatedTask } from './escalationView';

export interface AttentionOptions {
  /** Poll interval override for tests; defaults to the shared session-list poller cadence. */
  pollMs?: number;
  /** Hears each list read, before the count it changes is shown. */
  onList?(rows: SessionRow[]): void;
}

/** What a task's run is doing, as the attention monitor reads it: work is at work or on its way. */
export function isLive(state: HostState): boolean {
  const activity = state.run.activity;
  return state.isExecuting
    || state.plan?.status === 'running'
    || activity?.starting === true
    || activity?.running === true
    || activity?.scheduled === true;
}

function taskOf(escalation: Escalation): string | undefined {
  return escalation.task?.id;
}

function bodyOf(escalation: Escalation): string {
  return [escalationOrigin(escalation), escalation.reason].filter(Boolean).join('. ');
}

function titleOf(escalation: Escalation): string {
  if (!escalation.task) return 'Needs you';
  return `${escalation.task.ref} ${escalation.task.title} needs you`;
}

let riseFallbackSeq = 0;

function uniqueRiseToken(): string {
  // Main's AttentionNotifier remembers ids for the app's lifetime, so each rise needs an id that survives renderer reloads.
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${Date.now()}-${globalThis.crypto.randomUUID()}`;
  }
  riseFallbackSeq += 1;
  return `${Date.now()}-${riseFallbackSeq}`;
}

function backgroundNotification(row: SessionRow, count: number) {
  const goal = row.goal.trim();
  const title = row.needsYou?.failed
    ? (goal ? `${goal} failed` : 'Session failed')
    : (goal ? `${goal} needs you` : 'Session needs you');
  const body = count === 1 ? '1 item needs your attention.' : `${count} items need your attention.`;
  return { id: `session-needs-you:${row.id}:${uniqueRiseToken()}`, title, body, sessionId: row.id };
}

/**
 * Keeps the title bar's count, the OS badge and the desktop notifications in
 * step with core's one derived list (ADR-0053) plus every other listed session
 * in the workspace via the shared session-list poller. It lives outside React
 * because a wait matters while every pane of the window is closed or on another
 * activity; the list itself is drawn by {@link NeedsYouList}.
 */
export function startAttention(api: FrameApi, host: DaemonHost, options?: AttentionOptions): Unregister {
  const notify = (): Window['ordewell']['notify'] | undefined => window.ordewell.notify;
  let sessionId = host.sessionId;
  let openCount = 0;
  let seen = new Set<string>();
  let baseline = true;
  let live = false;
  let ended = 0;
  let listed: SessionRow[] = [];
  let bgSeen = new Map<string, number>();
  let bgBaseline = true;
  let lastBadge: number | undefined;
  let lastRevision = host.getSnapshot().sessionsRevision;
  let disposed = false;
  let statusPushed = false;
  let listSub: SessionListSubscription | undefined;

  const syncCount = (openId: string, escalationsCount: number): void => {
    let otherCount = 0;
    for (const row of listed) {
      // The open session is counted from its live snapshot, never its list row, so nothing is counted twice.
      if (row.id !== openId) otherCount += row.needsYou?.count ?? 0;
    }
    const total = escalationsCount + otherCount;
    api.setNeedsYouCount(total);
    if (total !== lastBadge) {
      lastBadge = total;
      void notify()?.setBadge(total);
    }
  };

  const applyList = (listSnapshot: SessionListSnapshot): void => {
    if (disposed) return;
    // A transient failed poll keeps the last known background rows so the count and badge do not flicker to zero.
    if (!listSnapshot.ok || !listSnapshot.rows) return;

    const snapshot = host.getSnapshot();
    const openId = snapshot.sessionId;
    const escalationsCount = onPerson(snapshot.state.run.escalations).length;
    const rows = listSnapshot.rows;
    listed = rows;
    options?.onList?.(rows);

    const nextSeen = new Map<string, number>();
    for (const row of rows) {
      const count = row.needsYou?.count ?? 0;
      if (row.id === openId) {
        const seenOpen = Math.max(escalationsCount, count);
        if (seenOpen > 0) nextSeen.set(row.id, seenOpen);
        continue;
      }
      if (count > 0) nextSeen.set(row.id, count);
      if (!bgBaseline && count > (bgSeen.get(row.id) ?? 0)) {
        void notify()?.show(backgroundNotification(row, count));
      }
    }
    bgSeen = nextSeen;
    bgBaseline = false;

    syncCount(openId, escalationsCount);
  };

  const attachList = (): void => {
    if (disposed || listSub) return;
    const current = host.getSnapshot();
    listSub = subscribeSessionList(host.workspace, {
      ownId: current.readOnly ? undefined : current.sessionId,
      pollWhenHidden: true,
      ...(options?.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
      onChange: applyList,
    });
  };

  const detachList = (clearRows: boolean): void => {
    listSub?.unsubscribe();
    listSub = undefined;
    if (clearRows) {
      listed = [];
      options?.onList?.([]);
      const snapshot = host.getSnapshot();
      syncCount(snapshot.sessionId, onPerson(snapshot.state.run.escalations).length);
    }
  };

  const update = (): void => {
    const snapshot = host.getSnapshot();
    const allWaits = snapshot.state.run.escalations ?? [];
    const escalations = onPerson(allWaits);
    const sessionChanged = snapshot.sessionId !== sessionId;
    const revisionChanged = snapshot.sessionsRevision !== lastRevision;
    lastRevision = snapshot.sessionsRevision;

    if (sessionChanged && sessionId) {
      // Keep the larger of openCount and the list row's count so switching away before a live snapshot arrives does not re-notify.
      const listedCount = listed.find((row) => row.id === sessionId)?.needsYou?.count ?? 0;
      const outgoingCount = Math.max(openCount, listedCount);
      if (outgoingCount > 0) bgSeen.set(sessionId, outgoingCount);
      else bgSeen.delete(sessionId);
    }

    syncCount(snapshot.sessionId, escalations.length);

    // The session shown opened again in place (Check again, a rejoin) is reset to no plan and no run while its own are
    // read again: a baseline, as another session is, and not its run ending.
    const reset = snapshot.state.run === EMPTY_RUN && !snapshot.state.plan;
    if (sessionChanged || reset) {
      sessionId = snapshot.sessionId;
      baseline = true;
      live = isLive(snapshot.state);
    }

    // One the planner takes and leaves again was told of already; one it had from the start is told of only once it leaves it.
    const ids = new Set(allWaits.filter((e) => !e.withPlanner || seen.has(e.id)).map((e) => e.id));
    if (baseline) {
      // What already waits when a session opens is on screen: no notification for it.
      seen = ids;
      if (snapshot.state.run !== EMPTY_RUN) baseline = false;
    } else {
      for (const escalation of escalations) {
        if (seen.has(escalation.id)) continue;
        void notify()?.show({
          id: escalation.id,
          title: titleOf(escalation),
          body: bodyOf(escalation),
          sessionId: snapshot.sessionId,
          ...(taskOf(escalation) !== undefined ? { taskId: taskOf(escalation) } : {}),
          ...(escalation.plan ? { childId: escalation.plan.sessionId } : {}),
        });
      }
      seen = ids;
    }

    openCount = escalations.length;

    const nowLive = isLive(snapshot.state);
    if (live && !nowLive) {
      ended += 1;
      void notify()?.show({
        id: `run-ended:${snapshot.sessionId}:${ended}`,
        title: snapshot.state.plan?.status === 'completed' ? 'Run finished' : 'Run ended',
        body: snapshot.goal ? `${snapshot.goal} is no longer running.` : 'The run is no longer running.',
        sessionId: snapshot.sessionId,
      });
    }
    live = nowLive;

    listSub?.setOwnId(snapshot.readOnly ? undefined : snapshot.sessionId);
    if (sessionChanged || revisionChanged) listSub?.refresh();
  };

  const offHost = host.subscribe(update);
  const offStatus = window.ordewell?.daemon?.onStatus?.((status) => {
    statusPushed = true;
    if (status.state === 'connected') attachList();
    else detachList(true);
  });
  const showClicked = async (click: NotificationClick): Promise<void> => {
    if (click.sessionId && click.sessionId !== host.sessionId) {
      await host.open(click.sessionId);
      // A refused or superseded open leaves another session shown: its tasks and planner are not the ones clicked.
      if (host.sessionId !== click.sessionId) return;
    }
    if (click.childId) {
      void host.handle({ type: 'openChild', childId: click.childId, ...(click.taskId ? { taskId: click.taskId } : {}) });
    } else if (click.taskId) {
      // Right after an open the run may not be read yet: with no kind, the task's card is shown.
      const escalation = (host.getSnapshot().state.run.escalations ?? []).find((item) => !item.plan && item.task?.id === click.taskId);
      showEscalatedTask(host, click.taskId, escalation?.kind);
    } else {
      api.openTab(PLANNER_TAB);
    }
  };
  const offClick = notify()?.onClick((click) => { void showClicked(click); });
  update();
  attachList();
  void window.ordewell?.daemon?.status?.().then((status) => {
    if (disposed || statusPushed) return;
    if (status.state !== 'connected') detachList(true);
  });

  return () => {
    disposed = true;
    detachList(false);
    offHost();
    offStatus?.();
    offClick?.();
    api.setNeedsYouCount(0);
    void notify()?.setBadge(0);
  };
}
