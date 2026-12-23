import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { LIMITS, encodeFrame } from '../src/codec';
import type { RelayRoom } from '../src/room';
import {
  Peer, connect, connectHeader, identity, nowSeconds, open, pairingId, request, type Identity,
} from './helpers';

/** A room with a computer already connected to it. */
async function room() {
  const signer = await identity();
  const computer = await open({ signer, role: 'computer', room: signer.key });
  expect((await computer.nextControl()).type).toBe('ready');
  return { signer, key: signer.key, computer };
}

const phoneKey = () => identity();

const joinAs = (phone: Identity, roomKey: string, pairing?: string) =>
  connect({ signer: phone, role: 'phone', room: roomKey, pairing });

/** Lets a phone in: the computer allows it, then the phone connects. */
async function admit(r: Awaited<ReturnType<typeof room>>, phone: Identity): Promise<Peer> {
  r.computer.sendControl({ type: 'allow', phone: phone.key });
  const result = await joinAs(phone, r.key);
  if ('refused' in result) throw new Error(`refused with ${result.refused.status}`);
  expect(await r.computer.nextControl()).toEqual({ type: 'presence', peer: phone.key, online: true });
  return result.peer;
}

const bytes = (...values: number[]) => Uint8Array.from(values);

describe('a computer in its room', () => {
  it('is told what the room holds when it connects', async () => {
    const signer = await identity();
    const computer = await open({ signer, role: 'computer', room: signer.key });
    expect(await computer.nextControl()).toEqual({ type: 'ready', allowed: [], online: [] });
  });

  it('is replaced by a newer computer connection, which the older one is told with 4001', async () => {
    const r = await room();
    const newer = await open({ signer: r.signer, role: 'computer', room: r.key });
    expect((await newer.nextControl()).type).toBe('ready');
    expect(await r.computer.waitClosed()).toMatchObject({ code: 4001 });
    expect(newer.closed).toBeUndefined();
  });

  it('cannot be impersonated by replaying its connect header', async () => {
    const signer = await identity();
    const header = await connectHeader({ signer, role: 'computer', room: signer.key });
    const first = await request({ header });
    expect(first.status).toBe(101);
    const replay = await request({ header });
    expect(replay.status).toBe(401);
  });

  it('refuses a replayed phone connect too', async () => {
    const r = await room();
    const phone = await phoneKey();
    r.computer.sendControl({ type: 'allow', phone: phone.key });
    await r.computer.quiet();
    const header = await connectHeader({ signer: phone, role: 'phone', room: r.key });
    expect((await request({ header })).status).toBe(101);
    expect((await request({ header })).status).toBe(401);
  });

  it('closes a text frame, a frame it cannot read and a control frame it may not send with 4000', async () => {
    const r = await room();
    r.computer.ws.send('hello');
    expect(await r.computer.waitClosed()).toMatchObject({ code: 4000 });

    const second = await open({ signer: r.signer, role: 'computer', room: r.key });
    second.ws.send(bytes(0x03, 1, 2, 3));
    expect(await second.waitClosed()).toMatchObject({ code: 4000 });

    const third = await open({ signer: r.signer, role: 'computer', room: r.key });
    third.sendControl({ type: 'presence', peer: r.key, online: true });
    expect(await third.waitClosed()).toMatchObject({ code: 4000 });
  });
});

