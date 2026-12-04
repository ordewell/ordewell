import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BUILTIN_MANIFESTS } from '../plugins/builtin';
import type { RunnerAccountSupport, RunnerManifest } from '../plugins/types';
import { commandLine } from '../models/ScriptTask';
import { globalDataDir } from '../utils/globalDataDir';
import { writeFileAtomic } from '../utils/fsHelpers';
import { withFileLock } from '../utils/fileLock';
import { RUNNER_LABELS } from './runnerCatalog';
import { signInOf } from './signInHint';
import { ACCOUNT_ID, accountIdFor, accountRunnerId, accountRunnerLabel, splitRunnerId, type RunnerAccountRef } from './runnerAccountIds';

/**
 * Runner accounts (ADR-0082): several sign-ins for one coding agent, each its
 * own runner (`claude-code:work`) and, where the agent plans, its own planner.
 * An account is a name and a folder; the agent's manifest names the variable
 * that moves its sign-in there, and every probe and spawn of the account's
 * runner sets it. Kept for the user, in `~/.ordewell/accounts.json`, never in
 * a repository: which logins a person holds is theirs, not a project's.
 */
export interface RunnerAccount extends RunnerAccountRef {
  /** The absolute folder the agent signs in under for this account. */
  home: string;
}

export interface AddRunnerAccount {
  runner: string;
  label: string;
  /** Derived from the label when absent. */
  id?: string;
  /** An existing folder to sign in under, `~` read as the user's home; Ordewell creates one under `~/.ordewell/accounts` when absent. */
  home?: string;
}

/** A request the store cannot do, worded for the person who asked; `status` is the HTTP answer a daemon gives it. */
export class RunnerAccountError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message);
    this.name = 'RunnerAccountError';
  }
}

const FILE_VERSION = 1;
const MAX_LABEL = 40;

export function runnerAccountsFile(): string {
  return path.join(globalDataDir(), 'accounts.json');
}

/** Where a new account's folder goes when the user names none. */
export function defaultAccountHome(runner: string, id: string): string {
  return path.join(globalDataDir(), 'accounts', runner, id);
}

function manifestOf(runner: string): RunnerManifest | undefined {
  return BUILTIN_MANIFESTS.find((manifest) => manifest.name === runner);
}

/** How an agent takes accounts, or undefined for one with no proven support (ADR-0082). */
export function runnerAccountSupport(runner: string): RunnerAccountSupport | undefined {
  return manifestOf(runner)?.accounts;
}

/** The agents that take accounts, in picker order. */
export function accountRunners(): string[] {
  return BUILTIN_MANIFESTS.filter((manifest) => manifest.accounts).map((manifest) => manifest.name);
}

const andList = (items: readonly string[]): string => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items.join(''));

function labelOf(runner: string): string {
  return manifestOf(runner)?.displayName ?? runner;
}

function expandHome(folder: string): string {
  const home = os.homedir();
  if (folder === '~') return home;
  if (folder.startsWith('~/') || folder.startsWith('~\\')) return path.join(home, folder.slice(2));
  return folder;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** One saved entry, or null for one this version cannot use: a hand edit, or an agent whose support was withdrawn. */
function parseEntry(raw: unknown): RunnerAccount | null {
  if (!isRecord(raw)) return null;
  const { runner, id, label, home } = raw;
  if (typeof runner !== 'string' || typeof id !== 'string' || typeof label !== 'string' || typeof home !== 'string') return null;
  if (!runnerAccountSupport(runner) || !ACCOUNT_ID.test(id) || !label.trim() || !path.isAbsolute(home)) return null;
  return { runner, id, runnerId: accountRunnerId(runner, id), label, home };
}

interface Store {
  stamp: string | null;
  accounts: RunnerAccount[];
  /** Saved entries this version cannot use, kept as they are so a save never drops another version's accounts. */
  kept: unknown[];
  /** The file is there but could not be read: a save would write over accounts nobody has seen. */
  unreadable: boolean;
}

let cache: (Store & { file: string }) | undefined;

function stampOf(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch {
    return null;
  }
}

function readStore(file: string): Store {
  const stamp = stampOf(file);
  if (stamp === null) return { stamp, accounts: [], kept: [], unreadable: false };
  if (cache?.file === file && cache.stamp === stamp) return cache;
  const store: Store = { stamp, accounts: [], kept: [], unreadable: false };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isRecord(parsed) || !Array.isArray(parsed.accounts)) throw new Error('no accounts list');
    const seen = new Set<string>();
    for (const entry of parsed.accounts) {
      const account = parseEntry(entry);
      if (!account) store.kept.push(entry);
      else if (!seen.has(account.runnerId)) {
        seen.add(account.runnerId);
        store.accounts.push(account);
      }
    }
  } catch {
    store.accounts = [];
    store.kept = [];
    store.unreadable = true;
  }
  cache = { file, ...store };
  return store;
}

