import path from 'node:path';
import { GrepOptions, SEARCH_EXCLUSIONS, type ToolOutcome } from '../interfaces/IFileSystem';

/**
 * Argument construction for the search tools, shared by every filesystem
 * adapter. Two reasons this is core and not per-adapter:
 *
 *  1. The exclusion set and the result cap are policy. `glob` used to pass
 *     `--iglob '!node_modules'` and friends while `grep` passed nothing, so a
 *     repo that did not gitignore `dist/` spent its whole result budget on
 *     build output in one tool but not the other.
 *
 *  2. Arguments are returned as an array for `execFile`, never as a shell
 *     string. The previous string interpolation escaped only double quotes,
 *     which meant a pattern containing a backtick or `$(` was a command
 *     injection through the planner's own search box.
 */

/** Ordering is part of the result quality: with a hard cap, what you drop matters. */
const SORT_BY_RECENCY = ['--sortr', 'modified'];

/**
 * The user's own ripgrep settings (`RIPGREP_CONFIG_PATH`) are for their
 * terminal: `--max-columns` drops the text of a long match, `--smart-case` and
 * `--glob` change what is found, and the model reads the answer as whole.
 */
const NO_USER_CONFIG = '--no-config';

function exclusionArgs(): string[] {
  return SEARCH_EXCLUSIONS.flatMap((dir) => ['--glob', `!**/${dir}/**`]);
}

/**
 * A glob as ripgrep takes it. Its paths never begin with `./`, so a glob that
 * does matches none of them; a leading `/` is how it anchors one to its cwd.
 */
export function rgGlobs(glob: string): string[] {
  return globReadings(glob.replace(/^(!?)(?:\.\/)+/, '$1/'));
}

/** A set in brackets, `[jt]` or `[!a-z]`. It has a member at least, as a `]` first in it is one: `[]` is not closed. */
const SET = /^\[(?:[!^][^]|[^!^])[^\]]*\]/;
/** An escape, a set, or a `[` that opens none. */
const BRACKETS = new RegExp(`\\\\.|${SET.source.slice(1)}|\\[`, 'gs');

/** Whether a set holds a character, or undefined for one no search takes: `[user-id]` has a range that runs backwards. */
function setTest(set: string): ((c: string) => boolean) | undefined {
  const [, not, members] = /^\[([!^]?)([^]*)\]$/.exec(set)!;
  try {
    const regex = new RegExp(`^[${not && '^/'}${members.replace(/[\\\][^]/g, '\\$&')}]$`);
    return (c) => regex.test(c);
  } catch {
    return undefined;
  }
}

/**
 * `glob` in each way its brackets can be meant. A route's folder or file is
 * named `[id]` in Next.js, SvelteKit, Nuxt and Astro, but a search reads that
 * as one letter, `i` or `d`, and finds nothing. So it is also given with its
 * brackets as text, but for a set after a dot, `.[jt]s`, which is a file
 * ending. A set a search would refuse is only ever a name.
 */
export function globReadings(glob: string): string[] {
  const named = glob.replace(/\\.|\.\[[^\]]*\]|[[\]]/gs, (part) => (part === '[' ? '[[]' : part === ']' ? '[]]' : part));
  if (named === glob) return [glob];
  const opened = glob.match(BRACKETS)?.filter((part) => part.startsWith('[')) ?? [];
  return opened.every((part) => part !== '[' && setTest(part)) ? [glob, named] : [named];
}

/** An escape or a class, which keep a `$` they hold, or else a `$` that ends the pattern, a branch or a group. */
const ESCAPE_CLASS_OR_END = /\\.|\[\^?\]?(?:\\.|\[:\^?[a-z]+:\]|[^\\\]])*\]|\$(?=$|[|)])/gs;

/**
 * `pattern` with each such `$` matching before the `\r` of a CRLF line end too,
 * which rg and grep leave on the line. A line without one matches as it did,
 * and so does a pattern that names the `\r` itself, which rg's `--crlf` refuses.
 */
function endBeforeCr(pattern: string, cr: string): string {
  return pattern.replace(ESCAPE_CLASS_OR_END, (token) => (token === '$' ? `${cr}?$` : token));
}

export interface GrepInvocation {
  args: string[];
  /** Rows beyond this are dropped by the caller — see `applyHeadLimit`. */
  headLimit: number;
}

/**
 * Build the ripgrep invocation for one grep call.
 *
 * `--max-count` is deliberately absent. It caps matches *per file*, so the old
 * `--max-count 100` on a 300-file hit returned ~30 000 lines, blew the 1 MB
 * exec buffer, and surfaced as `{ success: false, output: '' }` — a silent
 * empty result on exactly the broad searches where the model most needed a
 * signal. The cap belongs at the row level, applied after the fact.
 */
