/**
 * How many times in an attempt one call may fail the same way before it is
 * trouble, and then each doubling of that. A judgement: fewer is ordinary work
 * on a stubborn failure.
 */
export const REPEATED_FAILURES = 5;

/** The most of each end of a result that is kept to compare: a failing suite can print megabytes. */
const COMPARED_END_CHARS = 2_000;

/** A command that watches: the word as a command or a flag, not in a file's name, and not turned off. */
const WATCHES = /(?:^|[\s;&|("'])(?:--)?watch(?=\s|$|=)(?!\s*=?\s*(?:false|0)\b)/i;
/** Its sleep, with the seconds or the unit where they are plain. */
const SLEEPS = /\bsleep[\s(]+(?:-s(?:econds)?\s+)?(?:(\d+(?:\.\d+)?)([a-z]*))?/gi;
/** A shorter sleep lets a server start before the command that needs it: a judgement. */
const POLL_SLEEP_SECONDS = 30;
/** A loop sleeps a little many times. */
const LOOPS = /\b(?:while|until|for)\b/i;

/** Its numbers with their units: a test run prints 980ms one time and 1.02s the next. */
const FIGURES = /\d+(?:[.,:]\d+)*(?:\s?(?:ms|s|m|min|h)\b)?(?:\s+\d+(?:[.,:]\d+)*(?:ms|s|m|min|h)\b)*/g;

/**
 * Whether a command waits for something outside the task, where a poll may say
 * "not yet" by failing: `gh pr checks` does. Read from the command alone: what
 * a file edited or a pattern searched for says is no wait.
 */
function waits(command: string): boolean {
  if (WATCHES.test(command)) return true;
  return [...command.matchAll(SLEEPS)].some(([, amount, unit]) => amount === undefined || !['', 's'].includes(unit) || Number(amount) >= POLL_SLEEP_SECONDS || LOOPS.test(command));
}

function commandOf({ args }: { args: Record<string, unknown> }): string | undefined {
  const command = args.command ?? args.cmd;
  return Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : undefined;
}

const BESIDE_A_COMMAND: ReadonlySet<string> = new Set(['description', 'timeout', 'timeout_ms', 'timeoutMs']);

/** The call, arguments and all. Beside a command, its time limit and what the model says of it in words of its own are not what it runs. */
function identity({ name, args }: { name: string; args: Record<string, unknown> }, command: string | undefined): string {
  if (command === undefined) return JSON.stringify([name, args]);
  return JSON.stringify([name, Object.entries(args).filter(([arg]) => !BESIDE_A_COMMAND.has(arg))]);
}

/**
 * Whether an attempt goes round in circles (ADR-0057 R4): the same call,
 * arguments and all, failing with the same result again, whatever was done
 * between. The result is compared with its numbers taken out, since a test run
 * prints its timings ({@link FIGURES}). A pass or another failure of that call is progress and
 * starts its count again; so does a call that waits, for every count. A call
 * that succeeds again and again counts for nothing: looking at the same thing
 * twice is ordinary work.
 */
export class RepeatedFailures {
  private readonly seen = new Map<string, { failure: string; times: number }>();

  /** How often it has now failed this way, when that is worth telling. */
  ended(call: { name: string; args: Record<string, unknown> }, result: { output: string; success: boolean }): number | undefined {
    const command = commandOf(call);
    const key = identity(call, command);
    if (command !== undefined && waits(command)) {
      this.seen.clear();
      return undefined;
    }
    if (result.success) {
      this.seen.delete(key);
      return undefined;
    }
    const failure = ends(result.output.replace(FIGURES, '#').trim());
    const before = this.seen.get(key);
    const times = before?.failure === failure ? before.times + 1 : 1;
    this.seen.set(key, { failure, times });
    return times >= REPEATED_FAILURES && Number.isInteger(Math.log2(times / REPEATED_FAILURES)) ? times : undefined;
  }
}

function ends(text: string): string {
  return text.length <= 2 * COMPARED_END_CHARS ? text : text.slice(0, COMPARED_END_CHARS) + text.slice(-COMPARED_END_CHARS);
}
