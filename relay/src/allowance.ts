import type { Flow, Rate } from './limits';

/**
 * What is left of a {@link Rate} at a time in milliseconds. Plain data, so it
 * goes into a socket's attachment and the room's record: a room that sleeps
 * between two bursts must not wake with a full one.
 */
export interface Bucket {
  left: number;
  at: number;
}

export interface FlowBuckets {
  frames: Bucket;
  bytes: Bucket;
}

export const bucket = (left: number, now: number): Bucket => ({ left, at: now });

export const flowBuckets = (flow: Flow, now: number): FlowBuckets => ({
  frames: bucket(flow.frames.burst, now), bytes: bucket(flow.bytes.burst, now),
});

/** Whether `amount` could be taken now. Takes nothing. */
export function has(from: Bucket, rate: Rate, amount: number, now: number): boolean {
  from.left = Math.min(rate.burst, from.left + (Math.max(0, now - from.at) / 1000) * rate.perSecond);
  from.at = now;
  return from.left >= amount;
}

/** Takes `amount`, or nothing and says false when less than that is left. */
export function take(from: Bucket, rate: Rate, amount: number, now: number): boolean {
  if (!has(from, rate, amount, now)) return false;
  from.left -= amount;
  return true;
}

/** When nothing is missing any more, so that there is nothing to remember. */
export const wholeAt = ({ left, at }: Bucket, rate: Rate): number => at + ((rate.burst - left) / rate.perSecond) * 1000;

/** Seconds until one more fits, of a bucket that was just asked for one. */
export const secondsUntilOne = ({ left }: Bucket, rate: Rate): number => Math.max(1, Math.ceil((1 - left) / rate.perSecond));

/** Takes one frame of `size` bytes. Says which ran out, if one did. */
export function takeFrame(from: FlowBuckets, flow: Flow, size: number, now: number): 'frames' | 'bytes' | undefined {
  if (!take(from.frames, flow.frames, 1, now)) return 'frames';
  return take(from.bytes, flow.bytes, size, now) ? undefined : 'bytes';
}
