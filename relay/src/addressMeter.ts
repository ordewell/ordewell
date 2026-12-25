/**
 * What one client address uses over all the rooms it is in (ADR-0088,
 * "Limits"): one object for each address, named by it (an IPv6 one by its /48).
 *
 * No room can count this, and Cloudflare's rate limit binding counts late and
 * in each location on its own. A request to this object is billed like any
 * other, so it is asked only when a client connects, once in `FRAMES_PER_LOT`
 * frames after that, and when a phone is added to a list.
 *
 * One more of them, `everyoneOf` (day.ts), counts the relay's whole day. It is of
 * this class because Cloudflare rolls no version back past a new one.
 */
import { DurableObject } from 'cloudflare:workers';
import { bucket, take, wholeAt, type Bucket } from './allowance';
import { budgets, dayOf, everyoneOf, lotsFor, midnightAfter, usedToday, type Everyone, type Used } from './day';
import { ADDRESS_FRAMES, ADDRESS_NEW_PHONES as PHONES } from './limits';

const NEW_PHONES = 'newPhones';
const TODAY = 'today';

export class AddressMeter extends DurableObject<Env> {
  // In memory alone: it is whole again after ten idle seconds, and Cloudflare puts
  // no object to sleep sooner. A row written for each lot would cost more than the lot.
  private readonly frames = bucket(ADDRESS_FRAMES.burst, Date.now());
  /** Exact while this is awake. After a sleep it is what was stored, which is right on average. */
  private today = this.ctx.storage.kv.get<Used>(TODAY);

  /**
   * Takes `price` frames off the address's day. False once that is used up. `told`
   * is how many of them everyone's day is told of: a connect's own may never come.
   */
  enter(price: number, told = price): boolean {
    const now = Date.now();
    this.today = usedToday(this.today, now);
    const all = budgets(this.env);
    // What is left of everyone's day is for those who used little of it: no more than one room may.
    if (this.today.over && this.today.used >= all.room) return false;
    const { address } = all;
    // What is left is less than that. All of it is taken, so that the day stays over through a sleep.
    if (this.today.used + price > address) {
      if (this.today.used < address) this.pay(address - this.today.used, 0, now);
      return false;
    }
    this.pay(price, told, now);
    return true;
  }

  /**
   * Takes frames that are still to come off the address's limit by the second and
   * off its day. Refused ones cost nothing, here or of everyone's day: an address
   * that goes on asking with a thousand sockets must not use up what others have.
   */
  takeFrames(count: number, told = count): boolean {
    return take(this.frames, ADDRESS_FRAMES, count, Date.now()) && this.enter(count, told);
  }

  private pay(count: number, told: number, now: number): void {
    const { address, lot } = budgets(this.env);
    const today = usedToday(this.today, now);
    const before = today.used;
    this.today = { ...today, used: before + count };
    const kept = usedToday(this.ctx.storage.kv.get<Used>(TODAY), now);
    let store = kept.used + lotsFor(count, lot) * lot;
    // A day that is used up stays so through a sleep.
    if (before < address && this.today.used >= address) store = Math.max(store, address);
    if (store > kept.used) void this.store({ ...kept, used: store }, now);
    const lots = lotsFor(told, lot);
    if (lots > 0) this.ctx.waitUntil(this.tellEveryone(lots * lot, today.day));
  }

  private async tellEveryone(frames: number, day: number): Promise<void> {
    try {
      const all = await everyoneOf(this.env).spent('frames', frames);
      if (!all.frames || all.day !== day || this.today?.day !== day || this.today.over) return;
      this.today.over = true;
      const now = Date.now();
      await this.store({ ...usedToday(this.ctx.storage.kv.get<Used>(TODAY), now), over: true }, now);
    } catch {
      // The count is a little low.
    }
  }

  private async store(today: Used, now: number): Promise<void> {
    this.ctx.storage.kv.put(TODAY, today);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(midnightAfter(now));
  }

  /** Stored, since it takes an hour to be whole again. A refusal writes nothing. */
  takeNewPhones(count: number): boolean {
    const now = Date.now();
    const kept = this.ctx.storage.kv.get<Bucket>(NEW_PHONES);
    const left = kept ?? bucket(PHONES.burst, now);
    if (!take(left, PHONES, count, now)) return false;
    this.ctx.storage.kv.put(NEW_PHONES, left);
    if (!kept) void this.ctx.storage.setAlarm(wholeAt(left, PHONES));
    return true;
  }

  /** Forgets the address once there is nothing left to remember. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const { kv } = this.ctx.storage;
    const left = kv.get<Bucket>(NEW_PHONES);
    const today = kv.get<Used>(TODAY);
    const ends = [
      ...(left && wholeAt(left, PHONES) > now ? [wholeAt(left, PHONES)] : []),
      ...(today && usedToday(today, now) === today ? [midnightAfter(now)] : []),
    ];
    if (ends.length > 0) await this.ctx.storage.setAlarm(Math.min(...ends));
    else await this.ctx.storage.deleteAll();
  }

  // ---- of the one that counts for everyone ----------------------------------

  /** Adds what stands for many frames or requests, a row each time. */
  spent(what: 'frames' | 'requests', amount: number): Everyone {
    const now = Date.now();
    const kept = usedToday(this.ctx.storage.kv.get<Used>(what), now);
    // Nothing is refused by how much it is over, so a flood need not go on being written.
    if (kept.used < budgets(this.env).everyone[what]) this.ctx.storage.kv.put(what, { ...kept, used: kept.used + amount });
    return this.everyone();
  }

  everyone(): Everyone {
    const now = Date.now();
    const most = budgets(this.env).everyone;
    const over = (what: 'frames' | 'requests') => usedToday(this.ctx.storage.kv.get<Used>(what), now).used >= most[what];
    return { day: dayOf(now), frames: over('frames'), requests: over('requests') };
  }
}
