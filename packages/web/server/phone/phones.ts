import {
  E2eStore, OFFICIAL_RELAY_URL, encodePairingUri, isDisplayName, makeTypedCode, relayUrlProblem, sealUnderCode, thisMachine,
  type PairPhoneResponse, type PairingInvite, type PendingPairing, type PhonesResponse, type PushHeldResponse, type RelayLinkState, type TypedCodeResponse,
} from '@ordewell/core';
import { LastActive } from './active';
import { LastSeen } from './lastSeen';
import { linkHolder } from './linkLease';
import { NoticeTroubles } from './noticeTroubles';
import { TypedCodeUnavailableError, leaveAtRelay } from './typedCodes';

export const RELAY_ENV = 'ORDEWELL_RELAY_URL';

export type RelaySetting =
  | { url: string }
  /** Set, to something that is no relay's address. */
  | { problem: string }
  | undefined;

/**
 * The relay this daemon was started with. There is no default: none is run for
 * everyone yet, so a computer whose user named none connects to nothing.
 */
export function relaySetting(value: string | undefined): RelaySetting {
  if (!value?.trim()) return undefined;
  const url = value.trim();
  const problem = relayUrlProblem(url);
  // The reason alone: the value may hold a password, which is one of the reasons.
  return problem ? { problem: `${RELAY_ENV} is not a relay's address: ${problem}.` } : { url };
}

/** A phone was to be paired and there is no relay to pair it through. */
export class RelayNotSetError extends Error {}

export interface PhonesDeps {
  /** What the user set the relay to, undefined for nothing. */
  relay: string | undefined;
  store?: E2eStore;
  /** The invite or the list changed: the link looks at once rather than at its next look. */
  changed?: () => void;
  /** This computer's name, which the phone shows before it pairs; its host name unless a test names another. */
  computer?: () => string;
  /** How a sealed invite reaches the relay. */
  leave?: typeof leaveAtRelay;
}

/**
 * The computer's phones, as its own user manages them (ADR-0088). It works on
 * the files every daemon shares, so any of them answers, whichever holds the
 * link; the one that does sees the change there.
 */
export class Phones {
  private readonly relay: RelaySetting;
  private readonly store: E2eStore;
  private readonly changed: () => void;
  private readonly computer: () => string;
  private readonly leave: typeof leaveAtRelay;

  constructor({ relay, store = new E2eStore(), changed = () => undefined, computer = () => thisMachine().name, leave = leaveAtRelay }: PhonesDeps) {
    this.relay = relaySetting(relay);
    this.store = store;
    this.changed = changed;
    this.computer = computer;
    this.leave = leave;
  }

  list(): PhonesResponse {
    const { url, link, problem } = this.reach();
    const seen = new LastSeen(this.store.dir).all();
    const troubles = new NoticeTroubles(this.store.dir);
    return {
      relay: url ?? null,
      link,
      ...(problem ? { problem } : {}),
      phones: this.store.phones().map(({ id, name, pairedAt, push }) => {
        const lastSeen = seen.get(id);
        const notices = troubles.words(id, push !== undefined);
        return { id, name, pairedAt, ...(lastSeen === undefined ? {} : { lastSeen }), ...(notices === undefined ? {} : { notices }) };
      }),
    };
  }

  pair(): PairPhoneResponse {
    const { url, link, problem } = this.reach();
    if (url === undefined) throw new RelayNotSetError(problem ?? `No relay is set: set ${RELAY_ENV} to your relay's address and restart Ordewell.`);
    const pending = this.store.openPairing(nowSeconds());
    this.changed();
    const { id, expires } = pending;
    return { id, uri: encodePairingUri(this.invite(url, pending)), expires, link, ...(problem ? { problem } : {}) };
  }

