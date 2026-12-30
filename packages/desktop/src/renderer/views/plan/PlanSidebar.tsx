import { useEffect, useId, useRef } from 'react';
import { Pin, Plus } from 'lucide-react';
import { bytesWord, controlledFrom } from '@ordewell/core/plan-utils';
import { IconButton, LoadingState, StatusIndicator, type StatusId } from '@ordewell/ui/design';
import type { DaemonStatus } from '../../../shared/bridge';
import type { FrameApi, Unregister } from '../../frame/api';
import { daemonHost, type DaemonHost } from '../../session/DaemonHost';
import { callDaemon } from '../../session/daemon';
import { holderShort, joinedShort } from '../../session/holder';
import { useSession } from '../../session/useSession';
import { pinnedFirst, type SessionRow } from '../../sessions';
import { useDaemonStatus } from '../../useDaemonStatus';
import { all } from '../Stub';
import { planDone } from './PlanTab';
import { pinKey, useSessionPins } from './sessionPins';
import { useSessionList } from './useSessionList';

/** A session's status as the Sessions sidebar says it: a shape and a word (design, The Sessions sidebar). */
const SESSION_STATUS: Readonly<Record<string, { status: StatusId; word: string }>> = {
  planning: { status: 'not-started', word: 'Planning' },
  draft: { status: 'not-started', word: 'Draft' },
  approved: { status: 'not-started', word: 'Started' },
  running: { status: 'running', word: 'Running' },
  completed: { status: 'passed', word: 'Settled' },
  settled: { status: 'passed', word: 'Settled' },
  failed: { status: 'failed', word: 'Failed' },
  rejected: { status: 'skipped', word: 'Rejected' },
};

export function sessionStatus(status: string): { status: StatusId; word: string } {
  return SESSION_STATUS[status] ?? { status: 'not-started', word: status ? status[0]!.toUpperCase() + status.slice(1) : 'Planning' };
}

const UNITS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 86_400_000], ['month', 30 * 86_400_000], ['week', 7 * 86_400_000],
  ['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000],
];

// English like every other word in the window, never the host's locale beside an English 'now'.
const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

export function relativeTime(iso: string, now = Date.now()): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  const ago = now - at;
  for (const [unit, ms] of UNITS) {
    if (Math.abs(ago) >= ms) return RELATIVE.format(-Math.round(ago / ms), unit);
  }
  return 'now';
}

/**
 * A row's saved status. A draft with no task is a session kept from a first
 * turn that failed or was stopped: nothing was drafted, so it is not a Draft.
 */
function listedStatus(session: SessionRow): { status: StatusId; word: string } {
  if (session.status === 'draft' && session.taskCount === 0) return { status: 'not-started', word: 'No plan yet' };
  return sessionStatus(session.status);
}

/** A row's run as the daemon lists it, for a session not open here or open read-only: its pool's word, or its holder's (ADR-0049). */
function listedRun(session: SessionRow): { status: StatusId; word: string } | undefined {
  if (!session.run) return undefined;
  const { done, total } = session.run;
  return { status: 'running', word: done !== undefined && total !== undefined ? `Running ${done}/${total}` : 'Running' };
}

/**
 * A row in which the daemon says something waits on the user: Failed when a
 * task or the run ended on a failure, which its saved status cannot say, and
 * Needs you for any other wait. A wait wins over Running and Planning.
 */
function listedNeedsYou(session: SessionRow): { status: StatusId; word: string } | undefined {
  if (!session.needsYou) return undefined;
  return session.needsYou.failed ? { status: 'failed', word: 'Failed' } : { status: 'needs-you', word: 'Needs you' };
}

/** A row whose planner the daemon says is at work, when no run is live: what the current row reads from its own socket. */
function listedPlanner(session: SessionRow): { status: StatusId; word: string } | undefined {
  return session.planner ? { status: 'planning', word: 'Planning' } : undefined;
}

/** The workspace's sessions, newest first: a click opens one, taking its lease. */
/**
 * What the list says while it has nothing to show and the daemon cannot be
 * asked: on a start, that the daemon is on its way; once one has gone, that
 * the list comes back with it.
 */
function awayWords(status: DaemonStatus | undefined): string {
  if (status === undefined) return 'Connecting to the daemon. Sessions show here once it answers.';
  if (status.state === 'connecting') {
    return status.starting ? 'The daemon is starting. Sessions show here once it answers.' : 'Connecting to the daemon. Sessions show here once it answers.';
  }
  return 'Sessions show here once the daemon is back.';
}

/**
 * `remote`: the folder is on another machine, so each row says who there holds it, a thing nobody here can see (ADR-0084 M6).
 * `pins`: the key that tells this window's pin list from another's, and named its pins in this computer's prefs before the daemon kept them (see {@link pinKey}); its folder's path by default.
 */
