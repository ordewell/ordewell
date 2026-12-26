/**
 * What the relay may use in a day (UTC), and who has used up theirs (ADR-0088,
 * "Limits"). The limits by the second bound a rate; Cloudflare's free plan gives
 * an allowance for each day, which the website's Worker shares.
 *
 * All of it is counted in frames, 20 to a request. Frames are paid for before
 * they come, and a connect pays for its first ones, so there is no way to use
 * many and be gone before they are counted. A count is not written each time it
 * changes, which would cost a row for every hundred requests: with the chance of
 * its share it is written as a whole lot, so what is stored is right on average
 * whenever its object sleeps.
 */
import type { AddressMeter } from './addressMeter';
import type { Refusal } from './counts';
import { CONNECT_FRAMES, DAY, FIRST_FRAMES, REMEMBER_DAY_MS, RETRY_AFTER, type Part } from './limits';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What was used on one day. Of another day than today it says nothing. */
export interface Used {
  day: number;
  used: number;
  /** Of an address: everyone's frames were used up when it last told of its own. */
  over?: boolean;
}

/** Which of everyone's budgets are used up, on the day of the object that says so. */
export interface Everyone {
  day: number;
  frames: boolean;
  requests: boolean;
}

export const dayOf = (now: number): number => Math.floor(now / DAY_MS);
export const midnightAfter = (now: number): number => (dayOf(now) + 1) * DAY_MS;

/** `kept` while it is of today, or a new day of which nothing is used. */
export const usedToday = (kept: Used | undefined, now: number): Used => (kept?.day === dayOf(now) ? kept : { day: dayOf(now), used: 0 });

/** Seconds until midnight UTC, or an hour when it is further away: the longest that our clients wait. */
export const untilTomorrow = (now: number): number => Math.min(RETRY_AFTER.closed, Math.max(1, Math.ceil((midnightAfter(now) - now) / 1000)));

const partOf = (frames: number, { share, enough, most }: Part): number => Math.max(frames * share, Math.min(frames * most, enough));

/** The parts of the day's requests that each may have, in what each is counted in. */
export function budgets(env: Env): { room: number; address: number; everyone: { frames: number; requests: number; notices: number }; lot: number; requestLot: number } {
  const set = String(env.RELAY_DAY_REQUESTS ?? '').trim();
  // Digits alone: `10M` must not be read as 10. In less than 1,000 not one connect fits.
  const requests = /^\d{4,12}$/.test(set) && Number(set) >= 1000 ? Number(set) : DAY.requests;
  const frames = requests * DAY.framesPerRequest;
  const address = partOf(frames, DAY.address);
  return {
    room: partOf(frames, DAY.room),
    address,
    everyone: { frames: frames * DAY.everyoneFrames, requests: requests * DAY.everyoneRequests, notices: requests * DAY.notices },
    lot: Math.max(1, address / DAY.addressLots),
    requestLot: Math.max(1, requests / DAY.requestLots),
  };
}

/** How many whole lots stand for `amount`: right on average, however little it is. */
export const lotsFor = (amount: number, lot: number): number => Math.floor(amount / lot + Math.random());

/** The one meter that counts for the whole relay. No client's address has this name. */
export const everyoneOf = (env: Env): DurableObjectStub<AddressMeter> => env.ADDRESS_METER.getByName('everyone');

/**
 * What a connect, or a request about a typed code or push, costs its address: the objects
 * it is billed for, and a connect's first frames. Everyone's day is told of those
 * once they came (room.ts), or it would be over after 7,000 connects that send nothing.
 */
export const PRICE = { connect: CONNECT_FRAMES + FIRST_FRAMES, code: CONNECT_FRAMES, push: CONNECT_FRAMES } as const;

// What this isolate was told, so that a flood of what is refused asks no object.
let everyone = { full: false, day: 0, until: 0 };
const spent = new Map<string, { day: number; until: number }>();
const MOST_REMEMBERED = 10_000;

function learn({ day, frames, requests }: Everyone, now: number): void {
  // Of an object whose clock is still before midnight, or already after it.
  if (day !== dayOf(now)) return;
  const full = frames || requests;
  everyone = { full, day: dayOf(now), until: now + REMEMBER_DAY_MS };
}

const known = (now: number): boolean => everyone.day === dayOf(now) && now < everyone.until;

/** Counts a request to the front Worker, whatever comes of it: one asked at random stands for a lot of them. */
export async function countRequest(env: Env): Promise<void> {
  const now = Date.now();
  if (known(now) && everyone.full) return;
  const { requestLot } = budgets(env);
  const lots = lotsFor(1, requestLot);
  if (lots === 0) return;
  try {
    learn(await everyoneOf(env).spent('requests', lots * requestLot), now);
  } catch {
    // The count is a little low. No reason to refuse anybody.
  }
}

/** Why the day is over for this client, or undefined once its address has paid. */
export async function dayOver(env: Env, from: string, price: number): Promise<Refusal | undefined> {
  const now = Date.now();
  if (!known(now)) {
    try {
      learn(await everyoneOf(env).everyone(), now);
    } catch {
      // One object that is slow must not stop the whole relay.
    }
  }
  if (known(now) && everyone.full) return 'day-full';
  const told = spent.get(from);
  if (told && told.day === dayOf(now) && now < told.until) return 'day-limit';
  if (await env.ADDRESS_METER.getByName(from).enter(price, CONNECT_FRAMES)) return undefined;
  if (spent.size >= MOST_REMEMBERED) spent.clear();
  spent.set(from, { day: dayOf(now), until: now + REMEMBER_DAY_MS });
  return 'day-limit';
}
