/** What a stranger can make the relay do, and where each limit stops it (ADR-0088, "Limits"). */
import { env } from 'cloudflare:workers';
import { evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressMeter } from '../src/addressMeter';
import { fromBase64url } from '../src/codec';
import { REFUSAL_HEADER } from '../src/counts';
import { ADDRESS_FRAMES } from '../src/limits';
import { ADMIT_HEADER, type RelayRoom } from '../src/room';
import {
  connect, connectHeader, freshAddress, freshNonce, identity, nowSeconds, open, pairingId, request, withinOneMinute, type HeaderOptions, type Identity,
} from './helpers';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const rooms = async () => (await listDurableObjectIds(env.ROOM)).length;
const why = (response: Response) => [response.status, response.headers.get(REFUSAL_HEADER), response.headers.get('Retry-After')];
const refusalOf = async (options: HeaderOptions) => {
  const result = await connect(options);
  return 'refused' in result ? why(result.refused) : 'let in';
};

async function computer(from?: string) {
  const signer = await identity();
  const peer = await open({ signer, role: 'computer', room: signer.key, from });
  await peer.nextControl();
  return { signer, key: signer.key, peer, stub: env.ROOM.getByName(signer.key) };
}

type Room = Awaited<ReturnType<typeof computer>>;

/** A room whose computer has allowed a phone, and the phone in it. */
async function pair() {
  const room = await computer();
  const phone = await identity();
  room.peer.sendControl({ type: 'allow', phone: phone.key });
  const phonePeer = await open({ signer: phone, role: 'phone', room: room.key });
  await phonePeer.nextControl();
  await room.peer.nextControl();
  return { ...room, phone, phonePeer };
}

const back = async (room: Room) => {
  const peer = await open({ signer: room.signer, role: 'computer', room: room.key });
  await peer.nextControl();
  return peer;
};

const stored = (room: Room) => runInDurableObject(room.stub, async (_: RelayRoom, state) => ({
  values: [...state.storage.kv.list()], alarm: await state.storage.getAlarm(),
}));

/** Cloudflare's binding counts late and may let everybody through, where the local one counts exactly. */
const yes = { limit: () => Promise.resolve({ success: true }) };
const noBinding = { ADDRESS_LIMITER: yes, SITE_LIMITER: yes, CONNECT_LIMITER: yes };

/** A room that cannot reach the counter of an address. */
const withoutMeter = (room: Room) => runInDurableObject(room.stub, (instance: RelayRoom) => {
  const held = instance as unknown as { env: Env };
  held.env = { ...held.env, ADDRESS_METER: { getByName: () => { throw new Error('Durable Object is overloaded.'); } } as unknown as Env['ADDRESS_METER'] };
});

/** Stops the clock, so that nothing is given back unless a test says so. Returns how to move it on. */
function stopClock() {
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  return (ms: number) => void clock.mockReturnValue(start + ms);
}

/** Gives the room up to `most` messages from one of its sockets, and says how many it took before it closed that socket. */
const speak = (room: { stub: Room['stub'] }, tag: string, most: number, size = 1) =>
  runInDurableObject(room.stub, async (instance: RelayRoom, state) => {
    const frame = new Uint8Array(33 + size);
    frame[0] = 0x01;
    // To the room's own key, which a phone may address and which is no phone.
    const socket = state.getWebSockets(tag).find((ws) => ws.readyState === WebSocket.OPEN) as WebSocket;
    frame.set(fromBase64url((socket.deserializeAttachment() as { room: string }).room) as Uint8Array, 1);
    for (let sent = 0; sent < most; sent++) {
      await instance.webSocketMessage(socket, frame.buffer);
      if (socket.readyState !== WebSocket.OPEN) return sent;
    }
    return most;
  });

