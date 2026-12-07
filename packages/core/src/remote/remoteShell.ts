/**
 * Every command Ordewell runs on a remote machine (ADR-0084), as the script
 * `ssh <host> sh -s` reads on stdin. These are POSIX `sh`, for macOS and
 * Linux remotes; a Windows remote gets a `RemoteShell` of its own beside this
 * one, and nothing else changes.
 *
 * A script answers in lines that start with `ordewell-remote `, so what a
 * login script prints around them is ignored.
 */

export interface RemoteShell {
  /**
   * Find `ordewell`, start its shared daemon on `port` unless one answers
   * there, and print its version and that port's token. The daemon is
   * detached, so it outlives the ssh session (M4).
   */
  connect(port: number, searchDirs?: readonly string[]): string;
  /** Resolve `path` (`~` is home) to the real folder and list the folders in it. */
  listFolder(path: string): string;
}

const MARK = 'ordewell-remote';

/** One `sh` word holding exactly `value`: in single quotes, where nothing is special but the quote itself. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A path as one `sh` word, with a leading `~` read as `$HOME`, as a person typing it means. */
function shPath(path: string): string {
  if (path === '~' || path === '') return '"$HOME"';
  if (path.startsWith('~/')) return `"$HOME"/${shQuote(path.slice(2))}`;
  return shQuote(path);
}

/**
 * Where `ordewell` is when a non-login ssh shell's PATH misses it: the
 * installer's folder, npm's usual user prefix, and Homebrew's two prefixes.
 * Each is a fixed string the script expands, never user input.
 */
export const ORDEWELL_SEARCH_DIRS: readonly string[] = ['$HOME/.local/bin', '$HOME/.npm-global/bin', '/opt/homebrew/bin', '/usr/local/bin'];

export const POSIX_SHELL: RemoteShell = {
  connect(port, searchDirs = ORDEWELL_SEARCH_DIRS) {
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error(`Not a port: ${port}`);
    return [
      `PATH="$PATH${searchDirs.map((dir) => `:${dir}`).join('')}"; export PATH`,
      `printf '${MARK} home %s\\n' "$HOME"`,
      'o=$(command -v ordewell 2>/dev/null)',
      // A login shell's profile may put it on PATH where a non-login one did not.
      `if [ -z "$o" ] && [ -n "$SHELL" ]; then o=$("$SHELL" -lc 'command -v ordewell' </dev/null 2>/dev/null | tail -n 1); fi`,
      `if [ -z "$o" ] || [ ! -x "$o" ]; then echo '${MARK} missing'; exit 0; fi`,
      `printf '${MARK} version %s\\n' "$("$o" --version 2>/dev/null </dev/null | head -n 1)"`,
      `out=$("$o" web --daemon --port ${port} 2>&1 </dev/null)`,
      `if [ $? -ne 0 ]; then echo '${MARK} daemon-failed'; printf '%s\\n' "$out" | tail -n 5 | sed 's/^/${MARK} log /'; exit 0; fi`,
      `printf '${MARK} token %s\\n' "$(cat "$HOME/.ordewell/server-${port}.token" 2>/dev/null)"`,
      '',
    ].join('\n');
  },
  listFolder(path) {
    return [
      `cd -- ${shPath(path)} 2>/dev/null || { echo '${MARK} missing'; exit 0; }`,
      `printf '${MARK} folder %s\\n' "$(pwd -P)"`,
      // A name with a line break in it would read as two; it is left out.
      `for d in *; do [ -d "$d" ] || continue; case "$d" in *'\n'*) continue;; esac; printf '${MARK} entry %s\\n' "$d"; done`,
      '',
    ].join('\n');
  },
};

function markedLines(stdout: string): Array<{ key: string; value: string }> {
  const lines: Array<{ key: string; value: string }> = [];
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(`${MARK} `)) continue;
    const rest = line.slice(MARK.length + 1);
    const space = rest.indexOf(' ');
    lines.push(space < 0 ? { key: rest, value: '' } : { key: rest.slice(0, space), value: rest.slice(space + 1) });
  }
  return lines;
}

export type ConnectOutput =
  | { kind: 'ready'; home: string; version?: string; token: string }
  | { kind: 'missing'; home: string }
  | { kind: 'daemon-failed'; home: string; version?: string; output: string }
  /** No marker came back: the script never ran, or something else answered. */
  | { kind: 'unreadable' };

export function parseConnectOutput(stdout: string): ConnectOutput {
  const lines = markedLines(stdout);
  const first = (key: string): string | undefined => lines.find((line) => line.key === key)?.value;
  const home = first('home');
  if (home === undefined) return { kind: 'unreadable' };
  if (first('missing') !== undefined) return { kind: 'missing', home };
  const raw = first('version')?.trim();
  const version = raw ? { version: raw } : {};
  const token = first('token')?.trim();
  if (first('daemon-failed') !== undefined || !token) {
    const output = lines.filter((line) => line.key === 'log').map((line) => line.value).join('\n').trim();
    return { kind: 'daemon-failed', home, ...version, output };
  }
  return { kind: 'ready', home, ...version, token };
}

/** Folders past this many are not listed: a picker of thousands helps no one. */
const MAX_FOLDERS = 2000;

export type FolderOutput =
  | { ok: true; path: string; folders: string[] }
  | { ok: false; reason: 'missing' | 'unreadable' };

export function parseFolderOutput(stdout: string): FolderOutput {
  const lines = markedLines(stdout);
  if (lines.some((line) => line.key === 'missing')) return { ok: false, reason: 'missing' };
  const path = lines.find((line) => line.key === 'folder')?.value;
  if (!path) return { ok: false, reason: 'unreadable' };
  const folders = lines.filter((line) => line.key === 'entry' && line.value !== '').map((line) => line.value);
  return { ok: true, path, folders: folders.sort((a, b) => a.localeCompare(b)).slice(0, MAX_FOLDERS) };
}
