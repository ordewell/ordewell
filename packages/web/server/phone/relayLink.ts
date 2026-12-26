import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHANNEL_LIMITS, DEVICES_FILE, NoiseError, PAIRING_DIR, acceptConnect, acceptPairing, fromBase64url,
  type AcceptedPairing, type ControlMessage, type E2eStore, type KeyPair, type PendingPairing, type RelayFrame,
} from '@ordewell/core';
import type { IsProject } from '../security/phoneGate';
import { Allowance } from './allowance';
import type { Doors } from './doors';
import { LastSeen } from './lastSeen';
import { LINK_BEAT_MS, LinkLease } from './linkLease';
import { PhoneList } from './phoneList';
import { PhoneSession } from './phoneSession';
import { RelayConnection } from './relayConnection';

/** How often the files are looked at for a phone removed, a pairing opened, and the link itself for one to take. */
const LOOK_MS = 1_000;
/** A look this late means the computer slept: its socket is likely dead, and nothing says so. */
const SLEPT_MS = 15_000;
/** A pairing is one round trip and a name: a phone that took the code and says no more is let go. */
const CONFIRM_MS = 15_000;
/** Bytes left with the socket before the next message waits its turn: enough to keep the line busy, and little enough that a short answer is not stuck behind them. */
const SOCKET_ROOM = 512 * 1024;
/**
 * Every first handshake message of ADR-0088, pairing or connecting: an
 * ephemeral key, the static key and the relay key, the last two sealed. Any
 * other length is no greeting, most often the rest of what a phone sent
 * before it heard its session was over.
 */
const GREETING_BYTES = 32 + 48 + 48;
/** Greetings answered for one key, each some curve arithmetic: a phone that waits as `ReconnectBackoff` says stays within it. */
const GREETINGS = { burst: 10, perSecond: 0.5 };

const SESSION = { maxMessageBytes: CHANNEL_LIMITS.maxMessageBytes };

interface Pairing {
  accepted: AcceptedPairing;
  since: number;
}

export interface RelayLinkDeps {
  relay: string;
  store: E2eStore;
  doors: Doors;
  /** What a phone's calls and streams are held to (ADR-0088): the link judges them, since another daemon that answers one takes it for a local client's. */
  isProject: IsProject;
  lease?: LinkLease;
}

/**
 * The daemon's end of the relay (ADR-0088): it holds the computer's one
 * connection while the lease is this daemon's and a phone is paired or invited,
 * for otherwise nobody could use it, tells the relay which phones and
 * which pairing to admit, and gives each paired phone a {@link PhoneSession}.
 *
 * Neither the relay nor a phone is believed. Who is paired, and until when an
 * invite is good, is read from this computer's files and clock; a frame is a
 * phone's only when it decrypts under that phone's session; and a removed
 * phone's are dropped unread, whatever the relay goes on sending. Nothing said
 * here names a key, an invite or what a message holds.
 */
export class RelayLink {
  private readonly lease: LinkLease;
  private readonly list: PhoneList;
  private readonly seen: LastSeen;
  private connection: RelayConnection | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private lookedAt = Date.now();
  private beatAt = 0;
  /** The lease was this daemon's when it last asked. */
  private held = false;

  private readonly sessions = new Map<string, PhoneSession>();
  private readonly pairings = new Map<string, Pairing>();
  private readonly greetings = new Map<string, Allowance>();
  private readonly strangers = new Allowance(GREETINGS.burst, GREETINGS.perSecond);
  /** What the relay was last told, on this connection; undefined before it was told anything. */
  private allowed: Set<string> | undefined;
  private announced: { id: string; expires: number } | undefined;
  /** The invite as last judged, and the files it was judged by. */
  private invite: PendingPairing | undefined;
  private pairingFiles = '';
  /** The last invite the relay was dialled for at once. */
  private dialledFor: string | undefined;
  /** The relay may still list a phone, so it is to hear that there is none before the computer leaves. */
  private toClear = false;
  /** The word that there is none is on its way. */
  private clearing: object | undefined;
  /** What was left of a wait the relay asked for when the last connection was given up. */
  private restsUntil: number | undefined;
  /** Why the link was last not connected. */
  private problem: string | undefined;
  /** A send found no room: the pump goes on when what is there has gone. */
  private full = false;
  private readonly lines = new Allowance(10, 1 / 60);

  constructor(private readonly deps: RelayLinkDeps) {
    this.lease = deps.lease ?? new LinkLease(deps.store.dir, deps.relay);
    this.list = new PhoneList(deps.store);
    this.seen = new LastSeen(deps.store.dir);
  }

