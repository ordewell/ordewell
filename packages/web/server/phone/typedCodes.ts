import { RELAY_PATHS, type SealedInvite } from '@ordewell/core';
import { askedWait, minutesWords } from './relayConnection';

/** Long enough for a slow connection; the QR code is on the screen meanwhile. */
const ANSWER_MS = 8_000;

/** There is no code to type this time, and why, in words to show. The QR code works without one. */
export class TypedCodeUnavailableError extends Error {}

/**
 * Leaves a sealed invite at the relay (ADR-0088, "A typed code"). A relay from
 * before typed codes answers 404 as for any path it does not know, and the zone
 * in front of one may answer 403: neither is a fault.
 */
export async function leaveAtRelay(relay: string, { address, sealed }: SealedInvite): Promise<void> {
  const why = (reason: string): TypedCodeUnavailableError => new TypedCodeUnavailableError(`No code to type: ${reason}`);
  let status: number;
  let asked: number | undefined;
  try {
    const response = await fetch(`${relay.replace(/^ws/, 'http')}${RELAY_PATHS.code}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'code.leave', address, sealed }),
      redirect: 'manual', signal: AbortSignal.timeout(ANSWER_MS),
    });
    status = response.status;
    asked = askedWait(response.headers.get('retry-after'));
    await response.body?.cancel();
  } catch {
    // What it was is the network's word, never shown or logged.
    throw why('the relay did not answer.');
  }
  if (status === 204) return;
  if (status === 429) throw why(`the relay takes no more for now. Try again in ${minutesWords(asked ?? 0)}.`);
  throw why(status >= 500 ? 'the relay did not answer.' : 'this relay does not offer them yet.');
}
