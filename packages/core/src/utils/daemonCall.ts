import http from 'node:http';

/**
 * A call to the local daemon whose connection went before the answer. Node keeps a connection open after a call and
 * sends the next one on it. A daemon too busy to read that one before the
 * connection's idle limit passes ends the connection with the call unread, and
 * nothing tells it from a call that was reset half done. So
 * a call that changes something always goes on a connection of its own, and
 * only one that may be made twice shares one.
 */

/** A connection for this one call, closed with it. `timeout: 0`: only the call's own bound ends it, not an agent's. */
export const ownConnection = new http.Agent({ keepAlive: false, timeout: 0 });

/** The connection stood and broke: the call may be anywhere between unread and done. */
export function isDroppedConnection(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ECONNRESET' || code === 'EPIPE';
}

/** What is known of a call that got no answer: it never reached the daemon, or it did and may have been carried out. */
export type LostKind = 'not-made' | 'unanswered';

const WORDS: Record<'reset' | 'timeout', string> = {
  reset: 'The connection to Ordewell\'s background service broke before it answered',
  timeout: 'Ordewell\'s background service took too long to answer',
};

/** An error from before the connection stood, so no byte of the call was sent. */
export function lostKindOf(error: unknown): LostKind {
  const { syscall, code } = (error ?? {}) as { syscall?: unknown; code?: unknown };
  if (syscall === 'connect' || code === 'ECONNREFUSED') return 'not-made';
  return /\bconnect E[A-Z]+|ECONNREFUSED/.test(error instanceof Error ? error.message : String(error)) ? 'not-made' : 'unanswered';
}

/**
 * The one sentence a person reads of a lost call: what happened, whether it
 * was done, and what to do. The system's own error goes to the log instead.
 * `read`: the call only asked for something, so nothing can have changed.
 */
export function describeLostCall({ kind, timedOut = false, read }: { kind: LostKind; timedOut?: boolean; read: boolean }): string {
  if (kind === 'not-made') return 'Ordewell\'s background service is not running, so nothing was done. Try again in a moment.';
  const what = WORDS[timedOut ? 'timeout' : 'reset'];
  return read
    ? `${what}. Nothing was changed: try again in a moment.`
    : `${what}, so this may or may not have been done. Check before you do it again.`;
}
