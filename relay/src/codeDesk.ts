/**
 * Where a computer leaves a pairing invite, sealed under the code a person
 * types into the phone (ADR-0088, "A typed code"). One object for the whole
 * relay, since a phone that has only the code can name no room.
 *
 * It cannot read what it holds. The address is as secret as the code, both come
 * from it, so knowing one is all it takes to ask and there is nothing to prove.
 * It counts everybody here: Cloudflare's rate limit binding counts late.
 *
 * Everything it stores is one record, so a code left costs one row however many
 * are waiting, and a code asked for costs none.
 */
import { DurableObject } from 'cloudflare:workers';
import { bucket, has, take, wholeAt, type Bucket } from './allowance';
import type { Refusal } from './counts';
import { ADDRESS_CODES_LEFT, ADDRESS_CODES_TAKEN, CODES_LEFT, CODES_TAKEN, CODE_TTL_MS, SWEEP_CODES_EVERY_MS } from './limits';

const KEPT = 'kept';

interface Kept {
  /** By address: the sealed invite and when it is over. */
  codes: Record<string, { sealed: string; until: number }>;
  /** What may still be left, by everyone and by each client address that left one. */
  all: Bucket;
  by: Record<string, Bucket>;
}

export const deskOf = (env: Env): DurableObjectStub<CodeDesk> => env.CODE_DESK.getByName('codes');

export class CodeDesk extends DurableObject<Env> {
  private kept = this.ctx.storage.kv.get<Kept>(KEPT);
  // In memory alone, as an address's frames are: whole again after ten idle
  // seconds, and Cloudflare puts no object to sleep sooner.
  private readonly asked = bucket(CODES_TAKEN.burst, Date.now());
  private askedBy = new Map<string, Bucket>();
  /** What an address that has none in the record may still leave. In memory alone, so the record holds only addresses that everyone's limit let in. */
  private refusedBy = new Map<string, Bucket>();
  private sweptAt = 0;

  /** Undefined once `sealed` waits under `address`. `from` is what the client's address is counted under. */
  async leave(address: string, sealed: string, from: string): Promise<Refusal | undefined> {
    const now = Date.now();
    const kept = current(this.kept ?? { codes: {}, all: bucket(CODES_LEFT.burst, now), by: {} }, now);
    this.kept = kept;
    this.sweep(now);
    const own = kept.by[from] ?? this.refusedBy.get(from) ?? bucket(ADDRESS_CODES_LEFT.burst, now);
    if (!take(own, ADDRESS_CODES_LEFT, 1, now)) return 'address-limit';
    // Before the look at the code, so that with nothing left every address gets the same answer.
    if (!has(kept.all, CODES_LEFT, 1, now)) return 'code-limit';
    // It stores nothing, so it is counted for the address that asks and not for everyone.
    if (kept.codes[address]) {
      if (!kept.by[from]) this.refusedBy.set(from, own);
      return 'code-taken';
    }
    take(kept.all, CODES_LEFT, 1, now);
    kept.by[from] = own;
    this.refusedBy.delete(from);
    kept.codes[address] = { sealed, until: now + CODE_TTL_MS };
    this.ctx.storage.kv.put(KEPT, kept);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + CODE_TTL_MS);
    return undefined;
  }

  /** The sealed invite under `address`, for as long as it lasts. A right address counts as a wrong one does. */
  take(address: string, from: string): { sealed: string } | { refused: Refusal } {
    const now = Date.now();
    if (!take(this.askedOf(from, now), ADDRESS_CODES_TAKEN, 1, now)) return { refused: 'address-limit' };
    if (!take(this.asked, CODES_TAKEN, 1, now)) return { refused: 'code-limit' };
    const code = this.kept?.codes[address];
    return code && code.until > now ? { sealed: code.sealed } : { refused: 'no-code' };
  }

  /** Forgets what is over, and everything once all of it is. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const kept = this.kept && current(this.kept, now);
    const ends = kept ? [...Object.values(kept.codes).map(({ until }) => until), ...Object.values(kept.by).map((left) => wholeAt(left, ADDRESS_CODES_LEFT))] : [];
    if (ends.length === 0) {
      this.kept = undefined;
      await this.ctx.storage.deleteAll();
      return;
    }
    this.kept = kept;
    this.ctx.storage.kv.put(KEPT, kept);
    await this.ctx.storage.setAlarm(Math.max(Math.min(...ends), now + SWEEP_CODES_EVERY_MS));
  }

  private askedOf(from: string, now: number): Bucket {
    this.sweep(now);
    const left = this.askedBy.get(from) ?? bucket(ADDRESS_CODES_TAKEN.burst, now);
    this.askedBy.set(from, left);
    return left;
  }

  /** Forgets the addresses in memory with nothing left to remember. */
  private sweep(now: number): void {
    if (now - this.sweptAt < 10_000) return;
    this.askedBy = new Map([...this.askedBy].filter(([, left]) => wholeAt(left, ADDRESS_CODES_TAKEN) > now));
    this.refusedBy = new Map([...this.refusedBy].filter(([, left]) => wholeAt(left, ADDRESS_CODES_LEFT) > now));
    this.sweptAt = now;
  }
}

/** `kept` without the codes that are over and the addresses with nothing left to remember. */
function current({ codes, all, by }: Kept, now: number): Kept {
  const still = <T>(entries: Record<string, T>, end: (value: T) => number): Record<string, T> => (
    Object.fromEntries(Object.entries(entries).filter(([, value]) => end(value) > now))
  );
  return { codes: still(codes, ({ until }) => until), all, by: still(by, (left) => wholeAt(left, ADDRESS_CODES_LEFT)) };
}
