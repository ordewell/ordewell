import { uiText } from '@ordewell/core/plan-utils';
import { useRef, useState } from 'react';
import { controlledFrom, DISCONNECT_NOTE } from '@ordewell/core/plan-utils';
import { Popover } from '../../frame/Popover';
import type { DaemonHost } from '../../session/DaemonHost';
import { useSession } from '../../session/useSession';

/**
 * Over the chat (ADR-0084 M9): *Controlled from <machine> · N connected* on the
 * machine doing the work, opening the list that disconnects one; or, in a
 * window that was disconnected, why and the way back.
 */
export function PresenceBar({ host }: { host: DaemonHost }): JSX.Element | null {
  const { sessionId, presence, disconnected } = useSession(host);
  const [listing, setListing] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);

  if (disconnected !== null) {
    return (
      <div className="session-presence" role="status">
        <span>{disconnected}</span>
        <button type="button" onClick={() => host.reconnectSession()}>{uiText('Reconnect')}</button>
      </div>
    );
  }
  const machines = presence[sessionId] ?? [];
  const controlled = controlledFrom(machines);
  if (!controlled) return null;
  return (
    <div className="session-presence">
      <button ref={anchor} type="button" className="session-presence-chip" aria-haspopup="dialog" aria-expanded={listing} onClick={() => setListing((was) => !was)}>
        {controlled}
      </button>
      {listing && (
        <Popover label={uiText("Connected machines")} anchor={anchor} onClose={() => setListing(false)} className="session-presence-list">
          <ul>
            {machines.map((machine) => (
              <li key={machine.id}>
                <span>{machine.name}</span>
                <button type="button" aria-label={`Disconnect ${machine.name}`} onClick={() => { void host.disconnectMachine(machine.id); }}>{uiText('Disconnect')}</button>
              </li>
            ))}
          </ul>
          <p className="muted">{DISCONNECT_NOTE}</p>
        </Popover>
      )}
    </div>
  );
}
