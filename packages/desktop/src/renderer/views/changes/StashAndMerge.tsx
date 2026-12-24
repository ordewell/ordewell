import { useEffect, useState } from 'react';
import type { MergePreflightResponse } from '@ordewell/core';
import type { MergeHeld } from '@ordewell/ui';
import type { FrameApi } from '../../frame/api';
import { useFrameState } from '../../frame/store';
import { callDaemon, messageOf } from '../../session/daemon';
import type { DaemonHost } from '../../session/DaemonHost';
import { useSession } from '../../session/useSession';
import { useDaemonReturns } from '../../useDaemonReturns';
import { opsRunning, stashAndMerge, useStashMerging } from './mergeAll';
import { parsePreflight, repoName, stashOffer } from './preflight';
import './stashAndMerge.css';

/**
 * Stash and merge beside a merge the person's uncommitted changes hold back
 * (ADR-0062 G8): offered where Merge all's preflight would offer its Stash
 * and that stash takes every file in the way; otherwise the reason, in its
 * place. Nothing is read until an uncommitted change is what holds it.
 */
export function StashAndMerge({ api, host, heldBy, label, listFiles = false, onDone }: MergeHeld & { api: FrameApi; host: DaemonHost }): JSX.Element | null {
  const { state, readOnly } = useSession(host);
  // Drawn in the title bar's popover too, outside the body that goes inert while the daemon is away (W15).
  const away = useFrameState().readOnly;
  const changes = heldBy.some((b) => b.reason === 'uncommitted-changes');
  const key = JSON.stringify(heldBy);
  const [preflight, setPreflight] = useState<{ key: string; response?: MergePreflightResponse; error?: string } | null>(null);
  // One Stash and merge at a time, whichever of its buttons started it.
  const busy = useStashMerging(host);

  const returns = useDaemonReturns(preflight?.error !== undefined);
  useEffect(() => {
    if (!changes) return undefined;
    let live = true;
    callDaemon('plans.mergePreflight', { sessionId: host.sessionId, workspace: api.workspace })
      .then((data) => {
        const response = parsePreflight(data);
        if (live) setPreflight(response ? { key, response } : { key, error: 'The daemon sent a preflight this app cannot read.' });
      })
      .catch((error: unknown) => { if (live) setPreflight({ key, error: messageOf(error) }); });
    return () => { live = false; };
  }, [api, host, key, changes, returns]);

  if (!changes || preflight?.key !== key) return null;
  if (!preflight.response) return <p className="stash-merge-reason">Stash and merge could not check your checkout: {preflight.error}</p>;
  const offer = stashOffer(heldBy, preflight.response, opsRunning(state.run.tasks));
  if (!offer) return null;
  if (offer.kind === 'reason') return <p className="stash-merge-reason">{offer.reason}</p>;

  const run = async (): Promise<void> => {
    try {
      await stashAndMerge(api, host);
    } finally {
      onDone?.();
    }
  };
  return (
    <div className="stash-merge">
      {listFiles && (
        <ul className="stash-merge-files" aria-label="Your uncommitted files the merge also changes">
          {offer.plan.flatMap(({ repo, paths }) => paths.map((path) => (
            <li key={`${repo}:${path}`} title={path}><code>{path}</code>{repo === '.' ? '' : ` in ${repoName(repo)}`}</li>
          )))}
        </ul>
      )}
      <button
        type="button"
        className="stash-merge-go"
        aria-label={label ? `Stash and merge: ${label}` : 'Stash and merge'}
        title="Set aside only these files, merge, then restore them"
        disabled={readOnly || away || busy}
        onClick={() => void run()}
      >
        Stash and merge
      </button>
    </div>
  );
}
