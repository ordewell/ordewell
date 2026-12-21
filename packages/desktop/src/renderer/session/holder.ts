import type { SessionHolder } from '@ordewell/core';
import type { HolderView } from '../../shared/bridge';
import type { DaemonHost } from './DaemonHost';

/**
 * The holder as W16 names it in a chip or a status item: a daemon with an
 * owner is a TUI's private one, named by the TUI's pid, as the person knows it.
 */
export function holderShort(holder: SessionHolder): string {
  const host = holder.host;
  if (host?.kind === 'vscode') return `VS Code (pid ${holder.pid})`;
  if (host?.kind === 'daemon') return host.ownerPid !== undefined ? `TUI (pid ${host.ownerPid})` : `daemon :${host.port} (pid ${holder.pid})`;
  return `pid ${holder.pid}`;
}

/** A joined holder in the session header's chip: "TUI pid 48120", or "daemon :49213". */
export function joinedShort(holder: HolderView): string {
  return holder.ownerPid !== undefined ? `TUI pid ${holder.ownerPid}` : `daemon :${holder.port}`;
}

/** The holder that joined daemon is, in a sentence: "The TUI" or "The daemon on :49213". */
export function joinedName(holder: HolderView): string {
  return holder.ownerPid !== undefined ? 'The TUI' : `The daemon on :${holder.port}`;
}

/**
 * Asks the lease again and says what it found: a click that changed nothing
 * still shows it ran. Undefined when another session was opened meanwhile.
 */
export async function checkAgain(host: DaemonHost, sessionId: string): Promise<string | undefined> {
  await host.open(sessionId);
  const after = host.getSnapshot();
  if (after.sessionId !== sessionId) return undefined;
  const found = after.link?.kind === 'joined'
    ? `joined ${joinedName(after.link.holder).replace(/^The/, 'the')}.`
    : after.held ? `still held by ${holderShort(after.held.holder)}.` : 'the session is open here.';
  return `Checked again: ${found}`;
}

// Said by the session host when Take over is refused (W16, ADR-0049).
export { takeOverRefusal } from '@ordewell/ui/host';
