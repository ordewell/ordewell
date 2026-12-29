import * as fs from 'fs';
import * as path from 'path';
import { textHead } from '../utils/textCut';
import { tryGit, type GitInvoker } from './gitExec';

/** A config as git lists it: each key with its values in order, `null` for a key with no `=`, which reads as true. */
type Config = ReadonlyMap<string, readonly (string | null)[]>;

/** What a task's time left different in one repository's config. */
export interface GitConfigChange {
  /** The repository's root, as it was watched. */
  root: string;
  /** Who commits, and how a commit is signed: each key put back, with what it had been set to; null where it was removed. */
  identity: { key: string; value: string | null }[];
  /** Git's words when it would not put the identity back. */
  refused?: string;
  /** The other keys that changed, left as they are. By name alone: a remote's address can hold a token. */
  others: string[];
}

/** What an agent sets to get a commit past a git that refuses it: who made it, and whether it is signed. */
const IDENTITY = /^(user|author|committer|gpg)\.|^(commit|tag)\.gpgsign$/;
/** Git writes these for itself as a branch is made, pushed or deleted. */
const GITS_OWN = /^branch\./;

/** `text` is what the file held before the first of the tasks now running, and every end is held to; `turn` the settling under way. */
interface Watched { text: string; holders: Set<object>; turn: Promise<unknown> | null }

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
 * file does not say who wrote it, so a change the person made meanwhile reads
 * as a task's, which is why every change is told. Its text is compared, and
 * git asked only once that differs, so a task that leaves it alone waits on
 * nothing.
 */
export class GitConfigWatch {
  constructor(private readonly invoker: GitInvoker) {}

  /** `holder` starts to run in the repositories at `roots`; one that is none, or whose config cannot be read, is not watched. */
  begin(roots: readonly string[], holder: object): void {
    for (const root of roots) {
      const file = configFileOf(root);
      if (file === null) continue;
      const known = watched.get(file);
      const text = known ? known.text : readText(file);
      if (text === null) continue;
      if (known) known.holders.add(holder);
      else watched.set(file, { text, holders: new Set([holder]), turn: null });
    }
  }

  /** `holder` no longer runs in them: the identity is put back as it was, and what changed is answered for. Null at once where nothing did. */
  end(roots: readonly string[], holder: object): Promise<GitConfigChange[]> | null {
    const settling: Promise<GitConfigChange | null>[] = [];
    for (const root of roots) {
      const file = configFileOf(root);
      const entry = file === null ? undefined : watched.get(file);
      if (file === null || !entry?.holders.has(holder)) continue;
      const letGo = (): void => {
        entry.holders.delete(holder);
        if (entry.holders.size === 0 && watched.get(file) === entry) watched.delete(file);
      };
      if (!entry.turn && readText(file) === entry.text) {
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

  private async settle(root: string, file: string, entry: Watched): Promise<GitConfigChange | null> {
    const text = readText(file);
    if (text === null || text === entry.text) return null;
    const [before, now] = [await this.read(root, entry.text), await this.read(root, text)];
    if (!before || !now) return null;
    const changed = [...new Set([...before.keys(), ...now.keys()])].filter((key) => !GITS_OWN.test(key) && !same(before.get(key), now.get(key))).sort();
    const identity = changed.filter((key) => IDENTITY.test(key));
    const refused = await this.putBack(root, identity, before, now);
    // The rest is told now, so it is what the next task's end is held to; an identity git would not put back is tried again there.
    if (!refused) entry.text = readText(file) ?? entry.text;
    if (changed.length === 0) return null;
    return {
      root,
      identity: identity.map((key) => ({ key, value: now.get(key)?.at(-1) ?? null })),
      others: changed.filter((key) => !IDENTITY.test(key)),
      ...(refused ? { refused } : {}),
    };
  }

  private async putBack(root: string, keys: readonly string[], before: Config, now: Config): Promise<string | undefined> {
    for (const key of keys) {
      const steps = [
        ...(now.has(key) ? [['--unset-all', key]] : []),
        ...(before.get(key) ?? []).map((value) => ['--add', key, value ?? 'true']),
      ];
      for (const step of steps) {
        const done = await tryGit(this.invoker, root, ['config', '--local', ...step]);
        if (!done.ok) return done.stderr.trim() || `git config ended with ${done.code ?? 'an error'}`;
      }
    }
    return undefined;
  }

  /** `text` as git reads it, with nothing it includes. */
  private async read(root: string, text: string): Promise<Config | null> {
    const listed = await tryGit(this.invoker, root, ['config', '--file', '-', '-z', '--list'], text);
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

/** What a person reads of it, in the task's result and as a notice. `where` names the repository in a group. */
export function gitConfigNotice(title: string, change: GitConfigChange, where: string): string {
  const lines: string[] = [];
  const { identity, refused, others } = change;
  if (identity.length > 0) {
    const set = identity.map(({ key, value }) => (value === null ? `${key} was removed` : SHOWN.test(key) ? `${key} was set to ${JSON.stringify(textHead(value, SHOWN_CHARS))}` : `${key} was changed`)).join(', ');
    lines.push(`While task "${title}" ran, the git identity in ${where} was changed: ${set}. ${refused
      ? `Ordewell could not put it back (git said: ${refused}): check it with \`git config --local --list\`.`
      : 'Ordewell put it back as it was. If you made that change yourself, make it again.'} Commits the task made itself may carry that identity.`);
  }
  if (others.length > 0) {
    const named = others.slice(0, NAMED_KEYS).join(', ');
    const more = others.length > NAMED_KEYS ? ` and ${others.length - NAMED_KEYS} more` : '';
    lines.push(`${identity.length > 0 ? 'Also changed there, and left as it is' : `While task "${title}" ran, ${where} was changed, and Ordewell left that as it is`}: ${named}${more}. \`git config --local --list\` shows it.`);
  }
  return lines.join(' ');
}