describe('a phone at the door', () => {
  it('is refused with 403 until the computer has allowed its key', async () => {
    const r = await room();
    r.computer.sendControl({ type: 'allowlist', phones: [] });
    await r.computer.quiet();
    const phone = await phoneKey();
    const refused = await joinAs(phone, r.key);
    expect('refused' in refused && refused.refused.status).toBe(403);
    expect(await r.computer.quiet()).toBe(true);
  });

  it('is told 404 and not that it was removed when nothing is known of the room', async () => {
    const signer = await identity();
    const phone = await phoneKey();
    const refused = await joinAs(phone, signer.key);
    expect('refused' in refused && refused.refused.status).toBe(404);
    // Nor when a computer has only just come: its list may be on its way.
    const computer = await open({ signer, role: 'computer', room: signer.key });
    const early = await joinAs(phone, signer.key);
    expect('refused' in early && early.refused.status).toBe(404);
    computer.sendControl({ type: 'allowlist', phones: [] });
    await computer.quiet();
    const told = await joinAs(phone, signer.key);
    expect('refused' in told && told.refused.status).toBe(403);
  });

  it('is told 404 when it comes to pair and the computer is away, which says nothing of its code', async () => {
    const signer = await identity();
    const refused = await joinAs(await phoneKey(), signer.key, pairingId());
    expect('refused' in refused && refused.refused.status).toBe(404);
    // Nor when the computer is just back and has not announced its pairing yet.
    const computer = await open({ signer, role: 'computer', room: signer.key });
    const early = await joinAs(await phoneKey(), signer.key, pairingId());
    expect('refused' in early && early.refused.status).toBe(404);
    computer.sendControl({ type: 'allowlist', phones: [] });
    await computer.quiet();
    const used = await joinAs(await phoneKey(), signer.key, pairingId());
    expect('refused' in used && used.refused.status).toBe(403);
  });

  it('is let in once its key is on the computer\'s allow list, and the computer hears of it', async () => {
    const r = await room();
    const phone = await phoneKey();
    r.computer.sendControl({ type: 'allowlist', phones: [phone.key] });
    const result = await joinAs(phone, r.key);
    expect(result).toHaveProperty('peer');
    expect(await r.computer.nextControl()).toEqual({ type: 'presence', peer: phone.key, online: true });
    const peer = (result as { peer: Peer }).peer;
    expect(await peer.nextControl()).toEqual({ type: 'presence', peer: r.key, online: true });
  });

  it('is told the computer is away when it connects with nobody home', async () => {
    const signer = await identity();
    const phone = await phoneKey();
    // The room remembers its allow list for a computer that has gone.
    const computer = await open({ signer, role: 'computer', room: signer.key });
    computer.sendControl({ type: 'allow', phone: phone.key });
    await computer.quiet();
    computer.ws.close(1000, 'bye');
    await computer.waitClosed();
    const peer = (await joinAs(phone, signer.key) as { peer: Peer }).peer;
    expect(await peer.nextControl()).toEqual({ type: 'presence', peer: signer.key, online: false });
    peer.sendData(signer.key, bytes(1, 2, 3));
    expect(await peer.nextControl()).toMatchObject({ type: 'error', code: 'computer-offline' });
  });
});

