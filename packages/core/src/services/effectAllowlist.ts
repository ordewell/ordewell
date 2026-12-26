import * as os from 'os';
import * as path from 'path';
import { scriptBodyOf, type ScriptBody } from '../models/ScriptTask';
import type { Task } from '../models/Task';
import { excludedBy } from './commandPolicy';
import { MUTATING_VERB, commandExcluded, commandExcludedBy, parseAllowlist, ruleWord, scopeExcluded, type PlannerAllowlist, type RuleWord } from './plannerAllowlist';

/**
 * The effect allowlist (ADR-0035): the user's standing approval for named
 * effects, beside the planner allowlist, which names reads. It pre-approves a
 * script task whose `commands` are all covered; it never covers a `script`
 * body, whose shell text no rule can be matched against.
 *
 * A rule is matched against the whole command, every word in order and flags
 * included, because an effect's flags change what it does: `git push origin
 * feature/*` covers `git push origin feature/login`, never the same push with
 * `--force`. `*` stands for one word, or inside a word for any run of
 * characters, as in the planner allowlist, except that it never stands for
 * what changes the effect: a flag (`--force`, and `/force` on Windows), a
 * refspec's force or delete (`+main`, `:main`), or a `:` outside a URL
 * (`feature/x:main`, which pushes to `main`). The rule writes any of those
 * itself. A rule spells out its operation before any `*`, so
 * `az webapp config * set` is no rule at all.
 *
 * Exclusions are the planner allowlist's `!` entries, with any `!` entry
 * written here; an exclusion wins. A command exclusion is matched as the
 * planner allowlist matches it; a path or URL exclusion holds for an argument
 * that names an absolute path or URL it covers, whole or after a `=`, `@`,
 * `:` or `,` or a short flag (`--url=…`, `-d @…`). A relative path is not
 * resolved, since the body does not say where it runs. A program named by its
 * path is a file the repository ships (ADR-0026), so it is never covered.
 * There are no built-in rules: a default would pre-approve an effect the user
 * never chose.
 */

interface EffectRule {
  text: string;
  binary: string;
  words: RuleWord[];
}

export interface EffectRules {
  rules: EffectRule[];
  exclusions: PlannerAllowlist;
  /** The exclusions the user wrote that a script can be held to, without the built-in ones, which only keep a read from writing. */
  written: PlannerAllowlist;
  /** The entries behind {@link written}, as the user wrote them, to name them by. */
  writtenEntries: string[];
  platform: NodeJS.Platform;
  /** The entries that are no rule, each with the warning that says why it is ignored. */
  ignored: { rule: string; warning: string }[];
}

/**
 * Operation verbs beyond the reads' mutating ones, which name a write the
 * planner allowlist had no reason to list because it never covers one.
 */
const EFFECT_VERB = /^(annotate|autoscale|build|comment|cordon|dispatch|expose|link|mark|post|ready|rerun|retry|review|toggle|trigger|uncordon|unlink)([-_:.].*)?$/i;

/** `deploy`, `set-iam-policy`, and the `topic:verb` form of `config:set` or `apps:destroy`. */
function isVerb(word: string): boolean {
  if (word.startsWith('-')) return false;
  const verb = word.slice(word.lastIndexOf(':') + 1);
  return [word, verb].some((w) => MUTATING_VERB.test(w) || EFFECT_VERB.test(w));
}

function isPath(program: string): boolean {
  return /[\\/]/.test(program);
}

/** Why an entry is no rule, or undefined when it is one. */
function invalidity(binary: string, words: readonly string[]): string | undefined {
  if (isPath(binary)) return 'a program named by its path is never covered, since it is a file the repository ships';
  if (binary.includes('*')) return 'it names no program';
  const firstWildcard = words.findIndex((w) => w.includes('*'));
  if (firstWildcard >= 0 && !words.slice(0, firstWildcard).some(isVerb)) {
    return 'a rule spells out its operation, up to and including the verb, before any *';
  }
  return undefined;
}

/** `scheme://`, checked before a `*` may run over the `:` of a port or a path. */
function isUrl(word: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word)) return false;
  try {
    new URL(word);
    return true;
  } catch {
    return false;
  }
}

function colonFree(glob: string): RegExp {
  return new RegExp(`^${glob.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^:]*')}$`);
}

