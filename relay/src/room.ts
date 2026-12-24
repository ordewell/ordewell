/**
 * One computer's room (ADR-0088): where its daemon and its paired phones meet.
 *
 * The room forwards DATA frames, which are Noise ciphertext it cannot read, and
 * acts on CONTROL frames from the computer, which are about the room itself.
 * It stores no message and buffers nothing for a peer that is away.
 *
 * What it knows outlives its sleep. Who is connected, as whom, the open pairing
 * and what each may still send are in the sockets' attachments, which cost
 * nothing to write. Only a room whose computer has allowed a phone keeps a
 * record in storage: anyone can make a key and connect as its computer, so a
 * room is worth storing once somebody uses it. The WebSockets use the
 * Hibernation API and the room sets no timer, so an idle one is evicted and
 * costs nothing. Only protocol-level pings keep a socket alive. Its one alarm,
 * every 30 days, forgets a record nobody uses.
 *
 * Every socket and the room have an allowance (limits.ts). A close alone does
 * not end a socket: Cloudflare goes on delivering, and billing, what a client
 * sends that ignores it. So the room counts that too, and resets itself, which
 * cuts every socket it has.
 */
import { DurableObject } from 'cloudflare:workers';
import type { AddressMeter } from './addressMeter';
import { bucket, flowBuckets, take, takeFrame, type Bucket, type FlowBuckets } from './allowance';
import {
  CLOSE, LIMITS, decodeFrame, encodeFrame, type ControlMessage, type RelayFrame, type Role,
} from './codec';
import { REFUSAL_HEADER, count, type Cut, type Refusal } from './counts';
import {
  COMPUTER_FLOW, CONNECTS, FRAMES_PER_LOT, LOOK_EVERY_MS, MAX_FRAMES_AFTER_CLOSE, MAX_SOCKETS, NEW_PHONES, PHONE_FLOW, ROOM_FLOW,
} from './limits';
import { stopped } from './stop';

/** The one header the front Worker sets on its request to a room: who it has verified. */
export const ADMIT_HEADER = 'Ordewell-Admit';

/** What the front Worker has proved about a connect before it reaches the room. */
export interface Admission {
  role: Role;
  /** The signer's relay key. */
  key: string;
  /** The room's key: the computer's. */
  room: string;
  ts: number;
  nonce: string;
  pairing?: string;
  /** What its address is counted under. Kept with the socket while it is connected, and never stored. */
  from: string;
}

interface Pairing {
  id: string;
  expires: number;
  /** The one phone let in under it. */
  admitted?: string;
}

/** Kept with each socket, so a woken room knows whose it is. At most 16 KiB; this is under 1 KiB. */
interface Attachment {
  role: Role;
  key: string;
  room: string;
  /** Its connect's nonce, and when a copy of it can no longer be used (unix seconds). */
  nonce: string;
  until: number;
  /** What this socket may still send, and what the room could when this socket last sent. */
  own: FlowBuckets;
  all: FlowBuckets;
  /** What its address is counted under, and the frames read since that count was last asked. */
  from: string;
  uncounted: number;
  /** Frames read after the relay closed it. */
  late?: number;
  /** The pairing a phone was admitted under, until the computer allows it. */
  pairing?: string;
  // A computer's:
  /** The pairing it has open. */
  open?: Pairing;
  /** It has sent its whole list, so a phone the room does not know is one it does not allow. */
  told?: boolean;
}

/** All that a room stores, as one value, so that each change is one row written. */
interface RoomRecord {
  phones: string[];
  /** The nonces of recent connects, each with the unix second it runs out. */
  nonces: [nonce: string, until: number][];
  newPhones: Bucket;
  /** What is left of each key's connects. Not in a record of before 2026-12-24. */
  connects?: [key: string, left: Bucket][];
  /** The computer was away at the last look. */
  unused?: boolean;
}

