/**
 * One computer's room (ADR-0088): where its daemon and its paired phones meet.
 *
 * The room forwards DATA frames, which are Noise ciphertext it cannot read, and
 * acts on CONTROL frames from the computer, which are about the room itself.
 * It stores no message and buffers nothing for a peer that is away.
 *
 * It holds no state in memory that a restart would lose. The allowed phones,
 * the one open pairing and the nonces it has seen live in the object's SQLite;
 * who is connected, and as whom, is the sockets' tags and attachments, which
 * survive hibernation. The WebSockets use the Hibernation API (acceptWebSocket)
 * and the room sets no timer and no alarm, so an idle room costs nothing and is
 * evicted. Only protocol-level pings keep a socket alive.
 */
import { DurableObject } from 'cloudflare:workers';
import {
  CLOSE, LIMITS, decodeFrame, encodeFrame, type ControlMessage, type RelayFrame, type Role,
} from './codec';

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
}

/** Kept with each socket, so a woken room knows whose it is. At most 16 KiB; this is about 200 bytes. */
interface Attachment {
  role: Role;
  key: string;
  room: string;
  /** The pairing a phone was admitted under, until the computer allows it. */
  pairing?: string;
}

const DAEMON = 'daemon';
const phoneTag = (key: string) => `phone:${key}`;
const OPEN = 1;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export class RelayRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Synchronous, and the same on every wake: the room's whole schema.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS phones (key TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pairing (slot INTEGER PRIMARY KEY CHECK (slot = 1), id TEXT NOT NULL, expires INTEGER NOT NULL, admitted TEXT);
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, until INTEGER NOT NULL);
    `);
  }

  // ---- connecting -----------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    const raw = request.headers.get(ADMIT_HEADER);
    if (request.headers.get('Upgrade') !== 'websocket' || raw === null) return new Response('not found\n', { status: 404 });
    const who = JSON.parse(raw) as Admission;
    const now = nowSeconds();
    const sql = this.ctx.storage.sql;

    // A signed connect is good for the window either side of its time, so its
    // nonce is kept that long. A replay of a computer's would take the room.
    sql.exec('DELETE FROM nonces WHERE until < ?', now);
    if (sql.exec('SELECT 1 FROM nonces WHERE nonce = ?', who.nonce).toArray().length > 0) {
      return new Response('nonce already used\n', { status: 401 });
    }

    let pairing: string | undefined;
    if (who.role === 'phone' && !this.isAllowed(who.key)) {
      pairing = this.admitUnderPairing(who, now);
      if (pairing === undefined) return new Response('phone not allowed\n', { status: 403 });
    }
    sql.exec('INSERT INTO nonces (nonce, until) VALUES (?, ?)', who.nonce, who.ts + LIMITS.authWindowSeconds + 1);

    const { 0: client, 1: server } = new WebSocketPair();
    const attachment: Attachment = { role: who.role, key: who.key, room: who.room, ...(pairing === undefined ? {} : { pairing }) };
    // A newer socket for the same key replaces the older, which is told why.
    for (const old of this.live(who.role === 'computer' ? DAEMON : phoneTag(who.key))) old.close(CLOSE.replaced, 'replaced');
    this.ctx.acceptWebSocket(server, [who.role === 'computer' ? DAEMON : phoneTag(who.key)]);
    server.serializeAttachment(attachment);

    if (who.role === 'computer') this.computerArrived(server);
    else this.phoneArrived(server, who.key);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The pairing id this phone may be admitted under, if the computer has one open for it. */
  private admitUnderPairing(who: Admission, now: number): string | undefined {
    if (who.pairing === undefined) return undefined;
    const open = this.ctx.storage.sql.exec<{ id: string; expires: number; admitted: string | null }>(
      'SELECT id, expires, admitted FROM pairing WHERE slot = 1',
    ).toArray()[0];
    if (!open || open.id !== who.pairing || open.expires <= now) return undefined;
    // One phone is admitted per pairing; the same one may come back.
    if (open.admitted !== null && open.admitted !== who.key) return undefined;
    this.ctx.storage.sql.exec('UPDATE pairing SET admitted = ? WHERE slot = 1', who.key);
    return open.id;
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
    // A socket the room has closed (revoked, replaced, pairing ended) may still have
    // frames in flight: they are not forwarded.
    if (ws.readyState !== OPEN) return;
    const who = attachmentOf(ws);
    if (!who) return void ws.close(CLOSE.badFrame, 'unknown socket');
    if (typeof message === 'string') return void ws.close(CLOSE.badFrame, 'text frames are not part of the protocol');
    if (message.byteLength > LIMITS.maxFrameBytes) return void ws.close(CLOSE.tooBig, 'frame too big');

    const frame = decodeFrame(new Uint8Array(message), who.role);
    if (!frame.ok) return void ws.close(CLOSE.badFrame, frame.error);

    if (frame.value.kind === 'control') this.control(ws, frame.value.message);
    else if (who.role === 'phone') this.fromPhone(ws, who, frame.value);
    else this.fromComputer(ws, frame.value);
  }

  private fromPhone(ws: WebSocket, who: Attachment, frame: Extract<RelayFrame, { kind: 'data' }>): void {
    // A phone addresses its computer, which is the room.
    if (frame.peer !== who.room) return void ws.close(CLOSE.badFrame, 'a phone addresses its room');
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

  private control(computer: WebSocket, message: ControlMessage): void {
    const sql = this.ctx.storage.sql;
    switch (message.type) {
      case 'allowlist': {
        const keep = new Set(message.phones);
        for (const key of this.allowedKeys()) if (!keep.has(key)) this.revoke(key);
        for (const key of keep) this.allow(key);
        return;
      }
      case 'allow': {
        if (!this.isAllowed(message.phone) && this.allowedKeys().length >= LIMITS.maxPhones) {
          send(computer, { kind: 'control', message: { type: 'error', code: 'too-many-phones', detail: `a room allows ${LIMITS.maxPhones} phones` } });
          return;
        }
        this.allow(message.phone);
        return;
      }
      case 'revoke':
        this.revoke(message.phone);
        return;
      case 'pairing.open': {
        const now = nowSeconds();
        if (message.expires <= now || message.expires > now + 300 + LIMITS.authWindowSeconds) {
          send(computer, { kind: 'control', message: { type: 'error', code: 'bad-pairing', detail: 'expires is not within five minutes' } });
          return;
        }
        const last = sql.exec<{ id: string }>('SELECT id FROM pairing WHERE slot = 1').toArray()[0];
        // Announcing the pairing again (a daemon that reconnected) moves its expiry and
        // keeps who was admitted: one pairing admits one phone. A new id starts clean.
        sql.exec(
          `INSERT INTO pairing (slot, id, expires, admitted) VALUES (1, ?, ?, NULL)
           ON CONFLICT (slot) DO UPDATE SET
             admitted = CASE WHEN pairing.id = excluded.id THEN pairing.admitted END,
             id = excluded.id, expires = excluded.expires`,
          message.pairing, message.expires,
        );
        if (last && last.id !== message.pairing) this.endPairing(last.id);
        return;
      }
      case 'pairing.close': {
        sql.exec('DELETE FROM pairing WHERE slot = 1 AND id = ?', message.pairing);
        this.endPairing(message.pairing);
        return;
      }
      default:
        // decodeFrame refused every other type from a computer.
        return;
    }
  }

  private allow(key: string): void {
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO phones (key) VALUES (?)', key);
    // A phone admitted to pair is now the computer's own: the pairing ending no longer closes it.
    for (const phone of this.live(phoneTag(key))) {
      const who = attachmentOf(phone);
      if (who?.pairing !== undefined) phone.serializeAttachment({ role: who.role, key: who.key, room: who.room } satisfies Attachment);
    }
  }

  /** Removes the phone and closes its sockets at once. */
  private revoke(key: string): void {
    this.ctx.storage.sql.exec('DELETE FROM phones WHERE key = ?', key);
    for (const phone of this.live(phoneTag(key))) phone.close(CLOSE.revoked, 'revoked');
  }

  /** Closes the phones admitted under `pairing` that the computer did not allow. */
  private endPairing(pairing: string): void {
    for (const phone of this.phones()) {
      if (attachmentOf(phone)?.pairing === pairing) phone.close(CLOSE.pairingEnded, 'pairing ended');
    }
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
    return this.ctx.storage.sql.exec('SELECT 1 FROM phones WHERE key = ?', key).toArray().length > 0;
  }

  private allowedKeys(): string[] {
    return this.ctx.storage.sql.exec<{ key: string }>('SELECT key FROM phones ORDER BY rowid').toArray().map((row) => row.key);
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

const presence = (peer: string, online: boolean): RelayFrame => ({ kind: 'control', message: { type: 'presence', peer, online } });

function send(ws: WebSocket, frame: RelayFrame): void {
  try {
    ws.send(encodeFrame(frame));
  } catch {
    // The socket went away between the check and the send: its close handler reports it.
  }
}