/**
 * A rule word. A `*` never stands for a word that starts as a flag does, or as
 * a refspec's force (`+`) or delete (`:`), unless the pattern starts so itself:
 * each changes what the effect does, so the rule has to write it. Nor does it
 * run over a `:` outside a URL, so `feature/*` cannot name `feature/x:main`
 * and a whole-word `*` cannot name `feature:main`; both push to `main`. A
 * `scheme://` URL is the exception, since it is a value an effect takes
 * (`curl -X POST *`) and no refspec. On Windows a `/` starts a flag too;
 * elsewhere it starts a path, which is a value.
 */
function effectWord(pattern: string, platform: NodeJS.Platform): RuleWord {
  const word = ruleWord(pattern);
  if (!word.wildcard) return word;
  const effectStart = platform === 'win32' ? /^[-+:/]/ : /^[-+:]/;
  const inWord = colonFree(pattern);
  return {
    matches: (w) => !(effectStart.test(w) && w[0] !== pattern[0]) && (isUrl(w) ? word.matches(w) : inWord.test(w)),
    wildcard: true,
  };
}

/**
 * `entries` are the effect allowlist's; `plannerEntries` the planner allowlist
 * in force, whose `!` entries hold here too; `platform` the one the commands
 * run on, which decides how a flag is spelled and how a path resolves;
 * `userEntries` those of `plannerEntries` the user wrote, all of them unless said.
 */
export function parseEffectAllowlist(
  entries: readonly string[],
  plannerEntries: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
  userEntries: readonly string[] = plannerEntries,
): EffectRules {
  const exclusionsOf = (list: readonly string[]) => parseAllowlist([...list, ...entries].filter((e) => e.trim().startsWith('!')));
  const writtenEntries = scriptExclusionEntries([...userEntries, ...entries]);
  const list: EffectRules = { rules: [], exclusions: exclusionsOf(plannerEntries), written: writtenExclusions(writtenEntries, platform), writtenEntries, platform, ignored: [] };
  for (const raw of entries) {
    const text = raw.trim();
    if (!text || text.startsWith('!')) continue;
    const [binary, ...words] = text.split(/\s+/);
    const reason = invalidity(binary, words);
    if (reason) list.ignored.push({ rule: text, warning: `Ignored the effect allowlist rule "${text}": ${reason}.` });
    else list.rules.push({ text, binary, words: words.map((w) => effectWord(w, platform)) });
  }
  return list;
}

/**
 * The spellings an argument's absolute paths and URLs take that a path or URL
 * exclusion may be written for. A path also stands as a directory, so
 * `!/home/me/.ssh/*` holds for `/home/me/.ssh` itself; a URL also as its origin,
 * the form the planner allowlist matches a web read's scope in.
 */
function targetSpellings(arg: string, platform: NodeJS.Platform): string[] {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const starts = [0, ...(/^-[A-Za-z][^-]/.test(arg) ? [2] : []), ...[...arg.matchAll(/[=@:,]/g)].map((m) => m.index + 1)];
  return starts.flatMap((start) => {
    const target = arg.slice(start);
    if (isUrl(target)) {
      const url = new URL(target);
      return [target, url.href, `${url.origin}/*`];
    }
    const home = target === '~' || /^~[\\/]/.test(target) ? paths.join(os.homedir(), target.slice(1)) : target;
    if (!paths.isAbsolute(home)) return [];
    const abs = paths.normalize(home);
    return [target, abs, paths.join(abs, '*')];
  });
}

function scopeExclusionHolds({ exclusions, platform }: Pick<EffectRules, 'exclusions' | 'platform'>, args: readonly string[]): boolean {
  return args.some((arg) => targetSpellings(arg, platform).some((target) => scopeExcluded(exclusions, target)));
}

/**
 * The commands whose words say what they do outside the repository: what is
 * left to run unsealed once the user has written an exclusion. An allowlist,
 * since a launcher, a shell, an interpreter or an alias can spell an excluded
 * command in ways no list of them would end. A git subcommand comes with the
 * options it may carry, spelled whole: git takes any other by its first
 * letters, and some name a program to run or a file to write, its own
 * configuration among them. A gh or glab one is its first two words, and none
 * that writes a file here is listed.
 */
