import { useCallback, useEffect, useId, useState } from 'react';
import type { LeftoversResponse, UnmergedLeftover, UnreadableLeftover } from '@ordewell/core';
import { deletedWords, freedWords } from '@ordewell/core/plan-utils';
import { Button } from '@ordewell/ui/design';
import type { FrameApi, Unregister } from '../../frame/api';
import { SectionHead } from '../../frame/Sidebar';
import { useDisclosure } from '../../frame/store';
import { daemonHost, type DaemonHost } from '../../session/DaemonHost';
import { callDaemon, messageOf } from '../../session/daemon';
import { useSession } from '../../session/useSession';
import { useDaemonStatus } from '../../useDaemonStatus';
import { waitingToMerge } from '../../sessions';
import { useSessionList } from './useSessionList';

/** What the list last read, or why it could not; undefined until the first answer. */
type Read = LeftoversResponse | string | undefined;

/** The list as the daemon sent it, every row it cannot read left out: an older daemon answers this route with none. */
function parseLeftovers(data: unknown): LeftoversResponse {
  const record = (data && typeof data === 'object' ? data : {}) as { unmerged?: unknown; unreadable?: unknown };
  const rows = <T,>(value: unknown, ok: (row: Record<string, unknown>) => boolean): T[] =>
    Array.isArray(value) ? value.filter((row): row is T => !!row && typeof row === 'object' && ok(row as Record<string, unknown>)) : [];
  const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : []);
  return {
    // An older daemon names neither the landed tasks nor the checks: none, then.
    unmerged: rows<UnmergedLeftover>(record.unmerged, (r) => typeof r.sessionId === 'string' && typeof r.goal === 'string' && Array.isArray(r.tasks))
      .map((row) => ({ ...row, tasks: names(row.tasks), landed: names(row.landed), checks: names(row.checks) })),
    unreadable: rows<UnreadableLeftover>(record.unreadable, (r) => typeof r.path === 'string'),
  };
}

const counted = (n: number): string => `${n} ${n === 1 ? 'task' : 'tasks'}`;

/** What of the run the user's branch lacks: the work a merge brings in, and the work that never landed, which it does not. */
function lacksWords(row: UnmergedLeftover): string {
  const said = [
    row.landed.length > 0 ? `${counted(row.landed.length)} landed but not in your branch: ${row.landed.join(', ')}` : '',
    row.tasks.length > 0 ? `${counted(row.tasks.length)} did not land: ${row.tasks.join(', ')}` : '',
  ].filter(Boolean);
  return said.length > 0 ? `${said.join('. ')}.` : 'Holds work your branch does not have.';
}

/**
 * What earlier runs left in the workspace, as the daemon's sweep found it: a
 * run whose work never landed, to open or discard, and a folder git can no
 * longer read, with Remove. Nothing here goes without the user's click, and
 * Discard and Remove ask once more. Work that waits to be merged is listed
 * under Needs you, and with nothing to say the section is not drawn.
 */