export function buildGrepArgs(pattern: string, opts: GrepOptions, root: string): GrepInvocation {
  // ripgrep applies `--glob` in order with last-wins, so the include must come
  // before the exclusions — otherwise `--glob '*.ts'` would override the
  // `!**/node_modules/**` negations and search build output.
  const args = [NO_USER_CONFIG, '--no-heading', '--color', 'never', ...SORT_BY_RECENCY];
  if (opts.include) args.push(...rgGlobs(opts.include).flatMap((glob) => ['--glob', glob]));
  args.push(...exclusionArgs());

  if (opts.literal) args.push('--fixed-strings');
  if (opts.caseInsensitive) args.push('--ignore-case');

  switch (opts.outputMode) {
    case 'files':
      args.push('--files-with-matches');
      break;
    case 'count':
      args.push('--count-matches');
      break;
    default:
      args.push('--line-number');
      if (opts.contextBefore) args.push('--before-context', String(opts.contextBefore));
      if (opts.contextAfter) args.push('--after-context', String(opts.contextAfter));
  }

  // `-e` and `--` keep a pattern or path that begins with `-` from being read as a flag.
  args.push('-e', opts.literal ? pattern : endBeforeCr(pattern, '\\r'), '--', root);
  return { args, headLimit: opts.headLimit ?? 100 };
}

/** Build the ripgrep invocation that lists files matching a glob, or every file without one. */
export function buildGlobArgs(pattern: string | undefined, root: string): string[] {
  // Include before exclusions: ripgrep's `--glob` is last-wins, so the include
  // must precede the negations or it would override them.
  return [NO_USER_CONFIG, '--files', ...SORT_BY_RECENCY, ...(pattern === undefined ? [] : rgGlobs(pattern)).flatMap((glob) => ['--glob', glob]), ...exclusionArgs(), '--', root];
}

/**
 * Which regex dialect the machine's `grep` can run: GNU grep has `-P` (PCRE);
 * BSD grep (macOS) rejects it, but its `-E` is the enhanced regex library and
 * reads the same non-capturing groups, `\b`, `\s` and `\d`.
 */
export type GrepRegex = 'pcre' | 'ere';

/** Run `grep` with these args: it exits 1 ("no match") when `-P` exists and 2 when it does not. */
export const GREP_PCRE_PROBE_ARGS = ['-P', '-e', 'x', '/dev/null'];

export function grepRegexFromProbe(exitCode: number | null): GrepRegex {
  return exitCode === 0 || exitCode === 1 ? 'pcre' : 'ere';
}

/**
 * Rewrite the escapes inside bracket classes into POSIX form. Rust and PCRE read
 * `[\s(,;]` as whitespace plus three characters; POSIX ERE reads a backslash
 * in a class literally, so the same pattern matches `\` and `s` instead and
 * the search comes back confidently empty. Outside a class the enhanced
 * `-E` already reads `\s`, `\w`, `\d` and `\b`, so only classes are touched,
 * but for a non-capturing group: GNU grep's `-E`, which Git for Windows ships,
 * reads no `(?:`, and a plain group matches the same lines. Each one it makes
 * a group ERE counts, so a backreference is renumbered to the group it named.
 * ERE has no `\10`: a pattern whose renumbering would need one keeps its
 * `(?:`, which no conversion can make right.
 */
export function toPosixClasses(pattern: string): string {
  const converted = convertForEre(pattern, true);
  return converted ?? convertForEre(pattern, false)!;
}

/** NUL cannot reach grep in an argument, so it marks a backreference until its number is known. */
const BACKREFERENCE = /\0([1-9])\0/g;

