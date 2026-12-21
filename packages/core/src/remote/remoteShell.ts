/**
 * Every command Ordewell runs on a remote machine (ADR-0084). These are POSIX
 * `sh`, for macOS and Linux remotes; a Windows remote's are in
 * windowsShell.ts, behind the same `RemoteShell`.
 *
 * Two shapes. A script `ssh <host> sh -s` reads on stdin answers in lines
 * that start with `ordewell-remote `, so what a login script prints around
 * them is ignored. A command `ssh -t` runs in a terminal is one line for the
 * remote's login shell, since the terminal's input is the person's.
 */

/** A sign-in on the remote: an agent's own login, and for a runner account the folder it signs in under (ADR-0082). */
export interface RemoteLogin {
  argv: readonly string[];
  account?: { variable: string; home: string };
}

export type RemoteOs = 'posix' | 'windows';

export interface RemoteShell {
  os: RemoteOs;
  /** What ssh runs there to read a script on stdin. */
  command: readonly string[];
  /**
   * Find `ordewell`, start its shared daemon on `port` unless one answers
   * there, and print its version and that port's token. The daemon is
   * detached, so it outlives the ssh session (M4).
   */
  connect(port: number, searchDirs?: readonly string[]): string;
  /** Resolve `path` (`~` is home) to the real folder and list the folders in it. */
  listFolder(path: string): string;
  /** For `ssh -t`: the user's own shell, as a login shell, in the folder `cwd`. */
  terminal(cwd: string): string;
  /**
   * For `ssh -t`: a sign-in in the folder `cwd`, with the PATH the daemon
   * there finds its runners on, under the folder's direnv variables when
   * direnv allows them, and an account's folder over those. The folder's
   * `.ordewell/env` is not read.
   */
  login(cwd: string, login: RemoteLogin): string;
  /**
   * Read the lease file at `lease`, with what only that machine can say of
   * it: its clock, whether the holder's pid lives, and the token of the port
   * the holder names. The token of any other port is not read.
   */
  holder(lease: string): string;
  /**
   * Stop the shared daemon on `port` with the remote's `ordewell`, and wait
   * until `pid`, which that daemon gave as its own, is gone.
   */
  stopDaemon(port: number, pid: number, searchDirs?: readonly string[]): string;
  /** What installs or updates Ordewell there: shown to the person, and run exactly as shown (#374). */
  installCommands: Readonly<Record<RemoteInstallAction, string>>;
  /**
   * Run `installCommands[action]` with nothing on its stdin, passing on what
   * it prints, then say its exit status and the version of the `ordewell`
   * found after it. An update first finds the `ordewell` it updates.
   */
  install(action: RemoteInstallAction, searchDirs?: readonly string[]): string;
}

/** Installing Ordewell where there is none, or updating the one there (ADR-0084, #374). */
export type RemoteInstallAction = 'install' | 'update';

/** An install a surface may offer to run, after asking: `RemoteProblem.install`. */
export interface RemoteInstallOffer {
  action: RemoteInstallAction;
  os: RemoteOs;
}

export const MARK = 'ordewell-remote';

/** The installer script is for macOS and Linux only. */
export const POSIX_INSTALL_COMMANDS: Readonly<Record<RemoteInstallAction, string>> = {
  install: 'curl -fsSL https://ordewell.ai/install.sh | sh',
  update: 'ordewell update',
};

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

/**
 * The per-user folders the daemon adds to its own PATH (`shellPath.ts`'s
 * `posixBinDirs`), so a sign-in finds the agent the daemon would run.
 */
const AGENT_DIRS = [
  '.local/bin', '.opencode/bin', '.claude/bin', '.grok/bin', '.kimi-code/bin', '.bun/bin', '.volta/bin', '.npm-global/bin', 'bin',
].map((dir) => `$HOME/${dir}`).concat('/usr/local/bin', '/opt/homebrew/bin');

const PATH_MARK = '__ORDEWELL_PATH__';