describe('frames between the computer and a phone', () => {
  it('go both ways, the peer rewritten to say who sent them', async () => {
    const r = await room();
    const phone = await phoneKey();
    const other = await phoneKey();
    const peer = await admit(r, phone);
    await peer.nextControl(); // the computer is here
    const otherPeer = await admit(r, other);
    await otherPeer.nextControl();

    peer.sendData(r.key, bytes(1, 2, 3));
    expect(await r.computer.nextData()).toEqual({ peer: phone.key, payload: bytes(1, 2, 3) });
    otherPeer.sendData(r.key, bytes(9));
    expect(await r.computer.nextData()).toEqual({ peer: other.key, payload: bytes(9) });

    r.computer.sendData(phone.key, bytes(4, 5, 6, 7));
    expect(await peer.nextData()).toEqual({ peer: r.key, payload: bytes(4, 5, 6, 7) });
    expect(await otherPeer.quiet()).toBe(true);
  });

  it('are not stored for a phone that is not there: the computer is told they were dropped', async () => {
    const r = await room();
    const phone = await phoneKey();
    r.computer.sendControl({ type: 'allow', phone: phone.key });
    r.computer.sendData(phone.key, bytes(1));
    expect(await r.computer.nextControl()).toEqual({ type: 'undeliverable', peer: phone.key });

    // It does not arrive when the phone comes: nothing was kept.
    const peer = (await joinAs(phone, r.key) as { peer: Peer }).peer;
    expect((await peer.nextControl()).type).toBe('presence');
    expect(await peer.quiet()).toBe(true);
  });

  it('are not stored for a computer that is not there either', async () => {
    const signer = await identity();
    const phone = await phoneKey();
    const first = await open({ signer, role: 'computer', room: signer.key });
    first.sendControl({ type: 'allow', phone: phone.key });
    await first.quiet();
    const peer = (await joinAs(phone, signer.key) as { peer: Peer }).peer;
    first.ws.close(1000, 'bye');
    await first.waitClosed();
    peer.sendData(signer.key, bytes(7, 7));
    const again = await open({ signer, role: 'computer', room: signer.key });
    expect((await again.nextControl()).type).toBe('ready');
    expect(await again.quiet()).toBe(true);
  });

  it('may be as big as the cap and no bigger: a larger frame closes the socket with 1009', async () => {
    const r = await room();
    const phone = await phoneKey();
    const peer = await admit(r, phone);
    await peer.nextControl();
    peer.sendData(r.key, new Uint8Array(LIMITS.maxPayloadBytes).fill(7));
    expect((await r.computer.nextData()).payload.length).toBe(LIMITS.maxPayloadBytes);

    const raw = new Uint8Array(LIMITS.maxFrameBytes + 1);
    raw[0] = 0x01;
    peer.ws.send(raw);
    expect(await peer.waitClosed()).toMatchObject({ code: 1009 });
    expect(r.computer.closed).toBeUndefined();
  });

  it('are refused from a phone when they address someone other than its room', async () => {
    const r = await room();
    const phone = await phoneKey();
    const peer = await admit(r, phone);
    await peer.nextControl();
    peer.sendData((await identity()).key, bytes(1));
    expect(await peer.waitClosed()).toMatchObject({ code: 4000 });
  });

  it('are refused from a phone as control frames', async () => {
    const r = await room();
    const phone = await phoneKey();
    const peer = await admit(r, phone);
    await peer.nextControl();
    peer.sendControl({ type: 'allow', phone: (await identity()).key });
    expect(await peer.waitClosed()).toMatchObject({ code: 4000 });
  });

  it('are the only place a phone is replaced: a newer socket for its key closes the older with 4001', async () => {
    const r = await room();
    const phone = await phoneKey();
    const first = await admit(r, phone);
    await first.nextControl();
    const second = (await joinAs(phone, r.key) as { peer: Peer }).peer;
    expect(await first.waitClosed()).toMatchObject({ code: 4001 });
    second.sendData(r.key, bytes(2));
    const frames = [await r.computer.nextControl(), await r.computer.nextData()];
    expect(frames[0]).toMatchObject({ type: 'presence', online: true });
    expect(frames[1]).toEqual({ peer: phone.key, payload: bytes(2) });
  });
});

describe('presence', () => {
  it('tells the computer when a phone leaves, and a phone when the computer does', async () => {
    const r = await room();
    const phone = await phoneKey();
    const peer = await admit(r, phone);
    expect(await peer.nextControl()).toEqual({ type: 'presence', peer: r.key, online: true });
    peer.ws.close(1000, 'bye');
    expect(await r.computer.nextControl()).toEqual({ type: 'presence', peer: phone.key, online: false });

    const again = (await joinAs(phone, r.key) as { peer: Peer }).peer;
    await again.nextControl();
    r.computer.ws.close(1000, 'bye');
    expect(await again.nextControl()).toEqual({ type: 'presence', peer: r.key, online: false });
  });

  it('does not say the computer left when a newer connection took its place', async () => {
    const r = await room();
    const phone = await phoneKey();
    const peer = await admit(r, phone);
    await peer.nextControl();
    const newer = await open({ signer: r.signer, role: 'computer', room: r.key });
    expect(await newer.nextControl()).toEqual({ type: 'ready', allowed: [phone.key], online: [phone.key] });
    await r.computer.waitClosed();
    const seen = [];
    while (!(await peer.quiet(100))) seen.push(await peer.nextControl());
    expect(seen.every((message) => message.type === 'presence' && message.online)).toBe(true);
  });
});