function convertForEre(pattern: string, plainGroups: boolean): string | null {
  const CLASS_ESCAPES: Record<string, string> = { s: '[:space:]', w: '[:alnum:]_', d: '[:digit:]', t: '\t' };
  // The ERE group each of the pattern's own capturing groups became, by its number.
  const groupOf: number[] = [];
  let groups = 0;
  let captures = 0;
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '\\') {
      const next = pattern[i + 1] ?? '';
      out += /[1-9]/.test(next) ? `\0${next}\0` : pattern.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === '(') {
      // Every `(` is a group to ERE; only a plain one is a capture to the pattern.
      groups++;
      if (plainGroups && pattern.startsWith('(?:', i)) {
        out += '(';
        i += 3;
        continue;
      }
      // A named group, `(?<n>`, `(?P<n>` or `(?'n'`, captures as a plain one does; a lookbehind does not.
      const named = /^\(\?(?:P?<(?![=!])|')/.test(pattern.slice(i, i + 4));
      if (pattern[i + 1] !== '?' || named) groupOf[++captures] = groups;
    }
    if (c !== '[') {
      out += c;
      i++;
      continue;
    }
    const start = i;
    i++;
    let negate = false;
    if (pattern[i] === '^') {
      negate = true;
      i++;
    }
    let body = '';
    let closeBracket = false;
    let openBracket = false;
    let dash = false;
    let caret = false;
    let closed = false;
    // A `]` first in a class is one of its members, to ripgrep, PCRE and ERE alike, not its end.
    if (pattern[i] === ']') {
      closeBracket = true;
      i++;
    }
    while (i < pattern.length) {
      const ch = pattern[i];
      if (ch === ']') {
        closed = true;
        i++;
        break;
      }
      if (ch === '[' && pattern[i + 1] === ':') {
        const end = pattern.indexOf(':]', i + 2);
        if (end !== -1) {
          body += pattern.slice(i, end + 2);
          i = end + 2;
          continue;
        }
      }
      if (ch === '\\' && i + 1 < pattern.length) {
        const e = pattern[i + 1];
        i += 2;
        if (e in CLASS_ESCAPES) body += CLASS_ESCAPES[e];
        else if (e === ']') closeBracket = true;
        else if (e === '[') openBracket = true;
        else if (e === '-') dash = true;
        else if (e === '^') caret = true;
        else body += e;
        continue;
      }
      body += ch;
      i++;
    }
    if (!closed) {
      out += pattern.slice(start);
      break;
    }
    const members = `${closeBracket ? ']' : ''}${body}`;
    // An escaped `^` is a member, which first in an ERE class would negate it
    // instead, and a class of `^` alone has no ERE spelling but `\^`.
    if (caret && !negate && members === '') out += openBracket || dash ? `[${dash ? '-' : ''}${openBracket ? '[' : ''}^]` : '\\^';
    else out += `[${negate ? '^' : ''}${members}${caret ? '^' : ''}${openBracket ? '[' : ''}${dash ? '-' : ''}]`;
  }
  let representable = true;
  const renumbered = out.replace(BACKREFERENCE, (_, n: string) => {
    const group = plainGroups ? (groupOf[Number(n)] ?? Number(n)) : Number(n);
    if (group > 9) representable = false;
    return `\\${group}`;
  });
  return representable ? renumbered : null;
}

/**
 * The POSIX-grep fallback for machines without ripgrep. Ordering and `--sort`
 * are unavailable.
 *
 * A regex mode is required, not optional: patterns built in core — most
 * notably `find_symbol`'s `definitionPattern` — use non-capturing groups and
 * `\b`, which BRE has no syntax for. Without `-P` or an enhanced `-E`, grep
 * either errors ("Unmatched \{") or, worse, silently treats `(`/`)`/`|` as
 * literal characters and reports a confident empty result. The regex flags and
 * `-F` are mutually exclusive, so literal mode skips them.
 */
export function buildFallbackGrepArgs(pattern: string, opts: GrepOptions, root: string, regex: GrepRegex = 'pcre'): string[] {
  const args = ['-r', '-n'];
  if (opts.literal) args.push('-F');
  else args.push(regex === 'pcre' ? '-P' : '-E');
  if (opts.caseInsensitive) args.push('-i');
  if (opts.outputMode === 'files') args.push('-l');
  if (opts.outputMode === 'count') args.push('-c');
  if (opts.outputMode !== 'files' && opts.outputMode !== 'count') {
    if (opts.contextBefore) args.push('-B', String(opts.contextBefore));
    if (opts.contextAfter) args.push('-A', String(opts.contextAfter));
  }
  if (opts.include) args.push(...globReadings(opts.include).map((glob) => `--include=${glob}`));
  for (const dir of SEARCH_EXCLUSIONS) args.push(`--exclude-dir=${dir}`);
  args.push('-e', opts.literal ? pattern : fallbackPattern(pattern, regex), root);
  return args;
}

function fallbackPattern(pattern: string, regex: GrepRegex): string {
  // ERE reads `\r` as the letter in GNU grep, so it takes the byte itself.
  const ended = endBeforeCr(pattern, regex === 'pcre' ? '\\r' : '\r');
  const translated = regex === 'pcre' ? ended : toPosixClasses(ended);
  // Git for Windows' grep takes an unquoted argument with a `?` for a file glob
  // and drops its backslashes, and splits one at a bare `\r`. A space has it
  // quoted; it is in a branch that matches no line.
  return ended === pattern ? translated : `${translated}|a^ `;
}

