import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from '../utils/fsHelpers';
import { processAlive } from '../utils/processTree';
import { textHead } from '../utils/textCut';
import { tryGit, type GitInvoker } from './gitExec';

/** A config as git lists it: each key with its values in order, `null` for a key with no `=`, which reads as true. */
type Config = ReadonlyMap<string, readonly (string | null)[]>;

/** A key of an identity as it was found at an end; `value` and `was` are null where the key was not there. */
interface IdentityChange { key: string; value: string | null; was: string | null }

/** What a task's time left different in one repository's config. */
export interface GitConfigChange {
  /** The repository's root, as it was watched. */
  root: string;
  /** Who commits, and how a commit is signed, as an agent's own commands set it: each put back. */
  identity: IdentityChange[];
  /** The same, where no agent's command shows it: the person's own for all anyone can tell, so left as it is. */
  left: IdentityChange[];
  /** Git's words when it would not put the identity back. */
  refused?: string;
  /** The other keys that changed, left as they are. By name alone: a remote's address can hold a token. */
  others: string[];
}

/** What an agent sets to get a commit past a git that refuses it: who made it, and whether it is signed. */
const IDENTITY = /^(user|author|committer|gpg)\.|^(commit|tag)\.gpgsign$/;
/** Git writes these for itself as a branch is made, pushed or deleted. */
const GITS_OWN = /^branch\./;

/** A call that could write an identity to a config, by git or by hand. Only these are kept. */
const CONFIG_CALL = [/git/i, /config/i, /user|author|committer|gpg|email/i];
const REMOVES = /unset|remove-section|rename-section|\.git[\\/]config/i;
/** A longer one is a file being written, not a command. */
const MAX_CALL_CHARS = 100_000;

/**
 * What a watch goes by, kept beside the config too while it is on, so a
 * process that dies before its tasks end leaves it to the next one.
 */
interface Kept {
  /** The file's texts, oldest first: before the first of the tasks now running, then each one met as an agent's call came in. */
  seen: string[];
  /** The agents' calls that name an identity in a git config. */
  calls: string[];
}

/**
 * `lent` is what processes that still answer have seen, which only tells what
 * an identity was: what else changed is theirs to tell. `turn` is the settling
 * under way.
 */
interface Watched extends Kept { lent: string[]; holders: Set<object>; turn: Promise<unknown> | null }

/**
 * Every config watched in this process, by its file. One list for all
 * sessions: two that run in one repository write one config, and what one's
 * agent wrote must not become what the other puts back.
 */
const watched = new Map<string, Watched>();

/** Every settling under way, for a process about to exit: cut short, it would leave what an agent wrote. Null where none is. */
export function gitConfigsSettled(): Promise<unknown> | null {
  const turns = [...watched.values()].flatMap(({ turn }) => (turn ? [turn] : []));
  return turns.length === 0 ? null : Promise.allSettled(turns);
}

/**
 * A repository's own config over the time tasks run in its worktrees, which
 * all share it: an agent's `git config` there is the person's, and stays. The
 * file does not say who wrote it, so an identity is put back only where an
 * agent's own call shows it, and any other change is told and left. Its text
 * is compared, and git asked only once that differs, so a task that leaves it
 * alone waits on nothing.
 */
export class GitConfigWatch {
  constructor(private readonly invoker: GitInvoker) {}

  /** `holder` starts to run in the repositories at `roots`; one that is none, or whose config cannot be read, is not watched. */
  begin(roots: readonly string[], holder: object): void {
    for (const root of roots) {
      const file = configFileOf(root);
      if (file === null) continue;
      const known = watched.get(file);
      if (known) {
        known.holders.add(holder);
        continue;
      }
      const text = readText(file);
      if (text === null) continue;
      // What another process holds an end to, this one does too: the file may hold what an agent of its wrote.
      const records = recordsBeside(file);
      const seenBy = (dead: boolean) => records.filter((record) => record.dead === dead).flatMap(({ kept }) => kept.seen);
      const entry: Watched = { lent: seenBy(false), seen: [...seenBy(true), text], calls: records.flatMap(({ kept }) => kept.calls), holders: new Set([holder]), turn: null };
      watched.set(file, entry);
      if (keep(file, entry)) for (const record of records) if (record.dead) remove(record.path);
    }
  }

