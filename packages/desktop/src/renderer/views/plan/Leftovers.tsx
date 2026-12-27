import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useState } from 'react';
import type { IsolationMergeResult, LeftoversResponse, UnmergedLeftover, UnreadableLeftover } from '@ordewell/core';
import { DaemonRefusal, deletedWords, freedWords } from '@ordewell/core/plan-utils';
import { Button } from '@ordewell/ui/design';
import type { FrameApi, Unregister } from '../../frame/api';
import { daemonHost, type DaemonHost } from '../../session/DaemonHost';
import { callDaemon, messageOf } from '../../session/daemon';
import { useSession } from '../../session/useSession';
import { useDaemonStatus } from '../../useDaemonStatus';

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

/** What of the run the user's branch lacks: the work Merge brings in, and the work that never landed, which it does not. */
function lacksWords(row: UnmergedLeftover): string {
  const said = [
    row.landed.length > 0 ? `${counted(row.landed.length)} landed but not in your branch: ${row.landed.join(', ')}` : '',
    row.tasks.length > 0 ? `${counted(row.tasks.length)} did not land: ${row.tasks.join(', ')}` : '',
  ].filter(Boolean);
  return said.length > 0 ? `${said.join('. ')}.` : uiText('Holds work your branch does not have.');
}

function mergeWords(result: IsolationMergeResult, freed: boolean): string {
  if (result.outcome === 'merged') return freed ? uiText('Merged into your branch, and the run was cleared up.') : uiText('Merged into your branch. Work that never landed is still listed.');
  if (result.outcome === 'blocked') return uiText('Not merged: your checkout would not take it as it is. Commit or stash your edits, then Merge again.');
  // A workspace that is one repo has it at ".", which no user calls it.
  return `Not merged: git stopped with a ${result.outcome} in ${result.repo === '.' ? 'your checkout' : result.repo}${result.error ? ` (${result.error})` : ''}. Nothing of yours was changed.`;
}

/**
 * What earlier runs left in the workspace that waits for the user, as the
 * daemon's sweep found it: a run holding work their branch lacks, with Merge
 * and Discard, and a folder git can no longer read, with Remove. Nothing here
 * goes without their click, and Discard and Remove ask once more, as Merge
 * does past a check that has not passed.
 */
export function Leftovers({ host }: { host: DaemonHost }): JSX.Element {
  const daemon = useDaemonStatus();
  const connected = daemon?.state === 'connected';
  const { leftovers } = useSession(host);
  const [left, setLeft] = useState<Read>(undefined);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  /** A Merge the daemon held for checks that have not passed, its words naming them, until the user says Merge anyway or Cancel. */
  const [hold, setHold] = useState<{ sessionId: string; message: string } | null>(null);
  const workspace = host.workspace;

  const read = useCallback(async () => {
    try {
      setLeft(parseLeftovers(await callDaemon('workspaces.leftovers', { workspace })));
    } catch (err) {
      setLeft(messageOf(err));
    }
  }, [workspace]);

  useEffect(() => { if (connected) void read(); }, [connected, read, leftovers.revision]);

  const act = async (key: string, action: () => Promise<string | null>): Promise<void> => {
    setAsking(null);
    setHold(null);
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
  // Held for work no check has passed, as a session's Merge all is (ADR-0055 D9): the user is asked, the checks named, and the yes is the Merge sent again.
  const merge = (row: UnmergedLeftover, pastChecks = false) => act(`merge:${row.sessionId}`, async () => {
    try {
      const { result, freed } = await callDaemon('workspaces.leftoverMerge', { sessionId: row.sessionId, workspace }, pastChecks ? { pastChecks: true } : undefined);
      return mergeWords(result, freed);
    } catch (err) {
      if (!(err instanceof DaemonRefusal && err.code === 'merge_past_check')) throw err;
      setHold({ sessionId: row.sessionId, message: err.message });
      return null;
    }
  });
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
  if (left === undefined) return <>{notes}</>;
  if (typeof left === 'string') return <>{notes}<p className="frame-empty error">{left}</p></>;
  if (left.unmerged.length === 0 && left.unreadable.length === 0) return <>{notes}<p className="frame-empty">{uiText('Nothing left over needs you.')}</p></>;
  const disabled = !connected || busy !== null;
  return (
    <div className="leftovers">
      {notes}
      <ul className="leftovers-list">
        {left.unmerged.map((row) => {
          const confirming = asking === `discard:${row.sessionId}`;
          const held = hold?.sessionId === row.sessionId ? hold : null;
          return (
            <li key={`run:${row.sessionId}`} className="leftovers-run">
              <span className="leftovers-goal">{row.goal}</span>
              <span className="muted">{lacksWords(row)}</span>
              {row.checks.length > 0 && <span className="muted">{uiText('Not passed: {join}.', { join: row.checks.join(', ') })}</span>}
              {held && <span className="leftovers-said" role="alert">{held.message} {uiText('Merge anyway?')}</span>}
              <span className="leftovers-actions">
                {held
                  ? (
                    <>
                      <Button size="sm" variant="danger" aria-label={uiText('Merge {goal} anyway', { goal: row.goal })} disabled={disabled} onClick={() => { void merge(row, true); }}>{uiText('Merge anyway')}</Button>
                      <Button size="sm" variant="ghost" onClick={() => setHold(null)}>{uiText('Cancel')}</Button>
                    </>
                  )
                  : <Button size="sm" aria-label={`Merge ${row.goal}`} disabled={disabled} busy={busy === `merge:${row.sessionId}`} onClick={() => { void merge(row); }}>{uiText('Merge')}</Button>}
                {confirming
                  ? (
                    <>
                      <Button size="sm" variant="danger" aria-label={`Confirm discard of ${row.goal}`} disabled={disabled} onClick={() => { void discard(row); }}>{uiText('Discard')}</Button>
                      <Button size="sm" variant="ghost" onClick={() => setAsking(null)}>{uiText('Cancel')}</Button>
                    </>
                  )
                  : <Button size="sm" variant="ghost" aria-label={`Discard ${row.goal}`} disabled={disabled} busy={busy === `discard:${row.sessionId}`} onClick={() => setAsking(`discard:${row.sessionId}`)}>{uiText('Discard')}</Button>}
              </span>
            </li>
          );
        })}
        {left.unreadable.map((row) => {
          const confirming = asking === `remove:${row.path}`;
          return (
            <li key={`folder:${row.path}`} className="leftovers-folder">
              <span className="leftovers-path" title={row.path}>{row.path}</span>
              <span className="muted">{uiText('Git can no longer read this folder. It stays until you remove it.')}</span>
              <span className="leftovers-actions">
                {confirming
                  ? (
                    <>
                      <Button size="sm" variant="danger" aria-label={`Confirm removal of ${row.path}`} disabled={disabled} onClick={() => { void remove(row); }}>{uiText('Remove')}</Button>
                      <Button size="sm" variant="ghost" onClick={() => setAsking(null)}>{uiText('Cancel')}</Button>
                    </>
                  )
                  : <Button size="sm" variant="ghost" aria-label={`Remove ${row.path}`} disabled={disabled} busy={busy === `remove:${row.path}`} onClick={() => setAsking(`remove:${row.path}`)}>{uiText('Remove')}</Button>}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  const host = daemonHost(api.workspace);
  return api.registerSidebar({
    activity: 'sessions',
    id: 'leftovers',
    title: uiText('Left over'),
    order: 20,
    collapsible: true,
    render: () => <Leftovers host={host} />,
  });
}
