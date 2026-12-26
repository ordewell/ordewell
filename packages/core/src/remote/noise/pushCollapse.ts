import { createHmac } from 'node:crypto';
import { toBase64url } from '../relay/codec';
import { hkdf } from './crypto';

const LABEL = 'ordewell-push-collapse/1';

/** One thing a phone is told of: its relay key, the session, and what waits there. */
export interface PushWait {
  phone: string;
  session: string;
  /** `any` from a computer that keeps one notice for each session; an older one names what waits. */
  wait: string;
}

/**
 * The id a notice carries so that a repeat replaces the last one on the phone
 * (ADR-0088, "Push"). The relay and Apple both read it, and a session's or a
 * task's id would tell them what the notice is about, so it is a keyed hash:
 * the same from every daemon and after a restart, since the key comes from the
 * computer's Noise key, and another for each phone.
 */
export function pushCollapse(computerNoise: Uint8Array, { phone, session, wait }: PushWait): string {
  const [key] = hkdf(Buffer.from(LABEL), computerNoise, 2);
  return toBase64url(createHmac('sha256', key).update([phone, session, wait].join('\n')).digest().subarray(0, 16));
}
