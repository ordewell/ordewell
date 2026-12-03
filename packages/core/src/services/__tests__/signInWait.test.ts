import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEADLESS_CLI_SIGN_IN } from '../signInHint';
import { describeSignInOutcome, loginEndOf, waitForSignIn, type LoginEnd, type SignInWaitPort } from '../signInWait';

/**
 * The one sign-in wait every host runs (ADR-0052): the login's terminal, the
 * agent's own status command and the clock are its port, so each case answers
 * with fakes and never waits a real second.
 */

/** A login whose end the case decides, and a clock that moves only when the wait sleeps. */
function fakeLogin() {
  let clock = 0;
  let finish: (end: LoginEnd) => void = () => {};
  const ended = new Promise<LoginEnd>((resolve) => { finish = resolve; });
  const sleeps: number[] = [];
  return {
    ended,
    end: (end: LoginEnd) => finish(end),
    sleeps,
    clock: {
      now: () => clock,
      sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
    },
  };
}

/** A status command that answers each look in turn, then repeats its last answer. */
function fakeProbe(...answers: Array<boolean | Error>) {
  const looks: number[] = [];
  return {
    looks,
    signedIn: async (): Promise<boolean> => {
      looks.push(looks.length + 1);
      const answer = answers[Math.min(looks.length, answers.length) - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const noRecheck: SignInWaitPort['recheck'] = async () => { throw new Error('no recheck expected'); };

/** Lets every pending promise step run, without waiting on any clock. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** An ask that never answers: a hung status command or daemon. */
const hang = <T>(): Promise<T> => new Promise<T>(() => {});

/** A wait's outcome once it settles, read without awaiting one that never does. */
function settled<T>(waiting: Promise<T>): { outcome?: T } {
  const box: { outcome?: T } = {};
  void waiting.then((outcome) => { box.outcome = outcome; });
  return box;
}

describe('waitForSignIn', () => {
  it('ends signed in on the first check that says so, two seconds in', async () => {
    const login = fakeLogin();
    const probe = fakeProbe(true);

    const outcome = await waitForSignIn({ ended: login.ended, signedIn: probe.signedIn, recheck: noRecheck, ...login.clock });

    expect(outcome).toEqual({ kind: 'signed-in' });
    expect(probe.looks).toHaveLength(1);
    expect(login.sleeps).toEqual([2_000]);
  });

  // VS Code used to give up at the first failed check while desktop asked again.
  it('asks again after a check that says no and one that fails, and ends signed in when one says so', async () => {
    const login = fakeLogin();
    const probe = fakeProbe(false, new Error('status command timed out'), true);

    const outcome = await waitForSignIn({ ended: login.ended, signedIn: probe.signedIn, recheck: noRecheck, ...login.clock });

    expect(outcome).toEqual({ kind: 'signed-in' });
    expect(probe.looks).toHaveLength(3);
    expect(login.sleeps).toEqual([2_000, 2_000, 2_000]);
  });

  it('times out after five minutes of checks that never say signed in, and never rechecks', async () => {
    const login = fakeLogin();
    const probe = fakeProbe(false);

    const outcome = await waitForSignIn({ ended: login.ended, signedIn: probe.signedIn, recheck: noRecheck, ...login.clock });

    expect(outcome).toEqual({ kind: 'timed-out' });
    // One look every two seconds until the limit; a look at the limit itself would have no time to answer.
    expect(probe.looks).toHaveLength(149);
    expect(login.clock.now()).toBe(300_000);
  });

  it('ends cancelled the moment its caller aborts, asking nothing more', async () => {
    const login = fakeLogin();
    const cancel = new AbortController();
    const probe = fakeProbe(false);
    // The person closes the dialog while the second look is pending.
    const signedIn = async () => {
      if (probe.looks.length === 1) cancel.abort();
      return probe.signedIn();
    };

    const outcome = await waitForSignIn({ ended: login.ended, signedIn, recheck: noRecheck, signal: cancel.signal, ...login.clock });

    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(probe.looks).toHaveLength(2);
  });

  it('ends cancelled while it sleeps, without waiting out the sleep', async () => {
    const cancel = new AbortController();
    const never = new Promise<LoginEnd>(() => {});

    const waiting = waitForSignIn({ ended: never, signedIn: async () => false, recheck: noRecheck, signal: cancel.signal, sleep: () => new Promise(() => {}) });
    cancel.abort();

    await expect(waiting).resolves.toEqual({ kind: 'cancelled' });
  });

  // #170 F1: a status command that never answers held the wait past its abort.
  it('ends cancelled while a status check that never answers is pending', async () => {
    const cancel = new AbortController();
    let looks = 0;
    const signedIn = () => { looks += 1; return hang<boolean>(); };

    const waiting = settled(waitForSignIn({ ended: hang(), signedIn, recheck: noRecheck, signal: cancel.signal, sleep: async () => {} }));
    await flush();
    expect(looks).toBe(1);
    cancel.abort();
    await flush();

    expect(waiting.outcome).toEqual({ kind: 'cancelled' });
  });

  // #170 F1: an exit 0's recheck that never answers held the wait past its abort.
  it('ends cancelled while the recheck of a login that exited 0 is pending', async () => {
    const cancel = new AbortController();
    let rechecks = 0;
    const recheck = () => { rechecks += 1; return hang<undefined>(); };

    const waiting = settled(waitForSignIn({ ended: Promise.resolve({ kind: 'exited', code: 0 }), recheck, signal: cancel.signal, sleep: hang }));
    await flush();
    expect(rechecks).toBe(1);
    cancel.abort();
    await flush();

    expect(waiting.outcome).toEqual({ kind: 'cancelled' });
  });

  // #170 round 2 F1: the injected clock reached the limit, then a status check that never answers held the wait.
  it('times out on the injected clock without starting a status check past its limit', async () => {
    let t = 0;
    let looks = 0;
    const signedIn = () => { looks += 1; return hang<boolean>(); };
    const sleep = async (ms: number) => { t += ms; };

    const waiting = settled(waitForSignIn({ ended: hang(), now: () => t, timeoutMs: 10, pollMs: 10, sleep, signedIn, recheck: async () => undefined }));
    await flush();

    expect(waiting.outcome).toEqual({ kind: 'timed-out' });
    expect(looks).toBe(0);
  });

  it('ends cancelled for a caller that had already aborted, asking nothing', async () => {
    const cancel = new AbortController();
    cancel.abort();
    const login = fakeLogin();
    const probe = fakeProbe(true);
    let asks = 0;
    const hasEnded = () => { asks += 1; return undefined; };

    const outcome = await waitForSignIn({ ended: login.ended, hasEnded, signedIn: probe.signedIn, recheck: noRecheck, signal: cancel.signal, ...login.clock });

    expect(outcome).toEqual({ kind: 'cancelled' });
    expect({ asks, looks: probe.looks.length, sleeps: login.sleeps.length }).toEqual({ asks: 0, looks: 0, sleeps: 0 });
  });

  // An agent with no status command: only its login's end or the limit can end the wait.
  it('times out at its limit a login with no status command, whose end it can only ask about', async () => {
    const login = fakeLogin();

    const outcome = await waitForSignIn({ ended: login.ended, hasEnded: () => undefined, recheck: noRecheck, timeoutMs: 6_000, ...login.clock });

    expect(outcome).toEqual({ kind: 'timed-out' });
    expect(login.sleeps).toEqual([2_000, 2_000, 2_000]);
  });

  describe('when the login ends', () => {
    const cline = { runner: 'cline', label: 'Cline', login: ['cline', 'auth'], needsKey: true as const };

    // ADR-0052, #46 F7: an exit 0 is no sign-in; only the recheck's fresh answer is.
    it.each([
      [{ state: 'signed-in' as const }, { kind: 'signed-in' }],
      [{ state: 'signed-out' as const, signIn: cline }, { kind: 'still-signed-out', signIn: cline }],
      [{ state: 'unknown' as const }, { kind: 'unconfirmed' }],
      [undefined, { kind: 'unchecked' }],
      [new Error('daemon gone'), { kind: 'unchecked' }],
    ])('rechecks a login that exits 0, at once, and its answer %j is the outcome', async (answer, outcome) => {
      const login = fakeLogin();
      const probe = fakeProbe(false);
      let rechecks = 0;
      const recheck = async () => {
        rechecks += 1;
        if (answer instanceof Error) throw answer;
        return answer;
      };
      login.end({ kind: 'exited', code: 0 });

      await expect(waitForSignIn({ ended: login.ended, signedIn: probe.signedIn, recheck, sleep: () => new Promise(() => {}) })).resolves.toEqual(outcome);

      expect(rechecks).toBe(1);
      expect(probe.looks).toHaveLength(0);
    });

    it('claims no ways in for a login still blocked when the recheck names none', async () => {
      const recheck = async () => ({ state: 'signed-out' as const });

      const outcome = await waitForSignIn({ ended: Promise.resolve({ kind: 'exited', code: 0 }), recheck, sleep: hang });

      expect(outcome).toStrictEqual({ kind: 'still-signed-out' });
    });

    // A failed or cancelled login is no recheck, so its blocker stays; the
    // agent's own status command still has the last word on it.
    it.each([
      [{ kind: 'exited', code: 130 } as const, { kind: 'exited', code: 130 }],
      [{ kind: 'signalled', signal: 'SIGINT' } as const, { kind: 'signalled', signal: 'SIGINT' }],
      [{ kind: 'closed' } as const, { kind: 'closed' }],
    ])('never rechecks a login that ends %j, and asks its status command once more', async (end, outcome) => {
      const login = fakeLogin();
      const probe = fakeProbe(false);
      login.end(end);

      await expect(waitForSignIn({ ended: login.ended, signedIn: probe.signedIn, recheck: noRecheck, ...login.clock })).resolves.toEqual(outcome);

      expect(probe.looks).toHaveLength(1);
    });

    it('believes a status command that says signed in after a login that exited non-zero', async () => {
      const login = fakeLogin();
      login.end({ kind: 'exited', code: 1 });

      await expect(waitForSignIn({ ended: login.ended, signedIn: async () => true, recheck: noRecheck, ...login.clock })).resolves.toEqual({ kind: 'signed-in' });
    });

    it('ends cancelled while the last status check of a failed login is pending', async () => {
      const cancel = new AbortController();
      let looks = 0;
      const signedIn = () => { looks += 1; return hang<boolean>(); };

      const waiting = settled(waitForSignIn({ ended: Promise.resolve({ kind: 'exited', code: 1 }), signedIn, recheck: noRecheck, signal: cancel.signal, sleep: hang }));
      await flush();
      expect(looks).toBe(1);
      cancel.abort();
      await flush();

      expect(waiting.outcome).toEqual({ kind: 'cancelled' });
    });

    it('reads an end the host can only be asked about (a status file) before every look', async () => {
      const login = fakeLogin();
      const probe = fakeProbe(false);
      const exit = () => (login.sleeps.length >= 2 ? { kind: 'exited', code: 3 } as const : undefined);

      const outcome = await waitForSignIn({ ended: login.ended, hasEnded: exit, signedIn: probe.signedIn, recheck: noRecheck, ...login.clock });

      expect(outcome).toEqual({ kind: 'exited', code: 3 });
      // One look while it ran, one after it ended.
      expect(probe.looks).toHaveLength(2);
    });

    // The terminal UI's login holds the terminal itself: nothing is asked
    // while it runs, and the person at it, not a clock, ends it.
    it('asks nothing while a login that holds the terminal runs, and waits for it without a limit', async () => {
      const login = fakeLogin();
      const probe = fakeProbe(true);
      const waiting = waitForSignIn({ ended: login.ended, signedIn: probe.signedIn, pollWhileRunning: false, timeoutMs: Infinity, recheck: noRecheck, ...login.clock });
      await flush();
      expect(probe.looks).toHaveLength(0);

      login.end({ kind: 'exited', code: 1 });

      await expect(waiting).resolves.toEqual({ kind: 'signed-in' });
      expect(login.sleeps).toEqual([]);
    });
  });
});

describe('waitForSignIn on the real timer', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('asks every two seconds of the clock, and leaves no timer behind once the login ends', async () => {
    vi.useFakeTimers();
    const login = fakeLogin();
    const probe = fakeProbe(false);
    const waiting = waitForSignIn({ ended: login.ended, signedIn: probe.signedIn, recheck: noRecheck });

    await vi.advanceTimersByTimeAsync(4_000);
    expect(probe.looks).toHaveLength(2);
    login.end({ kind: 'closed' });

    await expect(waiting).resolves.toEqual({ kind: 'closed' });
    expect(vi.getTimerCount()).toBe(0);
  });

  // #170 F1: a status check started before the limit outlived it.
  it('times out at its limit while a status check that never answers is pending', async () => {
    vi.useFakeTimers();
    let looks = 0;
    const signedIn = () => { looks += 1; return hang<boolean>(); };
    const waiting = settled(waitForSignIn({ ended: hang(), signedIn, recheck: noRecheck, timeoutMs: 10_000 }));

    await vi.advanceTimersByTimeAsync(2_000);
    expect(looks).toBe(1);
    await vi.advanceTimersByTimeAsync(8_000);

    expect(waiting.outcome).toEqual({ kind: 'timed-out' });
    expect(vi.getTimerCount()).toBe(0);
  });

  // The same sleep reached the limit and ended the login: the last look then started past it and hung.
  it('times out on the injected clock without a last status check when the login ends at its limit', async () => {
    vi.useFakeTimers();
    let time = 0;
    let checks = 0;
    let finish: (end: LoginEnd) => void = () => {};
    const ended = new Promise<LoginEnd>((resolve) => { finish = resolve; });
    const sleep = async (ms: number) => { time += ms; finish({ kind: 'exited', code: 1 }); };
    const signedIn = () => { checks += 1; return hang<boolean>(); };

    const waiting = settled(waitForSignIn({ ended, now: () => time, sleep, timeoutMs: 10_000, pollMs: 10_000, signedIn, recheck: noRecheck }));
    await flush();

    expect({ time, checks, outcome: waiting.outcome }).toEqual({ time: 10_000, checks: 0, outcome: { kind: 'timed-out' } });
  });

  // The login ended in time, so its own end is the outcome, not the limit its last check ran into.
  it('keeps the login\'s end once the limit passes while its last status check is pending', async () => {
    vi.useFakeTimers();
    const waiting = settled(waitForSignIn({ ended: Promise.resolve({ kind: 'exited', code: 1 }), signedIn: () => hang(), recheck: noRecheck, timeoutMs: 10_000 }));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(waiting.outcome).toEqual({ kind: 'exited', code: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says the recheck got no answer once the limit passes while it is pending', async () => {
    vi.useFakeTimers();
    const waiting = settled(waitForSignIn({ ended: Promise.resolve({ kind: 'exited', code: 0 }), recheck: () => hang(), timeoutMs: 10_000 }));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(waiting.outcome).toEqual({ kind: 'unchecked' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('describeSignInOutcome, the words every host shows', () => {
  const cursor = { runner: 'cursor-agent', label: 'Cursor' };
  const cline = { runner: 'cline', label: 'Cline', login: ['cline', 'auth'], needsKey: true as const };

  it.each([
    [{ kind: 'signed-in' }, 'Cursor is signed in.'],
    [{ kind: 'still-signed-out' }, 'Cursor still reports not logged in.'],
    [{ kind: 'unconfirmed' }, 'The login finished, but Cursor cannot say whether it is signed in. Send again to try it.'],
    [{ kind: 'unchecked' }, 'The login finished, but Ordewell could not ask whether Cursor is signed in. Send again to try it.'],
    [{ kind: 'exited', code: 1 }, 'The Cursor login exited with code 1. Try again with /login cursor-agent.'],
    [{ kind: 'signalled', signal: 'SIGINT' }, 'The Cursor login stopped on SIGINT. Try again with /login cursor-agent.'],
    [{ kind: 'closed' }, 'The terminal closed before sign-in finished.'],
    [{ kind: 'timed-out' }, 'Sign-in did not finish in time.'],
    [{ kind: 'cancelled' }, 'The sign-in was cancelled.'],
  ] as const)('words %j in the terminal UI\'s syntax by default', (outcome, words) => {
    expect(describeSignInOutcome(outcome, cursor)).toBe(words);
  });

  it('words the way to try again in the surface\'s own syntax, and leaves it out where the surface has none', () => {
    const buttons = { login: () => 'the Log in button', chooseKey: () => 'the Set API key… button' };
    expect(describeSignInOutcome({ kind: 'exited', code: 1 }, { ...cursor, syntax: buttons })).toBe('The Cursor login exited with code 1. Try again with the Log in button.');
    expect(describeSignInOutcome({ kind: 'exited', code: 1 }, { ...cursor, syntax: HEADLESS_CLI_SIGN_IN })).toBe('The Cursor login exited with code 1.');
  });

  it('says a setup that left no key is what Ordewell lacks, never that the agent refused', () => {
    expect(describeSignInOutcome({ kind: 'still-signed-out', signIn: cline }, { runner: 'cline', label: 'Cline' })).toBe(
      'The Cline setup finished, but Ordewell still has no provider API key it can hand Cline. Set it up with /login cline, or run cline auth, and choose an API provider and enter its key; an account sign-in alone is not enough.',
    );
  });
});

describe('loginEndOf, a process exit as a login end', () => {
  it.each([
    [0, undefined, { kind: 'exited', code: 0 }],
    [130, null, { kind: 'exited', code: 130 }],
    [null, 'SIGINT', { kind: 'signalled', signal: 'SIGINT' }],
    [undefined, undefined, { kind: 'closed' }],
    [null, null, { kind: 'closed' }],
  ] as const)('reads code %s and signal %s as %j', (code, signal, end) => {
    expect(loginEndOf(code, signal)).toEqual(end);
  });
});