  /** `holder`'s agent made a call with `args`: kept where it could write an identity, with what the file held as it came in. */
  noteCall(holder: object, args: unknown): void {
    for (const [file, entry] of watched) {
      if (!entry.holders.has(holder)) continue;
      const call = textsIn(args).join('\n');
      if (call.length > MAX_CALL_CHARS || !CONFIG_CALL.every((word) => word.test(call))) return;
      const text = readText(file);
      if (text !== null && text !== entry.seen.at(-1)) entry.seen.push(text);
      entry.calls.push(call);
      keep(file, entry);
    }
  }

  /** `holder` no longer runs in them: what its agent did to the identity is put back, and what changed is answered for. Null at once where nothing did. */
  end(roots: readonly string[], holder: object): Promise<GitConfigChange[]> | null {
    const settling: Promise<GitConfigChange | null>[] = [];
    for (const root of roots) {
      const file = configFileOf(root);
      const entry = file === null ? undefined : watched.get(file);
      if (file === null || !entry?.holders.has(holder)) continue;
      const letGo = (): void => {
        entry.holders.delete(holder);
        if (entry.holders.size > 0 || watched.get(file) !== entry) return;
        watched.delete(file);
        remove(recordPath(file));
      };
      if (!entry.turn && entry.lent.length === 0 && readText(file) === entry.seen[0]) {
        letGo();
        continue;
      }
      const turn = Promise.resolve(entry.turn).then(() => this.settle(root, file, entry)).finally(() => {
        if (entry.turn === turn) entry.turn = null;
        letGo();
      });
      entry.turn = turn;
      settling.push(turn);
    }
    return settling.length === 0 ? null : Promise.all(settling).then((changes) => changes.filter((change): change is GitConfigChange => change !== null));
  }

  /**
   * The end a process that died never came to, for its tasks in the
   * repositories at `roots`. Null where no process left a record. One whose
   * number still answers is asked too, since the system may have handed that
   * on: where it does run, its agent's identity goes back early, which it
   * would have at its task's end.
   */
  recover(roots: readonly string[]): Promise<GitConfigChange[]> | null {
    const cut = roots.filter((root) => {
      const file = configFileOf(root);
      return file !== null && !watched.has(file) && recordsBeside(file).length > 0;
    });
    if (cut.length === 0) return null;
    const holder = {};
    this.begin(cut, holder);
    return this.end(cut, holder);
  }

  private async settle(root: string, file: string, entry: Watched): Promise<GitConfigChange | null> {
    const text = readText(file);
    if (text === null || (text === entry.seen[0] && entry.lent.length === 0)) return null;
    const [now, ...seen] = await Promise.all([text, ...entry.lent, ...entry.seen].map((each) => this.read(root, each)));
    const before = seen[entry.lent.length];
    if (!now || !before) return null;
    // A task of another process may have run a command since this one began.
    const calls = [...entry.calls, ...recordsBeside(file).flatMap(({ kept }) => kept.calls)];
    const changed = [...new Set([...before.keys(), ...now.keys()])].filter((key) => !GITS_OWN.test(key)).sort();
    const back = new Map<string, Config>();
    const identity: IdentityChange[] = [];
    const left: IdentityChange[] = [];
    for (const key of changed.filter((each) => IDENTITY.test(each))) {
      const agents = showsSetting(calls, key, now.get(key));
      // The last that no agent's call shows, so one the person set before an agent did comes back too.
      const from = agents ? [...seen].reverse().find((config) => config && !showsSetting(calls, key, config.get(key))) ?? seen[0] ?? before : before;
      if (same(from.get(key), now.get(key))) continue;
      (agents ? identity : left).push({ key, value: now.get(key)?.at(-1) ?? null, was: from.get(key)?.at(-1) ?? null });
      if (agents) back.set(key, from);
    }
    const refused = await this.putBack(root, back, now);
    // The rest is told now, so it is what the next task's end is held to. An identity git would not put back is tried again
    // there, and so is one another task's agent set while this went on.
    const settled = readText(file);
    const after = settled === null ? null : await this.read(root, settled);
    const stands = (key: string): boolean => !IDENTITY.test(key) || same(after?.get(key), (back.get(key) ?? now).get(key));
    if (settled !== null && after && !refused && [...changed, ...after.keys()].every(stands)) {
      entry.lent = [];
      entry.seen = [settled];
      keep(file, entry);
    }
    const others = changed.filter((key) => !IDENTITY.test(key) && !same(before.get(key), now.get(key)));
    if (identity.length + left.length + others.length === 0) return null;
    return { root, identity, left, others, ...(refused ? { refused } : {}) };
  }