describe('revoking a phone', () => {
  it('closes its socket at once with 4003, and it is refused when it comes back', async () => {
    const r = await room();
    const phone = await phoneKey();
    const peer = await admit(r, phone);
    await peer.nextControl();
    r.computer.sendControl({ type: 'revoke', phone: phone.key });
    expect(await peer.waitClosed()).toMatchObject({ code: 4003 });
    const again = await joinAs(phone, r.key);
    expect('refused' in again && again.refused.status).toBe(403);
  });

  it('forwards nothing from the socket it closed, even a frame that was already in flight', async () => {
    const r = await room();
    const phone = await phoneKey();
    const peer = await admit(r, phone);
    await peer.nextControl();
    await runInDurableObject(env.ROOM.getByName(r.key), async (instance: RelayRoom, state) => {
      const daemon = state.getWebSockets('daemon')[0];
      const server = state.getWebSockets(`phone:${phone.key}`)[0];
      // What the runtime hands webSocketMessage: an ArrayBuffer.
      const message = (frame: Parameters<typeof encodeFrame>[0]): ArrayBuffer => {
        const wire = encodeFrame(frame);
        return wire.buffer.slice(wire.byteOffset, wire.byteOffset + wire.byteLength) as ArrayBuffer;
      };
      await instance.webSocketMessage(daemon, message({ kind: 'control', message: { type: 'revoke', phone: phone.key } }));
      expect(server.readyState).not.toBe(WebSocket.OPEN);
      // The runtime can still deliver what the phone sent before the close.
      await instance.webSocketMessage(server, message({ kind: 'data', peer: r.key, payload: bytes(7, 7, 7) }));
    });
    expect(await peer.waitClosed()).toMatchObject({ code: 4003 });
    expect(await r.computer.nextControl()).toEqual({ type: 'presence', peer: phone.key, online: false });
    expect(await r.computer.quiet(200)).toBe(true);
  });

  it('is done by leaving it off a new allow list, too', async () => {
    const r = await room();
    const kept = await phoneKey();
    const dropped = await phoneKey();
    r.computer.sendControl({ type: 'allowlist', phones: [kept.key, dropped.key] });
    const keptPeer = (await joinAs(kept, r.key) as { peer: Peer }).peer;
    const droppedPeer = (await joinAs(dropped, r.key) as { peer: Peer }).peer;
    r.computer.sendControl({ type: 'allowlist', phones: [kept.key] });
    expect(await droppedPeer.waitClosed()).toMatchObject({ code: 4003 });
    expect(keptPeer.closed).toBeUndefined();
  });

  it('tells the computer when a room is full', async () => {
    const r = await room();
    const phones = await Promise.all(Array.from({ length: LIMITS.maxPhones }, phoneKey));
    r.computer.sendControl({ type: 'allowlist', phones: phones.map((phone) => phone.key) });
    r.computer.sendControl({ type: 'allow', phone: (await identity()).key });
    expect(await r.computer.nextControl()).toMatchObject({ type: 'error', code: 'too-many-phones' });
    expect(r.computer.closed).toBeUndefined();
  });
});