const GIT_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  push: new Set(['-u', '--set-upstream', '-f', '--force', '--force-with-lease', '-d', '--delete', '-n', '--dry-run', '-q', '--quiet', '-v', '--verbose', '--all', '--atomic', '--follow-tags', '--porcelain', '--prune', '--tags']),
  fetch: new Set(['-q', '--quiet', '-v', '--verbose', '-p', '--prune', '-t', '--tags', '--all', '--depth', '--unshallow']),
  tag: new Set(['-a', '-d', '-f', '-m', '--annotate', '--delete', '--force', '--message']),
};
const DIRECT: Readonly<Record<string, ReadonlySet<string>>> = {
  gh: new Set([
    ...['create', 'view', 'list', 'status', 'checks', 'diff', 'edit', 'comment', 'review', 'ready', 'merge', 'close', 'reopen'].map((verb) => `pr ${verb}`),
    ...['create', 'view', 'list', 'status', 'edit', 'comment', 'close', 'reopen'].map((verb) => `issue ${verb}`),
    ...['view', 'list', 'watch', 'rerun', 'cancel'].map((verb) => `run ${verb}`),
    ...['view', 'list', 'run'].map((verb) => `workflow ${verb}`),
    ...['create', 'view', 'list', 'edit', 'upload'].map((verb) => `release ${verb}`),
    ...['create', 'list', 'edit'].map((verb) => `label ${verb}`),
  ]),
  glab: new Set([
    ...['create', 'view', 'list', 'update', 'note', 'approve', 'merge', 'close', 'reopen'].map((verb) => `mr ${verb}`),
    ...['create', 'view', 'list', 'update', 'note', 'close', 'reopen'].map((verb) => `issue ${verb}`),
    ...['status', 'list', 'get'].map((verb) => `ci ${verb}`),
    ...['create', 'view', 'list'].map((verb) => `release ${verb}`),
  ]),
};

/** A remote by its usual name, or on a host. Any other word may be a folder, and a push to a repository in one runs its hooks here. */
const ON_A_HOST = /^(origin|upstream|(https?|ssh):\/\/[^/].*|[\w.-]+@[\w.-]+:(?!:).+)$/;