  /**
   * The invite `id` as a code to type, once the relay holds it sealed under
   * that code (ADR-0088, "A typed code"). Undefined when the invite is over.
   */
  async typedCode(id: string): Promise<TypedCodeResponse | undefined> {
    const { url } = this.reach();
    const open = (): PendingPairing | undefined => {
      const pending = this.store.pendingPairing(nowSeconds());
      return pending?.id === id ? pending : undefined;
    };
    const pending = open();
    if (url === undefined || !pending) return undefined;
    const code = makeTypedCode();
    const sealed = await sealUnderCode(code, this.invite(url, pending));
    if (!sealed) throw new TypedCodeUnavailableError('No code to type: the relay\'s address is too long.');
    // It took a moment, in which whoever showed the invite may have ended it.
    if (!open()) return undefined;
    await this.leave(url, sealed);
    return { code, ...(url === OFFICIAL_RELAY_URL ? {} : { relay: url.replace(/^wss:\/\//, '') }) };
  }

  /** Ends the invite `id` before a phone takes it. False when there is no such invite left. */
  endInvite(id: string): boolean {
    const ended = this.store.consumePairing(id);
    if (ended) this.changed();
    return ended;
  }

  /** False when this computer holds no such phone. */
  remove(id: string): boolean {
    const removed = this.store.phones().some((phone) => phone.id === id) && this.store.removePhone(id);
    if (removed) {
      this.changed();
      new NoticeTroubles(this.store.dir).clear(id);
    }
    return removed;
  }

  /** Whether the phone `id` has handed over a push credential that is still good, as far as this computer knows, and whether notices reach it; undefined for no such phone. */
  push(id: string): PushHeldResponse | undefined {
    const phone = this.store.phones().find((listed) => listed.id === id);
    if (!phone) return undefined;
    const wait = phone.push === undefined ? undefined : new NoticeTroubles(this.store.dir).wait(id);
    return { held: phone.push !== undefined, ...(wait === undefined ? {} : { wait }) };
  }

  /** False when this computer holds no such phone. */
  setPush(id: string, credential: string): boolean {
    const kept = this.store.setPush(id, credential);
    if (kept) new NoticeTroubles(this.store.dir).over(id);
    return kept;
  }

  /** False when this computer holds no such phone. */
  dropPush(id: string): boolean {
    const dropped = this.store.dropPush(id);
    if (dropped) new NoticeTroubles(this.store.dir).clear(id);
    return dropped;
  }

  /** Whether phones have a relay to come through, this daemon's or another's: without one nothing is sent for them either. */
  hasRelay(): boolean {
    return this.reach().url !== undefined;
  }

  /** Somebody is using Ordewell at this computer. Nothing is written while it has no phone to keep quiet for. */
  noteActive(): void {
    if (this.store.phones().length > 0) new LastActive(this.store.dir).note(Date.now());
  }

  /** When somebody last did, as any daemon here heard; see {@link LastActive.at}. */
  lastActive(now: number): number | undefined {
    return new LastActive(this.store.dir).at(now);
  }

  private invite(url: string, { id, secret, expires }: PendingPairing): PairingInvite {
    const { relay, noise } = this.store.identity();
    return { relay: url, room: relay.public, noise: noise.public, pairing: id, secret, expires, name: displayName(this.computer()) };
  }

  /** The relay phones come through: the one the link's holder is on, which may have been started with another setting. */
  private reach(): { url?: string; link: RelayLinkState; problem?: string } {
    const holder = linkHolder(this.store.dir);
    if (holder) return { url: holder.relay, link: holder.link, problem: holder.problem };
    if (!this.relay) return { link: 'off' };
    return 'url' in this.relay ? { url: this.relay.url, link: 'off' } : { link: 'off', problem: this.relay.problem };
  }
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** `text` as a name the code may carry: what of it is allowed, cut between characters; undefined when nothing is left. */
function displayName(text: string): string | undefined {
  let name = '';
  for (const char of text.trim()) {
    if (!isDisplayName(char)) continue;
    if (!isDisplayName(name + char)) break;
    name += char;
  }
  return name || undefined;
}