/**
 * Every account this machine holds, in the order they were added. Read again
 * only when the file changed, since every runner list and spawn asks; a file
 * that cannot be read holds none, so a hand edit gone wrong costs the accounts
 * and never the plain runners.
 */
export function listRunnerAccounts(): RunnerAccount[] {
  return readStore(runnerAccountsFile()).accounts.map((account) => ({ ...account }));
}

/** How often a save starts over from what another process saved before it writes regardless. */
const SAVE_TRIES = 5;

/**
 * Makes `change` to the accounts as the file holds them now, and saves them.
 * VS Code's extension host and the daemon both write this file: when it moved
 * between this read and the write, the change is made afresh from what the
 * other process saved, so neither undoes the other. The look and the write are
 * one step under the file's lock. A file that could not be read is never
 * written over, and entries this version cannot use are saved as they were.
 */
function update<T>(change: (accounts: RunnerAccount[]) => { accounts: readonly RunnerAccount[]; result: T }): T {
  const file = runnerAccountsFile();
  for (let tries = 1; ; tries++) {
    const store = readStore(file);
    if (store.unreadable) {
      throw new RunnerAccountError(`${file} could not be read, so it will not be overwritten: fix or remove it and try again.`, 409);
    }
    const { accounts, result } = change(store.accounts.map((account) => ({ ...account })));
    const entries = [...accounts.map(({ runner, id, label, home }) => ({ runner, id, label, home })), ...store.kept];
    const content = `${JSON.stringify({ version: FILE_VERSION, accounts: entries }, null, 2)}\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const saved = withFileLock(file, () => {
      if (tries < SAVE_TRIES && stampOf(file) !== store.stamp) return false;
      writeFileAtomic(file, content);
      return true;
    }, 'save the accounts file');
    cache = undefined;
    if (saved) return result;
  }
}

export function findRunnerAccount(runnerId: string): RunnerAccount | undefined {
  const { account } = splitRunnerId(runnerId);
  if (account === undefined) return undefined;
  return listRunnerAccounts().find((entry) => entry.runnerId === runnerId);
}

/**
 * How a runner is named to a person: an agent's own label, and an account's
 * runner as its agent and its label (`Claude Code · Work`), its id standing in
 * for an account this machine no longer holds.
 */
export function runnerLabel(runnerId: string): string {
  const { runner, account } = splitRunnerId(runnerId);
  if (account === undefined) return RUNNER_LABELS[runnerId] ?? runnerId;
  return accountRunnerLabel(RUNNER_LABELS[runner] ?? labelOf(runner), findRunnerAccount(runnerId)?.label ?? account);
}

function indexOf(accounts: readonly RunnerAccount[], runnerId: string): number {
  const index = accounts.findIndex((entry) => entry.runnerId === runnerId);
  if (index < 0) throw missing(runnerId, 404);
  return index;
}

function missing(runnerId: string, status: 400 | 404 = 400): RunnerAccountError {
  const { runner, account } = splitRunnerId(runnerId);
  return new RunnerAccountError(`No account "${account ?? runnerId}" for ${labelOf(runner)} on this machine.`, status);
}

/**
 * Why a runner id has no manifest: for an account's runner, that this machine
 * does not hold the account (ADR-0082 A6), which is what the person can act on.
 */
export function unregisteredRunnerMessage(runnerId: string): string {
  return splitRunnerId(runnerId).account === undefined ? `No runner manifest is registered for "${runnerId}".` : missing(runnerId).message;
}

function cleanLabel(label: string): string {
  const trimmed = label.trim().replace(/\s+/g, ' ');
  if (!trimmed) throw new RunnerAccountError('An account needs a name, such as Work or Personal.');
  if (trimmed.length > MAX_LABEL) throw new RunnerAccountError(`An account's name is at most ${MAX_LABEL} characters.`);
  return trimmed;
}

/** Refuses a label another account of `runner` holds, in any case: two equal rows in a picker cannot be told apart. */
function refuseTakenLabel(accounts: readonly RunnerAccount[], runner: string, label: string, except?: string): void {
  const holder = accounts.find((entry) => entry.runner === runner && entry.runnerId !== except && entry.label.toLowerCase() === label.toLowerCase());
  if (holder) throw new RunnerAccountError(`${labelOf(runner)} already has an account named "${holder.label}": choose another name.`, 409);
}

/**
 * The folder a path ends at once every link on it is followed, made or not:
 * the part that exists is resolved, a link that leads nowhere yet is followed
 * to where it points, and the rest is joined on. A link must not let an account
 * share the default sign-in or another account's folder.
 */
function canonicalFolder(folder: string, depth = 0): string {
  const resolved = path.resolve(folder);
  if (depth > 32) return resolved;
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Not all of it exists: a dangling link, or a folder not made yet.
  }
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) {
      return canonicalFolder(path.resolve(path.dirname(resolved), fs.readlinkSync(resolved)), depth + 1);
    }
  } catch {
    // Nothing at this path at all.
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  return path.join(canonicalFolder(parent, depth), path.basename(resolved));
}