  start(): void {
    this.look();
    this.timer = setInterval(() => this.look(), LOOK_MS);
    this.timer.unref();
  }

  /** Tells every phone the computer is going, and lets another daemon take the link. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.leave();
    this.quietly(() => this.lease.release());
  }

  /** Looks at the files now: an invite was made or a phone removed here. */
  look(): void {
    if (this.stopped) return;
    const now = Date.now();
    const slept = now - this.lookedAt > SLEPT_MS;
    this.lookedAt = now;
    // Also when the clock was set back: a beat from the future counts for nothing.
    if (slept || now - this.beatAt >= LINK_BEAT_MS || now < this.beatAt || !this.held || this.lease.lost()) {
      this.beatAt = now;
      const held = this.held;
      // A lease that cannot be read or written is not held: two daemons must never both think they hold it.
      this.held = this.quietly(() => this.lease.take()) ?? false;
      if (!this.held) {
        void this.leave();
        return;
      }
      // The daemon that held it before may have gone before the relay heard of the last removal. The file is there once a phone was ever paired.
      if (!held) this.toClear = existsSync(join(this.deps.store.dir, DEVICES_FILE));
    }
    if (!this.connection) {
      if (this.quietly(() => this.needed())) this.quietly(() => this.connect());
      return;
    }
    if (slept) this.connection.redial();
    this.quietly(() => this.hurry());
    this.quietly(() => {
      for (const session of this.sessions.values()) session.expire(now);
      for (const [peer, { since }] of this.pairings) if (now - since > CONFIRM_MS) this.endPairing(peer);
      if (this.connection?.isOpen) this.sync();
    });
    this.quietly(() => this.pump());
    // Apart: a time that cannot be written down holds up no phone.
    this.quietly(() => this.noteSeen(now));
    // Last, once the relay has heard what ended. Only for a plain no: files that could not be read end nothing.
    if (this.quietly(() => this.needed()) === false) void this.leave();
  }

  /** Whether a phone could use the connection: one is paired, or may pair now. */
  private needed(): boolean {
    const phones = this.list.now();
    // A list that cannot be read may hold a phone.
    if (!phones) return true;
    if (phones.length > 0) this.toClear = true;
    return this.toClear || this.pairings.size > 0 || this.openInvite() !== undefined;
  }

  /** A new invite has a person behind it, so the relay is asked once at once, whatever wait the link is in. */
  private hurry(): void {
    const invite = this.openInvite();
    if (!invite || invite.id === this.dialledFor) return;
    this.dialledFor = invite.id;
    this.connection?.tryNow();
  }

  /** Only a phone that proved itself was here: a greeting may be a replay of its last. */
  private noteSeen(now: number): void {
    const here = [...this.sessions.values()].filter((session) => session.proved).map((session) => session.phone.id);
    if (here.length > 0) this.seen.note(here, this.list.now()?.map((phone) => phone.id) ?? here, now);
  }

  // ---- the connection ----------------------------------------------------------

  private connect(): void {
    let key: KeyPair;
    try {
      key = this.deps.store.identity().relay;
    } catch (err) {
      this.lease.say({ link: 'off', problem: "This computer's keys for the relay cannot be read." });
      throw err;
    }
    // Neither of the two may keep a paired phone waiting.
    const invite = this.quietly(() => this.openInvite());
    const rest = invite && invite.id !== this.dialledFor ? undefined : this.restsUntil;
    this.dialledFor = invite?.id ?? this.dialledFor;
    this.quietly(() => this.lease.say({ link: 'connecting', ...(rest !== undefined && this.problem ? { problem: this.problem } : {}) }));
    this.connection = new RelayConnection(this.deps.relay, key, {
      opened: () => this.quietly(() => this.opened()),
      frame: (frame) => this.quietly(() => this.read(frame)) ?? false,
      closed: () => this.forgetAll(),
      word: (word) => {
        this.problem = word.problem;
        this.quietly(() => this.lease.say(word));
      },
    });
    this.connection.start(rest);
  }

  private async leave(): Promise<void> {
    const { connection } = this;
    if (!connection) return;
    this.connection = undefined;
    this.restsUntil = connection.restsUntil;
    this.quietly(() => this.lease.say({ link: 'off' }));
    for (const [peer, session] of this.sessions) {
      session.end();
      for (let payloads = session.take(); payloads; payloads = session.take()) this.deliver(connection, peer, payloads);
    }
    this.forgetAll();
    await connection.stop();
  }

