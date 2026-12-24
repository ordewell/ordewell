import type { Server } from 'node:http';
import { E2eStore } from '@ordewell/core';
import type { AdmissionContext } from '../security/admission';
import type { IsProject } from '../security/phoneGate';
import { Doors } from './doors';
import { phoneConnection } from './phoneConnection';
import { Phones, RELAY_ENV, relaySetting } from './phones';
import { RelayLink } from './relayLink';

/**
 * The daemon's half of phone remote control (ADR-0088). With no relay set this
 * is the phones API alone, which reads the files and changes nothing: no
 * connection, no timer and no file made.
 */
export function startRelayLink(server: Server, { port, token }: AdmissionContext, isProject: IsProject, value: string | undefined = process.env[RELAY_ENV]): { phones: Phones; link?: RelayLink } {
  const store = new E2eStore();
  const setting = relaySetting(value);
  if (!setting || 'problem' in setting) {
    if (setting) console.error(`[web] no phone can connect: ${setting.problem}`);
    return { phones: new Phones({ relay: value, store }) };
  }
  const link = new RelayLink({ relay: setting.url, store, doors: new Doors({ port, token, connect: () => phoneConnection(server) }), isProject });
  const phones = new Phones({ relay: setting.url, store, changed: () => link.look() });
  link.start();
  return { phones, link };
}
