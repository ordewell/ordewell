import type { Server } from 'node:http';
import { E2eStore } from '@ordewell/core';
import type { AdmissionContext } from '../security/admission';
import type { IsProject } from '../security/phoneGate';
import { Doors } from './doors';
import { LinkKeeper } from './linkKeeper';
import { LinkLease } from './linkLease';
import { phoneConnection } from './phoneConnection';
import { PhoneNotices } from './phoneNotices';
import { Phones } from './phones';
import { RelayLink } from './relayLink';
import { RELAY_ENV, RemoteAccess } from './remoteAccess';

/**
 * The daemon's half of phone remote control (ADR-0088). While remote access is
 * off this is the phones API alone, which reads the files and changes nothing:
 * no connection and no file made. The notices come either way: another
 * daemon may hold the link of a phone that is to hear of this one's sessions.
 * `official` stands in for Ordewell's own relay in a test.
 */
export function startRelayLink(server: Server, { port, token }: AdmissionContext, isProject: IsProject, value: string | undefined = process.env[RELAY_ENV], official?: string): { phones: Phones; notices: PhoneNotices; stop(): Promise<void> } {
  const store = new E2eStore();
  const access = new RemoteAccess(store.dir, value, official);
  if (access.relay && 'problem' in access.relay) console.error(`[web] no phone can connect: ${access.relay.problem}`);
  const doors = new Doors({ port, token, connect: () => phoneConnection(server) });
  const keeper = new LinkKeeper(access, (relay, bySwitch) => new RelayLink({ relay, store, doors, isProject, lease: new LinkLease(store.dir, relay, process.pid, bySwitch) }));
  const phones = new Phones({ relay: value, access, store, changed: () => keeper.look() });
  keeper.start();
  return { phones, notices: new PhoneNotices({ phones, store }), stop: () => keeper.stop() };
}
