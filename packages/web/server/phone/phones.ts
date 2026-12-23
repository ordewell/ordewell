import { E2eStore, encodePairingUri, isDisplayName, relayUrlProblem, thisMachine, type PairPhoneResponse, type PhonesResponse, type RelayLinkState } from '@ordewell/core';
import { LastSeen } from './lastSeen';
import { linkHolder } from './linkLease';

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

  constructor({ relay, store = new E2eStore(), changed = () => undefined, computer = () => thisMachine().name }: PhonesDeps) {
    this.relay = relaySetting(relay);
    this.store = store;
    this.changed = changed;
    this.computer = computer;
  }

  list(): PhonesResponse {
    const { url, link, problem } = this.reach();
    const seen = new LastSeen(this.store.dir).all();
    return {
      relay: url ?? null,
      link,
      ...(problem ? { problem } : {}),
      phones: this.store.phones().map(({ id, name, pairedAt }) => {
        const lastSeen = seen.get(id);
        return { id, name, pairedAt, ...(lastSeen === undefined ? {} : { lastSeen }) };
      }),
    };
  }

  pair(): PairPhoneResponse {
    const { url, link, problem } = this.reach();
    if (url === undefined) throw new RelayNotSetError(problem ?? `No relay is set: set ${RELAY_ENV} to your relay's address and restart Ordewell.`);
    const { relay, noise } = this.store.identity();
    const { id, secret, expires } = this.store.openPairing(Math.floor(Date.now() / 1000));
    this.changed();
    const uri = encodePairingUri({ relay: url, room: relay.public, noise: noise.public, pairing: id, secret, expires, name: displayName(this.computer()) });
    return { id, uri, expires, link, ...(problem ? { problem } : {}) };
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
    if (removed) this.changed();
    return removed;
  }

  /** The relay phones come through: the one the link's holder is on, which may have been started with another setting. */
  private reach(): { url?: string; link: RelayLinkState; problem?: string } {
    const holder = linkHolder(this.store.dir);
    if (holder) return { url: holder.relay, link: holder.link, problem: holder.problem };
    if (!this.relay) return { link: 'off' };
    return 'url' in this.relay ? { url: this.relay.url, link: 'off' } : { link: 'off', problem: this.relay.problem };
  }
}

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