export function Leftovers({ host }: { host: DaemonHost }): JSX.Element | null {
  const daemon = useDaemonStatus();
  const connected = daemon?.state === 'connected';
  const { leftovers, sessionId, readOnly, sessionsRevision } = useSession(host);
  const sessions = useSessionList(host.workspace, connected, readOnly ? undefined : sessionId, JSON.stringify([sessionId, sessionsRevision]));
  const heading = useId();
  const [open = true, setOpen] = useDisclosure('sidebar:sessions/leftovers');
  const [left, setLeft] = useState<Read>(undefined);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const workspace = host.workspace;

  const read = useCallback(async () => {
    try {
      setLeft(parseLeftovers(await callDaemon('workspaces.leftovers', { workspace })));
    } catch (err) {
      setLeft(messageOf(err));
    }
  }, [workspace]);

  // A session opened here holds its own run from then on, so what it left is no longer left over.
  useEffect(() => { if (connected) void read(); }, [connected, read, leftovers.revision, sessionId]);

  const act = async (key: string, action: () => Promise<string | null>): Promise<void> => {
    setAsking(null);
    setBusy(key);
    try {
      setSaid(await action());
    } catch (err) {
      setSaid(messageOf(err));
    } finally {
      setBusy(null);
      await read();
    }
  };
  const discard = (row: UnmergedLeftover) => act(`discard:${row.sessionId}`, async () => {
    const { preserved } = await callDaemon('workspaces.leftoverDiscard', { sessionId: row.sessionId, workspace });
    return preserved.length > 0 ? `Discarded. Work that never landed was kept on ${preserved.join(', ')}.` : 'Discarded.';
  });
  const remove = (row: UnreadableLeftover) => act(`remove:${row.path}`, async () => {
    await callDaemon('workspaces.leftoverRemove', { workspace }, { path: row.path });
    return `Removed ${row.path}.`;
  });

  const freed = leftovers.freed && freedWords(leftovers.freed);
  const deleted = leftovers.deleted && deletedWords(leftovers.deleted);
  const notes = (
    <>
      {freed && <p className="leftovers-freed muted">{freed}</p>}
      {deleted && <p className="leftovers-freed muted">{deleted}</p>}
      {said && <p className="leftovers-said" role="status">{said}</p>}
    </>
  );
  const failed = typeof left === 'string' ? left : undefined;
  const lists = typeof left === 'object' ? left : { unmerged: [], unreadable: [] };
  const underNeedsYou = new Set(Array.isArray(sessions) ? waitingToMerge(sessions, sessionId).map((row) => row.id) : []);
  // Which of the two lists a run is in is not known before the sessions are.
  const unmerged = sessions === undefined ? [] : lists.unmerged.filter((row) => row.sessionId !== sessionId && !underNeedsYou.has(row.sessionId));
  if (!freed && !deleted && !said && !failed && unmerged.length === 0 && lists.unreadable.length === 0) return null;
  const disabled = !connected || busy !== null;
  return (
    <div className="leftovers">
      <SectionHead id={heading} title="Left over" open={open} onToggle={setOpen} />
      {open && notes}
      {open && failed && <p className="frame-empty error">{failed}</p>}
      {open && <ul className="leftovers-list">
        {unmerged.map((row) => {
          const confirming = asking === `discard:${row.sessionId}`;
          return (
            <li key={`run:${row.sessionId}`} className="leftovers-run">
              <span className="leftovers-goal">{row.goal}</span>
              <span className="muted">{lacksWords(row)}</span>
              <span className="leftovers-actions">
                <Button size="sm" variant="ghost" aria-label={`Open ${row.goal}`} disabled={disabled} onClick={() => { void host.handle({ type: 'openSession', sessionId: row.sessionId }); }}>Open</Button>
                {confirming
                  ? (
                    <>
                      <Button size="sm" variant="danger" aria-label={`Confirm discard of ${row.goal}`} disabled={disabled} onClick={() => { void discard(row); }}>Discard</Button>
                      <Button size="sm" variant="ghost" onClick={() => setAsking(null)}>Cancel</Button>
                    </>
                  )
                  : <Button size="sm" variant="ghost" aria-label={`Discard ${row.goal}`} disabled={disabled} busy={busy === `discard:${row.sessionId}`} onClick={() => setAsking(`discard:${row.sessionId}`)}>Discard</Button>}
              </span>
            </li>
          );
        })}
        {lists.unreadable.map((row) => {
          const confirming = asking === `remove:${row.path}`;
          return (
            <li key={`folder:${row.path}`} className="leftovers-folder">
              <span className="leftovers-path" title={row.path}>{row.path}</span>
              <span className="muted">Git can no longer read this folder. It stays until you remove it.</span>
              <span className="leftovers-actions">
                {confirming
                  ? (
                    <>
                      <Button size="sm" variant="danger" aria-label={`Confirm removal of ${row.path}`} disabled={disabled} onClick={() => { void remove(row); }}>Remove</Button>
                      <Button size="sm" variant="ghost" onClick={() => setAsking(null)}>Cancel</Button>
                    </>
                  )
                  : <Button size="sm" variant="ghost" aria-label={`Remove ${row.path}`} disabled={disabled} busy={busy === `remove:${row.path}`} onClick={() => setAsking(`remove:${row.path}`)}>Remove</Button>}
              </span>
            </li>
          );
        })}
      </ul>}
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  const host = daemonHost(api.workspace);
  return api.registerSidebar({
    activity: 'sessions',
    id: 'leftovers',
    title: 'Left over',
    order: 20,
    ownsHeading: true,
    render: () => <Leftovers host={host} />,
  });
}