describe('connects from one address', () => {
  it('are let through 120 times a minute, whatever key they use, and then told to wait before a room is touched', async () => {
    await withinOneMinute();
    const before = await rooms();
    const from = freshAddress();
    const answers = [];
    for (let i = 0; i < 125; i++) answers.push(await request({ from, header: 'nonsense' }));
    expect(answers.slice(0, 120).every((answer) => answer.status === 400)).toBe(true);
    expect(why(answers[124])).toEqual([429, 'address-limit', '60']);
    const signer = await identity();
    expect(await refusalOf({ signer, role: 'computer', room: signer.key, from })).toEqual([429, 'address-limit', '60']);
    expect(await rooms()).toBe(before);
    expect(await refusalOf({ signer, role: 'computer', room: signer.key })).toBe('let in');
  });

  it('are counted together for a whole IPv6 /64', async () => {
    await withinOneMinute();
    const answers = [];
    for (let i = 0; i < 125; i++) answers.push(await request({ from: `2001:db8:a:1::${i.toString(16)}`, header: 'nonsense' }));
    expect(why(answers[124])).toEqual([429, 'address-limit', '60']);
    expect((await request({ from: '2001:db8:a:2::1', header: 'nonsense' })).status).toBe(400);
  });

  it('are counted together for an IPv6 /48 too, at 480 a minute', async () => {
    await withinOneMinute();
    const from = (i: number) => `2001:db8:b:${i.toString(16)}::1`;
    const answers = await Promise.all(Array.from({ length: 480 }, (_, i) => request({ from: from(i), header: 'nonsense' })));
    expect(answers.every((answer) => answer.status === 400)).toBe(true);
    expect(why(await request({ from: from(999), header: 'nonsense' }))).toEqual([429, 'address-limit', '60']);
    expect((await request({ from: '2001:db8:c:1::1', header: 'nonsense' })).status).toBe(400);
  });
});

describe('connects with one key', () => {
  it('are filtered for each room, so a phone may reach all its computers at once', async () => {
    await withinOneMinute();
    const phone = await identity();
    const ask = (room: string) => refusalOf({ signer: phone, role: 'phone', room });
    const [one, other] = [(await identity()).key, (await identity()).key];
    for (let i = 0; i < 20; i++) expect(await ask(one)).toEqual([404, 'no-room', null]);
    expect(await ask(one)).toEqual([429, 'key-limit', '60']);
    expect(await ask(other)).toEqual([404, 'no-room', null]);
  });

  it('are let into its room 20 times at once and then 20 a minute, though the rate limit binding stops nobody', async () => {
    const room = await pair();
    const move = stopClock();
    const ask = (role: 'computer' | 'phone') =>
      refusalOf({ signer: role === 'computer' ? room.signer : room.phone, role, room: room.key, env: noBinding });
    // Each has come once, as it paired.
    for (let i = 0; i < 19; i++) expect(await ask('computer')).toBe('let in');
    expect(await ask('computer')).toEqual([429, 'key-limit', '60']);
    // The phone's own count.
    expect(await ask('phone')).toBe('let in');
    const { values } = await stored(room);
    // A refused connect writes nothing, and the room's sleep gives nothing back.
    expect(await ask('computer')).toEqual([429, 'key-limit', '60']);
    expect((await stored(room)).values).toEqual(values);
    await evictDurableObject(room.stub);
    expect(await ask('computer')).toEqual([429, 'key-limit', '60']);
    move(3000);
    expect(await ask('computer')).toBe('let in');
    expect(await ask('computer')).toEqual([429, 'key-limit', '60']);
    // A key that has all of it again is not kept, or the record would grow with every phone there ever was.
    move(70_000);
    expect(await ask('phone')).toBe('let in');
    const [[, record]] = (await stored(room)).values as [string, { connects: [string, unknown][] }][];
    expect(record.connects.map(([key]) => key)).toEqual([room.phone.key]);
  });
});

