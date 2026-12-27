import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, type FocusEvent } from 'react';
import { MessageSquareText } from 'lucide-react';
import { MergeHeldContext, MergeRunningContext, type MergeHeld } from '@ordewell/ui';
import { LoadingState } from '@ordewell/ui/design';
import type { FrameApi, Unregister } from '../../frame/api';
import { daemonHost, type DaemonHost } from '../../session/DaemonHost';
import { checkAgain, holderShort, joinedName, joinedShort } from '../../session/holder';
import { ChatSurface, useSession } from '../../session/useSession';
import { StashAndMerge } from '../changes/StashAndMerge';
import { useStashMerging } from '../changes/mergeAll';
import { PresenceBar } from '../presence/PresenceBar';

/**
 * Mod+L focuses a region's first focusable element in document order, and the
 * chat's composer sits below its conversation: this stand-in is first, and
 * hands the focus on to the composer.
 */
function toComposer(event: FocusEvent<HTMLDivElement>): void {
  if (event.target !== event.currentTarget) return;
  event.currentTarget.querySelector<HTMLTextAreaElement>('textarea')?.focus();
}

/**
 * Whose session this is, when it is not this window's own (W16): joined in
 * another daemon and driven live, being joined, or shown read-only. The
 * holder is named by what its lease records.
 */
function HolderChip({ host, announce }: { host: DaemonHost; announce: (text: string) => void }): JSX.Element | null {
  const { held, link, readOnly, sessionId, opening } = useSession(host);
  if (link?.kind === 'joining') {
    const who = held?.holder.host?.kind === 'daemon' && held.holder.host.ownerPid !== undefined ? uiText('the TUI\'s daemon') : uiText('the daemon');
    return <div className="session-holder"><LoadingState inline label={uiText('Joining {who} on :{port} …', { who, port: link.port })} /></div>;
  }
  if (opening) return <div className="session-holder"><LoadingState inline label={uiText("Opening session…")} /></div>;
  if (link?.kind === 'joined') {
    const { holder } = link;
    const tui = holder.ownerPid !== undefined;
    const detail = `${tui ? "The TUI's daemon" : 'The daemon'} on port ${holder.port}, ${holder.version ? `v${holder.version}` : 'version unknown'}, has held the session since ${new Date(holder.since).toLocaleString()}.`;
    return (
      <div className="session-holder">
        <span className="session-holder-chip" title={detail}>{uiText('⇄ Joined · {joinedShort}', { joinedShort: joinedShort(holder) })}</span>
        <span className="session-holder-note muted">{uiText('Live in')} {tui ? uiText('the TUI\'s daemon') : uiText('the daemon')} {uiText('on port')} {holder.port} {uiText('(pid')} {holder.pid}{uiText('), shared')}{tui ? uiText(' with the TUI') : ''}.
        </span>
      </div>
    );
  }
  if (link?.kind === 'gone') {
    // Continue here is the banner's; Refresh would only find the lease free.
    return <div className="session-holder"><span className="session-holder-chip">{uiText('⊡ Read-only · {replace} exited', { replace: joinedName(link.holder).replace(/^The/, 'the') })}</span></div>;
  }
  if (held && readOnly) {
    return (
      <div className="session-holder">
        <span className="session-holder-chip">{uiText('⊡ Read-only · held by {holderShort}', { holderShort: holderShort(held.holder) })}</span>
        <button type="button" className="session-holder-refresh" onClick={() => { void checkAgain(host, sessionId).then((words) => { if (words) announce(words); }); }}>{uiText('Refresh')}</button>
      </div>
    );
  }
  return null;
}

/** The planner conversation, the centre's pinned first tab (W2): ui's chat, without the plan, over the session's host. */
function PlannerPanel({ api, host }: { api: FrameApi; host: DaemonHost }): JSX.Element {
  // The chat's inbox lists the same merge gates as Needs you, and offers the same Stash and merge.
  const mergeHeld = useCallback((held: MergeHeld) => <StashAndMerge api={api} host={host} {...held} />, [api, host]);
  const merging = useStashMerging(host);
  return (
    <div className="session-planner" data-autofocus tabIndex={-1} onFocus={toComposer}>
      <HolderChip host={host} announce={(text) => api.announce(text)} />
      <PresenceBar host={host} />
      <MergeHeldContext.Provider value={mergeHeld}>
        <MergeRunningContext.Provider value={merging}>
          <ChatSurface host={host} layout="conversation" />
        </MergeRunningContext.Provider>
      </MergeHeldContext.Provider>
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  const host = daemonHost(api.workspace);
  return api.registerTabKind({ kind: 'planner', icon: MessageSquareText, render: () => <PlannerPanel api={api} host={host} /> });
}