/** `*`, `?`, `**`, `**\/`, a `{a,b}` choice, a set's test or one literal character. */
type GlobPart = string | GlobPart[][] | ((c: string) => boolean);
/** A state that reads one character when it has `test`, and otherwise moves on to every `next` without reading. */
interface GlobState { test?: (c: string) => boolean; next: number[] }

const notSlash = (c: string) => c !== '/';
const anyChar = () => true;

/** `src[from, to)` as parts. A `{` opens a choice only when `close` holds its `}`; otherwise it is text, as are `}` and `,` outside a choice. A character after `\` is itself. */
function parseGlob(src: string, from: number, to: number, close: Map<number, number>): GlobPart[] {
  const parts: GlobPart[] = [];
  for (let i = from; i < to; i++) {
    const end = close.get(i);
    if (src[i] === '\\' && i + 1 < to) {
      const literal = src[++i];
      parts.push((c) => c === literal);
    } else if (src[i] === '*' && src[i + 1] === '*') {
      const slash = src[i + 2] === '/';
      parts.push(slash ? '**/' : '**');
      i += slash ? 2 : 1;
    } else if (end !== undefined) {
      const options: GlobPart[][] = [];
      let start = i + 1;
      for (let j = start; j <= end; j++) {
        const inner = close.get(j);
        if (src[j] === '\\') j++;
        else if (inner !== undefined) j = inner;
        else if (j === end || src[j] === ',') { options.push(parseGlob(src, start, j, close)); start = j + 1; }
      }
      parts.push(options);
      i = end;
    } else {
      const set = src[i] === '[' ? SET.exec(src.slice(i, to))?.[0] : undefined;
      const test = set && setTest(set);
      // As a set or as text, like `globReadings`.
      parts.push(test ? [[test], set.split('')] : src[i]);
      if (test) i += set.length - 1;
    }
  }
  return parts;
}

/** Adds the states that match `parts` and then continue at `next`, and returns the first. */
function buildGlob(parts: GlobPart[], next: number, states: GlobState[]): number {
  const add = (state: GlobState) => states.push(state) - 1;
  for (let k = parts.length - 1; k >= 0; k--) {
    const part = parts[k];
    const after = next;
    if (Array.isArray(part)) next = add({ next: part.map((option) => buildGlob(option, after, states)) });
    else if (part === '*' || part === '**' || part === '**/') {
      // `**/` is nothing, or anything that ends in `/`.
      const loop = add({ next: [part === '**/' ? add({ test: (c) => c === '/', next: [after] }) : after] });
      states[loop].next.push(add({ test: part === '*' ? notSlash : anyChar, next: [loop] }));
      next = part === '**/' ? add({ next: [after, loop] }) : loop;
    } else if (typeof part === 'function') next = add({ test: part, next: [after] });
    else next = add({ test: part === '?' ? notSlash : (c) => c === part, next: [after] });
  }
  return next;
}

/**
 * `**`, `*`, `?` and `{a,b}` against a `/`-separated path relative to the search root; a pattern with no `/` matches at any depth, as rg's does.
 * It tracks every place the pattern could be at once, so a path costs its length times the pattern's: a regex
 * backtracked for seconds on repeated `**\/`, and the grep fallback runs this on every line it prints.
 */
export function globMatcher(pattern: string): (path: string) => boolean {
  const source = pattern.includes('/') ? pattern.replace(/^(?:\/|(?:\.\/)+)/, '') : `**/${pattern}`;
  const close = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue; }
    const start = source[i] === '}' ? open.pop() : undefined;
    if (source[i] === '{') open.push(i);
    else if (start !== undefined) close.set(start, i);
  }
  const states: GlobState[] = [{ next: [] }]; // state 0: the whole pattern matched
  const first = buildGlob(parseGlob(source, 0, source.length, close), 0, states);
  const reach = (from: number[]): Set<number> => {
    const seen = new Set<number>();
    for (let s = from.pop(); s !== undefined; s = from.pop()) {
      if (seen.has(s)) continue;
      seen.add(s);
      if (!states[s].test) from.push(...states[s].next);
    }
    return seen;
  };
  return (path) => {
    let current = reach([first]);
    for (let i = 0; i < path.length && current.size > 0; i++) {
      const moved: number[] = [];
      for (const s of current) if (states[s].test?.(path[i])) moved.push(states[s].next[0]);
      current = reach(moved);
    }
    return current.has(0);
  };
}