  private opened(): void {
    this.allowed = undefined;
    this.announced = undefined;
    this.clearing = undefined;
    this.sync();
  }

  private forgetAll(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    for (const peer of [...this.pairings.keys()]) this.endPairing(peer);
    this.full = false;
  }

  private tell(message: ControlMessage): void {
    this.connection?.send({ kind: 'control', message });
  }

  // ---- what the files say --------------------------------------------------------

  /** Brings the live sessions, then the relay, to what the files say. */
  private sync(): void {
    this.dropRemoved();
    const phones = this.list.now();
    // Nothing is said of a list that cannot be read: a phone takes the relay's
    // refusal for its removal, and would not ask again once the list is back.
    if (!phones) return;
    const listed = new Set(phones.map((phone) => phone.relay));
    // The whole list before anything else on a new connection: a relay that lost what it knew refuses every phone until then.
    if (!this.allowed) this.tell({ type: 'allowlist', phones: [...listed] });
    else {
      // The removals first: a room holds eight phones.
      for (const phone of this.allowed) if (!listed.has(phone)) this.tell({ type: 'revoke', phone });
      for (const phone of listed) if (!this.allowed.has(phone)) this.tell({ type: 'allow', phone });
    }
    this.allowed = listed;
    this.clear(listed.size);
    this.syncPairing();
  }

  /**
   * Once the relay was told of no phone: asks whether it took that in, before
   * which the computer does not leave. On a network that went away without a
   * word, what is sent goes nowhere.
   */
  private clear(listed: number): void {
    if (listed > 0) {
      this.toClear = true;
      this.clearing = undefined;
    } else if (this.toClear && !this.clearing) {
      const asked = this.clearing = {};
      this.connection?.whenTaken(() => {
        if (this.clearing !== asked) return;
        this.clearing = undefined;
        this.toClear = false;
        this.look();
      });
    }
  }

  private dropRemoved(): void {
    for (const [peer, session] of this.sessions) if (!this.list.holds(session.phone)) this.drop(peer);
  }

  private syncPairing(): void {
    const pending = this.openInvite();
    if (pending && pending.id !== this.announced?.id) {
      // A newer invite replaces the last, a phone half way through that one included.
      for (const peer of [...this.pairings.keys()]) this.endPairing(peer);
      this.announced = { id: pending.id, expires: pending.expires };
      this.tell({ type: 'pairing.open', pairing: pending.id, expires: pending.expires });
      return;
    }
    // While a phone that took the invite is still confirming, closing it at the relay would close that phone.
    if (!pending && this.pairings.size === 0) this.closeInvite();
  }

  /** The invite a phone may use now, by this computer's files and clock. */
  private openInvite(): PendingPairing | undefined {
    const files = this.pairingNames();
    const nowSeconds = Math.floor(Date.now() / 1000);
    // Judging a pairing takes a lock every daemon shares, so only when there is something new to judge.
    if (files !== this.pairingFiles || (this.invite && nowSeconds >= this.invite.expires)) {
      this.invite = files ? this.deps.store.pendingPairing(nowSeconds) : undefined;
      this.pairingFiles = files;
    }
    return this.invite;
  }

  private pairingNames(): string {
    try {
      return readdirSync(join(this.deps.store.dir, PAIRING_DIR)).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort().join('\n');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw err;
    }
  }

  private closeInvite(): void {
    if (!this.announced) return;
    this.tell({ type: 'pairing.close', pairing: this.announced.id });
    this.announced = undefined;
  }

  // ---- frames --------------------------------------------------------------------

  /** True for a frame of a phone's live session: the relay itself could have made any other. */
  private read(frame: RelayFrame): boolean {
    if (frame.kind === 'data') {
      const live = this.data(frame.peer, frame.payload);
      this.pump();
      return live;
    }
    const { message } = frame;
    // The phone's socket came or went, or this one is new: whatever session it had is over (ADR-0090).
    if (message.type === 'presence' || message.type === 'undeliverable') {
      this.drop(message.peer);
      if (this.pairings.has(message.peer)) this.endPairing(message.peer);
    } else if (message.type === 'ready') this.forgetAll();
    else if (message.type === 'error') this.log(`the relay refused what it was told: ${message.code}`);
    return false;
  }

  private data(peer: string, payload: Uint8Array): boolean {
    this.dropRemoved();
    const session = this.sessions.get(peer);
    if (session) {
      if (session.receive(payload)) return true;
      // Read once more, as a greeting: a phone that lost its session has no other way to say so (ADR-0090).
      this.drop(peer);
    } else if (this.pairings.has(peer)) {
      this.confirm(peer, payload);
      return false;
    }
    this.greet(peer, payload);
    return false;
  }