const sameFolder = (a: string, b: string): boolean => {
  const fold = (folder: string) => (process.platform === 'win32' || process.platform === 'darwin' ? folder.toLowerCase() : folder);
  return fold(canonicalFolder(a)) === fold(canonicalFolder(b));
};

/**
 * Add an account: its id, from the label unless one is given; its folder,
 * created under `~/.ordewell/accounts/<runner>/<id>` unless the user points at
 * one, which is created when missing. Nothing signs in here: the account's
 * runner reads as signed out until its login runs.
 */
export function addRunnerAccount(request: AddRunnerAccount): RunnerAccount {
  const support = runnerAccountSupport(request.runner);
  if (!support) {
    const supported = accountRunners().map(labelOf);
    throw new RunnerAccountError(`${labelOf(request.runner)} has no accounts in Ordewell: only ${andList(supported)} do.`);
  }
  const label = cleanLabel(request.label);
  return update((accounts) => {
    refuseTakenLabel(accounts, request.runner, label);
    const taken = new Set(accounts.filter((entry) => entry.runner === request.runner).map((entry) => entry.id));

    let id: string;
    if (request.id !== undefined) {
      if (!ACCOUNT_ID.test(request.id)) throw new RunnerAccountError(`"${request.id}" cannot be an account id: use lowercase letters, digits and dashes, at most 32.`);
      if (taken.has(request.id)) throw new RunnerAccountError(`${labelOf(request.runner)} already has an account "${request.id}".`, 409);
      id = request.id;
    } else {
      const base = accountIdFor(label);
      id = base;
      for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 32 - `-${n}`.length)}-${n}`;
    }

    const home = request.home === undefined ? defaultAccountHome(request.runner, id) : expandHome(request.home.trim());
    if (!path.isAbsolute(home)) throw new RunnerAccountError(`An account's folder must be an absolute path or start with ~: "${request.home}" is neither.`);
    if (sameFolder(home, expandHome(support.defaultHome))) {
      throw new RunnerAccountError(`${support.defaultHome} is ${labelOf(request.runner)}'s default sign-in, which the plain ${labelOf(request.runner)} runner already uses: choose another folder.`, 409);
    }
    const sharing = accounts.find((entry) => entry.runner === request.runner && sameFolder(entry.home, home));
    if (sharing) throw new RunnerAccountError(`${sharing.label} already uses ${home}: two accounts in one folder would be one sign-in.`, 409);
    try {
      fs.mkdirSync(home, { recursive: true });
    } catch (err) {
      throw new RunnerAccountError(`Could not create ${home}: ${err instanceof Error ? err.message : String(err)}`);
    }

    const account: RunnerAccount = { runner: request.runner, id, runnerId: accountRunnerId(request.runner, id), label, home };
    return { accounts: [...accounts, account], result: { ...account } };
  });
}

