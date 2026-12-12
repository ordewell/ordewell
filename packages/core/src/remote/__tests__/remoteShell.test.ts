import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POSIX_SHELL, parseConnectOutput, parseFolderOutput, shQuote } from '../remoteShell';

// The scripts are for macOS and Linux remotes; Windows remotes get their own (ADR-0084 M11).
const posix = process.platform !== 'win32';

function sh(script: string, env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } });
  return result.stdout;
}

describe('shQuote', () => {
  it.each(["plain", "it's", "$(touch pwned)", "`id`", "a b\nc", "\\", "'", "--", ""])('sh reads %j back unchanged', (value) => {
    if (!posix) return;
    expect(sh(`printf '%s' ${shQuote(value)}`)).toBe(value);
  });
});

describe.skipIf(!posix)('the POSIX scripts, run by a real sh', () => {
  let dir = '';
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'remote-shell-'))); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('lists a folder\'s folders, by its real path, with a name no injection runs', () => {
    const root = join(dir, "it's $(touch pwned)");
    for (const name of ['b', 'a', 'with space', '.hidden']) mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, 'file.txt'), '');
    const listed = parseFolderOutput(sh(POSIX_SHELL.listFolder(root), { HOME: dir }));
    expect(listed).toEqual({ ok: true, path: root, folders: ['a', 'b', 'with space'], repos: [] });
    for (const where of [dir, root, process.cwd()]) expect(existsSync(join(where, 'pwned'))).toBe(false);
  });

  it('marks the folders that are git repositories: a .git folder, a worktree\'s .git file, one reached by a link', () => {
    const root = join(dir, 'code');
    mkdirSync(join(root, 'app', '.git'), { recursive: true });
    mkdirSync(join(root, 'prova-àèìòù-日本', '.git'), { recursive: true });
    mkdirSync(join(root, 'wt'), { recursive: true });
    writeFileSync(join(root, 'wt', '.git'), 'gitdir: /elsewhere/.git/worktrees/wt\n');
    mkdirSync(join(root, 'plain', 'sub', '.git'), { recursive: true });
    mkdirSync(join(dir, 'real', '.git'), { recursive: true });
    symlinkSync(join(dir, 'real'), join(root, 'linked'));
    expect(parseFolderOutput(sh(POSIX_SHELL.listFolder(root), { HOME: dir }))).toEqual({
      ok: true, path: root, folders: ['app', 'linked', 'plain', 'prova-àèìòù-日本', 'wt'], repos: ['app', 'linked', 'prova-àèìòù-日本', 'wt'],
    });
  });

  it('reads ~ as the remote home', () => {
    mkdirSync(join(dir, 'code'));
    expect(parseFolderOutput(sh(POSIX_SHELL.listFolder('~'), { HOME: dir }))).toEqual({ ok: true, path: dir, folders: ['code'], repos: [] });
    expect(parseFolderOutput(sh(POSIX_SHELL.listFolder('~/code'), { HOME: dir }))).toEqual({ ok: true, path: join(dir, 'code'), folders: [], repos: [] });
  });

  it('says when the folder is not there', () => {
    expect(parseFolderOutput(sh(POSIX_SHELL.listFolder(join(dir, 'nope')), { HOME: dir }))).toEqual({ ok: false, reason: 'missing' });
  });

  it('starts the daemon with the ordewell it finds and reports its version and token', () => {
    const bin = join(dir, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(dir, '.ordewell'));
    const fake = join(bin, 'ordewell');
    writeFileSync(fake, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo 0.15.11; exit 0; fi',
      `printf '%s\\n' "$*" > ${shQuote(join(dir, 'args'))}`,
      'echo tok-123 > "$HOME/.ordewell/server-3742.token"',
      'echo "Server started on http://127.0.0.1:3742"',
    ].join('\n'));
    chmodSync(fake, 0o755);
    const out = parseConnectOutput(sh(POSIX_SHELL.connect(3742), { HOME: dir, SHELL: '/bin/sh' }));
    expect(out).toEqual({ kind: 'ready', home: dir, version: '0.15.11', token: 'tok-123' });
    expect(sh(`cat ${shQuote(join(dir, 'args'))}`)).toBe('web --daemon --port 3742\n');
  });

  it('says when no ordewell is installed', () => {
    // Only the home folder is searched, so an ordewell on this machine is not found.
    const script = POSIX_SHELL.connect(3742, ['$HOME/.local/bin']);
    expect(parseConnectOutput(sh(script, { HOME: dir, SHELL: '/usr/bin/false' }))).toEqual({ kind: 'missing', home: dir });
  });

  it('passes on why the daemon could not start', () => {
    const bin = join(dir, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'ordewell'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo 0.15.11; exit 0; }\necho "Server did not respond within 15s."\nexit 1\n');
    chmodSync(join(bin, 'ordewell'), 0o755);
    expect(parseConnectOutput(sh(POSIX_SHELL.connect(3742), { HOME: dir, SHELL: '/bin/sh' }))).toEqual({
      kind: 'daemon-failed', home: dir, version: '0.15.11', output: 'Server did not respond within 15s.',
    });
  });
});

describe('parseConnectOutput', () => {
  it('ignores what a login script printed around the markers', () => {
    const out = 'Welcome to Ubuntu\nordewell-remote home /home/me\nordewell-remote version 0.15.11\nnoise\nordewell-remote token abc\n';
    expect(parseConnectOutput(out)).toEqual({ kind: 'ready', home: '/home/me', version: '0.15.11', token: 'abc' });
  });

  it('carries the default shell a Windows sshd names, and only a named one', () => {
    const ready = 'ordewell-remote home C:\\Users\\me\nordewell-remote version 1\nordewell-remote token abc\n';
    expect(parseConnectOutput(`${ready}ordewell-remote shell C:\\Program Files\\Git\\bin\\bash.exe\r\n`)).toEqual({
      kind: 'ready', home: 'C:\\Users\\me', version: '1', token: 'abc', defaultShell: 'C:\\Program Files\\Git\\bin\\bash.exe',
    });
    expect(parseConnectOutput(`${ready}ordewell-remote shell \n`)).toEqual({ kind: 'ready', home: 'C:\\Users\\me', version: '1', token: 'abc' });
  });

  it('is unreadable when the script never ran', () => {
    expect(parseConnectOutput('')).toEqual({ kind: 'unreadable' });
  });

  it('is a failed start when the token file is empty', () => {
    expect(parseConnectOutput('ordewell-remote home /h\nordewell-remote version 1\nordewell-remote token \n')).toEqual({
      kind: 'daemon-failed', home: '/h', version: '1', output: '',
    });
  });
});

describe.skipIf(!posix)('an sh on a Windows machine', () => {
  // Git's `sh` would take the POSIX scripts, and answer in paths its daemon does not use.
  it.each(['MINGW64_NT-10.0-22631', 'MSYS_NT-10.0', 'CYGWIN_NT-10.0', 'Windows_NT'])('says it is Windows and does nothing else, where uname says %s', (system) => {
    const dir = mkdtempSync(join(tmpdir(), 'remote-uname-'));
    try {
      writeFileSync(join(dir, 'uname'), `#!/bin/sh\necho ${system}\n`);
      chmodSync(join(dir, 'uname'), 0o755);
      const out = sh(POSIX_SHELL.connect(3742), { HOME: dir, PATH: `${dir}:/usr/bin:/bin` });
      expect(out).toBe('ordewell-remote windows\n');
      expect(parseConnectOutput(out)).toEqual({ kind: 'windows' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
