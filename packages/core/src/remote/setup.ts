/**
 * The pieces of the setup helper (ADR-0084 M13) for a machine ssh cannot log
 * into without a password yet. Everything here is on this computer's side: the
 * key, the commands the person answers in a terminal, the alias in
 * `~/.ssh/config` and the test. Nothing here sees a password or a passphrase.
 */
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs';
import { delimiter, join } from 'path';
import { shQuote } from './remoteShell';
import { parseSshTarget } from './sshArgs';
import { readSshConfigHosts } from './sshConfig';
import { sshProblem, type Ssh, type SshProblem } from './ssh';
import { windowsAppendKeyCommand } from './windowsShell';

export interface SshHostEntry {
  alias: string;
  user: string;
  host: string;
  /** As the config writes it, `~/.ssh/<name>`. */
  identityFile: string;
}

export type SshHostAppend = { ok: true } | { ok: false; message: string };

/** No dots, so an alias can never take the place of a real host name such as `github.com`. */
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const SSH_ALIAS_RULE = 'A short name holds up to 32 letters, digits, dashes and underscores, and starts with a letter or digit.';

export type SetupInput =
  | { ok: true; target: string; user: string; host: string; alias: string }
  | { ok: false; message: string };

/** What the helper asks for: the machine as `user@host`, and the short name to save it as. */
export function parseSetupInput(userAtHost: string, name: string): SetupInput {
  const parsed = parseSshTarget(userAtHost);
  const target = userAtHost.trim();
  if (target === '' || (parsed.ok && !target.includes('@'))) return { ok: false, message: 'Type the machine as user@host.' };
  if (!parsed.ok) return parsed;
  const alias = name.trim();
  if (!ALIAS.test(alias)) return { ok: false, message: SSH_ALIAS_RULE };
  const [user, host] = parsed.target.split('@');
  return { ok: true, target: parsed.target, user, host, alias };
}

/** The keys ssh offers without being told, the preferred one first. */
const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_ed25519_sk', 'id_ecdsa_sk', 'id_rsa'];

export type SshKey =
  /** A pair in `~/.ssh`, ready to copy. */
  | { kind: 'found'; name: string }
  /** No key at all: `name` is the one to make. */
  | { kind: 'none'; name: string }
  /** Half a pair, which making a key would overwrite. */
  | { kind: 'no-public' | 'no-private'; name: string };

export function findSshKey(home: string): SshKey {
  const secret = (name: string): boolean => existsSync(join(home, '.ssh', name));
  const open = (name: string): boolean => existsSync(join(home, '.ssh', `${name}.pub`));
  const pair = DEFAULT_KEYS.find((name) => secret(name) && open(name));
  if (pair) return { kind: 'found', name: pair };
  const alone = DEFAULT_KEYS.find(secret);
  if (alone) return { kind: 'no-public', name: alone };
  const [preferred] = DEFAULT_KEYS;
  return open(preferred) ? { kind: 'no-private', name: preferred } : { kind: 'none', name: preferred };
}

/** A program and its arguments, run in a terminal with no shell between. */
export interface SetupCommand {
  file: string;
  args: string[];
}

/** No `-N`: ssh-keygen asks for the passphrase itself, and an empty answer means none. */
export function keygenCommand(keyPath: string): SetupCommand {
  return { file: 'ssh-keygen', args: ['-t', 'ed25519', '-f', keyPath] };
}

const KEY_TYPE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,3}$/;

/** A public key as one line no shell reads anything into: the comment keeps only plain characters. */
function publicKeyLine(text: string): { line: string; blob: string } | undefined {
  const [type, blob, ...comment] = (text.split(/\r?\n/)[0] ?? '').trim().split(' ');
  if (!KEY_TYPE.test(type) || blob === undefined || !BASE64.test(blob)) return undefined;
  const note = comment.join(' ').replace(/[^A-Za-z0-9@._-]/g, '-');
  return { line: note === '' ? `${type} ${blob}` : `${type} ${blob} ${note}`, blob };
}

/**
 * What `ssh-copy-id` does, for a computer without it (Windows): append the key
 * to `~/.ssh/authorized_keys` there, once. It travels as an argument, since
 * stdin is the terminal the password is typed into, so the whole script is one
 * quoted word with no `'`, `\`, `!` or line break: every login shell (bash,
 * zsh, fish, csh) passes it to `sh` as it is.
 */
function appendKeyCommand(key: { line: string; blob: string }): string {
  const script = [
    'set -e',
    'umask 077',
    'cd',
    'mkdir -p .ssh',
    'f=.ssh/authorized_keys',
    `grep -qF "${key.blob}" "$f" 2>/dev/null && exit 0`,
    'if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi',
    `echo "${key.line}" >> "$f"`,
  ].join('; ');
  return `exec sh -c ${shQuote(script)}`;
}