describe('a refusal', () => {
  it('names its reason in a header, and is a 403 only for a phone its computer does not allow', async () => {
    const signer = await identity();
    const good: HeaderOptions = { signer, role: 'computer', room: signer.key };
    expect(why(await request({ path: '/' }))).toEqual([404, 'not-found', null]);
    expect(why(await request({ upgrade: false }))).toEqual([426, 'no-upgrade', null]);
    expect(why(await request({}))).toEqual([400, 'bad-header', null]);
    expect(await refusalOf({ ...good, ts: nowSeconds() - 90 })).toEqual([401, 'stale', null]);
    expect(await refusalOf({ ...good, host: 'other.example' })).toEqual([401, 'bad-signature', null]);
    const { phone, key, peer } = await pair();
    peer.sendControl({ type: 'revoke', phone: phone.key });
    await peer.quiet();
    expect(await refusalOf({ signer: phone, role: 'phone', room: key })).toEqual([403, 'not-allowed', null]);
  });

  it('is a 503 that says when to come back once Cloudflare will run no room', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000 / 2 });
    const signer = await identity();
    const header = () => connectHeader({ signer, role: 'computer', room: signer.key });
    const broken = (message: string) => ({ ROOM: { getByName: () => ({ fetch: () => Promise.reject(new Error(message)) }) } as unknown as Env['ROOM'] });
    // Cloudflare's own words, for the free plan's daily limits and for the owner's spending limit.
    for (const message of ['Exceeded allowed rows written in Durable Objects free tier.', "Exceeded the account's spending cap for Durable Objects."]) {
      expect(why(await request({ header: await header(), env: broken(message) }))).toEqual([503, 'limit-reached', '3600']);
    }
    // The free plan's day ends at midnight UTC.
    vi.setSystemTime(Date.now() + 86_400_000 / 2 - 60_000);
    expect(why(await request({ header: await header(), env: broken('Exceeded allowed rows written in Durable Objects free tier.') }))).toEqual([503, 'limit-reached', '60']);
    expect(why(await request({ header: await header(), env: broken('Durable Object is overloaded.') }))).toEqual([503, 'unavailable', '60']);
  });
});

describe('the stop switch', () => {
  it('refuses every connect with 503 while it is set, before any limit or room, and says to stay away an hour', async () => {
    const before = await rooms();
    const signer = await identity();
    const ask = async (RELAY_STOP: string) =>
      request({ header: await connectHeader({ signer, role: 'computer', room: signer.key }), env: { RELAY_STOP } });
    for (const value of ['1', 'on', 'yes', 'stop, please']) expect(why(await ask(value))).toEqual([503, 'stopped', '3600']);
    expect(await rooms()).toBe(before);
    for (const value of ['', '0', 'off', ' No ', 'false']) expect((await ask(value)).status).toBe(101);
  });

  it('closes an open room at the next thing said in it', async () => {
    const { peer, phonePeer, stub, phone } = await pair();
    await runInDurableObject(stub, (instance: RelayRoom) => {
      const held = instance as unknown as { env: Env };
      held.env = { ...held.env, RELAY_STOP: '1' };
    });
    peer.sendData(phone.key, Uint8Array.of(1));
    expect(await peer.waitClosed()).toMatchObject({ code: 1001 });
    expect(await phonePeer.waitClosed()).toMatchObject({ code: 1001 });
    expect(phonePeer.frames).toEqual([]);
  });
});

