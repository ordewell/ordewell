export type ParsedTarget = { ok: true; target: string } | { ok: false; message: string };

const NAME = /^[A-Za-z0-9._%:-]+$/;
const USER = /^[A-Za-z0-9._-]+$/;
const MAX_TARGET = 255;

/**
 * What the user typed or picked as a machine: an ssh alias, a host, or
 * `user@host`. Only the characters a host name, an address or a user name
 * hold are taken, and no part may start with `-`, so the target can never
 * reach `ssh` as an option, and never reach a shell at all.
 */
export function parseSshTarget(input: string): ParsedTarget {
  const target = input.trim();
  if (target === '') return { ok: false, message: 'Type a host, an ssh alias or user@host.' };
  if (target.length > MAX_TARGET) return { ok: false, message: 'That host name is too long.' };
  const parts = target.split('@');
  const [user, host] = parts.length === 2 ? parts : [undefined, parts[0]];
  if (parts.some((part) => part.startsWith('-'))) return { ok: false, message: 'A host cannot start with -.' };
  if (parts.length > 2 || host === '' || user === '' || !NAME.test(host) || (user !== undefined && !USER.test(user))) {
    return { ok: false, message: 'A host holds only letters, digits, dots, dashes and underscores, as host or user@host.' };
  }
  return { ok: true, target };
}

function checked(target: string): string {
  const parsed = parseSshTarget(target);
  if (!parsed.ok || parsed.target !== target) throw new Error(`Not an ssh target: ${JSON.stringify(target)}`);
  return target;
}

/**
 * `BatchMode` makes ssh fail where it would prompt: a password, a key's
 * passphrase no agent holds, an unknown host key (ADR-0084 M2). Ordewell
 * answers none of them.
 */
const BATCH = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];

/**
 * A remote command that reads its script on stdin: `sh -s` unless the
 * machine's `RemoteShell` names another. Whatever the login shell is (bash,
 * zsh, fish, cmd), it only starts that command, whose words are fixed and
 * hold nothing a shell reads into, and every path and value in the script is
 * quoted for the script's own language (remoteShell.ts, windowsShell.ts).
 */
export function sshRunArgs(target: string, command: readonly string[] = ['sh', '-s']): string[] {
  return [...BATCH, '--', checked(target), ...command];
}

function port(value: number): number {
  if (!Number.isInteger(value) || value <= 0 || value > 65_535) throw new Error(`Not a port: ${value}`);
  return value;
}

/**
 * A terminal on the remote: a pty there, running `command` (remoteShell.ts).
 * No `BatchMode`: this is the one place ssh may ask the person for something,
 * and they answer ssh's own prompt (ADR-0084 M2).
 */
export function sshTerminalArgs(target: string, command: string): string[] {
  return ['-t', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', checked(target), command];
}

/**
 * The forward to the remote daemon's loopback port (ADR-0084 M3): this
 * machine's loopback only, and ssh exits rather than run without it.
 */
export function sshForwardArgs(target: string, localPort: number, remotePort: number): string[] {
  return [
    '-N', ...BATCH,
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-L', `127.0.0.1:${port(localPort)}:127.0.0.1:${port(remotePort)}`, '--', checked(target),
  ];
}
