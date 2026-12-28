import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile, type PushNotice } from '@ordewell/core';
import { changeShared } from './sharedFile';

/** What was held back from a phone in the quiet after its last notice, as it would be told now. */
export interface Owed {
  /** What waits, by its id, and by its task's: an attempt a daemon left behind may wait under another id. */
  ids: string[];
  words: Pick<PushNotice, 'kind' | 'title' | 'body' | 'session'>;
  /** When a daemon took it on to tell it for one that is gone: no other does for a minute. */
  taken?: number;
}

/** What one phone was told of one session. */
export interface Told {
  /** When its last notice of it rang, in milliseconds. */
  at: number;
  ids: string[];
  owed?: Owed;
}

export interface Kept {
  workspace: string;
  /** Its session was closed or replaced by a daemon that went on: nothing is told for it unless it is opened again. */
  closed?: true;
  phones: Record<string, Told>;
}

const FILE = 'rang.json';

/** As long as Apple keeps a notice for a phone it cannot reach. */
const KEPT_MS = 86_400_000;

/**
 * When a session last rang on a phone and what the quiet after it still holds
 * back (ADR-0088, "One notice, then quiet"), in `rang.json`, so that a daemon
 * started again is as quiet as the last one and owes what it owed. Only what
 * the quiet needs is in it, and nothing for longer than a day. A file lost or
 * damaged is started again.
 */
export class NoticeMemory {
  constructor(private readonly dir: string) {}

  all(): Map<string, Kept> {
    try {
      const { v, sessions } = JSON.parse(readFileSync(this.file, 'utf8')) as { v?: unknown; sessions?: unknown };
      if (v !== 1 || !isRecord(sessions)) return new Map();
      return new Map(Object.entries(sessions).flatMap(([id, value]) => {
        const kept = keptOf(value);
        return kept ? [[id, kept] as const] : [];
      }));
    } catch {
      return new Map();
    }
  }

  of(sessionId: string): Kept | undefined {
    return this.all().get(sessionId);
  }

  /** Writes only what changed. Undefined, or no phone in it, forgets the session. */
  keep(sessionId: string, kept: Kept | undefined): void {
    this.change(sessionId, () => kept);
  }

  /** As {@link keep}, for what is made of the entry as it stands: `to` sees it as read under the lock, so what another daemon has just put in can stay. */
  change(sessionId: string, to: (kept: Kept | undefined) => Kept | undefined): void {
    const made = (all: Map<string, Kept>): Kept | undefined => {
      const kept = to(all.get(sessionId));
      return kept && Object.keys(kept.phones).length > 0 ? kept : undefined;
    };
    const same = (all: Map<string, Kept>, next: Kept | undefined): boolean => JSON.stringify(all.get(sessionId)) === JSON.stringify(next);
    // Looked at without the lock first: at most looks there is nothing to write.
    const seen = this.all();
    if (same(seen, made(seen))) return;
    changeShared(this.dir, FILE, () => {
      const all = this.all();
      const next = made(all);
      if (same(all, next)) return;
      if (next) all.set(sessionId, next);
      else all.delete(sessionId);
      writePrivateFile(this.file, `${JSON.stringify({ v: 1, sessions: Object.fromEntries(all) }, null, 2)}\n`);
    });
  }

  private get file(): string {
    return join(this.dir, FILE);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const texts = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((one) => typeof one === 'string') ? value : undefined);
const KINDS: readonly string[] = ['needs-you', 'failed', 'blocked', 'finished'] satisfies PushNotice['kind'][];

function keptOf(value: unknown): Kept | undefined {
  if (!isRecord(value) || typeof value.workspace !== 'string' || !isRecord(value.phones)) return undefined;
  const now = Date.now();
  const phones = Object.entries(value.phones).flatMap(([id, one]) => {
    const ids = isRecord(one) ? texts(one.ids) : undefined;
    if (!isRecord(one) || !ids || typeof one.at !== 'number' || now - one.at > KEPT_MS) return [];
    const owed = owedOf(one.owed);
    // A time still to come is of a clock that was put back since.
    return [[id, { at: Math.min(one.at, now), ids, ...(owed ? { owed } : {}) }] as const];
  });
  return phones.length === 0 ? undefined : { workspace: value.workspace, ...(value.closed === true ? { closed: true as const } : {}), phones: Object.fromEntries(phones) };
}

function owedOf(value: unknown): Owed | undefined {
  if (!isRecord(value) || !isRecord(value.words)) return undefined;
  const ids = texts(value.ids);
  const { kind, title, body, session } = value.words;
  const { taken } = value;
  if (!ids || typeof kind !== 'string' || !KINDS.includes(kind) || typeof title !== 'string' || typeof body !== 'string') return undefined;
  return { ids, words: { kind: kind as PushNotice['kind'], title, body, ...(typeof session === 'string' ? { session } : {}) }, ...(typeof taken === 'number' ? { taken } : {}) };
}