describe('what a socket may send', () => {
  it('is 4,096 messages at once for a computer and 512 more each second, and then it is closed with 4008', async () => {
    const room = await computer();
    const move = stopClock();
    expect(await speak(room, 'daemon', 4096)).toBe(4096);
    move(1000);
    expect(await speak(room, 'daemon', 1000)).toBe(512);
    expect(await room.peer.waitClosed()).toMatchObject({ code: 4008, reason: 'too many frames' });
  });

  it('is 4,096 messages at once for a phone and 128 more each second, and the computer stays', async () => {
    const room = await pair();
    const move = stopClock();
    expect(await speak(room, `phone:${room.phone.key}`, 4096)).toBe(4096);
    move(1000);
    expect(await speak(room, `phone:${room.phone.key}`, 1000)).toBe(128);
    expect(await room.phonePeer.waitClosed()).toMatchObject({ code: 4008, reason: 'too many frames' });
    expect(room.peer.closed).toBeUndefined();
  });

  it('is two of the largest answers at once, twice over, and 4 MiB more each second', async () => {
    const room = await computer();
    const move = stopClock();
    const all = Math.floor((256 * 1024 * 1024) / 65568);
    expect(all).toBeGreaterThan(2 * 1025);
    expect(await speak(room, 'daemon', all, 65535)).toBe(all);
    move(1000);
    expect(await speak(room, 'daemon', 1000, 65535)).toBe(63);
    expect(await room.peer.waitClosed()).toMatchObject({ code: 4008, reason: 'too many bytes' });
  });

  it('is not made whole by the room falling asleep', async () => {
    const room = await computer();
    stopClock();
    expect(await speak(room, 'daemon', 3000)).toBe(3000);
    await evictDurableObject(room.stub);
    expect(await speak(room, 'daemon', 9000)).toBe(1096);
  });

  it('is not made whole by connecting again: the room has 8,192 for everyone in it, and 768 more each second', async () => {
    const room = await computer();
    const move = stopClock();
    expect(await speak(room, 'daemon', 9000)).toBe(4096);
    await room.peer.waitClosed();
    await back(room);
    expect(await speak(room, 'daemon', 9000)).toBe(4096);
    move(1000);
    await back(room);
    expect(await speak(room, 'daemon', 9000)).toBe(768);
  });

  it('is enough for three phones that watch four tasks stream at once, for as long as they like', async () => {
    const room = await computer();
    const move = stopClock();
    for (let second = 1; second <= 120; second++) {
      move(second * 1000);
      expect(await speak(room, 'daemon', 480, 300)).toBe(480);
    }
  });
});

describe('what one address may send', () => {
  /** As if the address's many other rooms had sent this much. */
  const elsewhere = (from: string, frames: number) => env.ADDRESS_METER.getByName(from).takeFrames(frames);

  it('is 51,200 messages at once and 5,120 a second over all its rooms, and other addresses are not held up', async () => {
    const from = freshAddress();
    const [first, second] = [await computer(from), await computer(from)];
    const other = await computer();
    const move = stopClock();
    expect(await elsewhere(from, 51_200 - 2048)).toBe(true);
    // A connect has 128 of its own, and then its address pays for 2,048 more.
    expect(await speak(first, 'daemon', 2000)).toBe(2000);
    expect(first.peer.closed).toBeUndefined();
    expect(await speak(second, 'daemon', 127)).toBe(127);
    // What is left to count is not forgotten in the room's sleep.
    await evictDurableObject(second.stub);
    expect(await speak(second, 'daemon', 1)).toBe(0);
    expect(await second.peer.waitClosed()).toMatchObject({ code: 4008, reason: 'too many frames from this address' });
    expect(await speak(other, 'daemon', 512)).toBe(512);
    move(1000);
    expect(await elsewhere(from, 5120)).toBe(true);
    expect(await elsewhere(from, 1)).toBe(false);
  });

  it('is counted by the second without a write, and asks for no more than sleep gives back anyway', async () => {
    // Its day is written now and then (day.test.ts).
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const from = freshAddress();
    for (let i = 0; i < 25; i++) await elsewhere(from, 2048);
    const meter = env.ADDRESS_METER.getByName(from);
    expect(await runInDurableObject(meter, (_: AddressMeter, state) => [...state.storage.kv.list()])).toEqual([]);
    // Cloudflare forgets an idle object's memory after ten seconds.
    expect(ADDRESS_FRAMES.burst / ADDRESS_FRAMES.perSecond).toBeLessThanOrEqual(10);
  });

  it('is nothing more when its count cannot be asked', async () => {
    const room = await computer();
    await withoutMeter(room);
    expect(await speak(room, 'daemon', 9000)).toBe(127);
    expect(await room.peer.waitClosed()).toMatchObject({ code: 4008 });
  });
});

describe('a socket that ignores its close', () => {
  it('is cut with the room once it sent more than could have been on its way', async () => {
    const { stub, phone, phonePeer } = await pair();
    const frame = Uint8Array.of(0x01, ...new Uint8Array(33)).buffer as ArrayBuffer;
    await runInDurableObject(stub, async (instance: RelayRoom, state) => {
      const aborted = vi.spyOn(state, 'abort').mockImplementation(() => undefined);
      const counted = vi.spyOn(Object.getPrototypeOf(env.COUNTS), 'writeDataPoint');
      const server = state.getWebSockets(`phone:${phone.key}`)[0];
      server.close(4008, 'too many frames');
      for (let i = 0; i < 1024; i++) await instance.webSocketMessage(server, frame);
      expect(aborted).not.toHaveBeenCalled();
      // Counted a frame early: what the room writes as it resets is lost.
      expect(counted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ blobs: ['cut', 'ignored-close'] }));
      await instance.webSocketMessage(server, frame);
      expect(aborted).toHaveBeenCalledOnce();
    });
    expect(phonePeer.frames).toEqual([]);
  });
});

