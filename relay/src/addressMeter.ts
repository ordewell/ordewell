/**
 * What one client address uses over all the rooms it is in (ADR-0088,
 * "Limits"): one object for each address, named by it (an IPv6 one by its /48).
 *
 * No room can count this, and Cloudflare's rate limit binding counts late and
 * in each location on its own. A request to this object is billed like any
 * other, so a room asks it only for what costs the relay more than the asking:
 * once in `FRAMES_PER_LOT` frames, and when a phone is added to a list. It is
 * not asked for a connect: asking would cost the request that refusing saves.
 */
import { DurableObject } from 'cloudflare:workers';
import { bucket, take, type Bucket } from './allowance';
import { ADDRESS_FRAMES, ADDRESS_NEW_PHONES as PHONES } from './limits';

const NEW_PHONES = 'newPhones';

export class AddressMeter extends DurableObject<Env> {
  // In memory alone: it is whole again after ten idle seconds, and Cloudflare puts
  // no object to sleep sooner. A row written for each lot would cost more than the lot.
  private readonly frames = bucket(ADDRESS_FRAMES.burst, Date.now());

  takeFrames(count: number): boolean {
    return take(this.frames, ADDRESS_FRAMES, count, Date.now());
  }

  /** Stored, since it takes an hour to be whole again. A refusal writes nothing. */
  takeNewPhones(count: number): boolean {
    const now = Date.now();
    const kept = this.ctx.storage.kv.get<Bucket>(NEW_PHONES);
    const left = kept ?? bucket(PHONES.burst, now);
    if (!take(left, PHONES, count, now)) return false;
    this.ctx.storage.kv.put(NEW_PHONES, left);
    if (!kept) void this.ctx.storage.setAlarm(whole(left));
    return true;
  }

  /** Forgets the address once there is nothing left to remember. */
  async alarm(): Promise<void> {
    const left = this.ctx.storage.kv.get<Bucket>(NEW_PHONES);
    if (left && whole(left) > Date.now()) await this.ctx.storage.setAlarm(whole(left));
    else await this.ctx.storage.deleteAll();
  }
}

/** When nothing is missing any more. */
const whole = ({ left, at }: Bucket): number => at + ((PHONES.burst - left) / PHONES.perSecond) * 1000;