  /** Each key of `back` as its config has it, in the place it stands now: one moved below an include would win over it. */
  private async putBack(root: string, back: ReadonlyMap<string, Config>, now: Config): Promise<string | undefined> {
    for (const [key, from] of back) {
      const [first, ...rest] = (from.get(key) ?? []).map((value) => value ?? 'true');
      const steps = first === undefined ? [['--unset-all', key]] : [[now.has(key) ? '--replace-all' : '--add', key, first], ...rest.map((value) => ['--add', key, value])];
      for (const step of steps) {
        const done = await tryGit(this.invoker, root, ['config', '--local', ...step]);
        if (!done.ok) return done.stderr.trim() || `git config ended with ${done.code ?? 'an error'}`;
      }
    }
    return undefined;
  }

  /** `text` as git reads it, with nothing it includes: git follows an include for a config on its standard input, though not for a file. */
  private async read(root: string, text: string): Promise<Config | null> {
    const listed = await tryGit(this.invoker, root, ['config', '--file', '-', '--no-includes', '-z', '--list'], text);
    if (!listed.ok) return null;
    const config = new Map<string, (string | null)[]>();
    for (const entry of listed.stdout.split('\0')) {
      if (entry === '') continue;
      const at = entry.indexOf('\n');
      const key = at < 0 ? entry : entry.slice(0, at);
      config.set(key, [...(config.get(key) ?? []), at < 0 ? null : entry.slice(at + 1)]);
    }
    return config;
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Whether one of `calls` could have left `key` with `values`: it names the key and the value, or, where the key is gone, a removal. */
function showsSetting(calls: readonly string[], key: string, values: readonly (string | null)[] | undefined): boolean {
  const name = key.slice(key.lastIndexOf('.') + 1);
  const value = values?.at(-1) ?? null;
  return calls.some((call) => call.toLowerCase().includes(name) && (values === undefined ? REMOVES.test(call) : value === null || call.includes(value)));
}

/** Every text in a call's arguments, unescaped, whatever its tool names them. */
function textsIn(args: unknown): string[] {
  if (typeof args === 'string') return [args];
  return typeof args === 'object' && args !== null ? Object.values(args).flatMap(textsIn) : [];
}

const RECORD = /^ordewell-config-(\d+)\.json$/;
const recordPath = (file: string, pid = process.pid): string => path.join(path.dirname(file), `ordewell-config-${pid}.json`);

/** Whether `kept` is on disk. A `.git` that takes no file costs only what a crash would have needed. Readable by the user alone, as a remote's address can hold a token. */
function keep(file: string, { seen, calls }: Kept): boolean {
  try {
    writeFileAtomic(recordPath(file), JSON.stringify({ seen, calls }), 0o600);
    return true;
  } catch {
    return false;
  }
}

function remove(record: string): void {
  try {
    fs.unlinkSync(record);
  } catch {
    // Never written, or another process took it over.
  }
}

/** What other processes keep on `file`, and this one's number from an earlier process; `dead` where that one is gone. */
function recordsBeside(file: string): { path: string; dead: boolean; kept: Kept }[] {
  let names: string[];
  try {
    names = fs.readdirSync(path.dirname(file));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const pid = Number(RECORD.exec(name)?.[1] ?? NaN);
    if (Number.isNaN(pid) || (pid === process.pid && watched.has(file))) return [];
    const record = recordPath(file, pid);
    const kept = parseKept(readText(record));
    return kept ? [{ path: record, dead: pid === process.pid || !processAlive(pid), kept }] : [];
  });
}

function parseKept(text: string | null): Kept | null {
  try {
    const kept: unknown = JSON.parse(text ?? 'null');
    if (typeof kept !== 'object' || kept === null || !('seen' in kept) || !('calls' in kept)) return null;
    return isTexts(kept.seen) && isTexts(kept.calls) ? { seen: kept.seen, calls: kept.calls } : null;
  } catch {
    return null;
  }
}

const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every((each) => typeof each === 'string');

/**
 * The config a repository's worktrees share, for a folder in one of them: in
 * the `.git` at or above it, or, where that is a worktree's file, in the
 * folder that worktree's own names as common. Null where it is in none.
 */
function configFileOf(root: string): string | null {
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    const git = path.join(dir, '.git');
    if (fs.existsSync(git)) {
      const own = /^gitdir: (.+)$/m.exec(readText(git) ?? '')?.[1];
      const gitDir = own === undefined ? git : path.resolve(dir, own.trim());
      const common = readText(path.join(gitDir, 'commondir'))?.trim();
      try {
        return fs.realpathSync.native(path.join(common ? path.resolve(gitDir, common) : gitDir, 'config'));
      } catch {
        return null;
      }
    }
    if (path.dirname(dir) === dir) return null;
  }
}

