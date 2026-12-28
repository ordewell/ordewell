import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from '@ordewell/core';
import { changeShared } from './sharedFile';

const FILE = 'notices.json';

/**
 * Why a phone is not sent its notices, as a person reads it after "Notices are
 * not reaching this phone:". Those above the line are the endpoint's words for
 * a refusal (ADR-0088, "The three routes"); any other it says is `refused`.
 */
const WORDS = {
  'push-off': 'the relay does not send notices at the moment.',
  stopped: 'the relay is stopped for now.',
  'address-limit': 'the relay takes no more from this network for now.',
  'push-limit': 'it was sent too many. They go on in a while.',
  'day-limit': 'the relay takes no more today.',
  'day-full': 'the relay takes no more today.',
  apple: 'Apple does not take them at the moment.',
  'limit-reached': 'the relay takes no more for now.',
  unavailable: 'the relay cannot send them at the moment.',
  'no-credential': 'the relay no longer knows it. Open Ordewell on it to turn them on again.',
  stale: 'this computer\'s clock is wrong.',
  // -
  refused: 'the relay refuses them.',
  'no-answer': 'the relay does not answer.',
  'not-made': 'they could not be made.',
} as const;

export type NoticeTrouble = keyof typeof WORDS;

const isTrouble = (word: unknown): word is NoticeTrouble => typeof word === 'string' && Object.hasOwn(WORDS, word);

/** The endpoint's word for a refusal, undefined for none this computer knows: it is written to the log. */
export function refusalWord(header: string | null): NoticeTrouble | undefined {
  return isTrouble(header) ? header : undefined;
}

/** Past the end of a wait, for the next try and its answer. */
const GRACE_MS = 60_000;
const MISSED_MS = 86_400_000;

interface Entry {
  trouble?: NoticeTrouble;
  /** In milliseconds, as all here. */
  at?: number;
  /** None for a lost credential, which no wait brings back. */
  until?: number;
  /** When the end of a run was no longer news and this phone had not heard of it. */
  missed?: number;
}

/**
 * Which phones could not be told lately and why (ADR-0088, "After an answer"),
 * in `notices.json`: the daemon that sends need not be the one that is asked
 * for the list. It decides nothing, so a file lost or damaged is started again.
 */
export class NoticeTroubles {
  constructor(private readonly dir: string) {}

  /** `ms` is how long nothing is tried. */
  note(phoneId: string, trouble: NoticeTrouble, ms?: number): void {
    const now = Date.now();
    this.change((all) => {
      all.set(phoneId, { ...all.get(phoneId), trouble, at: now, until: ms === undefined ? undefined : now + ms });
      return true;
    });
  }

  missed(phoneId: string): void {
    const now = Date.now();
    this.change((all) => {
      all.set(phoneId, { ...all.get(phoneId), missed: now });
      return true;
    });
  }

  /** It is told again. What it missed meanwhile it never heard of. */
  over(phoneId: string): void {
    this.change((all) => {
      const entry = all.get(phoneId);
      if (!entry?.trouble) return false;
      if (entry.missed === undefined) all.delete(phoneId);
      else all.set(phoneId, { missed: entry.missed });
      return true;
    });
  }

  /** It is not to be told any more. */
  clear(phoneId: string): void {
    this.change((all) => all.delete(phoneId));
  }

  /** Whether its credential was refused, and it was not turned off since. */
  lost(phoneId: string): boolean {
    const entry = this.all().get(phoneId);
    return entry?.trouble !== undefined && entry.until === undefined;
  }

  /** For how many more seconds nothing is known to arrive: until the next try has its answer. */
  wait(phoneId: string): number | undefined {
    const { at = 0, until } = this.all().get(phoneId) ?? {};
    const left = until === undefined ? 0 : until + GRACE_MS - Date.now();
    return at <= Date.now() && left > 0 ? Math.ceil(left / 1000) : undefined;
  }

  /** A sentence for the list of phones; undefined while nothing is known to be wrong. `holds` is whether the phone has a credential here. */
  words(phoneId: string, holds: boolean): string | undefined {
    const { trouble, at = 0, until, missed } = this.all().get(phoneId) ?? {};
    const now = Date.now();
    // A time still to come is of a clock that was put back since.
    const stands = until === undefined ? !holds : holds && at <= now && now < until + GRACE_MS;
    if (trouble && stands) return `Notices are not reaching this phone: ${WORDS[trouble]}`;
    return missed !== undefined && holds && missed <= now && now - missed < MISSED_MS ? 'This phone was not told that a run ended.' : undefined;
  }

  private all(): Map<string, Entry> {
    try {
      const { v, phones } = JSON.parse(readFileSync(this.file, 'utf8')) as { v?: unknown; phones?: unknown };
      if (v !== 1 || typeof phones !== 'object' || phones === null) return new Map();
      return new Map(Object.entries(phones).flatMap(([id, entry]) => (typeof entry === 'object' && entry !== null ? [[id, entryOf(entry as Record<string, unknown>)]] : [])));
    } catch {
      return new Map();
    }
  }

  /** `apply` changes what the file holds, and answers false where there is nothing to write. */
  private change(apply: (all: Map<string, Entry>) => boolean): void {
    // Looked at without the lock first: after most notices there is nothing to take away.
    if (!apply(this.all())) return;
    changeShared(this.dir, FILE, () => {
      const all = this.all();
      if (apply(all)) writePrivateFile(this.file, `${JSON.stringify({ v: 1, phones: Object.fromEntries(all) }, null, 2)}\n`);
    });
  }

  private get file(): string {
    return join(this.dir, FILE);
  }
}

function entryOf({ trouble, at, until, missed }: Record<string, unknown>): Entry {
  const time = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
  return { trouble: isTrouble(trouble) ? trouble : undefined, at: time(at), until: time(until), missed: time(missed) };
}
