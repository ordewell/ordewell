import { describeLoginStillBlocked, TERMINAL_UI_SIGN_IN, type RunnerSignIn, type SignInSyntax } from './signInHint';

/** How often the agent's own status command is asked while its login runs (ADR-0052). */
export const SIGN_IN_POLL_MS = 2_000;
/** Long enough for a browser OAuth or a device code, short enough to end a forgotten one. */
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

/** How a login's process ended: its exit code, a signal, or nothing when its terminal closed first. */
export type LoginEnd =
  | { kind: 'exited'; code: number }
  | { kind: 'signalled'; signal: string }
  | { kind: 'closed' };

/** A login process's exit as its end: a code, else a signal, else a terminal that closed with neither. */
export function loginEndOf(code: number | null | undefined | void, signal?: string | null): LoginEnd {
  if (typeof code === 'number') return { kind: 'exited', code };
  return signal ? { kind: 'signalled', signal } : { kind: 'closed' };
}

/** The recheck's verdict, with the ways in that word what still blocks it. */
export interface SignInVerdict {
  state: 'signed-in' | 'signed-out' | 'unknown';
  signIn?: RunnerSignIn;
}

/**
 * How a sign-in wait ended. Only `signed-in` is a sign-in; every other outcome
 * is a failure the host shows, worded by {@link describeSignInOutcome}.
 */
export type SignInOutcome =
  | { kind: 'signed-in' }
  /** The login exited 0 and the recheck still finds the agent blocked. */
  | { kind: 'still-signed-out'; signIn?: RunnerSignIn }
  /** The login exited 0 and nothing can say whether the agent is signed in. */
  | { kind: 'unconfirmed' }
  /** The login exited 0 and the recheck got no answer. */
  | { kind: 'unchecked' }
  | { kind: 'exited'; code: number }
  | { kind: 'signalled'; signal: string }
  | { kind: 'closed' }
  | { kind: 'timed-out' }
  | { kind: 'cancelled' };

/** What one host hands the wait: its login's end, the agent's own checks, and the clock. */
export interface SignInWaitPort {
  /** Settles when the login's process ends or its terminal closes. A rejection is the host's failure, not an outcome. */
  ended: Promise<LoginEnd>;
  /**
   * The login's end where the host learns it only by asking (VS Code's status
   * file, read since a held-open wrapper sets no exit status): asked before
   * every look.
   */
  hasEnded?(): LoginEnd | undefined;
  /**
   * The agent's own status command, for an agent that has one: asked while the
   * login runs and once more after a login that did not exit 0. A failed ask
   * is no answer. Absent for an agent no poll can confirm.
   */
  signedIn?(): Promise<boolean>;
  /** False where the login holds the host's own terminal, so the status command is asked only once it ends. */
  pollWhileRunning?: boolean;
  /**
   * Asked once when the login exits 0 (`recheckRunnerSignIn`): forgets what
   * was recorded and asks the agent again. A failed or cancelled login is never
   * rechecked, so its blocker stays.
   */
  recheck(): Promise<SignInVerdict | undefined>;
  pollMs?: number;
  /** The login's time limit; `Infinity` where the person at the terminal ends it. */
  timeoutMs?: number;
  /** Awaited between looks; injectable so a test never waits real seconds. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock the time limit is measured against; injectable with `sleep`. */
  now?: () => number;
  /** Ends the wait at once as cancelled: the surface that started the login is gone. */
  signal?: AbortSignal;
}

const wait = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const stop = (): void => { clearTimeout(timer); resolve(); };
  // Each tick takes its listener back, so a five-minute wait never piles them up.
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});

/** An ask of the agent, settled by its answer, a cancel or the wait's limit, whichever comes first. */
type Ask = <T>(answer: Promise<T>) => Promise<{ answer: T } | 'cancelled' | 'timed-out'>;

/**
 * Waits for one login until the agent says it is signed in, the login ends,
 * the time limit passes or the caller cancels (ADR-0052). While it runs, the
 * agent's status command is asked every two seconds; a failed ask is no
 * answer, and the next look asks again. Once it ends, an exit 0 is rechecked
 * and that answer is the outcome; any other end keeps the blocker, unless the
 * status command now says signed in. Never signed in on an exit code alone.
 */
