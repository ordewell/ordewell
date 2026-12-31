import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { globalDataDir } from './globalDataDir';
import { writePrivateFile } from './privateFile';
import { setOrdewellEnv } from './ordewellEnv';

/**
 * `~/.ordewell/.env`, where a setting made from a surface outlives the process
 * that took it: the CLI and the TUI load it before they start a daemon, and
 * write it after the daemon accepted a change.
 */
export function globalEnvFile(): string {
  return join(globalDataDir(), '.env');
}

// A shell variable name, which is all the file can hold; anything else could
// be read back as a different line than the one written.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Quotes are shell syntax; taken literally they become part of an API key and
// the provider answers 401.
function unquote(value: string): string {
  const quote = value[0];
  return value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1) : value;
}

/**
 * Where the comment at the end of `raw` starts, or -1. As in a shell, only a
 * `#` after a space and outside quotes starts one, wherever in the value the
 * quotes are: `["notify-send","Run #1"]` holds none. After a quote that is
 * never closed nothing can be told apart, so all of it stays.
 */
function commentStart(raw: string): number {
  let quote = '';
  let afterSpace = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (char === '#' && afterSpace) return i;
    afterSpace = !quote && /\s/.test(char);
    if (char === '\\' && quote !== "'") i++;
    else if (quote) quote = char === quote ? '' : quote;
    else if (char === '"' || char === "'") quote = char;
  }
  return -1;
}

/** `raw`, the text after a line's `=`, without a comment at its end and the space around it. */
export function withoutComment(raw: string): string {
  const comment = commentStart(raw);
  return (comment === -1 ? raw : raw.slice(0, comment)).trim();
}

/**
 * What `raw`, the text after a line's `=`, sets: a comment at its end, the
 * space around it and its quotes dropped. A `#` inside a key, a URL or quotes
 * stays.
 */
export function envFileValue(raw: string): string {
  return unquote(withoutComment(raw));
}

/**
 * `value` as a line holds it: in the quotes that read back whole where a `#`
 * in it would otherwise start a comment, undefined where none do.
 */
function lineValue(value: string): string | undefined {
  const read = unquote(value.trim());
  return [value, `"${read}"`, `'${read}'`].find((line) => envFileValue(line) === read);
}

/**
 * The variable a line sets, read the one way the reader and the writer both
 * use: a byte-order mark, surrounding space, a carriage return, an `export `
 * and space around `=` are not part of it, and a blank line, a comment or a
 * name no shell variable has sets none. The writer finding a line by any other
 * rule left the reader taking a line it never replaced.
 */
function assignmentOf(line: string): { key: string; value: string; exported: boolean } | undefined {
  const trimmed = line.replace(/^\uFEFF/, '').trim();
  const exported = /^export\s/.test(trimmed);
  const body = exported ? trimmed.replace(/^export\s+/, '') : trimmed;
  if (!body || body.startsWith('#')) return undefined;
  const eq = body.indexOf('=');
  if (eq === -1) return undefined;
  const key = body.slice(0, eq).trim();
  return ENV_NAME.test(key) ? { key, value: envFileValue(body.slice(eq + 1)), exported } : undefined;
}

/**
 * The file's variables, `export`, surrounding quotes and comments dropped;
 * none when it is missing. A name set twice reads as its last line, as a shell
 * sourcing the file reads it. The CLI and the daemon both load the file through
 * this, and both keep a variable their environment already holds over it, so
 * every reader agrees on which line holds a key.
 */
export function readEnvFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const assignment = assignmentOf(line);
    if (assignment) out[assignment.key] = assignment.value;
  }
  return out;
}

/**
 * Fill each variable `env` lacks from the file, so a value the process was
 * launched with, an empty one too, wins over the saved one. `admit` leaves out
 * a variable another loader owns. The CLI loads its own environment through
 * this, and the daemon its own, so both read the same lines the same way;
 * loaded into this process, each is recorded as Ordewell's own
 * (`setOrdewellEnv`), which no agent it starts inherits for a provider key.
 */
export function loadEnvFileInto(env: NodeJS.ProcessEnv, file: string, admit: (key: string) => boolean = () => true): void {
  for (const [key, value] of Object.entries(readEnvFile(file))) {
    if (env[key] !== undefined || !admit(key)) continue;
    if (env === process.env) setOrdewellEnv(key, value);
    else env[key] = value;
  }
}

/**
 * Write each variable into the file, owner-only (it holds keys): over the
 * first line that sets it, any later one taken out so no stale copy outlives
 * the write, and appended where none does. An undefined value takes every
 * line of it out. The file's line endings and an `export ` are kept. Refuses,
 * writing nothing, a name that is no shell variable, a value with a line
 * break, which would write a second variable of the value's choosing, and one
 * whose quotes and `#` no line reads back whole.
 */
export function writeEnvFileVars(file: string, vars: Readonly<Record<string, string | undefined>>): void {
  for (const [key, value] of Object.entries(vars)) {
    if (!ENV_NAME.test(key)) throw new Error(`"${key}" is not a valid environment variable name.`);
    if (value !== undefined && /[\r\n]/.test(value)) throw new Error(`Refusing to write ${key}: the value contains a line break.`);
    if (value !== undefined && lineValue(value) === undefined) throw new Error(`Refusing to write ${key}: the value mixes quotes and # in a way the file cannot hold.`);
  }
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (text === '' && Object.values(vars).every((value) => value === undefined)) return;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === '' ? [] : text.split(/\r?\n/);
  // The file's last newline, kept as the empty line after it.
  const ended = lines.length > 0 && lines[lines.length - 1] === '';
  if (ended) lines.pop();
  for (const [key, value] of Object.entries(vars)) {
    const at = lines.flatMap((line, index) => (assignmentOf(line)?.key === key ? [index] : []));
    const first = at[0];
    for (const index of at.slice(value === undefined ? 0 : 1).reverse()) lines.splice(index, 1);
    if (value === undefined) continue;
    if (first === undefined) lines.push(`${key}=${lineValue(value)}`);
    else lines[first] = `${assignmentOf(lines[first])?.exported ? 'export ' : ''}${key}=${lineValue(value)}`;
  }
  writePrivateFile(file, lines.length > 0 ? `${lines.join(eol)}${eol}` : '');
}
