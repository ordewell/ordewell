/**
 * Which computer a client runs on, and what the run's record keeps of it
 * (ADR-0084 M9). Browser-safe: every surface words the same lines.
 */

/**
 * A computer as a client says it is. No credential: the daemon's token is the
 * only one. `id` tells two computers of one name apart, since every client
 * over SSH reaches the daemon from loopback. A later relay or phone app names
 * itself the same way, with fields of its own added here.
 */
export interface MachineIdentity {
  id: string;
  name: string;
}

/** The machine an action came from, as the session file keeps it. */
export interface MachineLabel {
  machine: string;
  /** It is not the machine doing the work; absent, it is. */
  elsewhere?: true;
}

/** Another machine with a socket open on a session. */
export interface ConnectedMachine extends MachineIdentity {
  since: string;
}

/** The daemon closes a disconnected machine's sockets with this code, and a client does not reconnect on its own. */
export const DISCONNECTED_CLOSE_CODE = 4410;

export const DISCONNECT_NOTE = 'Anyone who can SSH in can connect again. To lock a machine out, remove its SSH key.';

const NAME_HEADER = 'x-ordewell-machine';
const ID_HEADER = 'x-ordewell-machine-id';
const NAME_MAX = 64;

/** The headers a client sends with every request and socket upgrade; the name is encoded, a header being ASCII. */
export function machineHeaders({ id, name }: MachineIdentity): Record<string, string> {
  return { [NAME_HEADER]: encodeURIComponent(name), [ID_HEADER]: id };
}

/**
 * Who a request says it comes from. The name is the client's own word and ends
 * up in terminals and session files, so control and direction characters go.
 */
export function machineFromHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): MachineIdentity | undefined {
  const encoded = headers[NAME_HEADER];
  const id = machineIdFromHeaders(headers);
  if (typeof encoded !== 'string' || id === undefined) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
  const name = decoded.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, NAME_MAX);
  return name ? { id, name } : undefined;
}

/** The id alone, for who asks which phone it is: a phone may have a name nothing is left of once it is cleaned. */
export function machineIdFromHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): string | undefined {
  const id = headers[ID_HEADER];
  return typeof id === 'string' && /^[\w.:-]{1,128}$/.test(id) ? id : undefined;
}

export function labelFrom(client: MachineIdentity, host: MachineIdentity): MachineLabel {
  return client.id === host.id ? { machine: client.name } : { machine: client.name, elsewhere: true };
}

/** One label for messages sent to the planner as one, naming each machine once. */
export function mergeLabels(labels: ReadonlyArray<MachineLabel | undefined>): MachineLabel | undefined {
  const known = labels.filter((label): label is MachineLabel => label !== undefined);
  if (known.length === 0) return undefined;
  const machine = [...new Set(known.map((label) => label.machine))].join(', ');
  return known.some((label) => label.elsewhere) ? { machine, elsewhere: true } : { machine };
}

/** The machine a chat names beside what was said: only one that is not doing the work. */
export function shownMachine(label: MachineLabel | undefined): string | undefined {
  return label?.elsewhere ? label.machine : undefined;
}

/** The line a surface on the machine doing the work shows, naming the machine that joined last; none while no other is connected. */
export function controlledFrom(machines: ReadonlyArray<ConnectedMachine>): string | undefined {
  const newest = [...machines].sort((a, b) => a.since.localeCompare(b.since)).at(-1);
  return newest && `Controlled from ${newest.name} · ${machines.length} connected`;
}