export function Sessions({ host, remote = false, pins: pinsKey = host.workspace }: { host: DaemonHost; remote?: boolean; pins?: string }): JSX.Element {
  const daemon = useDaemonStatus();
  const connected = daemon?.state === 'connected';
  const { sessionId, goal, state, link, readOnly, presence, sessionsRevision } = useSession(host);
  const joined = link?.kind === 'joined' ? joinedShort(link.holder) : undefined;
  // A read-only view draws its holder's saved file and hears none of its run, so its row is the list's to say, as any other's.
  const ownId = readOnly ? undefined : sessionId;
  const planStatus = state.plan?.status;
  // The saved plan says approved (Started) for as long as its run lasts, so the open session's row reads its live run instead.
  const progress = state.isExecuting || state.activity.advancesOnItsOwn ? planDone(host) : undefined;
  // The saved status cannot say the planner is at work (a first message, a reply, a compaction), so the open session's row does, whatever its plan holds.
  const planning = !progress && state.isResearchActive ? { status: 'planning' as const, word: 'Planning' } : undefined;
  // A wait wins over Running here as in the rows of the list: a run that waits for its first answer has started nothing.
  const waits = state.run.activity?.waitsOnUser === true ? { status: 'needs-you' as const, word: 'Needs you' } : undefined;
  const live = waits ?? (progress ? { status: 'running' as const, word: `Running ${progress.done}/${progress.total}` } : planning);
  // Read again when the session changes, the planner names a new one's goal,
  // the open plan moves on (approved, running, done), or its run stops being
  // live, which leaves the saved status as it was, or the daemon says the
  // list changed on another surface: each is a row this list lacks or shows
  // stale. Every other row's run is the list's own word.
  const sessions = useSessionList(host.workspace, connected, ownId, JSON.stringify([sessionId, goal, planStatus, progress !== undefined, sessionsRevision]));
  const { pins, toggle } = useSessionPins(host.workspace, pinsKey, sessionsRevision, connected);
  const idBase = useId();
  const list = useRef<HTMLUListElement>(null);
  // A pinned or unpinned row moves, and the keyboard's place moves with its button.
  const refocus = useRef<string>();
  useEffect(() => {
    const id = refocus.current;
    if (id === undefined) return;
    refocus.current = undefined;
    const button = [...(list.current?.querySelectorAll<HTMLButtonElement>('.session-pin') ?? [])].find((el) => el.dataset.session === id);
    // Only focus the move dropped (to the body) or left in the list: never focus taken elsewhere since.
    const at = document.activeElement;
    if (button && at !== button && (at === null || at === document.body || list.current?.contains(at))) button.focus();
  }, [pins]);

  // The Reconnecting bar speaks for the daemon (W15): this list keeps what it last read, dimmed and inert, and claims no wait of its own.
  if (!connected && !Array.isArray(sessions)) return <p className="frame-empty">{awayWords(daemon)}</p>;
  if (sessions === undefined) return <LoadingState label="Loading sessions…" />;
  if (typeof sessions === 'string') return <p className="frame-empty error">{sessions}</p>;
  if (sessions.length === 0) return <p className="frame-empty">No sessions yet.</p>;
  const pinnedIds = new Set(pins);
  const openRow = (id: string): void => {
    void host.open(id);
    // The user opening it, which no load or save says: every surface's list hears it as its lastOpenedAt.
    void callDaemon('sessions.open', { id, workspace: host.workspace }).catch(() => undefined);
  };
  return (
    <ul ref={list} className="sessions" aria-disabled={connected ? undefined : 'true'}>
      {pinnedFirst(sessions, pins).map((session, index) => {
        const { status, word } = (session.id === ownId ? live : listedNeedsYou(session) || listedRun(session) || listedPlanner(session)) || listedStatus(session);
        const when = session.updatedAt ? relativeTime(session.updatedAt) : '';
        // The socket's word is newer than the list's, which is read on a timer.
        const controlled = controlledFrom(presence[session.id] ?? session.connected ?? []);
        // The open session this window runs itself is nobody else's, though a list read before it was adopted may say so.
        const runsHere = session.id === ownId && link?.kind !== 'joined';
        const heldBy = remote && !runsHere ? session.heldBy : undefined;
        const pinned = pinnedIds.has(session.id);
        const goalId = `${idBase}-goal-${index}`;
        return (
          <li key={session.id} className={pinned ? 'session-pinned' : undefined}>
            <button
              type="button"
              className="session-row"
              aria-current={session.id === sessionId ? 'true' : undefined}
              disabled={!connected}
              title={session.goal || session.id}
              onClick={() => { if (session.id !== sessionId) openRow(session.id); }}
            >
              <span className="session-goal" id={goalId}>{session.goal || session.id}</span>
              <span className="session-meta">
                {joined && session.id === sessionId && <span className="session-joined" role="img" aria-label={`Joined · ${joined}`} title={`Joined · ${joined}`}>⇄</span>}
                <StatusIndicator status={status} size={12} />
                <span className="session-status">{word}</span>
                <span className="muted">· {session.taskCount} {session.taskCount === 1 ? 'task' : 'tasks'}{session.dataBytes !== undefined && ` · ${bytesWord(session.dataBytes)}`}{when && ` · ${when}`}</span>
              </span>
              {heldBy && <span className="session-held">Held by {holderShort(heldBy)}</span>}
              {controlled && <span className="session-controlled">{controlled}</span>}
            </button>
            <IconButton
              className="session-pin"
              icon={Pin}
              size={14}
              label={pinned ? 'Unpin' : 'Pin'}
              aria-describedby={goalId}
              data-session={session.id}
              disabled={!connected}
              onClick={() => { refocus.current = session.id; void toggle(session.id); }}
            />
          </li>
        );
      })}
    </ul>
  );
}

export function register(api: FrameApi): Unregister {
  const host = daemonHost(api.workspace);
  return all(
    api.registerSidebar({
      activity: 'sessions',
      id: 'sessions',
      title: 'Sessions',
      order: 10,
      collapsible: true,
      actions: () => <IconButton icon={Plus} label="New session" onClick={() => host.newSession()} />,
      render: () => <Sessions host={host} remote={api.host !== undefined} pins={pinKey(api.workspace, api.host)} />,
    }),
    api.registerCommand({ id: 'session.new', title: 'New session', enabled: () => !api.readOnly, run: () => host.newSession() }),
  );
}
