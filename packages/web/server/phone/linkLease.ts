import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, processAlive, withFileLock, writePrivateFile, type RelayLinkState } from '@ordewell/core';

/** Several beats, so a daemon busy for a moment keeps the link. */
export const LINK_BEAT_MS = 10_000;
export const LINK_STALE_MS = 45_000;

/** How the link stands, as its holder last said. */
export interface LinkWord {
  link: RelayLinkState;
  /** Why it is not connected, in words to show. */
  problem?: string;
}

/** `link.json`: the daemon that holds this computer's connection to the relay. */
export interface LinkRecord extends LinkWord {
  v: 1;
  /** Minted once per lease, so a restarted daemon at a reused pid is not mistaken for the holder. */
  host: string;
  pid: number;
  relay: string;
  /** It is on that relay by the switch *Remote access*, not because its user named one. */
  bySwitch?: true;
  heartbeatAt: string;
}

/**
 * Which one of the computer's daemons connects to the relay (ADR-0088): the
 * room takes one computer connection, and a second would replace the first, so
 * the daemons agree here first, in the folder they share. The holder beats; one
 * that stopped, or whose process is gone, is replaced by whichever daemon looks
 * next. So is one that is on it by the switch, by a daemon whose user named a
 * relay: that decides, also for a daemon that was started before. A holder that
 * finds another's record in place of its own has lost the link and must drop it.
 */
export class LinkLease {
  private readonly host = randomUUID();
  private word: LinkWord = { link: 'off' };
  private held = false;

  constructor(private readonly dir: string, private readonly relay: string, private readonly pid: number = process.pid, private readonly bySwitch = false) {}

  /** Takes the link, or keeps it: true while it is this daemon's. */
  take(): boolean {
    // Read without the lock first: a daemon that only waits its turn asks often.
    const seen = readLink(this.dir);
    if (seen && this.yieldsTo(seen)) {
      this.held = false;
      return false;
    }
    ensurePrivateDir(this.dir);
    this.held = this.locked(() => {
      const now = readLink(this.dir);
      if (now && this.yieldsTo(now)) return false;
      this.write();
      return true;
    });
    return this.held;
  }

  /** Whether another daemon took the link since this one did. */
  lost(): boolean {
    const now = this.held ? readLink(this.dir) : undefined;
    return now !== undefined && now.host !== this.host;
  }

  private yieldsTo(other: LinkRecord): boolean {
    return other.host !== this.host && holds(other) && (this.bySwitch || !other.bySwitch);
  }

  /** What the other daemons answer their own users about the link. Nothing, from a daemon that does not hold it. */
  say(word: LinkWord): void {
    const same = word.link === this.word.link && word.problem === this.word.problem;
    this.word = word;
    if (this.held && !same) this.take();
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    this.locked(() => {
      if (readLink(this.dir)?.host !== this.host) return;
      try {
        unlinkSync(linkFile(this.dir));
      } catch {
        // Gone already, or refused: it goes stale by itself.
      }
    });
  }

  private write(): void {
    const record: LinkRecord = { v: 1, host: this.host, pid: this.pid, relay: this.relay, ...(this.bySwitch ? { bySwitch: true as const } : {}), ...this.word, heartbeatAt: new Date().toISOString() };
    writePrivateFile(linkFile(this.dir), `${JSON.stringify(record, null, 2)}\n`);
  }

  private locked<T>(change: () => T): T {
    return withFileLock(linkFile(this.dir), change, 'agree which daemon holds the relay link');
  }
}

const linkFile = (dir: string): string => join(dir, 'link.json');

/** The daemon that holds the link now, or undefined. */
export function linkHolder(dir: string): LinkRecord | undefined {
  const record = readLink(dir);
  return record && holds(record) ? record : undefined;
}

function holds({ pid, heartbeatAt }: LinkRecord): boolean {
  const age = Date.now() - Date.parse(heartbeatAt);
  // A beat from the future was written before the clock went back: nobody can say how old it is.
  return age <= LINK_STALE_MS && age >= -LINK_STALE_MS && processAlive(pid);
}

function readLink(dir: string): LinkRecord | undefined {
  try {
    const { v, host, pid, relay, bySwitch, link, problem, heartbeatAt } = JSON.parse(readFileSync(linkFile(dir), 'utf8')) as Partial<Record<keyof LinkRecord, unknown>>;
    if (v !== 1 || typeof host !== 'string' || typeof pid !== 'number' || typeof relay !== 'string' || typeof heartbeatAt !== 'string') return undefined;
    if (link !== 'off' && link !== 'connecting' && link !== 'connected') return undefined;
    return { v, host, pid, relay, link, heartbeatAt, ...(bySwitch === true ? { bySwitch } : {}), ...(typeof problem === 'string' ? { problem } : {}) };
  } catch {
    // None yet, or a file no daemon wrote: the next holder writes over it.
    return undefined;
  }
}