const RECORD = 'room';
const DAEMON = 'daemon';
const phoneTag = (key: string) => `phone:${key}`;
const tagOf = (who: { role: Role; key: string }) => (who.role === 'computer' ? DAEMON : phoneTag(who.key));
const OPEN = 1;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export class RelayRoom extends DurableObject<Env> {
  private record: RoomRecord | undefined;
  private pairing: Pairing | undefined;
  private readonly nonces: Map<string, number>;
  /** What is left of each key's connects. A room without a record forgets it as it sleeps, where a connect costs nothing but its request. */
  private readonly connects: Map<string, Bucket>;
  private all: FlowBuckets;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.record = ctx.storage.kv.get<RoomRecord>(RECORD);
    this.nonces = new Map(this.record?.nonces);
    this.connects = new Map(this.record?.connects);
    this.all = flowBuckets(ROOM_FLOW, Date.now());
    let latest = 0;
    for (const ws of ctx.getWebSockets()) {
      const who = attachmentOf(ws);
      if (!who) continue;
      this.nonces.set(who.nonce, who.until);
      // Not of one still closing: what it had open may have been closed since.
      if (ws.readyState === OPEN) this.pairing ??= who.open;
      if (who.all.frames.at <= latest) continue;
      latest = who.all.frames.at;
      this.all = who.all;
    }
  }

  // ---- connecting -----------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    const raw = request.headers.get(ADMIT_HEADER);
    if (request.headers.get('Upgrade') !== 'websocket' || raw === null) return refused('not-found', 404);
    const who = JSON.parse(raw) as Admission;
    // No wait from here to the accept, so nothing else runs, and one nonce is used once.
    const now = nowSeconds();

    // A signed connect is good for the window either side of its time, so its
    // nonce is kept that long. A replay of a computer's would take the room.
    for (const [nonce, until] of this.nonces) if (until < now) this.nonces.delete(nonce);
    if (this.nonces.has(who.nonce)) return refused('replayed', 401);

    let pairing: string | undefined;
    if (who.role === 'phone' && !this.isAllowed(who.key)) {
      pairing = this.admitUnderPairing(who, now);
      if (pairing === undefined) return this.mayRefuse(who) ? refused('not-allowed', 403) : refused('no-room', 404);
    }
    // Before anything is written, and only of keys that would be let in, which are few.
    const wholeAt = Date.now() - (CONNECTS.burst / CONNECTS.perSecond) * 1000;
    for (const [key, { at }] of this.connects) if (at < wholeAt) this.connects.delete(key);
    const connects = this.connects.get(who.key) ?? bucket(CONNECTS.burst, Date.now());
    this.connects.set(who.key, connects);
    if (!take(connects, CONNECTS, 1, Date.now())) return refused('key-limit', 429);
    const tag = tagOf(who);
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS.room || this.ctx.getWebSockets(tag).length >= MAX_SOCKETS.key) {
      return refused('socket-limit', 429);
    }
    const until = who.ts + LIMITS.authWindowSeconds + 1;
    this.nonces.set(who.nonce, until);
    if (this.record) {
      if (who.role === 'computer') delete this.record.unused;
      this.save();
    }

    const { 0: client, 1: server } = new WebSocketPair();
    // A newer socket for the same key replaces the older, which is told why.
    for (const old of this.live(tag)) old.close(CLOSE.replaced, 'replaced');
    this.ctx.acceptWebSocket(server, [tag]);
    const computer = who.role === 'computer';
    server.serializeAttachment({
      role: who.role, key: who.key, room: who.room, nonce: who.nonce, until,
      own: flowBuckets(computer ? COMPUTER_FLOW : PHONE_FLOW, Date.now()), all: this.all, from: who.from, uncounted: 0,
      ...(pairing === undefined ? {} : { pairing }),
      ...(computer && this.pairing ? { open: this.pairing } : {}),
    } satisfies Attachment);

    if (computer) this.computerArrived(server);
    else this.phoneArrived(server, who.key);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The pairing id this phone may be admitted under, if the computer has one open for it. */
  private admitUnderPairing(who: Admission, now: number): string | undefined {
    const open = this.pairing;
    if (who.pairing === undefined || !open || open.id !== who.pairing || open.expires <= now) return undefined;
    // One phone is admitted per pairing; the same one may come back.
    if (open.admitted !== undefined && open.admitted !== who.key) return undefined;
    this.setPairing({ ...open, admitted: who.key });
    return open.id;
  }

  /**
   * With the computer's socket and not in storage. The daemon says it again when
   * it reconnects, and until then this object remembers it for as long as it is awake.
   */
  private setPairing(pairing: Pairing | undefined): void {
    this.pairing = pairing;
    for (const computer of this.live(DAEMON)) amend(computer, { open: pairing });
  }

  private computerArrived(computer: WebSocket): void {
    send(computer, { kind: 'control', message: { type: 'ready', allowed: this.allowedKeys(), online: this.onlineAllowed() } });
    for (const phone of this.phones()) send(phone, presence(this.roomKey(phone), true));
  }

  private phoneArrived(phone: WebSocket, key: string): void {
    const room = this.roomKey(phone);
    send(phone, presence(room, this.live(DAEMON).length > 0));
    for (const computer of this.live(DAEMON)) send(computer, presence(key, true));
  }

  // ---- frames ---------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const who = attachmentOf(ws);
    // A socket the room has closed (revoked, replaced, pairing ended) may still have
    // frames in flight: they are not forwarded.
    if (ws.readyState !== OPEN) return this.afterClose(ws, who);
    if (stopped(this.env)) return this.stop();
    if (!who) return this.cut(ws, 'bad-frame', CLOSE.badFrame, 'unknown socket');
    if (typeof message === 'string') return this.cut(ws, 'bad-frame', CLOSE.badFrame, 'text frames are not part of the protocol');
    if (message.byteLength > LIMITS.maxFrameBytes) return this.cut(ws, 'too-big', CLOSE.tooBig, 'frame too big');
    const spent = this.spend(who, message.byteLength);
    who.uncounted += 1;
    const lot = who.uncounted >= FRAMES_PER_LOT;
    if (lot) who.uncounted = 0;
    ws.serializeAttachment(who);
    if (spent) return this.cut(ws, spent, CLOSE.rateLimited, `too many ${spent}`);

    const frame = decodeFrame(new Uint8Array(message), who.role);
    if (!frame.ok) return this.cut(ws, 'bad-frame', CLOSE.badFrame, frame.error);

    if (frame.value.kind === 'control') await this.control(ws, frame.value.message);
    else if (who.role === 'phone') this.fromPhone(ws, who, frame.value);
    else this.fromComputer(ws, frame.value);
    // Last, and after the frame went on: a wait before it would let the next one pass it.
    if (lot) await this.countLot(ws, who.from);
  }

  /** Counts a lot of frames against the address, over all its rooms, and closes the socket that took it past its limit. */
  private async countLot(ws: WebSocket, from: string): Promise<void> {
    if (await this.addressMay(from, (meter) => meter.takeFrames(FRAMES_PER_LOT))) return;
    if (ws.readyState === OPEN) this.cut(ws, 'address-frames', CLOSE.rateLimited, 'too many frames from this address');
  }

  /** Asks the address's meter. One that cannot answer says no, or flooding it would be the way around it. */
  private async addressMay(from: string, ask: (meter: DurableObjectStub<AddressMeter>) => Promise<boolean>): Promise<boolean> {
    try {
      return await ask(this.env.ADDRESS_METER.getByName(from));
    } catch {
      return false;
    }
  }

  /** Takes a frame off the socket's allowance and the room's. Says what ran out. */
  private spend(who: Attachment, size: number): 'frames' | 'bytes' | undefined {
    const now = Date.now();
    const spent = takeFrame(who.own, who.role === 'computer' ? COMPUTER_FLOW : PHONE_FLOW, size, now) ?? takeFrame(this.all, ROOM_FLOW, size, now);
    who.all = this.all;
    return spent;
  }

  /** Closes a socket that broke a rule, and counts it. */
  private cut(ws: WebSocket, why: Cut, code: number, reason: string): void {
    count(this.env, 'cut', why);
    ws.close(code, reason);
  }

  private afterClose(ws: WebSocket, who: Attachment | undefined): void {
    const late = (who?.late ?? 0) + 1;
    if (who) ws.serializeAttachment({ ...who, late } satisfies Attachment);
    // A frame before the reset, which loses what is counted as it happens.
    if (late === MAX_FRAMES_AFTER_CLOSE) count(this.env, 'cut', 'ignored-close');
    if (late <= MAX_FRAMES_AFTER_CLOSE) return;
    // There is no way to drop one socket. Those the room still serves dial again.
    this.ctx.abort('a closed socket went on sending');
  }

  /** The owner's switch: a room that is spoken to closes, and one that is not costs nothing. */
  private stop(): void {
    for (const ws of this.ctx.getWebSockets()) if (ws.readyState === OPEN) this.cut(ws, 'stopped', CLOSE.goingAway, 'the relay is stopped');
  }

  private fromPhone(ws: WebSocket, who: Attachment, frame: Extract<RelayFrame, { kind: 'data' }>): void {
    // A phone addresses its computer, which is the room.
    if (frame.peer !== who.room) return this.cut(ws, 'bad-frame', CLOSE.badFrame, 'a phone addresses its room');
    const computers = this.live(DAEMON);
    if (computers.length === 0) {
      send(ws, { kind: 'control', message: { type: 'error', code: 'computer-offline', detail: 'the frame was dropped' } });
      return;
    }
    for (const computer of computers) send(computer, { kind: 'data', peer: who.key, payload: frame.payload });
  }

  private fromComputer(ws: WebSocket, frame: Extract<RelayFrame, { kind: 'data' }>): void {
    const phones = this.live(phoneTag(frame.peer));
    if (phones.length === 0) {
      send(ws, { kind: 'control', message: { type: 'undeliverable', peer: frame.peer } });
      return;
    }
    for (const phone of phones) send(phone, { kind: 'data', peer: this.roomKey(phone), payload: frame.payload });
  }

  // ---- control from the computer -------------------------------------------

  private async control(computer: WebSocket, message: ControlMessage): Promise<void> {
    switch (message.type) {
      case 'allowlist': {
        amend(computer, { told: true });
        const keep = new Set(message.phones);
        this.revoke(this.allowedKeys().filter((key) => !keep.has(key)));
        return this.allow(computer, message.phones);
      }
      case 'allow': {
        if (!this.isAllowed(message.phone) && this.allowedKeys().length >= LIMITS.maxPhones) {
          send(computer, { kind: 'control', message: { type: 'error', code: 'too-many-phones', detail: `a room allows ${LIMITS.maxPhones} phones` } });
          return;
        }
        return this.allow(computer, [message.phone]);
      }
      case 'revoke':
        this.revoke([message.phone]);
        return;
      case 'pairing.open': {
        const now = nowSeconds();
        if (message.expires <= now || message.expires > now + 300 + LIMITS.authWindowSeconds) {
          send(computer, { kind: 'control', message: { type: 'error', code: 'bad-pairing', detail: 'expires is not within five minutes' } });
          return;
        }
        const last = this.pairing;
        // Announcing the pairing again (a daemon that reconnected) moves its expiry and
        // keeps who was admitted: one pairing admits one phone. A new id starts clean.
        this.setPairing({ ...(last?.id === message.pairing ? last : {}), id: message.pairing, expires: message.expires });
        if (last && last.id !== message.pairing) this.endPairing(last.id);
        return;
      }
      case 'pairing.close': {
        if (this.pairing?.id === message.pairing) this.setPairing(undefined);
        this.endPairing(message.pairing);
        return;
      }
      default:
        // decodeFrame refused every other type from a computer.
        return;
    }
  }

  private async allow(computer: WebSocket, keys: string[]): Promise<void> {
    const added = keys.filter((key) => !this.isAllowed(key));
    // Nothing else happens in the room meanwhile: what the computer says next is about the list this makes.
    if (added.length > 0 && !(await this.ctx.blockConcurrencyWhile(() => this.add(computer, added)))) return;
    // A phone admitted to pair is now the computer's own: the pairing ending no longer closes it.
    for (const key of keys) for (const phone of this.live(phoneTag(key))) amend(phone, { pairing: undefined });
  }

  /** Stores the phones, or closes the computer that adds too many. */
  private async add(computer: WebSocket, keys: string[]): Promise<boolean> {
    const now = Date.now();
    const newPhones = this.record?.newPhones ?? bucket(NEW_PHONES.start, now);
    const from = attachmentOf(computer)?.from ?? '';
    if (!take(newPhones, NEW_PHONES, keys.length, now) || !(await this.addressMay(from, (meter) => meter.takeNewPhones(keys.length)))) {
      this.cut(computer, 'new-phones', CLOSE.rateLimited, 'too many new phones');
      return false;
    }
    if (!this.record) {
      count(this.env, 'room', 'stored');
      void this.ctx.storage.setAlarm(now + LOOK_EVERY_MS);
    }
    this.record = { phones: [...this.allowedKeys(), ...keys], nonces: [], newPhones };
    this.save();
    return true;
  }

  /**
   * Removes the phones and closes their sockets at once. The record stays though
   * it lists none: it is what tells a removed phone from one of an unknown room.
   */
  private revoke(keys: string[]): void {
    if (this.record && keys.some((key) => this.isAllowed(key))) {
      this.record.phones = this.record.phones.filter((key) => !keys.includes(key));
      this.save();
    }
    for (const key of keys) for (const phone of this.live(phoneTag(key))) phone.close(CLOSE.revoked, 'revoked');
  }

  private save(): void {
    if (!this.record) return;
    this.record.nonces = [...this.nonces];
    this.record.connects = [...this.connects];
    this.ctx.storage.kv.put(RECORD, this.record);
  }

  /** Closes the phones admitted under `pairing` that the computer did not allow. */
  private endPairing(pairing: string): void {
    for (const phone of this.phones()) {
      if (attachmentOf(phone)?.pairing === pairing) phone.close(CLOSE.pairingEnded, 'pairing ended');
    }
  }

  // ---- forgetting -------------------------------------------------------------

  /** Every 30 days for a room with a record: forgets it once nobody uses it. */
  async alarm(): Promise<void> {
    const { record } = this;
    if (!record) return;
    const away = this.live(DAEMON).length === 0;
    if (away && (record.unused || record.phones.length === 0)) {
      count(this.env, 'room', 'forgotten');
      this.record = undefined;
      // The alarm with it. A phone that comes is told 404, not that it was removed.
      await this.ctx.storage.deleteAll();
      return;
    }
    if (away) record.unused = true;
    this.save();
    await this.ctx.storage.setAlarm(Date.now() + LOOK_EVERY_MS);
  }

  // ---- leaving --------------------------------------------------------------

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Answer the peer's close; reserved codes cannot be sent back.
    try {
      ws.close(code === 1005 || code === 1006 || code === 1015 ? CLOSE.normal : code, reason.slice(0, 100));
    } catch {
      // Already closed: this is the echo of our own close.
    }
    this.left(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(CLOSE.goingAway, 'error');
    } catch {
      // Already closed.
    }
    this.left(ws);
  }

  /** Tells the other side, unless a newer socket for this key already took the place. */
  private left(ws: WebSocket): void {
    const who = attachmentOf(ws);
    if (!who) return;
    if (who.role === 'computer') {
      if (this.live(DAEMON).length > 0) return;
      for (const phone of this.phones()) send(phone, presence(who.room, false));
    } else {
      if (this.live(phoneTag(who.key)).length > 0) return;
      for (const computer of this.live(DAEMON)) send(computer, presence(who.key, false));
    }
  }

  // ---- what the room knows --------------------------------------------------

  private isAllowed(key: string): boolean {
    return this.allowedKeys().includes(key);
  }

  private allowedKeys(): string[] {
    return this.record?.phones ?? [];
  }

  /**
   * Whether this phone, which is not on the list, can be told so. It takes a 403
   * for its removal and never asks again, so a room that was forgotten, or whose
   * computer has not sent its list yet, must not say it. Nor may one say that a
   * pairing is over while the computer that would announce it again is away.
   */
  private mayRefuse(who: Admission): boolean {
    const computers = this.live(DAEMON);
    const told = computers.some((computer) => attachmentOf(computer)?.told);
    if (who.pairing !== undefined) return told || (computers.length > 0 && this.pairing !== undefined);
    return told || this.record !== undefined;
  }

  private onlineAllowed(): string[] {
    const connected = new Set(this.phones().map((phone) => attachmentOf(phone)?.key));
    return this.allowedKeys().filter((key) => connected.has(key));
  }

  /** The open sockets with this tag. A socket this room is closing is not one. */
  private live(tag: string): WebSocket[] {
    return this.ctx.getWebSockets(tag).filter((ws) => ws.readyState === OPEN);
  }

  private phones(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === OPEN && attachmentOf(ws)?.role === 'phone');
  }

  private roomKey(ws: WebSocket): string {
    return attachmentOf(ws)?.room ?? '';
  }
}

function attachmentOf(ws: WebSocket): Attachment | undefined {
  return (ws.deserializeAttachment() as Attachment | null) ?? undefined;
}

/** Changes what is kept with a socket; a field set to undefined goes. */
function amend(ws: WebSocket, change: Partial<Attachment>): void {
  const who = attachmentOf(ws);
  if (who) ws.serializeAttachment({ ...who, ...change } satisfies Attachment);
}

/** The front Worker gives the client the words; it needs the reason alone. */
const refused = (why: Refusal, status: number) => new Response(null, { status, headers: { [REFUSAL_HEADER]: why } });

const presence = (peer: string, online: boolean): RelayFrame => ({ kind: 'control', message: { type: 'presence', peer, online } });

function send(ws: WebSocket, frame: RelayFrame): void {
  try {
    ws.send(encodeFrame(frame));
  } catch {
    // The socket went away between the check and the send: its close handler reports it.
  }
}
