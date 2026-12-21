import type { SessionHeld } from '@ordewell/core';

/** Why a take over was refused, naming the live holder and the way out (W16, ADR-0049). */
export function takeOverRefusal(held: SessionHeld): string {
  const groups = held.orphanedRunners ?? [];
  if (groups.length > 0) {
    return `The host that last ran this session is gone, but runners it started are still running (process group${groups.length === 1 ? '' : 's'} ${groups.join(', ')}). Stop them, then take it over again.`;
  }
  const { pid, host } = held.holder;
  if (host?.kind === 'daemon') {
    return host.ownerPid !== undefined
      ? `The TUI (pid ${host.ownerPid}) is still running and holds this session. Quit it, or close the session there, then choose Continue here.`
      : `The Ordewell daemon on :${host.port} (pid ${pid}) is still running and holds this session. Stop it, or close the session there, then choose Continue here.`;
  }
  if (host?.kind === 'vscode') {
    return `VS Code (extension host pid ${pid}) is still running and holds this session. Close the session there, then take it over again.`;
  }
  return `An older Ordewell process (pid ${pid}) is still running and holds this session. Stop it, then take it over again.`;
}