  private greet(peer: string, message: Uint8Array): void {
    if (message.length !== GREETING_BYTES) return;
    const paired = this.list.now()?.some((phone) => phone.relay === peer) ?? false;
    // With no invite out, a key that is no phone's is not worth one multiplication.
    if (!paired && !this.announced) return;
    if (!this.allowance(peer, paired).take()) return;
    const side = { ...SESSION, store: this.deps.store, peer: fromBase64url(peer) as Uint8Array, message };
    if (paired) {
      const connected = attempt(() => acceptConnect(side));
      if (connected) {
        this.sessions.set(peer, new PhoneSession(connected.phone, connected.session, this.deps.doors, this.deps.isProject, () => this.quietly(() => this.pump())));
        this.connection?.send({ kind: 'data', peer, payload: connected.reply });
        return;
      }
    }
    // Also for a paired phone: one that lost what it knew of this computer pairs again.
    const accepted = this.announced && attempt(() => acceptPairing(side));
    if (!accepted) return;
    this.pairings.set(peer, { accepted, since: Date.now() });
    this.connection?.send({ kind: 'data', peer, payload: accepted.reply });
  }

  private allowance(peer: string, paired: boolean): Allowance {
    if (!paired) return this.strangers;
    let allowance = this.greetings.get(peer);
    if (!allowance) this.greetings.set(peer, allowance = new Allowance(GREETINGS.burst, GREETINGS.perSecond));
    return allowance;
  }

  /** The phone's first transport message, which alone proves the greeting was no replay, and names it. */
  private confirm(peer: string, payload: Uint8Array): void {
    const pairing = this.pairings.get(peer);
    const phone = pairing && attempt(() => pairing.accepted.confirm(payload));
    this.endPairing(peer);
    if (!phone) return this.syncPairing();
    this.log('a phone was paired with this computer.');
    // Allows the phone, then closes the invite: the other way round would close the phone too.
    this.sync();
  }

  /** The pairing's session carries nothing more, whether or not it paired: the phone connects next. */
  private endPairing(peer: string): void {
    this.pairings.get(peer)?.accepted.session.close();
    this.pairings.delete(peer);
  }

  private drop(peer: string): void {
    this.sessions.get(peer)?.close();
    this.sessions.delete(peer);
  }

  // ---- sending -------------------------------------------------------------------

  /** Sends what waits, one message of each phone in turn, while the socket has room. */
  private pump(): void {
    const { connection } = this;
    if (!connection || this.full) return;
    this.dropRemoved();
    for (let sent = true; sent;) {
      sent = false;
      for (const [peer, session] of [...this.sessions]) {
        if (connection.backlog >= SOCKET_ROOM) {
          this.full = true;
          return;
        }
        let payloads: Uint8Array[] | undefined;
        try {
          payloads = session.take();
        } catch {
          // Its session can send no more, as when its key is worn out: that phone starts again, and holds up no other.
          this.drop(peer);
          continue;
        }
        if (payloads) {
          sent = true;
          this.deliver(connection, peer, payloads);
        } else if (session.spent) this.drop(peer);
      }
    }
  }

  private deliver(connection: RelayConnection, peer: string, payloads: Uint8Array[]): void {
    for (const payload of payloads) {
      connection.send({ kind: 'data', peer, payload }, () => {
        if (!this.full || connection !== this.connection || connection.backlog >= SOCKET_ROOM / 2) return;
        this.full = false;
        this.quietly(() => this.pump());
      });
    }
  }

  /**
   * What a hostile frame or a file in a bad state can throw must not end the
   * daemon, nor be printed: an error's text may hold what it choked on.
   */
  private quietly<T>(act: () => T): T | undefined {
    try {
      return act();
    } catch (err) {
      this.log(`the relay link met an error (${err instanceof Error ? (err as NodeJS.ErrnoException).code ?? err.name : 'unknown'}).`);
      return undefined;
    }
  }

  /** The relay can cause a line at will, so only so many are written. */
  private log(line: string): void {
    if (this.lines.take()) console.error(`[web] ${line}`);
  }
}

/** What a handshake step gives, or undefined for one that was refused. */
function attempt<T>(step: () => T): T | undefined {
  try {
    return step();
  } catch (err) {
    if (err instanceof NoiseError) return undefined;
    throw err;
  }
}
