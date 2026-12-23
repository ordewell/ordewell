import type { PairedPhoneEntry } from '../daemonContract';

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

const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;
