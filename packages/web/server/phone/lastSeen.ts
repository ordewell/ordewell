import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from '@ordewell/core';
import { changeShared } from './sharedFile';

const FILE = 'seen.json';

/** As fine as the time is kept: a phone that stays connected costs one small write each minute. */
export const SEEN_EVERY_MS = 60_000;

/**
 * When each paired phone was last connected, for the list its owner reads
 * (ADR-0088). It has a file of its own, `seen.json`: `devices.json` says who
 * may come in, and is not written again for every minute a phone is here. Only
 * the daemon that holds the link writes it. It decides nothing, so a file lost
 * or damaged is started again.
 */
export class LastSeen {
  constructor(private readonly dir: string) {}

  /** By phone id, in ISO time. */
  all(): ReadonlyMap<string, string> {
    try {
      const { v, phones } = JSON.parse(readFileSync(this.file, 'utf8')) as { v?: unknown; phones?: unknown };
      if (v !== 1 || typeof phones !== 'object' || phones === null) return new Map();
      return new Map(Object.entries(phones).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !Number.isNaN(Date.parse(entry[1]))));
    } catch {
      return new Map();
    }
  }

  /** Writes down that `here` are connected at `now`, once a minute for each, and forgets the phones no longer in `paired`. */
  note(here: readonly string[], paired: readonly string[], now: number): void {
    if (here.length === 0) return;
    const before = this.all();
    // Either way: a clock put back must not leave a phone seen in the future until then.
    if (here.every((id) => Math.abs(now - Date.parse(before.get(id) ?? '')) < SEEN_EVERY_MS)) return;
    changeShared(this.dir, FILE, () => {
      const next = Object.fromEntries([...this.all(), ...here.map((id) => [id, new Date(now).toISOString()] as const)].filter(([id]) => paired.includes(id)));
      writePrivateFile(this.file, `${JSON.stringify({ v: 1, phones: next }, null, 2)}\n`);
    });
  }

  private get file(): string {
    return join(this.dir, FILE);
  }
}
