/**
 * The relay's own counts (ADR-0088): what happened and why, and nothing about
 * who. No key, room, address, size or content is ever given to this module, so
 * none can reach Analytics Engine, which keeps a row for three months.
 * `scripts/counts.mjs` reads them.
 */

/** Why a connect was refused. Also sent to the client, in {@link REFUSAL_HEADER}. */
export type Refusal =
  | 'not-found' | 'no-upgrade' | 'bad-header' | 'stale' | 'bad-signature' | 'replayed'
  /** The computer has a list and this phone is not on it: it was removed, or its code was used. The one 403. */
  | 'not-allowed'
  /** The relay knows no list for this room: its computer has not been here, or not for a long time. */
  | 'no-room'
  | 'address-limit' | 'key-limit' | 'socket-limit'
  | 'stopped' | 'limit-reached' | 'unavailable';

/** Why the relay closed a socket that broke a rule. */
export type Cut = 'frames' | 'bytes' | 'address-frames' | 'new-phones' | 'too-big' | 'bad-frame' | 'ignored-close' | 'stopped';

export type Count =
  | ['connect', 'computer' | 'phone']
  | ['refused', Refusal]
  | ['cut', Cut]
  /** A room's record was first stored, or was forgotten. */
  | ['room', 'stored' | 'forgotten'];

/** Set on every refusal of the relay's own, so a client can tell it from an answer Cloudflare gave in its place. */
export const REFUSAL_HEADER = 'Ordewell-Relay-Refusal';

export function count(env: Env, ...[what, why]: Count): void {
  env.COUNTS?.writeDataPoint({ indexes: [what], blobs: [what, why], doubles: [1] });
}