export async function waitForSignIn(port: SignInWaitPort): Promise<SignInOutcome> {
  const now = port.now ?? Date.now;
  const pollMs = port.pollMs ?? SIGN_IN_POLL_MS;
  const deadline = now() + (port.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
  const polls = port.signedIn !== undefined && port.pollWhileRunning !== false;
  // Only a look, an asked end or a limit needs a tick; a login the person ends is waited for.
  const ticks = polls || port.hasEnded !== undefined || Number.isFinite(deadline);
  const done = new AbortController();
  const sleep = port.sleep ?? ((ms: number) => wait(ms, done.signal));
  const cancelled = abortOf(port.signal);
  // The limit also ends an ask that never answers; the injected clock ends the rest between looks.
  const expired: Promise<'timed-out'> = Number.isFinite(deadline)
    ? wait(Math.max(0, deadline - now()), done.signal).then(() => 'timed-out' as const)
    : new Promise(() => {});
  const ended = port.ended.then((end) => ({ end }));
  // An end that fails after the wait is over is the host's to report, not an unhandled rejection.
  ended.catch(() => undefined);
  // An injected clock moves only in `sleep`: past the limit, no new look starts.
  const overdue = (): boolean => now() >= deadline;
  // A status check or recheck that never answers must not hold the wait past a cancel or its limit.
  const ask: Ask = (answer) =>
    Promise.race([answer.then((value) => ({ answer: value })), cancelled, expired]);
  try {
    for (;;) {
      if (port.signal?.aborted) return { kind: 'cancelled' };
      const asked = port.hasEnded?.();
      if (asked) return await afterEnd(port, asked, ask, overdue);
      if (overdue()) return { kind: 'timed-out' };
      const next = await Promise.race([
        ended,
        cancelled,
        ...(ticks ? [sleep(pollMs).then(() => 'tick' as const)] : []),
      ]);
      if (next === 'cancelled' || port.signal?.aborted) return { kind: 'cancelled' };
      if (next !== 'tick') return await afterEnd(port, next.end, ask, overdue);
      if (port.hasEnded?.()) continue;
      if (!polls) continue;
      if (overdue()) return { kind: 'timed-out' };
      const look = await ask(signedIn(port));
      if (look === 'cancelled' || look === 'timed-out') return { kind: look };
      if (look.answer) return { kind: 'signed-in' };
    }
  } finally {
    done.abort();
  }
}

/**
 * The outcome of a login that has ended: a recheck for an exit 0, one last
 * look for any other end. A cancel while either is pending ends it cancelled;
 * the limit passing means it got no answer. At the limit no last look starts,
 * and the wait has timed out.
 */
async function afterEnd(port: SignInWaitPort, end: LoginEnd, ask: Ask, overdue: () => boolean): Promise<SignInOutcome> {
  if (end.kind === 'exited' && end.code === 0) {
    const asked = await ask(port.recheck().catch(() => undefined));
    if (asked === 'cancelled') return { kind: 'cancelled' };
    const verdict = asked === 'timed-out' ? undefined : asked.answer;
    if (verdict?.state === 'signed-in') return { kind: 'signed-in' };
    if (verdict?.state === 'signed-out') return { kind: 'still-signed-out', ...(verdict.signIn ? { signIn: verdict.signIn } : {}) };
    return verdict?.state === 'unknown' ? { kind: 'unconfirmed' } : { kind: 'unchecked' };
  }
  if (port.signedIn && overdue()) return { kind: 'timed-out' };
  // The exit code is not the agent's verdict either way: its status command may already say signed in.
  const look = await ask(signedIn(port));
  if (look === 'cancelled') return { kind: 'cancelled' };
  if (look !== 'timed-out' && look.answer) return { kind: 'signed-in' };
  return end;
}

/** Settles as `cancelled` once `signal` aborts; never, without one. */
function abortOf(signal: AbortSignal | undefined): Promise<'cancelled'> {
  return new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve('cancelled');
    else signal.addEventListener('abort', () => resolve('cancelled'), { once: true });
  });
}

/** A failed status probe is no answer: the next look asks again. */
async function signedIn(port: SignInWaitPort): Promise<boolean> {
  try {
    return (await port.signedIn?.()) === true;
  } catch {
    return false;
  }
}

/** Who a sign-in outcome is about, and how the surface showing it spells its ways in. */
export interface SignInWords {
  runner: string;
  label: string;
  /** The terminal UI's `/login` unless the surface has buttons or no login of its own. */
  syntax?: SignInSyntax;
}

/**
 * What every host says about a sign-in wait's outcome: one set of words, so
 * desktop, VS Code and the terminal UI never tell the same end apart. Each host
 * renders it its own way: a notice, a row, a dialog.
 */
export function describeSignInOutcome(outcome: SignInOutcome, { runner, label, syntax = TERMINAL_UI_SIGN_IN }: SignInWords): string {
  const way = syntax.login(runner);
  const again = way ? ` Try again with ${way}.` : '';
  switch (outcome.kind) {
    case 'signed-in': return `${label} is signed in.`;
    case 'still-signed-out': return describeLoginStillBlocked(label, outcome.signIn, syntax);
    case 'unconfirmed': return `The login finished, but ${label} cannot say whether it is signed in. Send again to try it.`;
    case 'unchecked': return `The login finished, but Ordewell could not ask whether ${label} is signed in. Send again to try it.`;
    case 'exited': return `The ${label} login exited with code ${outcome.code}.${again}`;
    case 'signalled': return `The ${label} login stopped on ${outcome.signal}.${again}`;
    case 'closed': return 'The terminal closed before sign-in finished.';
    case 'timed-out': return 'Sign-in did not finish in time.';
    case 'cancelled': return 'The sign-in was cancelled.';
  }
}
