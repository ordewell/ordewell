import { DAEMON_CONTRACT, daemonClaimedBy, listLiveHolders, probeDaemon, processAlive } from '@ordewell/core';

/**
 * A TUI's run outlives the TUI (ADR-0084 M7): what a TUI asks a daemon before
 * it quits, and how a later one finds the daemon an earlier one left.
 */

/** Whether quitting now would cut a run off. A daemon that answers but cannot say counts as running one. */
export async function daemonHasLiveRun(port: number): Promise<boolean> {
  const found = await probeDaemon(port);
  if (found.kind === 'unreachable') return false;
  if (found.kind !== 'daemon') return true;
  return found.identity.runLive ?? found.identity.live ?? true;
}

export interface LeftDaemon {
  port: number;
  /** The session to open there: the one whose run is live, else the one it took up last. */
  sessionId: string;
}

/**
 * The daemon an earlier TUI left running in `workspace`, found by the leases
 * it holds there (ADR-0049): a TUI's own, whose TUI is gone, that no other TUI
 * has rejoined, that answers as the lease's process and that this Ordewell can
 * drive.
 */
export async function findLeftDaemon(workspace: string): Promise<LeftDaemon | null> {
  const held = listLiveHolders(workspace).sort((a, b) =>
    Number(b.record.runLive === true) - Number(a.record.runLive === true)
    || Date.parse(b.record.since) - Date.parse(a.record.since));
  for (const { sessionId, record } of held) {
    const host = record.host;
    if (host?.kind !== 'daemon' || host.app || host.ownerPid === undefined || processAlive(host.ownerPid)) continue;
    const claimedBy = daemonClaimedBy(host.port);
    if (claimedBy !== undefined && processAlive(claimedBy)) continue;
    const found = await probeDaemon(host.port);
    if (found.kind !== 'daemon' || found.identity.pid !== record.pid || found.identity.contract !== DAEMON_CONTRACT) continue;
    return { port: host.port, sessionId };
  }
  return null;
}