/** Extend PATH as the daemon's `augmentedPath` does: what it has, the login shell's, then the usual folders. */
const AGENT_PATH = [
  `p=$("\${SHELL:-/bin/sh}" -l -c 'echo "${PATH_MARK}\${PATH}${PATH_MARK}"' </dev/null 2>/dev/null | sed -n 's/.*${PATH_MARK}\\(.*\\)${PATH_MARK}.*/\\1/p' | tail -n 1)`,
  `PATH="$PATH\${p:+:$p}${AGENT_DIRS.map((dir) => `:${dir}`).join('')}"; export PATH`,
];

export function portNumber(port: number): number {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error(`Not a port: ${port}`);
  return port;
}

export function processId(pid: number): number {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`Not a process id: ${pid}`);
  return pid;
}

/** The lines that set `o` to the remote's `ordewell`, or say there is none and stop. */
function findOrdewell(searchDirs: readonly string[]): string[] {
  return [
    ...searchPath(searchDirs),
    ...locateOrdewell(),
    `if [ -z "$o" ] || [ ! -x "$o" ]; then echo '${MARK} missing'; exit 0; fi`,
  ];
}

function searchPath(searchDirs: readonly string[]): string[] {
  return [
    `PATH="$PATH${searchDirs.map((dir) => `:${dir}`).join('')}"; export PATH`,
    `printf '${MARK} home %s\\n' "$HOME"`,
  ];
}

/** Set `o` to the remote's `ordewell`, or to nothing. */
function locateOrdewell(): string[] {
  return [
    'o=$(command -v ordewell 2>/dev/null)',
    // A login shell's profile may put it on PATH where a non-login one did not.
    `if [ -z "$o" ] && [ -n "$SHELL" ]; then o=$("$SHELL" -lc 'command -v ordewell' </dev/null 2>/dev/null | tail -n 1); fi`,
  ];
}

const sayVersion = (key: string): string => `printf '${MARK} ${key} %s\\n' "$("$o" --version 2>/dev/null </dev/null | head -n 1)"`;

/** A word every shell reads as itself, so it needs no quoting wherever it lands. */
export function plainWord(word: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$|^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(word)) throw new Error(`Not a plain word: ${JSON.stringify(word)}`);
  return word;
}

/** Enter `cwd` or end the terminal saying it is gone. */
function enter(cwd: string): string {
  const folder = shQuote(cwd);
  return `cd -- ${folder} 2>/dev/null || { printf 'There is no folder %s on this machine.\\n' ${folder}; exit 1; }`;
}

/**
 * A script as the one line `ssh -t` hands the remote's login shell. Encoded,
 * so bash, zsh, fish and csh all read the same few safe characters and only
 * `sh` ever reads the script's own quoting.
 */
function inSh(lines: readonly string[]): string {
  const encoded = Buffer.from(`${lines.join('\n')}\n`, 'utf8').toString('base64');
  return `exec sh -c 'eval "$(echo ${encoded} | base64 --decode)"'`;
}

/**
 * An `sh` on a Windows machine (Git's, or busybox) would take these scripts
 * and answer in paths that machine's daemon does not use.
 */
const WINDOWS_SH = `case "$(uname -s 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*|Windows*) echo '${MARK} windows'; exit 0;; esac`;