const same = (a: readonly (string | null)[] | undefined, b: readonly (string | null)[] | undefined): boolean =>
  a?.length === b?.length && (a ?? []).every((value, i) => value === b?.[i]);

/** How many keys a notice names before it counts the rest. */
const NAMED_KEYS = 5;
/** Whose value a notice shows: what a commit says of its author. A signing key goes by its name. */
const SHOWN = /\.(name|email)$/;
/** An agent chose the value, and the notice reaches other tasks' prompts. */
const SHOWN_CHARS = 80;

const shown = (key: string, value: string | null): string =>
  value === null ? `${key} was removed` : SHOWN.test(key) ? `${key} was set to ${JSON.stringify(textHead(value, SHOWN_CHARS))}` : `${key} was changed`;
const shownFrom = ({ key, value, was }: IdentityChange): string =>
  `${shown(key, value)}${was !== null && SHOWN.test(key) ? ` (it was ${JSON.stringify(textHead(was, SHOWN_CHARS))})` : ''}`;

/** What a person reads of it, in the task's result and as a notice. `when` opens the sentence (`While task "X" ran`), and `where` names the repository in a group. */
export function gitConfigNotice(when: string, change: GitConfigChange, where: string): string {
  const { identity, left, refused, others } = change;
  const lines: string[] = [];
  if (identity.length > 0) {
    lines.push(`${when}, an agent changed the git identity in ${where}: ${identity.map(({ key, value }) => shown(key, value)).join(', ')}. ${refused
      ? `Ordewell could not put it back (git said: ${refused}): check it with \`git config --local --list\`.`
      : 'Ordewell put it back as it was.'} Commits the agent made itself may carry that identity.`);
  }
  if (left.length > 0) {
    lines.push(`${when}, the git identity in ${where} changed: ${left.map(shownFrom).join(', ')}. Ordewell left it, since no agent's command shows that an agent did it. If you did not either, \`git config --local --edit\` sets it right.`);
  }
  if (others.length > 0) {
    const named = others.slice(0, NAMED_KEYS).join(', ');
    const more = others.length > NAMED_KEYS ? ` and ${others.length - NAMED_KEYS} more` : '';
    lines.push(`${lines.length > 0 ? 'Also changed there, and left as it is' : `${when}, ${where} was changed, and Ordewell left that as it is`}: ${named}${more}. \`git config --local --list\` shows it.`);
  }
  return lines.join(' ');
}
