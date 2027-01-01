import { resolve } from 'path';

/** The value of `--name=value`, or undefined when `arg` is a different token. */
function inlineValue(arg: string, name: string): string | undefined {
  return arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : undefined;
}

/** Options whose empty value means something: they are optional notes. */
const EMPTY_VALUE_ALLOWED = new Set(['--description', '--reason']);

/** `next` is the option found where the value should be. */
function missingValue(name: string, next?: string): Error {
  // A word with spaces is a sentence or a whole prompt: too long to repeat.
  const hint = next === undefined ? ''
    : /\s/.test(next) ? ` A value that starts with -- is written ${name}=<value>.`
      : ` The next word, ${next}, is another option; write ${name}=${next} if it is the value.`;
  return new Error(`Missing value for ${name}.${hint}`);
}

/** The value that follows `name`: refused when absent, empty, or another option. */
function valueAfter(args: string[], name: string, idx: number): string {
  const next = args[idx + 1];
  if (next === undefined) throw missingValue(name);
  if (next.startsWith('--')) throw missingValue(name, next);
  if (next === '' && !EMPTY_VALUE_ALLOWED.has(name)) throw missingValue(name);
  return next;
}

/** The value of `--name=value`, refused when empty unless the option allows it. */
function checkedInlineValue(arg: string, name: string): string | undefined {
  const inline = inlineValue(arg, name);
  if (inline === undefined) return undefined;
  if (inline === '' && !EMPTY_VALUE_ALLOWED.has(name)) throw missingValue(name);
  return inline;
}

export function flag(args: string[], name: string): string | undefined {
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx];
    if (arg === '--') break;
    if (arg === name) return valueAfter(args, name, idx);
    const inline = checkedInlineValue(arg, name);
    if (inline !== undefined) return inline;
  }
  return undefined;
}

/**
 * Whether `name` is written at all, with or without a value. `flag` refuses a
 * flag given no value, and returns undefined only for a flag that is absent.
 */
export function flagGiven(args: string[], name: string): boolean {
  return args.some((arg) => arg === name || inlineValue(arg, name) !== undefined);
}

/**
 * The directory `--workspace` names, absolute. The daemon keeps the cwd of the
 * command that first started it, so a relative path sent as typed would be
 * resolved there instead of where the user is.
 */
export function workspaceOf(args: string[]): string {
  return resolve(flag(args, '--workspace') || process.cwd());
}

export function flags(args: string[], name: string): string[] {
  const results: string[] = [];
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx];
    if (arg === '--') break;
    if (arg === name) {
      results.push(valueAfter(args, name, idx));
      idx++;
    } else {
      const inline = checkedInlineValue(arg, name);
      if (inline !== undefined) results.push(inline);
    }
  }
  return results;
}

export function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

/** Flags that consume the following argument, so it isn't mistaken for a positional. */
const VALUE_FLAGS = new Set([
  '--session-id', '--port', '--workspace', '--goal', '--reply', '--runner', '--model',
  '--title', '--description', '--prompt', '--depends-on', '--type', '--output', '--reason', '--raise', '--answer',
  '--id', '--home', '--run', '--ssh', '--from', '--approved', '--parts',
]);

/**
 * Bare arguments — everything that is neither a flag nor a flag's value.
 * `ordewell retry --session-id s1 3` → `['3']`.
 */
export function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      // `--name=value` carries its value inside the token, so there is no
      // following argument to skip.
      if (!arg.includes('=') && VALUE_FLAGS.has(arg)) i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** `args` up to the first `--`, which ends the options: what follows is text. */
export function optionArgs(args: string[]): string[] {
  const end = args.indexOf('--');
  return end < 0 ? args : args.slice(0, end);
}

/**
 * The free text a command takes after its first `leading` positionals. Before
 * a `--`, the command's own `options`, each with a value, are taken out and any
 * other `--name` is a word of the text, since a reply without it ("do not use
 * here") says something else. After it every word is text.
 */
export function textAfter(args: string[], leading: number, options: readonly string[]): string {
  const words: string[] = [];
  const end = optionArgs(args).length;
  for (let i = 0; i < end; i++) {
    const arg = args[i];
    if (options.includes(arg)) i++;
    else if (options.some((name) => inlineValue(arg, name) !== undefined)) continue;
    else if (words.length >= leading || !arg.startsWith('--')) words.push(arg);
  }
  return [...words, ...args.slice(end + 1)].slice(leading).join(' ').trim();
}

/**
 * Whether a command's arguments ask for its help: a bare `--help` or `-h`.
 * An argument is only ever the exact token, so a quoted sentence that contains
 * "--help" is text; the value a flag consumes (`--goal -h`) is text too; and
 * nothing after a `--` separator is read as an option.
 */
export function wantsHelp(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return false;
    if (arg === '--help' || arg === '-h') return true;
    if (VALUE_FLAGS.has(arg) && !args[i + 1]?.startsWith('--')) i++;
  }
  return false;
}