export const POSIX_SHELL: RemoteShell = {
  os: 'posix',
  command: ['sh', '-s'],
  connect(port, searchDirs = ORDEWELL_SEARCH_DIRS) {
    portNumber(port);
    return [
      WINDOWS_SH,
      ...findOrdewell(searchDirs),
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
      `for d in *; do [ -d "$d" ] || continue; case "$d" in *'\n'*) continue;; esac; printf '${MARK} entry %s\\n' "$d"; if [ -e "$d/.git" ]; then printf '${MARK} repo %s\\n' "$d"; fi; done`,
      '',
    ].join('\n');
  },
  holder(lease) {
    // The lease is written as indented JSON, so each field is on a line of its own.
    const field = (name: string): string => `$(printf '%s\\n' "$lease" | sed -n 's/^ *"${name}": *\\([0-9][0-9]*\\),*$/\\1/p' | head -n 1)`;
    return [
      `lease=$(cat -- ${shQuote(lease)} 2>/dev/null) || { echo '${MARK} none'; exit 0; }`,
      `printf '%s\\n' "$lease" | sed 's/^/${MARK} lease /'`,
      `printf '${MARK} now %s\\n' "$(date +%s)"`,
      `pid=${field('pid')}`,
      `port=${field('port')}`,
      `if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo '${MARK} alive'; fi`,
      `if [ -n "$port" ]; then printf '${MARK} token %s\\n' "$(cat "$HOME/.ordewell/server-$port.token" 2>/dev/null)"; fi`,
      '',
    ].join('\n');
  },
  terminal(cwd) {
    return inSh([
      enter(cwd),
      'TERM_PROGRAM=Ordewell; COLORTERM=truecolor; export TERM_PROGRAM COLORTERM',
      'exec "${SHELL:-/bin/sh}" -l',
    ]);
  },
  login(cwd, login) {
    const argv = login.argv.map(plainWord);
    const [program] = argv;
    if (program === undefined) throw new Error('No login to run.');
    let account = '';
    if (login.account) {
      const { variable, home } = login.account;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw new Error(`Not a variable name: ${JSON.stringify(variable)}`);
      // Through `env`, so it also stands over what direnv sets.
      account = `env ${variable}=${shQuote(home)} `;
    }
    const command = `${account}${argv.join(' ')}`;
    return inSh([
      enter(cwd),
      ...AGENT_PATH,
      `command -v ${program} >/dev/null 2>&1 || { echo '${program} is not installed on this machine, or is not on your PATH.'; exit 127; }`,
      `if command -v direnv >/dev/null 2>&1 && direnv exec . true >/dev/null 2>&1; then exec direnv exec . ${command}; fi`,
      `exec ${command}`,
    ]);
  },
  stopDaemon(port, pid, searchDirs = ORDEWELL_SEARCH_DIRS) {
    portNumber(port);
    processId(pid);
    return [
      ...findOrdewell(searchDirs),
      `out=$("$o" stop --server --port ${port} 2>&1 </dev/null)`,
      `if [ $? -ne 0 ]; then echo '${MARK} stop-failed'; printf '%s\\n' "$out" | tail -n 5 | sed 's/^/${MARK} log /'; exit 0; fi`,
      // The port is free only once the process is gone; a start before that would find it still held.
      `i=0; while kill -0 ${pid} 2>/dev/null; do i=$((i+1)); if [ "$i" -ge 15 ]; then echo '${MARK} still-running'; exit 0; fi; sleep 1; done`,
      `echo '${MARK} stopped'`,
      '',
    ].join('\n');
  },
  installCommands: POSIX_INSTALL_COMMANDS,
  install(action, searchDirs = ORDEWELL_SEARCH_DIRS) {
    const command = POSIX_INSTALL_COMMANDS[action];
    return [
      WINDOWS_SH,
      ...(action === 'update'
        // The `ordewell` the command names is the one found, wherever it is.
        ? [...findOrdewell(searchDirs), sayVersion('before'), 'PATH="${o%/*}:$PATH"; export PATH']
        : searchPath(searchDirs)),
      `{ ${command}; } </dev/null 2>&1`,
      `printf '${MARK} status %s\\n' "$?"`,
      'hash -r 2>/dev/null',
      ...locateOrdewell(),
      `if [ -n "$o" ] && [ -x "$o" ]; then ${sayVersion('version')}; fi`,
      '',
    ].join('\n');
  },
};

export type InstallOutput =
  /** `before` is an update's version before it ran; `version` is the version found after, if any. */
  | { kind: 'ran'; status: number; version?: string; before?: string }
  /** An update found no `ordewell` to update. */
  | { kind: 'missing' }
  | { kind: 'windows' }
  | { kind: 'unreadable' };

export function parseInstallOutput(stdout: string): InstallOutput {
  const lines = markedLines(stdout);
  const first = (key: string): string | undefined => lines.find((line) => line.key === key)?.value.trim();
  if (first('windows') !== undefined) return { kind: 'windows' };
  if (first('missing') !== undefined) return { kind: 'missing' };
  const status = first('status');
  if (status === undefined || !/^-?\d+$/.test(status)) return { kind: 'unreadable' };
  const version = first('version');
  const before = first('before');
  return { kind: 'ran', status: Number(status), ...(version ? { version } : {}), ...(before ? { before } : {}) };
}