/**
 * Whether the machine's SSH server is the one Windows ships, by the name it
 * gives before any login: nothing is asked of the person to learn it.
 */
export async function isWindowsSshServer(ssh: Ssh, target: string): Promise<boolean> {
  const run = await ssh.run(target, '', { command: ['exit'], verbose: true, timeoutMs: 30_000 });
  // A jump host names itself first; the machine asked for is last.
  const names = [...run.stderr.matchAll(/remote software version (\S+)/g)];
  return names.at(-1)?.[1]?.startsWith('OpenSSH_for_Windows') ?? false;
}

/**
 * Copy the public key to `target`, in a terminal: ssh asks for the host key
 * and the password at its own prompts, so there is no `BatchMode` here.
 * Undefined when the file holds no public key.
 */
export function copyKeyCommand(options: { target: string; publicKeyPath: string; publicKey: string; sshCopyId?: string; windows?: boolean }): SetupCommand | undefined {
  const { target, publicKeyPath, publicKey, sshCopyId, windows } = options;
  const parsed = parseSshTarget(target);
  if (!parsed.ok || parsed.target !== target) throw new Error(`Not an ssh target: ${JSON.stringify(target)}`);
  const key = publicKeyLine(publicKey);
  if (!key) return undefined;
  // `ssh-copy-id` does not know where a Windows machine keeps its keys. `-n`
  // leaves PowerShell there no input to wait on; ssh reads the password itself.
  if (windows) return { file: 'ssh', args: ['-n', '-o', 'ConnectTimeout=15', '--', target, windowsAppendKeyCommand(key)] };
  if (sshCopyId !== undefined) return { file: sshCopyId, args: ['-i', publicKeyPath, target] };
  return { file: 'ssh', args: ['-o', 'ConnectTimeout=15', '--', target, appendKeyCommand(key)] };
}

/** The first executable `name` in a PATH. POSIX only: Windows has no `ssh-copy-id` to look for. */
export function findOnPath(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? '').split(delimiter)) {
    if (dir === '') continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/** Whether `~/.ssh/config`, or a file it includes, names `alias`, in any case. */
export function hasSshAlias(home: string, alias: string): boolean {
  const wanted = alias.toLowerCase();
  const hosts = readSshConfigHosts({ home, readFile: (path) => readFileSync(path, 'utf8'), listDir: (path) => readdirSync(path) });
  return hosts.some((host) => host.toLowerCase() === wanted);
}

export function aliasTaken(alias: string): string {
  return `~/.ssh/config already has a host named ${alias}. Pick another name.`;
}

function validEntry(entry: SshHostEntry): boolean {
  const target = `${entry.user}@${entry.host}`;
  const parsed = parseSshTarget(target);
  return ALIAS.test(entry.alias) && parsed.ok && parsed.target === target && /^~\/\.ssh\/[A-Za-z0-9._-]+$/.test(entry.identityFile);
}

/**
 * Add `entry` to `~/.ssh/config` as a marked block at the end. The file is
 * only ever appended to: what the person wrote is never rewritten or moved, so
 * an earlier `Host *` still wins where it sets the same option.
 */
export function appendSshHost(home: string, entry: SshHostEntry): SshHostAppend {
  if (!validEntry(entry)) return { ok: false, message: 'That host cannot be written to ~/.ssh/config.' };
  const file = join(home, '.ssh', 'config');
  try {
    let before = '';
    try {
      before = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (hasSshAlias(home, entry.alias)) return { ok: false, message: aliasTaken(entry.alias) };
    const eol = before.includes('\r\n') ? '\r\n' : '\n';
    // A blank line sets the block apart, after ending the last line if need be.
    const gap = before === '' ? '' : before.endsWith('\n') ? eol : eol + eol;
    const block = [
      `# >>> added by Ordewell: ${entry.alias} >>>`,
      `Host ${entry.alias}`,
      // ssh expands %-tokens in HostName; an IPv6 zone's % is a literal one.
      `    HostName ${entry.host.replace(/%/g, '%%')}`,
      `    User ${entry.user}`,
      `    IdentityFile ${entry.identityFile}`,
      `# <<< added by Ordewell: ${entry.alias} <<<`,
      '',
    ].join(eol);
    mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 });
    appendFileSync(file, gap + block, { mode: 0o600 });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `Could not write ~/.ssh/config: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Log in by the saved name with `BatchMode` (the seam's `run`), so a password
 * or passphrase ssh would still ask for fails the test instead of waiting.
 */
export async function testSshAlias(ssh: Ssh, alias: string): Promise<{ ok: true } | { ok: false; problem: SshProblem }> {
  const run = await ssh.run(alias, '', { command: ['exit', '0'], timeoutMs: 30_000 });
  return run.code === 0 ? { ok: true } : { ok: false, problem: sshProblem(alias, run) };
}
