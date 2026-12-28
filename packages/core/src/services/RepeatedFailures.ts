/**
 * How many times in an attempt one call may fail the same way before it is
 * trouble, and then each doubling of that. A judgement: fewer is ordinary work
 * on a stubborn failure.
 */
export const REPEATED_FAILURES = 5;

/** The most of each end of a result that is kept to compare: a failing suite can print megabytes. */
const COMPARED_END_CHARS = 2_000;

/**
 * A command that sleeps or watches waits for something outside the task, and
 * a poll may say "not yet" by failing: `gh pr checks` does.
 */
const WAITS = /\bsleep[\s(]|\bwatch\b/i;

/**
 * Whether an attempt goes round in circles (ADR-0057 R4): the same call,
 * arguments and all, failing with the same result again, whatever was done
 * between. The result is compared with its numbers taken out, since a test run
 * prints its timings. A pass or another failure of that call is progress and
 * starts its count again; so does a call that waits, for every count. A call
 * that succeeds again and again counts for nothing: looking at the same thing
 * twice is ordinary work.
 */
export class RepeatedFailures {
  private readonly seen = new Map<string, { failure: string; times: number }>();

  /** How often it has now failed this way, when that is worth telling. */
  ended(call: { name: string; args: Record<string, unknown> }, result: { output: string; success: boolean }): number | undefined {
    const key = JSON.stringify([call.name, call.args]);
    if (WAITS.test(key)) {
      this.seen.clear();
      return undefined;
    }
    if (result.success) {
      this.seen.delete(key);
      return undefined;
    }
    const failure = ends(result.output.replace(/\d+/g, '#').trim());
    const before = this.seen.get(key);
    const times = before?.failure === failure ? before.times + 1 : 1;
    this.seen.set(key, { failure, times });
    return times >= REPEATED_FAILURES && Number.isInteger(Math.log2(times / REPEATED_FAILURES)) ? times : undefined;
  }
}

function ends(text: string): string {
  return text.length <= 2 * COMPARED_END_CHARS ? text : text.slice(0, COMPARED_END_CHARS) + text.slice(-COMPARED_END_CHARS);
}