/** Whether a line of a script's output is one of its answers, rather than what the command it ran printed. */
export function isMarkedLine(line: string): boolean {
  return line.startsWith(`${MARK} `);
}

export type StopOutput =
  | { kind: 'stopped' }
  | { kind: 'missing' }
  | { kind: 'failed'; output: string }
  | { kind: 'still-running' }
  | { kind: 'unreadable' };

export function parseStopOutput(stdout: string): StopOutput {
  const lines = markedLines(stdout);
  const has = (key: string): boolean => lines.some((line) => line.key === key);
  if (has('missing')) return { kind: 'missing' };
  if (has('stop-failed')) {
    return { kind: 'failed', output: lines.filter((line) => line.key === 'log').map((line) => line.value).join('\n').trim() };
  }
  if (has('still-running')) return { kind: 'still-running' };
  return has('stopped') ? { kind: 'stopped' } : { kind: 'unreadable' };
}

function markedLines(stdout: string): Array<{ key: string; value: string }> {
  const lines: Array<{ key: string; value: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(`${MARK} `)) continue;
    const rest = line.slice(MARK.length + 1);
    const space = rest.indexOf(' ');
    lines.push(space < 0 ? { key: rest, value: '' } : { key: rest.slice(0, space), value: rest.slice(space + 1) });
  }
  return lines;
}

export type ConnectOutput =
  /** `defaultShell` is a Windows sshd's DefaultShell, where one is set. */
  | { kind: 'ready'; home: string; version?: string; token: string; defaultShell?: string }
  | { kind: 'missing'; home: string }
  | { kind: 'daemon-failed'; home: string; version?: string; output: string }
  /** A Windows machine's `sh` answered: its own scripts are windowsShell.ts's. */
  | { kind: 'windows' }
  /** No marker came back: the script never ran, or something else answered. */
  | { kind: 'unreadable' };

export function parseConnectOutput(stdout: string): ConnectOutput {
  const lines = markedLines(stdout);
  const first = (key: string): string | undefined => lines.find((line) => line.key === key)?.value;
  if (first('windows') !== undefined) return { kind: 'windows' };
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
  const defaultShell = first('shell')?.trim();
  return { kind: 'ready', home, ...version, token, ...(defaultShell ? { defaultShell } : {}) };
}

export type HolderOutput =
  /** The lease file's text, with what that machine says of it; `now` is its clock, in seconds. */
  | { kind: 'lease'; lease: string; now: number; alive: boolean; token?: string }
  | { kind: 'none' }
  | { kind: 'unreadable' };

export function parseHolderOutput(stdout: string): HolderOutput {
  const lines = markedLines(stdout);
  if (lines.some((line) => line.key === 'none')) return { kind: 'none' };
  const now = Number(lines.find((line) => line.key === 'now')?.value);
  if (!Number.isFinite(now) || now <= 0) return { kind: 'unreadable' };
  const lease = lines.filter((line) => line.key === 'lease').map((line) => line.value).join('\n');
  const token = lines.find((line) => line.key === 'token')?.value.trim();
  return { kind: 'lease', lease, now, alive: lines.some((line) => line.key === 'alive'), ...(token ? { token } : {}) };
}

/** Folders past this many are not listed: a picker of thousands helps no one. */
const MAX_FOLDERS = 2000;

export type FolderOutput =
  /** `repos` are the listed folders that hold a `.git`, a folder or a worktree's file. */
  | { ok: true; path: string; folders: string[]; repos: string[] }
  | { ok: false; reason: 'missing' | 'unreadable' };

export function parseFolderOutput(stdout: string): FolderOutput {
  const lines = markedLines(stdout);
  if (lines.some((line) => line.key === 'missing')) return { ok: false, reason: 'missing' };
  const path = lines.find((line) => line.key === 'folder')?.value;
  if (!path) return { ok: false, reason: 'unreadable' };
  const named = (key: string): string[] => lines.filter((line) => line.key === key && line.value !== '').map((line) => line.value);
  const folders = named('entry').sort((a, b) => a.localeCompare(b)).slice(0, MAX_FOLDERS);
  const repos = new Set(named('repo'));
  return { ok: true, path, folders, repos: folders.filter((name) => repos.has(name)) };
}
