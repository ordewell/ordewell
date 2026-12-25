/** What a day may cost, and who is refused once it is spent (relay/README.md, "The day's budgets"). */
import { env } from 'cloudflare:workers';
import { evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressMeter } from '../src/addressMeter';
import { fromBase64url } from '../src/codec';
import { REFUSAL_HEADER } from '../src/counts';
import { budgets, usedToday } from '../src/day';
import type { RelayRoom } from '../src/room';
import { connect, freshAddress, identity, open, request, type HeaderOptions, type Identity } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// Each test has a day of its own, or one that spends the relay's would leave nothing to the next.
let days = 0;
let midnight = 0;
// Not a spy, which would remember each of the many times it is asked.
const clock = { mockReturnValue: (now: number) => vi.setSystemTime(now) };
/** Sets the clock to so many milliseconds into the test's day. */
const at = (ms: number) => void clock.mockReturnValue(midnight + ms);

beforeEach(() => {
  midnight = (Math.floor(Date.now() / DAY) + 10 * ++days) * DAY;
  vi.useFakeTimers({ toFake: ['Date'] });
  at(12 * HOUR);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Cloudflare's binding counts late and may let everybody through. */
const yes = { limit: () => Promise.resolve({ success: true }) };
const unfiltered = { ADDRESS_LIMITER: yes, SITE_LIMITER: yes, CONNECT_LIMITER: yes };

const why = (response: Response) => [response.status, response.headers.get(REFUSAL_HEADER), response.headers.get('Retry-After')];
async function ask(options: Omit<HeaderOptions, 'env'> & { env?: Partial<Env> }) {
  const result = await connect({ ...options, env: { ...unfiltered, ...options.env } });
  if ('refused' in result) return why(result.refused);
  await result.peer.next();
  return 'let in';
}
const stranger = async (from = freshAddress(), more: Partial<Env> = {}) => {
  const signer = await identity();
  return ask({ signer, role: 'computer', room: signer.key, from, env: more });
};

async function computer(from?: string) {
  const signer = await identity();
  const peer = await open({ signer, role: 'computer', room: signer.key, from, env: unfiltered });
  await peer.nextControl();
  return { signer, key: signer.key, peer, stub: env.ROOM.getByName(signer.key) };
}
type Room = Awaited<ReturnType<typeof computer>>;

async function withPhone(room: Room, from?: string): Promise<Identity> {
  const phone = await identity();
  room.peer.sendControl({ type: 'allow', phone: phone.key });
  await open({ signer: phone, role: 'phone', room: room.key, from, env: unfiltered });
  return phone;
}

const meterOf = (from: string) => env.ADDRESS_METER.getByName(from);
const stored = (from: string) => runInDurableObject(meterOf(from), (_: AddressMeter, state) => [...state.storage.kv.list()]);

/** Spends `frames` of the address's day, at a pace its limit by the second allows. */
async function spend(from: string, frames: number): Promise<boolean> {
  let start = Date.now();
  let may = true;
  for (let left = frames; left > 0; left -= 50_000) {
    clock.mockReturnValue(start += 10_000);
    may = await meterOf(from).takeFrames(Math.min(left, 50_000));
  }
  return may;
}

/** Gives the room `most` messages from one of its sockets, so many a second, and says how many it took before it closed it. */
const speak = (room: Room, tag: string, most: number, perSecond = 500) =>
  runInDurableObject(room.stub, async (instance: RelayRoom, state) => {
    const socket = state.getWebSockets(tag).find((ws) => ws.readyState === WebSocket.OPEN) as WebSocket;
    const frame = new Uint8Array(34);
    frame[0] = 0x01;
    frame.set(fromBase64url(room.key) as Uint8Array, 1);
    let now = Date.now();
    for (let sent = 0; sent < most; sent++) {
      if (sent % perSecond === 0) clock.mockReturnValue(now += 1000);
      await instance.webSocketMessage(socket, frame.buffer);
      if (socket.readyState !== WebSocket.OPEN) return sent;
    }
    return most;
  });

describe('one address\'s day', () => {
  it('is a million frames, after which it is told to come back later, and others are let in', async () => {
    const from = freshAddress();
    expect(await spend(from, 999_000)).toBe(true);
    expect(await stranger(from)).toBe('let in');
    expect(await spend(from, 1000)).toBe(false);
    expect(await stranger(from)).toEqual([429, 'day-limit', '3600']);
    expect(await stranger()).toBe('let in');
  });

  it('is 5,319 connects that send nothing', async () => {
    const meter = meterOf(freshAddress());
    let let_in = 0;
    while (await meter.enter(188)) let_in += 1;
    expect(let_in).toBe(5319);
  });

  it('costs everyone\'s day no more than it has, however many of its sockets go on asking', async () => {
    const from = freshAddress();
    await spend(from, 1_000_000);
    for (let i = 0; i < 300; i++) {
      clock.mockReturnValue(Date.now() + 1000);
      await meterOf(from).takeFrames(2048);
    }
    await runInDurableObject(meterOf('everyone'), (_: AddressMeter, state) => {
      expect(state.storage.kv.get<{ used: number }>('frames')?.used).toBeLessThan(1_200_000);
    });
    expect(await stranger()).toBe('let in');
  });

  it('is counted for typed codes too', async () => {
    const from = freshAddress();
    await spend(from, 1_000_000);
    const answer = await request({ method: 'POST', path: '/v1/code', upgrade: false, from, env: unfiltered, body: JSON.stringify({ type: 'code.take', address: 'A'.repeat(43) }) });
    expect(why(answer)).toEqual([429, 'day-limit', '3600']);
  });

  it('begins again at midnight UTC, which the refusal names once it is under an hour away', async () => {
    const from = freshAddress();
    await spend(from, 1_000_000);
    at(DAY - 90_500);
    expect(await stranger(from)).toEqual([429, 'day-limit', '91']);
    at(DAY - 1);
    expect(await stranger(from)).toEqual([429, 'day-limit', '1']);
    at(DAY);
    expect(await stranger(from)).toBe('let in');
  });

  it('is asked about once while it is spent, not for each connect of a flood', async () => {
    const from = freshAddress();
    await spend(from, 1_000_000);
    const asked = vi.fn((name: string) => meterOf(name));
    const ADDRESS_METER = { getByName: asked } as unknown as Env['ADDRESS_METER'];
    for (let i = 0; i < 5; i++) expect(await stranger(from, { ADDRESS_METER })).toEqual([429, 'day-limit', '3600']);
    expect(asked.mock.calls.filter(([name]) => name === from)).toHaveLength(1);
  });

  it('stays spent while its counter sleeps, and is forgotten after midnight', async () => {
    const from = freshAddress();
    await spend(from, 1_000_000);
    await evictDurableObject(meterOf(from));
    expect(await meterOf(from).enter(188)).toBe(false);
    expect(await stored(from)).toHaveLength(1);
    at(DAY + 1000);
    expect(await runDurableObjectAlarm(meterOf(from))).toBe(true);
    expect(await stored(from)).toEqual([]);
  });

  it('is written once in 15,625 frames on average, and what is written is what was used on average', async () => {
    // Asked every half minute, as one person's is: Cloudflare forgets its memory each time.
    let seed = 7;
    vi.spyOn(Math, 'random').mockImplementation(() => (seed = (seed * 48271) % 2147483647) / 2147483647);
    const from = freshAddress();
    let writes = 0;
    let before = 0;
    for (let i = 1; i <= 400; i++) {
      at(HOUR + i * 30_000);
      await meterOf(from).takeFrames(2048);
      await evictDurableObject(meterOf(from));
      const used = ((await stored(from))[0]?.[1] as { used: number } | undefined)?.used ?? 0;
      if (used !== before) writes += 1;
      before = used;
    }
    // 819,200 frames: 52 writes on average.
    expect(writes).toBeGreaterThan(35);
    expect(writes).toBeLessThan(70);
    expect(before).toBeGreaterThan(819_200 * 0.7);
    expect(before).toBeLessThan(819_200 * 1.3);
  });
});

describe('a refusal that is remembered', () => {
  it('does not outlast ten minutes, so a clock that is behind at midnight costs nobody the new day', async () => {
    const from = freshAddress();
    const late = { getByName: () => ({ everyone: () => Promise.resolve({ day: midnight / DAY, frames: true, requests: true }), enter: () => Promise.resolve(true) }) } as unknown as Env['ADDRESS_METER'];
    at(DAY + 2);
    expect(await stranger(from, { ADDRESS_METER: late })).toBe('let in');
    const other = { getByName: () => ({ everyone: () => Promise.resolve({ day: midnight / DAY + 1, frames: false, requests: false }), enter: () => Promise.resolve(false) }) } as unknown as Env['ADDRESS_METER'];
    expect(await stranger(from, { ADDRESS_METER: other })).toEqual([429, 'day-limit', '3600']);
    expect(await stranger(from)).toEqual([429, 'day-limit', '3600']);
    at(DAY + 22 * 60_000);
    expect(await stranger(from)).toBe('let in');
  });
});

describe('one room\'s day', () => {
  /** A tenth of the usual day, so that a room has 50,000 frames of it. Said again after a sleep. */
  const short = (room: Room) => runInDurableObject(room.stub, (instance: RelayRoom) => {
    const held = instance as unknown as { env: Env };
    held.env = { ...held.env, RELAY_DAY_REQUESTS: '10000' };
  });

  it('is a quarter of the relay\'s, from everyone in it: then all are closed and refused until midnight, and its address is not', async () => {
    const from = freshAddress();
    const room = await computer(from);
    const phone = await withPhone(room);
    await short(room);
    // Each connect is 60 of them.
    expect(await speak(room, 'daemon', 60_000)).toBe(50_000 - 122);
    expect(await room.peer.waitClosed()).toMatchObject({ code: 4008, reason: 'this computer has used up its day' });
    const back = { signer: room.signer, role: 'computer', room: room.key, from } as const;
    expect(await ask(back)).toEqual([429, 'day-limit', '3600']);
    expect(await ask({ signer: phone, role: 'phone', room: room.key })).toEqual([429, 'day-limit', '3600']);
    await evictDurableObject(room.stub);
    await short(room);
    expect(await ask(back)).toEqual([429, 'day-limit', '3600']);
    // Somebody else behind the same address.
    expect(await stranger(from)).toBe('let in');
    at(DAY);
    expect(await ask(back)).toBe('let in');
  });

  it('is remembered through its sleep without a write', async () => {
    const room = await computer();
    await withPhone(room);
    await short(room);
    const record = () => runInDurableObject(room.stub, (_: RelayRoom, state) => JSON.stringify([...state.storage.kv.list()]));
    const before = await record();
    expect(await speak(room, 'daemon', 30_000)).toBe(30_000);
    expect(await record()).toBe(before);
    await evictDurableObject(room.stub);
    await short(room);
    expect(await speak(room, 'daemon', 30_000)).toBe(20_000 - 122);
  });

  const usedAfterSleep = async (room: Room) => {
    await evictDurableObject(room.stub);
    return runInDurableObject(room.stub, (instance: RelayRoom) => (instance as unknown as { today: { used: number } }).today.used);
  };

  it('is remembered when the one who sent it left and a quiet phone stayed', async () => {
    const room = await computer();
    await withPhone(room);
    await speak(room, 'daemon', 3000);
    await runInDurableObject(room.stub, async (instance: RelayRoom, state) => {
      const [ws] = state.getWebSockets('daemon');
      ws.close(1000);
      await instance.webSocketClose(ws, 1000, '');
    });
    expect(await usedAfterSleep(room)).toBe(3121);
  });

  it('is written before the room is reset by a socket that ignores its close', async () => {
    const room = await computer();
    await withPhone(room);
    await speak(room, 'daemon', 3000);
    await runInDurableObject(room.stub, async (instance: RelayRoom, state) => {
      vi.spyOn(state, 'abort').mockImplementation(() => undefined);
      const [ws] = state.getWebSockets('daemon');
      ws.close(4008);
      for (let i = 0; i < 1024; i++) await instance.webSocketMessage(ws, new ArrayBuffer(34));
      // What others send before its last one counts too.
      (instance as unknown as { today: { used: number } }).today.used += 40_000;
      await instance.webSocketMessage(ws, new ArrayBuffer(34));
      expect(state.storage.kv.get<{ today: { used: number } }>('room')?.today.used).toBe(3121 + 40_000 + 1025);
    });
  });

  it('is remembered when everyone in it left', async () => {
    const room = await computer();
    await withPhone(room);
    await short(room);
    await speak(room, 'daemon', 30_000);
    await runInDurableObject(room.stub, async (instance: RelayRoom, state) => {
      for (const ws of state.getWebSockets()) {
        ws.close(1000);
        await instance.webSocketClose(ws, 1000, '');
      }
    });
    await evictDurableObject(room.stub);
    room.peer = await open({ signer: room.signer, role: 'computer', room: room.key, env: unfiltered });
    await short(room);
    expect(await speak(room, 'daemon', 30_000)).toBe(20_000 - 182);
  });
});

describe('the relay\'s day', () => {
  it('ends for new connects at 1.4 million frames of all addresses, and who is connected stays', async () => {
    const room = await computer();
    for (let i = 0; i < 3; i++) await spend(freshAddress(), 490_000);
    at(13 * HOUR);
    expect(await stranger()).toEqual([429, 'day-full', '3600']);
    const code = await request({ method: 'POST', path: '/v1/code', upgrade: false, env: unfiltered, body: JSON.stringify({ type: 'code.take', address: 'A'.repeat(43) }) });
    expect(why(code)).toEqual([429, 'day-full', '3600']);
    expect(await speak(room, 'daemon', 1000)).toBe(1000);
    at(DAY);
    expect(await stranger()).toBe('let in');
  });

  it('is not used up by connects that send little, but by the requests they are', async () => {
    // At this chance a lot is told of for 100 frames or more, and for the 60 a connect is billed as not.
    vi.spyOn(Math, 'random').mockReturnValue(1 - 100 / 15_625);
    const told = () => runInDurableObject(meterOf('everyone'), (_: AddressMeter, state) => state.storage.kv.get('frames'));
    const before = await told();
    for (let i = 0; i < 10; i++) expect(await stranger()).toBe('let in');
    expect(await told()).toEqual(before);
  });

  it('leaves what is left to those who used little of it', async () => {
    const [heavy, light] = [freshAddress(), freshAddress()];
    expect(await spend(heavy, 600_000)).toBe(true);
    expect(await spend(light, 100_000)).toBe(true);
    await meterOf('everyone').spent('frames', 1_400_000);
    // Each hears of it as it next tells of a lot.
    await spend(heavy, 50_000);
    await spend(light, 50_000);
    await new Promise((resume) => setTimeout(resume, 50));
    expect(await spend(heavy, 2048)).toBe(false);
    expect(await spend(light, 2048)).toBe(true);
    // Not for as long as its counter is awake alone.
    await evictDurableObject(meterOf(heavy));
    expect(await spend(heavy, 2048)).toBe(false);
  });

  it('lets a heavy address that is connected go on when only the requests are used up', async () => {
    const heavy = freshAddress();
    await meterOf('everyone').spent('requests', 60_000);
    expect(await spend(heavy, 700_000)).toBe(true);
    await new Promise((resume) => setTimeout(resume, 50));
    expect(await spend(heavy, 2048)).toBe(true);
  });

  it('is told of the frames a connect paid for once they came', async () => {
    const room = await computer();
    await speak(room, 'daemon', 100);
    // At this chance a lot is told of for 100 frames or more.
    vi.spyOn(Math, 'random').mockReturnValue(1 - 99.5 / 15_625);
    const told = () => runInDurableObject(meterOf('everyone'), (_: AddressMeter, state) => state.storage.kv.get<{ day: number; used: number }>('frames'));
    const before = usedToday(await told(), Date.now()).used;
    await runInDurableObject(room.stub, async (instance: RelayRoom, state) => {
      const [ws] = state.getWebSockets('daemon');
      ws.close(1000);
      await instance.webSocketClose(ws, 1000, '');
      await instance.webSocketError(ws);
    });
    await new Promise((resume) => setTimeout(resume, 50));
    expect(usedToday(await told(), Date.now()).used).toBe(before + 15_625);
  });

  it('ends at 60,000 requests, refused ones too, long before the website would have none', async () => {
    // One request in 50 stands for all of them.
    const nonsense = () => request({ header: 'nonsense', env: unfiltered });
    const chance = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    for (let i = 0; i < 100; i++) await nonsense();
    chance.mockReturnValue(0.99);
    for (let i = 0; i < 1199; i++) await nonsense();
    chance.mockReturnValue(0.5);
    expect(await stranger()).toBe('let in');
    chance.mockReturnValue(0.99);
    await nonsense();
    const rooms = (await listDurableObjectIds(env.ROOM)).length;
    expect(await stranger()).toEqual([429, 'day-full', '3600']);
    expect((await listDurableObjectIds(env.ROOM)).length).toBe(rooms);
  });

  it('is asked about once in ten minutes, also once it is over', async () => {
    const asked = vi.fn((name: string) => meterOf(name));
    const more = { ADDRESS_METER: { getByName: asked } as unknown as Env['ADDRESS_METER'] };
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const times = () => asked.mock.calls.filter(([name]) => name === 'everyone').length;
    for (let i = 0; i < 5; i++) await stranger(undefined, more);
    expect(times()).toBe(1);
    at(12 * HOUR + 11 * 60_000);
    await stranger(undefined, more);
    expect(times()).toBe(2);
    await meterOf('everyone').spent('requests', 60_000);
    at(13 * HOUR);
    for (let i = 0; i < 5; i++) expect(await stranger(undefined, more)).toEqual([429, 'day-full', '3600']);
    expect(times()).toBe(3);
  });

  it('does not stop the relay when it cannot be asked', async () => {
    const broken = { getByName: (name: string) => {
      if (name === 'everyone') throw new Error('Durable Object is overloaded.');
      return meterOf(name);
    } } as unknown as Env['ADDRESS_METER'];
    expect(await stranger(undefined, { ADDRESS_METER: broken })).toBe('let in');
  });

  it.each([undefined, '', '0', '-5', '10M', '100,000', '1e999', '0x10', '999'])('is the free plan\'s when the setting is %j', (RELAY_DAY_REQUESTS) => {
    expect(budgets({ ...env, RELAY_DAY_REQUESTS })).toMatchObject({ room: 500_000, address: 1_000_000, everyone: { frames: 1_400_000, requests: 60_000 } });
  });

  it('may be set as a number, as wrangler.jsonc can', () => {
    expect(budgets({ ...env, RELAY_DAY_REQUESTS: 5_000_000 as unknown as string }).room).toBe(25_000_000);
  });

  it('is as long as the owner says', async () => {
    const RELAY_DAY_REQUESTS = '10000000';
    await meterOf('everyone').spent('requests', 60_000);
    // Those that hold the count have the setting too.
    await runInDurableObject(meterOf('everyone'), (instance: AddressMeter) => {
      const held = instance as unknown as { env: Env };
      held.env = { ...held.env, RELAY_DAY_REQUESTS };
    });
    expect(await stranger(undefined, { RELAY_DAY_REQUESTS })).toBe('let in');
  });
});