describe('a socket whose address has nothing left', () => {
  it.each([['the last it has paid for', 0x01], ['one the relay cannot read, in the last place it has paid for,', 0x09]])('is cut with the room 64 messages after %s', async (_, last) => {
    const room = await computer();
    await withoutMeter(room);
    await runInDurableObject(room.stub, async (instance: RelayRoom, state) => {
      const aborted = vi.spyOn(state, 'abort').mockImplementation(() => undefined);
      const [server] = state.getWebSockets('daemon');
      const frame = new Uint8Array(34);
      frame[0] = 0x01;
      frame.set(fromBase64url(room.key) as Uint8Array, 1);
      for (let i = 0; i < 127; i++) await instance.webSocketMessage(server, frame.buffer);
      await instance.webSocketMessage(server, new Uint8Array([last, ...frame.slice(1)]).buffer);
      for (let i = 0; i < 64; i++) await instance.webSocketMessage(server, frame.buffer);
      expect(aborted).not.toHaveBeenCalled();
      await instance.webSocketMessage(server, frame.buffer);
      expect(aborted).toHaveBeenCalledOnce();
    });
  });
});

describe('sockets in one room', () => {
  /** Straight to the room, past the front's limits on connects. The client never answers a close. */
  const enter = async (room: Room, key: string) => {
    const answer = await room.stub.fetch('https://room.invalid/connect', {
      headers: {
        Upgrade: 'websocket',
        [ADMIT_HEADER]: JSON.stringify({ role: 'phone', key, room: room.key, ts: nowSeconds(), nonce: freshNonce(), from: freshAddress() }),
      },
    });
    // Held on to: a client that is collected as garbage is a client that hung up.
    held.push(answer);
    return answer;
  };
  const held: Response[] = [];

  it('are at most 32 for one key and 128 in all, those that never finished closing included', async () => {
    const room = await computer();
    const phones: Identity[] = [];
    for (let i = 0; i < 5; i++) phones.push(await identity());
    room.peer.sendControl({ type: 'allowlist', phones: phones.map((phone) => phone.key) });
    await room.peer.quiet();
    const [first, ...others] = phones;
    // Slowly enough for each key's own limit on connects.
    const move = stopClock();
    let came = 0;
    const slowly = (key: string) => {
      move(++came * 3000);
      return enter(room, key);
    };
    for (let i = 0; i < 32; i++) expect((await slowly(first.key)).status).toBe(101);
    expect(why(await slowly(first.key)).slice(0, 2)).toEqual([429, 'socket-limit']);
    let entered = 0;
    for (const phone of others) for (let i = 0; i < 32; i++) if ((await slowly(phone.key)).status === 101) entered++;
    // With the computer's own and the first phone's 32.
    expect(entered).toBe(128 - 33);
    expect(held).toHaveLength(33 + 4 * 32);
  });
});

