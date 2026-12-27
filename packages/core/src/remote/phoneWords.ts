import type { PairedPhoneEntry, PhonesResponse } from '../daemonContract';

/** When a paired phone was last connected, as every surface's list of phones says it. */
export function lastSeenWords({ lastSeen }: Pick<PairedPhoneEntry, 'lastSeen'>, now: number = Date.now()): string {
  const at = Date.parse(lastSeen ?? '');
  if (Number.isNaN(at)) return 'Not seen since it was paired';
  const minutes = Math.floor((now - at) / 60_000);
  // The daemon writes it down once a minute, so a minute old is as good as now.
  if (minutes < 2) return 'Last seen just now';
  if (minutes < 60) return `Last seen ${count(minutes, 'minute')} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Last seen ${count(hours, 'hour')} ago`;
  return `Last seen ${count(Math.floor(hours / 24), 'day')} ago`;
}

/** Where the app is had, offered where a phone is paired. */
export const IPHONE_APP_URL = 'https://apps.apple.com/app/id6852482132';

/** What turning remote access on does, wherever it is offered. */
export const REMOTE_ACCESS_WORDS = "Phones connect through Ordewell's relay, end-to-end encrypted: the relay cannot read what passes.";

/** Said to a task or a planner that would turn it on or off. */
export const REMOTE_ACCESS_REFUSAL = 'Only a person at this computer can turn remote access on or off, not a task or a planner.';

/** What stands beside the switch: what it does, or what decides in its place. */
export function remoteAccessWords({ relay, remote }: Pick<PhonesResponse, 'relay' | 'remote'>): string {
  if (remote?.setIn === undefined) return REMOTE_ACCESS_WORDS;
  return relay === null ? `ORDEWELL_RELAY_URL is set in ${remote.setIn}.` : `Phones connect through ${relay}, set by ORDEWELL_RELAY_URL in ${remote.setIn}.`;
}

const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;