describe('pairing', () => {
  const opened = async (r: Awaited<ReturnType<typeof room>>, id = pairingId(), expires = nowSeconds() + 300) => {
    r.computer.sendControl({ type: 'pairing.open', pairing: id, expires });
    await r.computer.quiet();
    return id;
  };

  it('lets in one phone that is not allowed yet, with the pairing id, and no second', async () => {
    const r = await room();
    const id = await opened(r);
    const phone = await phoneKey();
    const intruder = await phoneKey();
    const first = await joinAs(phone, r.key, id);
    expect(first).toHaveProperty('peer');
    const second = await joinAs(intruder, r.key, id);
    expect('refused' in second && second.refused.status).toBe(403);
    const wrong = await joinAs(await phoneKey(), r.key, pairingId());
    expect('refused' in wrong && wrong.refused.status).toBe(403);

    // The one admitted can reach the computer, to pair.
    (first as { peer: Peer }).peer.sendData(r.key, bytes(1));
    const frames = [await r.computer.nextControl(), await r.computer.nextData()];
    expect(frames[1]).toEqual({ peer: phone.key, payload: bytes(1) });
  });

  it('refuses a pairing that has run out', async () => {
    const r = await room();
    const id = await opened(r, pairingId(), nowSeconds() + 1);
    await new Promise((resume) => setTimeout(resume, 2100));
    const late = await joinAs(await phoneKey(), r.key, id);
    expect('refused' in late && late.refused.status).toBe(403);
  });

  it('ends with 4010 for a phone the computer never allowed', async () => {
    const r = await room();
    const id = await opened(r);
    const phone = await phoneKey();
    const peer = (await joinAs(phone, r.key, id) as { peer: Peer }).peer;
    r.computer.sendControl({ type: 'pairing.close', pairing: id });
    expect(await peer.waitClosed()).toMatchObject({ code: 4010 });
  });

  it('is replaced by a newer one, which ends the older one\'s phone', async () => {
    const r = await room();
    const first = await opened(r);
    const peer = (await joinAs(await phoneKey(), r.key, first) as { peer: Peer }).peer;
    const second = await opened(r);
    expect(await peer.waitClosed()).toMatchObject({ code: 4010 });
    const late = await joinAs(await phoneKey(), r.key, first);
    expect('refused' in late && late.refused.status).toBe(403);
    expect(await joinAs(await phoneKey(), r.key, second)).toHaveProperty('peer');
  });

  it('does not admit a second phone when the same pairing is announced again', async () => {
    const r = await room();
    const id = await opened(r);
    const phone = await phoneKey();
    const first = (await joinAs(phone, r.key, id) as { peer: Peer }).peer;
    // A daemon that reconnects during a pending pairing says it again.
    await opened(r, id);
    const intruder = await joinAs(await phoneKey(), r.key, id);
    expect('refused' in intruder && intruder.refused.status).toBe(403);
    expect(first.closed).toBeUndefined();
    // The admitted phone may still come back under it, and closing the pairing still ends the phone.
    const back = (await joinAs(phone, r.key, id) as { peer: Peer }).peer;
    r.computer.sendControl({ type: 'pairing.close', pairing: id });
    expect(await back.waitClosed()).toMatchObject({ code: 4010 });
  });

  it('takes the new expiry when the same pairing is announced again', async () => {
    const r = await room();
    const id = await opened(r, pairingId(), nowSeconds() + 1);
    await opened(r, id, nowSeconds() + 300);
    await new Promise((resume) => setTimeout(resume, 2100));
    expect(await joinAs(await phoneKey(), r.key, id)).toHaveProperty('peer');
  });

  it('leaves a phone the computer allowed in place when the pairing closes', async () => {
    const r = await room();
    const id = await opened(r);
    const phone = await phoneKey();
    const peer = (await joinAs(phone, r.key, id) as { peer: Peer }).peer;
    r.computer.sendControl({ type: 'allow', phone: phone.key });
    r.computer.sendControl({ type: 'pairing.close', pairing: id });
    expect(await peer.quiet(200)).toBe(false);
    expect(peer.closed).toBeUndefined();
    peer.sendData(r.key, bytes(5));
    const frames = [];
    while (frames.length < 2) frames.push(await r.computer.next());
    expect(frames.at(-1)).toMatchObject({ kind: 'data', peer: phone.key });
  });
});

describe('a room across hibernation', () => {
  it('keeps its allow list and its sockets when the object is evicted and its constructor runs again', async () => {
    const r = await room();
    const phone = await phoneKey();
    const peer = await admit(r, phone);
    await peer.nextControl();
    const stub = env.ROOM.getByName(r.key);

    const before = await runInDurableObject(stub, (instance: unknown) => instance);
    await evictDurableObject(stub);
    const after = await runInDurableObject(stub, (instance: unknown) => instance);
    expect(after).not.toBe(before);

    peer.sendData(r.key, bytes(1, 2));
    expect(await r.computer.nextData()).toEqual({ peer: phone.key, payload: bytes(1, 2) });
    r.computer.sendData(phone.key, bytes(3));
    expect(await peer.nextData()).toEqual({ peer: r.key, payload: bytes(3) });

    // The allow list is the room's own, not the old instance's.
    const second = await phoneKey();
    const refused = await joinAs(second, r.key);
    expect('refused' in refused && refused.refused.status).toBe(403);
    r.computer.sendControl({ type: 'revoke', phone: phone.key });
    expect(await peer.waitClosed()).toMatchObject({ code: 4003 });
  });

  it('still refuses a replayed header after the nonce\'s room woke from eviction', async () => {
    const signer = await identity();
    const header = await connectHeader({ signer, role: 'computer', room: signer.key });
    const first = await request({ header });
    expect(first.status).toBe(101);
    const computer = new Peer(first.webSocket as WebSocket);
    expect((await computer.nextControl()).type).toBe('ready');
    await evictDurableObject(env.ROOM.getByName(signer.key));
    expect((await request({ header })).status).toBe(401);
  });
});
