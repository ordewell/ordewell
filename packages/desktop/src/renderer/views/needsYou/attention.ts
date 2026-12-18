import type { Escalation } from '@ordewell/core';
import { EMPTY_RUN } from '@ordewell/core/plan-utils';
import type { HostState } from '@ordewell/ui';
import type { DaemonCallResult, NotificationClick } from '../../../shared/bridge';
import type { FrameApi, Unregister } from '../../frame/api';
import { PLANNER_TAB } from '../../frame/layout';
import type { DaemonHost } from '../../session/DaemonHost';
import { parseSessions, type SessionRow } from '../../sessions';
import { IDLE_LIST_MS, LIVE_LIST_MS } from '../plan/useSessionList';
import { showEscalatedTask } from './escalationView';

export interface AttentionOptions {
  /** Poll interval for other sessions' waits; defaults to LIVE_LIST_MS / IDLE_LIST_MS. */
  pollMs?: number;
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
  return escalation.reason;
}

function titleOf(escalation: Escalation): string {
  if (!escalation.task) return 'Needs you';
  return `${escalation.task.ref} ${escalation.task.title} needs you`;
}

function backgroundNotification(row: SessionRow, count: number, seq: number) {
  const goal = row.goal.trim();
  const title = row.needsYou?.failed
    ? (goal ? `${goal} failed` : 'Session failed')
    : (goal ? `${goal} needs you` : 'Session needs you');
  const body = count === 1 ? '1 item needs your attention.' : `${count} items need your attention.`;
  return { id: `session-needs-you:${row.id}:${seq}`, title, body, sessionId: row.id };
}

/**
 * Keeps the title bar's count, the OS badge and the desktop notifications in
 * step with core's one derived list (ADR-0053) plus every other listed session
 * in the workspace. It lives outside React because a wait matters while every
 * pane of the window is closed or on another activity; the list itself is drawn
 * by {@link NeedsYouList}.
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
  let bgNotified = 0;
  let lastBadge: number | undefined;
  let lastRevision = host.getSnapshot().sessionsRevision;
  let disposed = false;
  let inFlight = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let otherLive = false;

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

  const schedulePoll = (): void => {
    clearTimeout(timer);
    if (disposed) return;
    const delay = options?.pollMs ?? (otherLive ? LIVE_LIST_MS : IDLE_LIST_MS);
    timer = setTimeout(poll, delay);
  };

  const applyList = (rows: SessionRow[] | undefined): void => {
    const snapshot = host.getSnapshot();
    const openId = snapshot.sessionId;
    const escalationsCount = (snapshot.state.run.escalations ?? []).length;

    if (!rows) {
      listed = [];
      otherLive = false;
      syncCount(openId, escalationsCount);
      return;
    }

    listed = rows;
    otherLive = rows.some((row) => (row.run || row.planner || row.needsYou) && row.id !== openId);

    const nextSeen = new Map<string, number>();
    for (const row of rows) {
      const count = row.needsYou?.count ?? 0;
      if (row.id === openId) {
        if (escalationsCount > 0) nextSeen.set(row.id, escalationsCount);
        continue;
      }
      if (count > 0) nextSeen.set(row.id, count);
      if (!bgBaseline && count > (bgSeen.get(row.id) ?? 0)) {
        bgNotified += 1;
        void notify()?.show(backgroundNotification(row, count, bgNotified));
      }
    }
    bgSeen = nextSeen;
    bgBaseline = false;

    syncCount(openId, escalationsCount);
  };

  function poll(): void {
    clearTimeout(timer);
    if (disposed) return;
    const daemon = window.ordewell?.daemon;
    if (!daemon?.call) return;
    if (inFlight) { again = true; return; }
    inFlight = true;
    const settle = (rows: SessionRow[] | undefined): void => {
      inFlight = false;
      if (disposed) return;
      applyList(rows);
      if (again) { again = false; poll(); } else schedulePoll();
    };
    void daemon.call('sessions.list', { workspace: host.workspace }).then(
      (result: DaemonCallResult) => settle(result.ok ? parseSessions(result.data) : undefined),
      () => settle(undefined),
    );
  }

  const update = (): void => {
    const snapshot = host.getSnapshot();
    const escalations = snapshot.state.run.escalations ?? [];
    const sessionChanged = snapshot.sessionId !== sessionId;
    const revisionChanged = snapshot.sessionsRevision !== lastRevision;
    lastRevision = snapshot.sessionsRevision;

    if (sessionChanged && sessionId) {
      // Carry the outgoing session's visible wait count into bgSeen so leaving it does not fire a background notification.
      if (openCount > 0) bgSeen.set(sessionId, openCount);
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

    const ids = new Set(escalations.map((e) => e.id));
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

    if (sessionChanged || revisionChanged) poll();
  };

  const offHost = host.subscribe(update);
  const offStatus = window.ordewell?.daemon?.onStatus?.((status) => {
    if (status.state === 'connected') poll();
  });
  const showClicked = async (click: NotificationClick): Promise<void> => {
    if (click.sessionId && click.sessionId !== host.sessionId) {
      await host.open(click.sessionId);
      // A refused or superseded open leaves another session shown: its tasks and planner are not the ones clicked.
      if (host.sessionId !== click.sessionId) return;
    }
    if (click.taskId) {
      // Right after an open the run may not be read yet: with no kind, the task's card is shown.
      const escalation = (host.getSnapshot().state.run.escalations ?? []).find((item) => item.task?.id === click.taskId);
      showEscalatedTask(host, click.taskId, escalation?.kind);
    } else {
      api.openTab(PLANNER_TAB);
    }
  };
  const offClick = notify()?.onClick((click) => { void showClicked(click); });
  update();
  poll();

  return () => {
    disposed = true;
    clearTimeout(timer);
    offHost();
    offStatus?.();
    offClick?.();
    api.setNeedsYouCount(0);
    void notify()?.setBadge(0);
  };
}