describe('what a stranger can make the relay store', () => {
  it('is nothing by connecting, pairing or asking for a room', async () => {
    const room = await computer();
    room.peer.sendControl({ type: 'allowlist', phones: [] });
    room.peer.sendControl({ type: 'pairing.open', pairing: pairingId(), expires: nowSeconds() + 300 });
    room.peer.sendControl({ type: 'revoke', phone: (await identity()).key });
    expect(await refusalOf({ signer: await identity(), role: 'phone', room: room.key })).toEqual([403, 'not-allowed', null]);
    expect(await stored(room)).toEqual({ values: [], alarm: null });
  });

  it('is 60 phones at once from one address and then one a minute, over all its rooms, and a room past that can still be connected to', async () => {
    const from = freshAddress();
    const allow = async (room: Room, count: number) => {
      room.peer.sendControl({ type: 'allowlist', phones: await Promise.all(Array.from({ length: count }, async () => (await identity()).key)) });
      return await room.peer.quiet() ? 'stored' : room.peer.waitClosed();
    };
    const start = Date.now();
    // Its day is not written meanwhile (day.test.ts).
    vi.spyOn(Math, 'random').mockReturnValue(0);
    for (let i = 0; i < 7; i++) expect(await allow(await computer(from), 8)).toBe('stored');
    expect(await allow(await computer(from), 4)).toBe('stored');
    const late = await computer(from);
    expect(await allow(late, 1)).toMatchObject({ code: 4008, reason: 'too many new phones' });
    expect(await stored(late)).toEqual({ values: [], alarm: null });
    expect(await allow(await computer(), 8)).toBe('stored');

    // Its counter remembers that through its sleep, for as long as it takes to be whole again.
    const meter = env.ADDRESS_METER.getByName(from);
    await evictDurableObject(meter);
    expect(await allow(await computer(from), 1)).toMatchObject({ code: 4008 });
    vi.spyOn(Date, 'now').mockReturnValue(start + 70_000);
    expect(await allow(await computer(from), 1)).toBe('stored');
    expect(await allow(await computer(from), 1)).toMatchObject({ code: 4008 });
    const kept = () => runInDurableObject(meter, async (_: AddressMeter, state) => [[...state.storage.kv.list()].length, await state.storage.getAlarm() !== null]);
    vi.spyOn(Date, 'now').mockReturnValue(start + 30 * 60_000);
    await runDurableObjectAlarm(meter);
    expect(await kept()).toEqual([1, true]);
    vi.spyOn(Date, 'now').mockReturnValue(start + 62 * 60_000);
    await runDurableObjectAlarm(meter);
    expect(await kept()).toEqual([0, false]);
  });

  it('is nothing when its address\'s count cannot be asked', async () => {
    const room = await computer();
    await withoutMeter(room);
    room.peer.sendControl({ type: 'allow', phone: (await identity()).key });
    expect(await room.peer.waitClosed()).toMatchObject({ code: 4008 });
    expect(await stored(room)).toEqual({ values: [], alarm: null });
  });

  it('is what it said, in the order it said it, while the count is asked', async () => {
    const room = await computer();
    const [kept, removed] = [await identity(), await identity()];
    room.peer.sendControl({ type: 'allowlist', phones: [kept.key, removed.key] });
    room.peer.sendControl({ type: 'revoke', phone: removed.key });
    expect(await refusalOf({ signer: kept, role: 'phone', room: room.key })).toBe('let in');
    expect(await refusalOf({ signer: removed, role: 'phone', room: room.key })).toEqual([403, 'not-allowed', null]);
  });

  it('is 8 phones for a new room, and then one more each five minutes', async () => {
    const room = await computer();
    const keys = await Promise.all(Array.from({ length: 9 }, async () => (await identity()).key));
    // Each allowed and removed again, so the list is never full.
    for (const phone of keys.slice(0, 8)) {
      room.peer.sendControl({ type: 'allow', phone });
      room.peer.sendControl({ type: 'revoke', phone });
    }
    expect(await room.peer.quiet()).toBe(true);
    room.peer.sendControl({ type: 'allow', phone: keys[8] });
    expect(await room.peer.waitClosed()).toMatchObject({ code: 4008, reason: 'too many new phones' });

    // Neither connecting again nor sleeping makes it whole.
    await evictDurableObject(room.stub);
    const again = await back(room);
    again.sendControl({ type: 'allow', phone: keys[8] });
    expect(await again.waitClosed()).toMatchObject({ code: 4008 });

    await runInDurableObject(room.stub, (instance: RelayRoom) => {
      (instance as unknown as { record: { newPhones: { at: number } } }).record.newPhones.at -= 300_000;
    });
    const later = await back(room);
    later.sendControl({ type: 'allow', phone: keys[8] });
    expect(await later.quiet()).toBe(true);
  });

  it('never stands in the way of removing a phone', async () => {
    const { peer, phone, phonePeer, stub } = await pair();
    await runInDurableObject(stub, (instance: RelayRoom) => {
      (instance as unknown as { record: { newPhones: { left: number } } }).record.newPhones.left = 0;
    });
    peer.sendControl({ type: 'revoke', phone: phone.key });
    expect(await phonePeer.waitClosed()).toMatchObject({ code: 4003 });
    expect(peer.closed).toBeUndefined();
  });
});