function extractFallbackGrepPath(line: string, outputMode?: GrepOptions['outputMode']): string {
  if (outputMode === 'files') return line;
  if (outputMode === 'count') return line.slice(0, line.lastIndexOf(':'));
  // content mode: "path:lineNumber:content" — cut before the line-number marker.
  const match = line.match(/^(.*?):\d+:/);
  return match ? match[1] : line;
}

/**
 * GNU grep's own `--include` glob only ever matches a basename, so it silently
 * matches nothing against an anchored pattern like `subdir/*.txt` (there is no
 * `/` in a basename to match against). The fallback path drops such patterns
 * from the grep invocation and filters matches by relative path here instead.
 */
export function filterFallbackByAnchoredInclude(stdout: string, include: string, anchor: string, outputMode?: GrepOptions['outputMode']): string {
  const matches = globMatcher(include);
  return stdout
    .split('\n')
    .filter((line) => {
      if (!line) return false;
      const reportedPath = extractFallbackGrepPath(line, outputMode);
      const relPath = path.isAbsolute(reportedPath) ? path.relative(anchor, reportedPath) : reportedPath;
      // The glob's separator is `/`, and on Windows `path.relative` answers
      // with `\`, which left every anchored include matching nothing.
      return matches(relPath.split(path.sep).join('/'));
    })
    .join('\n');
}

export interface CappedRows {
  rows: string[];
  truncated: boolean;
  total: number;
  /** The search was killed at its time limit, so what it had yet to look at is unknown. */
  timedOut?: true;
}

/** What a search printed. One killed at its time limit can end in half a row, which would name a file that is not there. */
export function printedRows(result: { stdout: string; timedOut: boolean }): string {
  return result.timedOut ? result.stdout.slice(0, result.stdout.lastIndexOf('\n') + 1) : result.stdout;
}

/** Apply the global row cap and report honestly whether anything was dropped. */
export function applyHeadLimit(stdout: string, headLimit: number, timedOut = false): CappedRows {
  // A row of a file with CRLF line ends still ends in its `\r`.
  const all = stdout.split(/\r?\n/).filter((line) => line.length > 0);
  return { rows: all.slice(0, headLimit), truncated: timedOut || all.length > headLimit, total: all.length, ...(timedOut ? { timedOut } : {}) };
}

/** What a search says that was killed before it printed a row: "no matches" would be an answer nobody has. */
export const SEARCH_TIMED_OUT = 'The search was stopped at its time limit before it found anything, so there may still be matches.';

/**
 * Render capped rows for the model, with paths made workspace-relative and an
 * explicit note when rows were dropped — a silently truncated list reads as a
 * complete answer and the model plans against it.
 */
export function formatSearchOutput(
  capped: CappedRows,
  root: string,
  opts: { emptyMessage: string; hint?: string; sep?: string },
): string {
  const hint = opts.hint ? ` ${opts.hint}` : '';
  if (capped.rows.length === 0) return capped.timedOut ? `${SEARCH_TIMED_OUT}${hint}` : opts.emptyMessage;

  // Only strip the workspace prefix; the filesystem root (`/`) has no useful
  // prefix to strip and dropping a leading slash would keep the model from
  // passing the path back to read_file.
  //
  // The separator is the host's, not `/`. ripgrep on Windows emits
  // `C:\repo\src\a.ts:12:…` against a root of `C:\repo`, so a hardcoded `/`
  // built the prefix `C:\repo/`, matched nothing, and left every row absolute —
  // paying full path length for every result on every search.
  const sep = opts.sep ?? path.sep;
  const prefix = root === sep || root.endsWith(sep) ? root : `${root}${sep}`;
  // The grep Git for Windows ships, the fallback there, joins to the root with `/`.
  const prefixes = sep === '\\' ? [prefix, `${prefix.slice(0, -1)}/`] : [prefix];
  const strip = (row: string) => {
    const found = prefixes.find((p) => row.startsWith(p));
    return found ? row.slice(found.length) : row;
  };
  const body = prefix === sep ? capped.rows.join('\n') : capped.rows.map(strip).join('\n');
  if (!capped.truncated) return body;

  const showing = `showing ${capped.rows.length} of ${capped.total} results`;
  return `${body}\n\n[${capped.timedOut ? `${showing} found before the search was stopped at its time limit; there may be more` : showing}.${hint}]`;
}

/** {@link formatSearchOutput} as the tool call's outcome: a search stopped with nothing found is a failed one, never an empty answer. */
export function searchOutcome(capped: CappedRows, root: string, opts: Parameters<typeof formatSearchOutput>[2]): ToolOutcome {
  return { success: capped.rows.length > 0 || !capped.timedOut, output: formatSearchOutput(capped, root, opts), truncated: capped.truncated };
}
