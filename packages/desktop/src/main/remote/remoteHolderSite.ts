import {
  forwardToDaemon, probeForwardedDaemon, readRemoteHolder, REMOTE_DAEMON_PORT,
  type DaemonProbe, type ForwardDeps,
} from '@ordewell/core/daemon-client';
import type { HolderSite } from '../daemon/holders';
import { DaemonProxy } from '../daemon/proxy';

export interface RemoteHolderSiteDeps extends ForwardDeps {
  /** Whether this app is connected to the machine: a join is not what logs in to one it is not. */
  isConnected(): boolean;
}

/** How soon a view asks about a refused join again: each ask is an ssh login. */
export const REMOTE_RECHECK_MS = 10_000;

/**
 * Another machine's sessions held by a daemon other than its shared one, a
 * TUI's among them (ADR-0084 M6): the lease and that daemon's token are read
 * there over ssh, and its loopback port is reached through a forward of its
 * own, which ends with the last join that uses it. Nothing there has to be
 * switched on, and the holder keeps the lease.
 */
export function remoteHolderSite(target: string, deps: RemoteHolderSiteDeps): HolderSite {
  const probe = deps.probe ?? probeForwardedDaemon;
  return {
    id: target,
    ownPort: () => REMOTE_DAEMON_PORT,
    recheckMs: REMOTE_RECHECK_MS,
    async read(sessionId, workspace) {
      if (!deps.isConnected()) return { ok: false, message: `Not connected to ${target}.` };
      const read = await readRemoteHolder(deps.ssh, target, workspace, sessionId);
      if (!read.ok) return read;
      return { ok: true, record: read.record, token: () => read.token };
    },
    async reach(port, token) {
      const forward = await forwardToDaemon(target, port, token() ?? '', deps);
      // The forward's own first answer stands for the first ask.
      let found: DaemonProbe | undefined = forward.found;
      return {
        probe: async (current) => {
          const first = found;
          found = undefined;
          if (first) return first;
          return probe(forward.localPort, port, current() ?? '');
        },
        proxy: (current) => new DaemonProxy({ port: () => forward.localPort, hostPort: () => port, token: current }),
        alive: () => forward.alive(),
        close: () => forward.close(),
      };
    },
  };
}