function isDirect([program = '', ...args]: readonly string[]): boolean {
  const [subcommand = '', ...rest] = args;
  if (program !== 'git') {
    const words = args.slice(0, 2).join(' ');
    return Object.hasOwn(DIRECT, program) && DIRECT[program].has(words)
      // Short options in one word hide where a value starts: `-dF/a/path`.
      && !args.some((arg) => /^-[^-]./.test(arg))
      // gh expands a file's wildcards itself, so its name is not what it says.
      && !(/^release (create|upload)$/.test(words) && args.some((arg) => /[*?[]/.test(arg)));
  }
  if (!Object.hasOwn(GIT_OPTIONS, subcommand)) return false;
  const named = rest.filter((arg) => !arg.startsWith('-'));
  return rest.every((arg) => !arg.startsWith('-') || GIT_OPTIONS[subcommand].has(arg.split('=')[0]))
    && (subcommand === 'tag' || named.length === 0 || ON_A_HOST.test(named[0]));
}

/** Entries about a tool, a tool server or a search engine, which no script is. */
const NOT_A_SCRIPTS = /^!\s*(mcp:|mcp__|mcp-server:|web_search:)/;

/** Whether the user wrote an exclusion a script can be held to. */
export function userExclusions({ written }: EffectRules): boolean {
  return written.commandExclusions.length > 0 || written.scopeExclusions.length > 0;
}

/** The `!` entries a script can be held to. */
function scriptExclusionEntries(entries: readonly string[]): string[] {
  return [...new Set(entries.map((e) => e.trim()).filter((e) => e.startsWith('!') && !NOT_A_SCRIPTS.test(e)))];
}

/**
 * The exclusions a script is held to, read wider than a rule is: `~`
 * as the home folder too, and in any case, since a disk may not tell two apart.
 */
function writtenExclusions(own: readonly string[], platform: NodeJS.Platform): PlannerAllowlist {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const home = own.flatMap((e) => (/^!\s*~[\\/]/.test(e) ? [`!${paths.join(os.homedir(), e.replace(/^!\s*~/, ''))}`] : []));
  const list = parseAllowlist([...own, ...home]);
  return { ...list, scopeExclusions: list.scopeExclusions.map((re) => new RegExp(re.source, 'i')) };
}

/** The hosts a word names without an `https://` before them: `host/owner/repo`, `-Rhost/owner/repo`, `git@host:repo`, `ssh://host/repo`, and a URL's with a dot after it, each with its port and without. */
function hostSpellings(word: string): string[] {
  const starts = [0, ...(/^-[A-Za-z][^-]/.test(word) ? [2] : []), ...[...word.matchAll(/[=@,]|:\/\//g)].map((m) => m.index + m[0].length)];
  return starts.flatMap((start) => {
    const named = /^([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\.?(:\d+)?(?:[/:](.*))?$/.exec(word.slice(start));
    if (!named) return [];
    const [, host, port = '', rest = ''] = named;
    return ['https', 'http'].flatMap((scheme) => [host, `${host}${port}`].flatMap((at) => [`${scheme}://${at}/${rest.replace(/^\/+/, '')}`, `${scheme}://${at}/*`]));
  });
}

/** Whether an exclusion the user wrote names a command of `body`, or an address or a path in it. */
export function userNames({ written, platform }: EffectRules, body: ScriptBody): boolean {
  if (!('commands' in body)) return false;
  return body.commands.some((argv) => {
    const args = argv.slice(1);
    return commandExcludedBy(written, argv) !== undefined
      || scopeExclusionHolds({ exclusions: written, platform }, args)
      || args.flatMap(hostSpellings).some((scope) => scopeExcluded(written, scope))
      // A way up is not resolved, since the body does not say where it runs.
      || (written.scopeExclusions.length > 0 && args.some((arg) => /(^|[\\/=@,])\.\.([\\/]|$)/.test(arg)));
  });
}

/**
 * Whether an exclusion the user wrote holds for a body that would otherwise
 * run with nobody asked (ADR-0056 M9): it names a command, an address or a
 * path of it, or a command is not one whose words say what it runs
 * ({@link isDirect}). Over-excluding costs a sealed run. The words are read as
 * they are written: the same effect asked for in other words, and what a hook,
 * a link, a configuration file or a remote's name leads to, are not seen.
 */
export function userExcludes(list: EffectRules, body: ScriptBody): boolean {
  if (!userExclusions(list)) return false;
  return !('commands' in body) || !body.commands.every(isDirect) || userNames(list, body);
}

/**
 * Why the user's own exclusions keep a script of the root planner's from
 * running unasked (ADR-0035), as words that follow "the planner allowlist",
 * or undefined where none does. It is read as a child's is (ADR-0056 M9): a
 * body whose words do not say what it runs is held by any exclusion, and an
 * effect rule still covers a command no exclusion names. A read-only script
 * runs sealed, so as a sealed command does (ADR-0036 S3) it is held only to
 * what an exclusion names in it.
 */
export function exclusionHold(list: EffectRules, task: Pick<Task, 'type' | 'commands' | 'script' | 'timeoutMs' | 'readOnly'>): string | undefined {
  const body = scriptBodyOf(task);
  if (!body || !userExclusions(list)) return undefined;
  const rule = 'commands' in body
    ? body.commands.map((argv) => commandExcludedBy(list.written, argv)).find((named) => named !== undefined)
    : excludedBy(body.script, list.written);
  const held = task.readOnly
    ? rule !== undefined || userNames(list, body)
    : userExcludes(list, body) && !(effectRuleFor(list, body) && !userNames(list, body));
  if (!held) return undefined;
  return rule
    ? `excludes a command in it ("${rule}")`
    : `has exclusions that cannot be checked against what it runs (${list.writtenEntries.map((e) => `"${e}"`).join(', ')})`;
}

function covers(rule: EffectRule, argv: readonly string[]): boolean {
  const [binary, ...args] = argv;
  return rule.binary === binary && rule.words.length === args.length && rule.words.every((word, i) => word.matches(args[i]));
}

/**
 * The rules, by name, that cover every command of a `commands` body, or null
 * when one command is not covered, an exclusion holds for one, or the body is
 * a `script`.
 */
export function effectRuleFor(list: EffectRules, body: ScriptBody): string | null {
  if (!('commands' in body) || body.commands.length === 0) return null;
  const used: string[] = [];
  for (const argv of body.commands) {
    const [binary, ...args] = argv;
    if (!binary || isPath(binary) || commandExcluded(list.exclusions, { binary, args }) || scopeExclusionHolds(list, args)) return null;
    const rule = list.rules.find((r) => covers(r, argv));
    if (!rule) return null;
    used.push(rule.text);
  }
  return [...new Set(used)].join(' + ');
}
