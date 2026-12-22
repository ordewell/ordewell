import { readdirSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';

export interface SshConfigHosts {
  /** Each alias a `Host` line names, once, in the order the file names them. */
  hosts: string[];
  /** What each `Include` line names, unexpanded. */
  includes: string[];
}

const PATTERN = /[*?!]/;

/**
 * One keyword line: `Host a b`, `Host=a`, with the value's quotes taken off.
 * As ssh reads it, a word that starts with `#` outside quotes begins a comment
 * that runs to the end of the line.
 */
function keywordOf(line: string): { keyword: string; values: string[] } | undefined {
  const match = /^\s*([A-Za-z]+)\s*(?:=\s*|\s+)(.*)$/.exec(line);
  if (!match) return undefined;
  const words = match[2].match(/"[^"]*"|\S+/g) ?? [];
  const comment = words.findIndex((word) => word.startsWith('#'));
  const values = comment < 0 ? words : words.slice(0, comment);
  return { keyword: match[1].toLowerCase(), values: values.map((value) => value.replace(/^"(.*)"$/, '$1')) };
}

/**
 * The hosts an ssh config offers by name (ADR-0084 M2): its `Host` aliases. A
 * pattern (`*`, `?`, a `!` negation) matches hosts rather than naming one, so
 * it is not offered.
 */
export function parseSshConfigHosts(text: string): SshConfigHosts {
  const hosts: string[] = [];
  const includes: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*#.*$/, '');
    const entry = keywordOf(line);
    if (!entry) continue;
    if (entry.keyword === 'include') includes.push(...entry.values);
    if (entry.keyword !== 'host') continue;
    for (const value of entry.values) {
      if (value === '' || PATTERN.test(value) || hosts.includes(value)) continue;
      hosts.push(value);
    }
  }
  return { hosts, includes };
}

export interface SshConfigFiles {
  home: string;
  readFile(path: string): string;
  listDir(path: string): string[];
}

const SYSTEM_FILES: SshConfigFiles = {
  home: homedir(),
  readFile: (path) => readFileSync(path, 'utf8'),
  listDir: (path) => readdirSync(path),
};

/** ssh's own limit on nested Includes is 16; a loop stops far sooner here. */
const MAX_DEPTH = 8;

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/**
 * Where an `Include` of the user's config points: `~` is home, and a relative
 * path is under `~/.ssh`, as ssh reads it. A wildcard is followed in the last
 * part of the path only, which covers `config.d/*`.
 */
function includedFiles(pattern: string, files: SshConfigFiles): string[] {
  const expanded = pattern === '~' ? files.home : pattern.startsWith('~/') ? join(files.home, pattern.slice(2)) : pattern;
  const path = isAbsolute(expanded) ? expanded : join(files.home, '.ssh', expanded);
  const name = basename(path);
  if (!/[*?]/.test(name)) return [path];
  if (/[*?]/.test(dirname(path))) return [];
  const match = globToRegExp(name);
  try {
    return files.listDir(dirname(path)).filter((entry) => match.test(entry)).sort().map((entry) => join(dirname(path), entry));
  } catch {
    return [];
  }
}

/**
 * The aliases of `~/.ssh/config` and the files it includes. A file that cannot
 * be read offers nothing, and the free `user@host` field still works.
 */
export function readSshConfigHosts(files: SshConfigFiles = SYSTEM_FILES): string[] {
  const hosts: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string, depth: number): void => {
    if (depth > MAX_DEPTH || seen.has(file)) return;
    seen.add(file);
    let text: string;
    try {
      text = files.readFile(file);
    } catch {
      return;
    }
    const parsed = parseSshConfigHosts(text);
    for (const host of parsed.hosts) if (!hosts.includes(host)) hosts.push(host);
    for (const include of parsed.includes) for (const next of includedFiles(include, files)) visit(next, depth + 1);
  };
  visit(join(files.home, '.ssh', 'config'), 0);
  return hosts;
}
