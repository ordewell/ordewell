/**
 * What one client address uses over all the rooms it is in (ADR-0088,
 * "Limits"): one object for each address, named by it (an IPv6 one by its /48).
 *
 * No room can count this, and Cloudflare's rate limit binding counts late and
 * in each location on its own. A request to this object is billed like any
 * other, so it is asked only when a client connects, once in `FRAMES_PER_LOT`
 * frames after that, when a phone is added to a list, and for push.
 *
 * One more of them, `everyoneOf` (day.ts), counts the relay's whole day. It is of
 * this class because Cloudflare rolls no version back past a new one.
 */
import { DurableObject } from 'cloudflare:workers';
import { bucket, secondsUntilOne, take, wholeAt, type Bucket } from './allowance';
import { budgets, dayOf, everyoneOf, lotsFor, midnightAfter, untilTomorrow, usedToday, type Everyone, type Used } from './day';
import { ADDRESS_FRAMES, ADDRESS_NEW_PHONES as PHONES, ADDRESS_PUSHES_A_DAY, ADDRESS_REGISTRATIONS } from './limits';

const NEW_PHONES = 'newPhones';
const TODAY = 'today';
const PUSHES = 'pushes';

/** What this address did about push on `day`, and what is left of its registrations by the minute. */
interface Pushes {
  day: number;
  sends: number;
  registrations: number;
  left: Bucket;
}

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

  private store(today: Used, now: number): Promise<void> {
    return this.keep(TODAY, today, now);
  }

  /** Written at once, before anything here waits. */
  private async keep(name: string, value: unknown, now: number): Promise<void> {
    this.ctx.storage.kv.put(name, value);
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

  /** Counts a notice or a registration, and says 0; or how many seconds to wait, and counts nothing. Stored, since it is the day's. */
  takePush(what: 'sends' | 'registrations'): number {
    const now = Date.now();
    const kept = this.ctx.storage.kv.get<Pushes>(PUSHES);
    const left = kept?.left ?? bucket(ADDRESS_REGISTRATIONS.burst, now);
    const pushes = kept?.day === dayOf(now) ? kept : { day: dayOf(now), sends: 0, registrations: 0, left };
    if (pushes[what] >= ADDRESS_PUSHES_A_DAY[what]) return untilTomorrow(now);
    if (what === 'registrations' && !take(left, ADDRESS_REGISTRATIONS, 1, now)) return secondsUntilOne(left, ADDRESS_REGISTRATIONS);
    pushes[what] += 1;
    this.ctx.waitUntil(this.keep(PUSHES, pushes, now));
    return 0;
  }

  /** Forgets the address once there is nothing left to remember. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const { kv } = this.ctx.storage;
    const left = kv.get<Bucket>(NEW_PHONES);
    const today = kv.get<Used>(TODAY);
    const pushes = kv.get<Pushes>(PUSHES);
    const registrations = pushes ? wholeAt(pushes.left, ADDRESS_REGISTRATIONS) : 0;
    const ends = [
      ...(left && wholeAt(left, PHONES) > now ? [wholeAt(left, PHONES)] : []),
      ...(today && usedToday(today, now) === today ? [midnightAfter(now)] : []),
      ...(pushes?.day === dayOf(now) ? [midnightAfter(now)] : []),
      ...(registrations > now ? [registrations] : []),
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