describe('a room nobody uses', () => {
  const look = (room: Room) => runDurableObjectAlarm(room.stub);
  const leave = async (room: Room) => {
    room.peer.ws.close(1000, 'bye');
    await room.peer.waitClosed();
    await new Promise((resume) => setTimeout(resume, 50));
  };

  it('is looked at 30 days after its first phone, and forgotten when its computer was away twice', async () => {
    const room = await pair();
    const { alarm } = await stored(room);
    expect(Math.round(((alarm ?? 0) - Date.now()) / 86_400_000)).toBe(30);
    await leave(room);
    room.phonePeer.ws.close(1000, 'bye');
    expect(await look(room)).toBe(true);
    expect(await refusalOf({ signer: room.phone, role: 'phone', room: room.key })).toBe('let in');
    expect(await look(room)).toBe(true);
    expect(await stored(room)).toEqual({ values: [], alarm: null });
    // Its phones are not told that they were removed.
    expect(await refusalOf({ signer: room.phone, role: 'phone', room: room.key })).toEqual([404, 'no-room', null]);
  });

  it('is kept when its computer came back between two looks, or never left', async () => {
    const room = await pair();
    await leave(room);
    await look(room);
    const again = await back(room);
    again.ws.close(1000, 'bye');
    await again.waitClosed();
    await look(room);
    expect((await stored(room)).values).toHaveLength(1);

    const steady = await pair();
    for (let i = 0; i < 3; i++) await look(steady);
    expect((await stored(steady)).values).toHaveLength(1);
    expect(steady.peer.closed).toBeUndefined();
  });

  it('is forgotten at the first look when it lists no phone', async () => {
    const room = await pair();
    room.peer.sendControl({ type: 'revoke', phone: room.phone.key });
    await room.peer.quiet();
    expect(await refusalOf({ signer: room.phone, role: 'phone', room: room.key })).toEqual([403, 'not-allowed', null]);
    await leave(room);
    await look(room);
    expect(await stored(room)).toEqual({ values: [], alarm: null });
  });
});

describe('an open pairing', () => {
  it('outlives the room\'s sleep and a computer that connects again', async () => {
    const room = await computer();
    const id = pairingId();
    room.peer.sendControl({ type: 'pairing.open', pairing: id, expires: nowSeconds() + 300 });
    await room.peer.quiet();
    await evictDurableObject(room.stub);
    await back(room);
    await evictDurableObject(room.stub);
    const phone = await identity();
    expect(await refusalOf({ signer: phone, role: 'phone', room: room.key, pairing: id })).toBe('let in');
    await evictDurableObject(room.stub);
    expect(await refusalOf({ signer: await identity(), role: 'phone', room: room.key, pairing: id })).toEqual([403, 'not-allowed', null]);
  });
});

describe('the counts', () => {
  it('say what happened and why, and hold no key, room or address', async () => {
    const points: unknown[] = [];
    vi.spyOn(Object.getPrototypeOf(env.COUNTS), 'writeDataPoint').mockImplementation((point: unknown) => void points.push(point));
    const from = freshAddress();
    const { peer, phone, key } = await pair();
    peer.sendControl({ type: 'revoke', phone: phone.key });
    await peer.quiet();
    await refusalOf({ signer: phone, role: 'phone', room: key, from });
    peer.ws.send('text');
    await peer.waitClosed();
    const point = (what: string, reason: string) => ({ indexes: [what], blobs: [what, reason], doubles: [1] });
    expect(points).toEqual([
      point('connect', 'computer'), point('room', 'stored'), point('connect', 'phone'), point('refused', 'not-allowed'), point('cut', 'bad-frame'),
    ]);
  });
});
