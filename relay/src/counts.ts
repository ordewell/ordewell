/**
 * The relay's own counts (ADR-0088): what happened and why, and nothing about
 * who. No key, room, address, size or content is ever given to this module, so
 * none can reach Analytics Engine, which keeps a row for three months.
 * `scripts/counts.mjs` reads them.
 */

import type { AppleReason } from './apple';

/** Why a connect, or a request about a typed code or push, was refused. Also sent to the client, in {@link REFUSAL_HEADER}. */
export type Refusal =
  | 'not-found' | 'no-upgrade' | 'bad-header' | 'stale' | 'bad-signature' | 'replayed'
  /** The computer has a list and this phone is not on it: it was removed, or its code was used. The one 403. */
  | 'not-allowed'
  /** The relay knows no list for this room: its computer has not been here, or not for a long time. */
  | 'no-room'
  | 'address-limit' | 'key-limit' | 'socket-limit'
  /** This address, or this computer's room, has used up its part of the day. */
  | 'day-limit'
  /** The relay has used up what it takes in a day, and leaves the rest to who is connected and to the website. */
  | 'day-full'
  // Of a typed code (`/v1/code`):
  | 'bad-body'
  /** Nothing waits under that address: a wrong code, one that has expired, and one never made are the same. */
  | 'no-code'
  | 'code-taken'
  /** Everybody together left, or asked for, as many as the relay takes for now. */
  | 'code-limit'
  // Of push (`/v1/push/...`):
  | 'too-large'
  /** The relay holds no such credential, or it is another computer's, or Apple says its phone is gone. */
  | 'no-credential'
  /** This credential was used as often as one may be for now, or Apple says so of its phone. */
  | 'push-limit'
  /** The owner set no Apple key, or none for this kind of device token, or switched push off. */
  | 'push-off'
  /** Apple refused for a reason that is not the phone's, or did not answer. */
  | 'apple'
  | 'stopped' | 'limit-reached' | 'unavailable';

/** A refusal on its way to the front Worker, which answers it. */
export interface Refused {
  refused: Refusal;
  /** Seconds to wait, where it is not what this refusal always says. */
  retryAfter?: number;
  detail?: string;
}

/** Why the relay closed a socket that broke a rule. */
export type Cut = 'frames' | 'bytes' | 'address-frames' | 'day' | 'new-phones' | 'too-big' | 'bad-frame' | 'ignored-close' | 'stopped';

export type Count =
  | ['connect', 'computer' | 'phone']
  | ['refused', Refusal]
  | ['cut', Cut]
  /** A sealed invite was left by a computer, or taken by a phone. */
  | ['code', 'left' | 'taken']
  | ['push', 'registered' | 'unregistered']
  /** What Apple said to a notice: `Taken`, or its own word for why not. */
  | ['apple', AppleReason]
  /** A room's record was first stored, or was forgotten. */
  | ['room', 'stored' | 'forgotten'];

/** Set on every refusal of the relay's own, so a client can tell it from an answer Cloudflare gave in its place. */
export const REFUSAL_HEADER = 'Ordewell-Relay-Refusal';

export function count(env: Env, ...[what, why]: Count): void {
  env.COUNTS?.writeDataPoint({ indexes: [what], blobs: [what, why], doubles: [1] });
}
