import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, sep } from 'node:path';
import { parseSshTarget, remoteBasename } from '@ordewell/core/daemon-client';
import type { RecentGit, RecentSession, RecentWorkspace } from '../shared/bridge';
import { readJsonFile, writeJsonFile } from './jsonFile';

export const MAX_RECENTS = 10;

/** What a page may store about a workspace: bounded, so a compromised one cannot bloat the file. */
const MAX_ID = 200;
const MAX_GOAL = 500;
const MAX_STATUS = 32;
const MAX_TIME = 64;
const MAX_BRANCH = 255;

interface Entry {
  path: string;
  /** The machine a remote folder is on; absent for this one. */
  host?: string;
  openedAt: string;
  git?: RecentGit;
  lastSession?: RecentSession;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

export function parseGit(value: unknown): RecentGit | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === 'branch' && boundedString(value.name, MAX_BRANCH) && value.name !== '') return { kind: 'branch', name: value.name };
  if (value.kind === 'detached') return { kind: 'detached' };
  if (value.kind === 'repos' && typeof value.count === 'number' && Number.isInteger(value.count) && value.count >= 0 && value.count <= 10_000) {
    return { kind: 'repos', count: value.count };
  }
  if (value.kind === 'none') return { kind: 'none' };
  return undefined;
}

export function parseSession(value: unknown): RecentSession | undefined {
  if (!isRecord(value)) return undefined;
  const { id, goal, status, updatedAt } = value;
  if (!boundedString(id, MAX_ID) || id === '' || !boundedString(goal, MAX_GOAL)) return undefined;
  if (!boundedString(status, MAX_STATUS) || !boundedString(updatedAt, MAX_TIME)) return undefined;
  return { id, goal, status, updatedAt };
}

function parseEntries(value: unknown): Entry[] {
  if (!isRecord(value) || !Array.isArray(value.entries)) return [];
  const entries: Entry[] = [];
  for (const item of value.entries as unknown[]) {
    if (!isRecord(item)) continue;
    const { path, openedAt, host } = item;
    if (typeof path !== 'string' || path === '' || typeof openedAt !== 'string') continue;
    // A machine name goes to ssh when the entry is reopened, so it is checked as one typed would be.
    if (host !== undefined && (typeof host !== 'string' || !parseSshTarget(host).ok)) continue;
    const git = parseGit(item.git);
    const lastSession = parseSession(item.lastSession);
    entries.push({ path, ...(host !== undefined ? { host } : {}), openedAt, ...(git ? { git } : {}), ...(lastSession ? { lastSession } : {}) });
  }
  return entries.slice(0, MAX_RECENTS);
}

const forgottenKey = (path: string, host: string | undefined): string => `${host ?? ''}\0${path}`;

const same = (entry: Entry, path: string, host: string | undefined): boolean => entry.path === path && entry.host === host;

/** The path as a person reads it: home as `~`. The renderer does not know home, so main says it. */
export function displayPath(path: string, home: string): string {
  if (home === '' || home === sep) return path;
  if (path === home) return '~';
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

/**
 * The welcome window's recent workspaces, newest first, kept in the app's own
 * userData rather than the daemon's: they are this app's history, and a
 * daemon serves other clients that never opened them. Each entry also keeps
 * the last branch and session the welcome window saw, so its card draws them
 * before the daemon answers (design W1, Loading).
 */
export class RecentsStore {
  constructor(
    private readonly file: string,
    private readonly exists: (path: string) => boolean = existsSync,
    private readonly now: () => Date = () => new Date(),
    private readonly home: string = homedir(),
  ) {}

  private readonly forgotten = new Map<string, { entry: Entry; index: number }>();
  private readonly listeners = new Set<(list: RecentWorkspace[]) => void>();

  /** Every change, wherever it came from: the menu's Open Recent and each window's list are redrawn from it. */
  onChange(listener: (list: RecentWorkspace[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * A remote folder (ADR-0084 M5) is named by its machine's path and never
   * checked here: whether it is still there is the remote's to say once
   * connected.
   */
  list(): RecentWorkspace[] {
    return parseEntries(readJsonFile(this.file)).map((entry) => ({
      path: entry.path,
      name: (entry.host !== undefined ? remoteBasename(entry.path) : basename(entry.path)) || entry.path,
      displayPath: entry.host !== undefined ? entry.path : displayPath(entry.path, this.home),
      openedAt: entry.openedAt,
      missing: entry.host !== undefined ? false : !this.exists(entry.path),
      ...(entry.host !== undefined ? { host: entry.host } : {}),
      ...(entry.git ? { git: entry.git } : {}),
      ...(entry.lastSession ? { lastSession: entry.lastSession } : {}),
    }));
  }

  touch(path: string, host?: string): RecentWorkspace[] {
    const entries = parseEntries(readJsonFile(this.file));
    const previous = entries.find((entry) => same(entry, path, host));
    const rest = entries.filter((entry) => !same(entry, path, host));
    this.write([{ ...previous, path, ...(host !== undefined ? { host } : {}), openedAt: this.now().toISOString() }, ...rest]);
    return this.list();
  }

  forget(path: string, host?: string): RecentWorkspace[] {
    const entries = parseEntries(readJsonFile(this.file));
    const index = entries.findIndex((entry) => same(entry, path, host));
    if (index >= 0) this.forgotten.set(forgottenKey(path, host), { entry: entries[index], index });
    this.write(entries.filter((entry) => !same(entry, path, host)));
    return this.list();
  }

  /**
   * Forget's Undo: the entry comes back in its old place with its old time, so
   * undoing does not reorder the list the way reopening would. Only what this
   * store forgot can come back, so Undo cannot add a folder the user never
   * chose.
   */
  unforget(path: string, host?: string): RecentWorkspace[] {
    const key = forgottenKey(path, host);
    const forgotten = this.forgotten.get(key);
    if (!forgotten) return this.list();
    this.forgotten.delete(key);
    const entries = parseEntries(readJsonFile(this.file)).filter((entry) => !same(entry, path, host));
    entries.splice(Math.min(forgotten.index, entries.length), 0, forgotten.entry);
    this.write(entries);
    return this.list();
  }

  /** Clear Recently Opened. Nothing cleared comes back through Undo. */
  clear(): RecentWorkspace[] {
    this.forgotten.clear();
    this.write([]);
    return this.list();
  }

  /**
   * What the welcome window learned from the daemon about a workspace already
   * in the list. A path that is not in it changes nothing: a page records
   * facts about what the user opened, never adds a folder.
   */
  remember(path: unknown, facts: unknown): boolean {
    if (typeof path !== 'string' || !isRecord(facts)) return false;
    const entries = parseEntries(readJsonFile(this.file));
    // A page learns facts from this machine's daemon, so only this machine's folder takes them.
    const entry = entries.find((item) => same(item, path, undefined));
    if (!entry) return false;
    const git = 'git' in facts ? parseGit(facts.git) : undefined;
    const lastSession = 'lastSession' in facts ? parseSession(facts.lastSession) : undefined;
    if (!git && !lastSession) return false;
    if (git) entry.git = git;
    if (lastSession) entry.lastSession = lastSession;
    // The welcome window records these as it draws its list, so telling it
    // would have it draw again, and record again.
    this.write(entries, false);
    return true;
  }

  private write(entries: Entry[], notify = true): void {
    writeJsonFile(this.file, { version: 1, entries: entries.slice(0, MAX_RECENTS) });
    if (!notify || this.listeners.size === 0) return;
    const list = this.list();
    for (const listener of this.listeners) listener(list);
  }
}