/** A new label only: the id, and every plan and setting that names it, stay. */
export function renameRunnerAccount(runnerId: string, label: string): RunnerAccount {
  const cleaned = cleanLabel(label);
  return update((accounts) => {
    const index = indexOf(accounts, runnerId);
    refuseTakenLabel(accounts, accounts[index].runner, cleaned, runnerId);
    accounts[index] = { ...accounts[index], label: cleaned };
    return { accounts, result: { ...accounts[index] } };
  });
}

/** Forget an account. Its folder, and the sign-in in it, are left where they are. */
export function removeRunnerAccount(runnerId: string): RunnerAccount {
  return update((accounts) => {
    const [removed] = accounts.splice(indexOf(accounts, runnerId), 1);
    return { accounts, result: removed };
  });
}

/**
 * The variables a probe or spawn of `runnerId` adds on top of the workspace's:
 * none for a plain runner, the account's folder under its agent's variable for
 * an account's. An account this machine does not hold throws: running it on
 * the default sign-in instead would be another account than the plan names.
 */
export function accountEnv(runnerId: string): Record<string, string> {
  const { runner, account } = splitRunnerId(runnerId);
  if (account === undefined) return {};
  const support = runnerAccountSupport(runner);
  const found = support && findRunnerAccount(runnerId);
  if (!support || !found) throw missing(runnerId);
  return { [support.homeVariable]: found.home };
}

/**
 * How an account is signed in: the agent's own login, which Ordewell runs
 * under the account's folder, or, for an agent with no login Ordewell can run
 * (Pi, Qwen Code), the sentence that says how to sign in there by hand, since
 * its bare command would sign in the default folder instead (ADR-0082).
 */
export type AccountSignIn = { login: string[] } | { byHand: string };

export function accountSignIn(account: RunnerAccount, platform: NodeJS.Platform = process.platform): AccountSignIn {
  const manifest = accountManifest(account, platform);
  if (!manifest) throw missing(account.runnerId);
  const { login, byHand } = signInOf(manifest);
  if (login) return { login };
  // accountManifest gives every account with no login a by-hand clause.
  const clause = byHand ?? `sign in to ${manifest.displayName}`;
  return { byHand: `${clause[0].toUpperCase()}${clause.slice(1)}.` };
}

/**
 * The account's runner as the registry lists it: its agent's manifest under
 * the account's id and label. Its by-hand sign-in names the account's folder,
 * since every hint built from it (the runner row, the planner gate) would
 * otherwise send the person to the bare command, which signs in the default
 * folder (ADR-0082).
 */
export function accountManifest(account: RunnerAccount, platform: NodeJS.Platform = process.platform): RunnerManifest | undefined {
  const base = manifestOf(account.runner);
  const support = base?.accounts;
  if (!base || !support) return undefined;
  const byHand = base.signIn ?? (signInOf(base).login ? undefined : `sign in to ${base.displayName}`);
  return {
    ...base,
    name: account.runnerId,
    displayName: accountRunnerLabel(base.displayName, account.label),
    ...(byHand ? { signIn: `with ${homeSetting(support.homeVariable, account.home, platform)}, ${byHand}` } : {}),
    account: { runner: account.runner, id: account.id, label: account.label, home: account.home, env: { [support.homeVariable]: account.home } },
  };
}

/**
 * The folder variable as the by-hand hint sets it. On POSIX it is the shell's
 * own assignment, quoted so it is right when copied. Windows has no one shell:
 * cmd keeps single quotes as part of the value and PowerShell sets a variable
 * another way, so there the folder is shown plainly, apart from any syntax.
 */
function homeSetting(variable: string, home: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `${variable} set to ${home}` : `${variable}=${commandLine([home])} set`;
}

/** A built-in runner's manifest by id, an account's runner included; undefined for an id that names neither. */
export function builtinManifestOf(runnerId: string): RunnerManifest | undefined {
  const plain = manifestOf(runnerId);
  if (plain) return plain;
  const account = findRunnerAccount(runnerId);
  return account && accountManifest(account);
}

/** `env` as an account's runner is launched with it: the account's variables over the workspace's (ADR-0082). */
export function withAccountEnv<T extends Readonly<Record<string, string | undefined>>>(manifest: Pick<RunnerManifest, 'account'> | undefined, env: T): T {
  return manifest?.account ? { ...env, ...manifest.account.env } : env;
}
