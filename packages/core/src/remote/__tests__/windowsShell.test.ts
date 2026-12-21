import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'net';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { wellKnownBinDirs } from '../../utils/shellPath';
import { patient } from '../../testing';
import { parseConnectOutput, parseFolderOutput, parseHolderOutput, parseInstallOutput, parseStopOutput } from '../remoteShell';
import { WINDOWS_SHELL, WINDOWS_SSH_COMMAND_LIMIT, psQuote, remoteShellFor, windowsAppendKeyCommand } from '../windowsShell';

// Windows runs the scripts with the PowerShell a remote has; elsewhere
// PowerShell 7 runs them where it is installed, with fakes for what only
// Windows holds.
const windows = process.platform === 'win32';
const POWERSHELL = windows ? 'powershell' : 'pwsh';
const available = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']).status === 0;

let dir = '';
beforeEach(() => { dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'windows-shell-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function remoteEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  // Windows reads a variable's name in any case, so an inherited spelling would win over the one set here.
  const replaced = new Set(['path', 'home', 'userprofile', ...Object.keys(extra).map((key) => key.toLowerCase())]);
  const inherited = Object.entries(process.env).filter(([key]) => !replaced.has(key.toLowerCase()));
  const system = windows
    ? [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0')]
    : ['/usr/bin', '/bin'];
  return { ...Object.fromEntries(inherited), HOME: dir, USERPROFILE: dir, PATH: system.join(delimiter), ...extra };
}

/** As sshd runs it: the command line's words, with the script on stdin where there is one. */
function run(command: string | readonly string[], input = '', env: Record<string, string> = {}) {
  const [file, ...args] = typeof command === 'string' ? command.split(' ') : command;
  expect(file).toBe('powershell');
  const full = remoteEnv(env);
  // The test's own PATH need not hold PowerShell itself.
  const found = windows ? POWERSHELL : spawnSync('sh', ['-c', 'command -v pwsh'], { encoding: 'utf8' }).stdout.trim();
  return spawnSync(found, args, { input, encoding: 'utf8', env: full, cwd: dir });
}

const script = (text: string, env?: Record<string, string>): string => run(WINDOWS_SHELL.command, text, env).stdout;

function decoded(command: string): string {
  return Buffer.from(command.split(' ').at(-1) ?? '', 'base64').toString('utf16le');
}

/** A program a Windows or a POSIX PowerShell finds on PATH, running `body` in node. */
function fakeProgram(folder: string, name: string, body: string): void {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${name}.js`);
  writeFileSync(file, body);
  if (windows) {
    writeFileSync(join(folder, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${file}" %*\r\n`);
    return;
  }
  writeFileSync(join(folder, name), `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`);
  chmodSync(join(folder, name), 0o755);
}

describe('psQuote', () => {
  // PowerShell reads the typographic single quotes as quotes too.
  const values = ["plain", "it's", "$(New-Item pwned)", '`n "x"; exit', 'a\nb', "‘’‚‛'", 'C:\\Users\\me\\', ''];

  it('doubles every character PowerShell reads as a single quote', () => {
    expect(psQuote("a'b")).toBe("'a''b'");
    expect(psQuote('‘’‚‛')).toBe("'‘‘’’‚‚‛‛'");
  });

  it('refuses a NUL, which no path holds', () => {
    expect(() => psQuote('a\0b')).toThrow();
  });

  it.skipIf(!available).each(values)('PowerShell reads %j back unchanged', (value) => {
    const out = script(`[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${psQuote(value)})))`);
    expect(Buffer.from(out, 'base64').toString('utf8')).toBe(value);
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
  });
});

describe('what ssh is given', () => {
  it('runs a script with one PowerShell command whose words every shell reads as themselves', () => {
    expect(WINDOWS_SHELL.command.slice(0, -1)).toEqual(['powershell', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand']);
    expect(WINDOWS_SHELL.command.at(-1)).toMatch(/^[A-Za-z0-9+/=]+$/);
  });

  it('encodes a terminal and a sign-in, so cmd and PowerShell read nothing of the folder\'s name', () => {
    const cwd = 'C:\\Users\\me\\a & b %PATH% "c" \'d\'';
    for (const command of [WINDOWS_SHELL.terminal(cwd), WINDOWS_SHELL.login(cwd, { argv: ['codex', 'login', '--device-auth'] })]) {
      expect(command).toMatch(/^powershell( -[A-Za-z]+)+ [A-Za-z0-9+/=]+$/);
      expect(decoded(command)).toContain(`Set-Location -LiteralPath ${psQuote(cwd)}`);
    }
  });

  it('keeps each command under what cmd, the default shell of Windows OpenSSH, can run', () => {
    const cwd = `C:\\${'long-folder-name\\'.repeat(15)}`;
    const key = { line: `ssh-rsa ${'A'.repeat(716)} me@laptop`, blob: 'A'.repeat(716) };
    const account = { variable: 'CLAUDE_CONFIG_DIR', home: cwd };
    for (const command of [WINDOWS_SHELL.terminal(cwd), WINDOWS_SHELL.login(cwd, { argv: ['claude', 'auth', 'login'], account }), windowsAppendKeyCommand(key)]) {
      expect(command.length).toBeLessThan(WINDOWS_SSH_COMMAND_LIMIT);
    }
  });

  // sshd runs a pty's command as `<DefaultShell> -c <command>`, unquoted, which Git Bash reads as `powershell` alone.
  it('quotes a terminal and a sign-in as one word for a default shell that is not PowerShell', () => {
    const cwd = 'C:\\Users\\me\\app';
    const login = { argv: ['codex', 'login', '--device-auth'] };
    for (const defaultShell of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Windows\\System32\\cmd.exe', '"C:\\msys64\\usr\\bin\\bash.exe"']) {
      const shell = remoteShellFor('windows', defaultShell);
      for (const command of [shell.terminal(cwd), shell.login(cwd, login)]) {
        expect(command).toMatch(/^"powershell( -[A-Za-z]+)+ [A-Za-z0-9+/=]+"$/);
        expect(decoded(command.slice(1, -1))).toContain(`Set-Location -LiteralPath ${psQuote(cwd)}`);
      }
    }
    const longest = `C:\\${'long-folder-name\\'.repeat(15)}`;
    const quoted = remoteShellFor('windows', 'C:\\Program Files\\Git\\bin\\bash.exe');
    expect(quoted.login(longest, { argv: ['claude', 'auth', 'login'], account: { variable: 'CLAUDE_CONFIG_DIR', home: longest } }).length).toBeLessThan(WINDOWS_SSH_COMMAND_LIMIT);
  });

  it('leaves the command unquoted for a PowerShell default shell, which would print a quoted one, and where none is set', () => {
    const cwd = 'C:\\Users\\me\\app';
    for (const defaultShell of [
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'PWSH.EXE', 'powershell', undefined,
    ]) {
      const shell = remoteShellFor('windows', defaultShell);
      expect(shell.terminal(cwd)).toMatch(/^powershell( -[A-Za-z]+)+ [A-Za-z0-9+/=]+$/);
      expect(shell.login(cwd, { argv: ['claude'] })).toMatch(/^powershell( -[A-Za-z]+)+ [A-Za-z0-9+/=]+$/);
    }
    expect(remoteShellFor('posix', 'C:\\Program Files\\Git\\bin\\bash.exe').terminal('/srv/app')).toMatch(/^exec sh -c /);
  });

  it('refuses a sign-in word or a variable name that is more than a plain word', () => {
    expect(() => WINDOWS_SHELL.login('C:\\p', { argv: ['claude', '; exit'] })).toThrow();
    expect(() => WINDOWS_SHELL.login('C:\\p', { argv: [] })).toThrow();
    expect(() => WINDOWS_SHELL.login('C:\\p', { argv: ['claude'], account: { variable: 'A B', home: 'C:\\h' } })).toThrow();
    expect(() => WINDOWS_SHELL.stopDaemon(3742, 1)).toThrow();
    expect(() => WINDOWS_SHELL.connect(70_000)).toThrow();
  });

  it('looks for a sign-in where the daemon on Windows looks for its runners', () => {
    const text = decoded(WINDOWS_SHELL.login('C:\\p', { argv: ['claude'] }));
    const env = { APPDATA: '$env:APPDATA', LOCALAPPDATA: '$env:LOCALAPPDATA', ProgramData: '$env:ProgramData' };
    for (const folder of wellKnownBinDirs({ platform: 'win32', env, home: '$env:USERPROFILE' })) expect(text).toContain(`"${folder}"`);
  });
});

describe.skipIf(!available)('the PowerShell scripts, run by a real PowerShell', () => {
  it('lists a folder\'s folders by its full path, with a name no injection runs', () => {
    const root = join(dir, "it's $(New-Item pwned) café ’x");
    for (const name of ['b', 'a', 'with space', '.hidden', 'née']) mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, 'file.txt'), '');
    expect(parseFolderOutput(script(WINDOWS_SHELL.listFolder(root)))).toEqual({ ok: true, path: root, folders: ['a', 'b', 'née', 'with space'], repos: [] });
    for (const where of [dir, root, process.cwd()]) expect(existsSync(join(where, 'pwned'))).toBe(false);
  }, patient(30_000));

  it('marks the folders that are git repositories: a .git folder, a worktree\'s .git file, a name in any letters', () => {
    const root = join(dir, 'code');
    mkdirSync(join(root, 'app', '.git'), { recursive: true });
    mkdirSync(join(root, 'prova-àèìòù-日本', '.git'), { recursive: true });
    mkdirSync(join(root, 'wt'), { recursive: true });
    writeFileSync(join(root, 'wt', '.git'), 'gitdir: C:/elsewhere/.git/worktrees/wt\n');
    mkdirSync(join(root, 'plain', 'sub', '.git'), { recursive: true });
    expect(parseFolderOutput(script(WINDOWS_SHELL.listFolder(root)))).toEqual({
      ok: true, path: root, folders: ['app', 'plain', 'prova-àèìòù-日本', 'wt'], repos: ['app', 'prova-àèìòù-日本', 'wt'],
    });
  }, patient(30_000));

  // Junctions and the hidden and system attributes are Windows's own.
  it.runIf(windows)('marks a repository reached through a junction', () => {
    const root = join(dir, 'code');
    mkdirSync(join(dir, 'real', '.git'), { recursive: true });
    mkdirSync(root);
    symlinkSync(join(dir, 'real'), join(root, 'linked'), 'junction');
    expect(parseFolderOutput(script(WINDOWS_SHELL.listFolder(root)))).toEqual({ ok: true, path: root, folders: ['linked'], repos: ['linked'] });
  }, patient(30_000));

  it.runIf(windows)('lists a folder with the hidden attribute, as AppData, but not one Windows itself keeps hidden', () => {
    const root = join(dir, 'code');
    for (const name of ['AppData', 'Protected', 'shown']) mkdirSync(join(root, name), { recursive: true });
    mkdirSync(join(root, 'AppData', '.git'));
    // As git for Windows leaves its own folder.
    expect(spawnSync('attrib', ['+h', join(root, 'AppData', '.git')]).status).toBe(0);
    expect(spawnSync('attrib', ['+h', join(root, 'AppData')]).status).toBe(0);
    expect(spawnSync('attrib', ['+h', '+s', join(root, 'Protected')]).status).toBe(0);
    expect(parseFolderOutput(script(WINDOWS_SHELL.listFolder(root)))).toEqual({ ok: true, path: root, folders: ['AppData', 'shown'], repos: ['AppData'] });
  }, patient(30_000));

  it('reads ~ and a relative path from the home there', () => {
    mkdirSync(join(dir, 'code'));
    // Windows PowerShell makes an AppData folder in a home it has not seen.
    expect(parseFolderOutput(script(WINDOWS_SHELL.listFolder('~')))).toMatchObject({ ok: true, path: dir, folders: expect.arrayContaining(['code']) });
    for (const path of ['~/code', '~\\code', 'code']) {
      expect(parseFolderOutput(script(WINDOWS_SHELL.listFolder(path)))).toEqual({ ok: true, path: join(dir, 'code'), folders: [], repos: [] });
    }
  }, patient(30_000));

  it('says when the folder is not there, or is a file', () => {
    writeFileSync(join(dir, 'file.txt'), '');
    for (const path of [join(dir, 'nope'), join(dir, 'file.txt')]) {
      expect(parseFolderOutput(script(WINDOWS_SHELL.listFolder(path)))).toEqual({ ok: false, reason: 'missing' });
    }
  }, patient(30_000));

  // Only Windows keeps one name for a folder however its letters are typed.
  it.runIf(windows)('gives a folder typed in other letters the name the disk has', () => {
    mkdirSync(join(dir, 'My Code'));
    const typed = join(dir, 'My Code').toLowerCase().replace(/\\/g, '/');
    expect(parseFolderOutput(script(WINDOWS_SHELL.listFolder(typed)))).toEqual({ ok: true, path: join(dir, 'My Code'), folders: [], repos: [] });
  }, patient(30_000));

  it('says Ordewell is not there', () => {
    expect(parseConnectOutput(script(WINDOWS_SHELL.connect(3742, [join(dir, 'none')])))).toEqual({ kind: 'missing', home: dir });
  }, patient(30_000));

  describe('connect', () => {
    let server: Server | undefined;
    afterEach(() => { server?.close(); server = undefined; });

    /** A port something answers on now, or one nothing holds. */
    async function port(listening: boolean): Promise<number> {
      const made = createServer();
      await new Promise<void>((resolve) => made.listen(0, '127.0.0.1', resolve));
      const address = made.address();
      const number = typeof address === 'object' && address ? address.port : 0;
      if (listening) server = made;
      else await new Promise((resolve) => made.close(resolve));
      return number;
    }

    const fakeOrdewell = (body: string): string => {
      const bin = join(dir, 'bin');
      fakeProgram(bin, 'ordewell', [
        "const fs = require('fs'); const path = require('path'); const args = process.argv.slice(2);",
        "if (args[0] === '--version') { console.log('0.15.11'); process.exit(0); }",
        `fs.writeFileSync(${JSON.stringify(join(dir, 'args'))}, args.join(' '));`,
        body,
      ].join('\n'));
      return bin;
    };

    /** sshd's DefaultShell on this machine, as `reg` reads it; none where it is unset or there is no registry. */
    function sshdDefaultShell(): { defaultShell?: string } {
      if (!windows) return {};
      const out = spawnSync('reg', ['query', 'HKLM\\SOFTWARE\\OpenSSH', '/v', 'DefaultShell'], { encoding: 'utf8' }).stdout ?? '';
      const named = /^\s*DefaultShell\s+REG_\w+\s+(.*\S)\s*$/m.exec(out)?.[1];
      return named ? { defaultShell: named } : {};
    }

    it('reads the token of a daemon that already answers, and starts nothing', async () => {
      const number = await port(true);
      mkdirSync(join(dir, '.ordewell'));
      writeFileSync(join(dir, '.ordewell', `server-${number}.token`), 'tok-123');
      const bin = fakeOrdewell('');
      expect(parseConnectOutput(script(WINDOWS_SHELL.connect(number, [bin])))).toEqual({
        kind: 'ready', home: dir, version: '0.15.11', token: 'tok-123', ...sshdDefaultShell(),
      });
      expect(existsSync(join(dir, 'args'))).toBe(false);
    }, patient(30_000));

    it('says the default shell sshd runs a terminal\'s command with', async () => {
      const number = await port(true);
      mkdirSync(join(dir, '.ordewell'));
      writeFileSync(join(dir, '.ordewell', `server-${number}.token`), 'tok-123');
      expect(script(WINDOWS_SHELL.connect(number, [fakeOrdewell('')]))).toMatch(/^ordewell-remote shell /m);
    }, patient(30_000));

    it.runIf(windows)('starts the daemon outside the ssh session, with the session\'s environment', async () => {
      const number = await port(false);
      const bin = fakeOrdewell([
        "const data = path.join(process.env.USERPROFILE, '.ordewell'); fs.mkdirSync(data, { recursive: true });",
        `fs.writeFileSync(path.join(data, 'server-${number}.token'), 'tok-' + process.env.ORDEWELL_TEST_MARK);`,
      ].join('\n'));
      const out = script(WINDOWS_SHELL.connect(number, [bin]), { ORDEWELL_TEST_MARK: 'here' });
      expect(parseConnectOutput(out)).toEqual({ kind: 'ready', home: dir, version: '0.15.11', token: 'tok-here', ...sshdDefaultShell() });
      expect(readFileSync(join(dir, 'args'), 'utf8')).toBe(`web --daemon --port ${number}`);
    }, patient(60_000));

    it.runIf(windows)('reports why the daemon did not start', async () => {
      const bin = fakeOrdewell("console.error('port is busy'); process.exit(1);");
      const out = parseConnectOutput(script(WINDOWS_SHELL.connect(await port(false), [bin])));
      expect(out).toMatchObject({ kind: 'daemon-failed', version: '0.15.11' });
      expect(out.kind === 'daemon-failed' && out.output).toContain('port is busy');
    }, patient(60_000));

    // Without Windows' own process service there is nothing to start it with.
    it.skipIf(windows)('says what to run there when Windows will not start it', async () => {
      const bin = fakeOrdewell('');
      const out = parseConnectOutput(script(WINDOWS_SHELL.connect(await port(false), [bin])));
      expect(out.kind === 'daemon-failed' && out.output).toContain('run: ordewell web --daemon');
    }, patient(30_000));
  });

  it('reads a lease, with that machine\'s clock, whether its holder lives and the holder\'s token only', () => {
    const lease = join(dir, "it's $(New-Item pwned)", 'lease.json');
    mkdirSync(join(lease, '..'), { recursive: true });
    mkdirSync(join(dir, '.ordewell'));
    writeFileSync(join(dir, '.ordewell', 'server-49213.token'), 'tui-token\n');
    writeFileSync(join(dir, '.ordewell', 'server-3742.token'), 'shared-token\n');
    const record = { hostId: 'h', pid: process.pid, host: { kind: 'daemon', port: 49213 }, note: 'née' };
    writeFileSync(lease, JSON.stringify(record, null, 2));

    const before = Math.floor(Date.now() / 1000);
    const read = parseHolderOutput(script(WINDOWS_SHELL.holder(lease)));
    if (read.kind !== 'lease') throw new Error(read.kind);
    expect(JSON.parse(read.lease)).toEqual(record);
    expect(read).toMatchObject({ alive: true, token: 'tui-token' });
    expect(read.now).toBeGreaterThanOrEqual(before - 1);
    expect(read.now).toBeLessThanOrEqual(Math.ceil(Date.now() / 1000) + 1);
    expect(existsSync(join(dir, 'pwned'))).toBe(false);

    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(lease, JSON.stringify({ ...record, pid: gone, host: { kind: 'vscode' } }, null, 2));
    const dead = parseHolderOutput(script(WINDOWS_SHELL.holder(lease)));
    expect(dead).toMatchObject({ kind: 'lease', alive: false });
    expect(dead).not.toHaveProperty('token');
  }, patient(30_000));

  it('says there is no lease', () => {
    expect(parseHolderOutput(script(WINDOWS_SHELL.holder(join(dir, 'lease.json'))))).toEqual({ kind: 'none' });
  }, patient(30_000));

  it('stops the daemon with the ordewell there and waits for its process to be gone', () => {
    const bin = join(dir, 'bin');
    fakeProgram(bin, 'ordewell', `require('fs').writeFileSync(${JSON.stringify(join(dir, 'args'))}, process.argv.slice(2).join(' '));`);
    const gone = spawnSync(process.execPath, ['-e', '']).pid ?? 2_000_000;
    expect(parseStopOutput(script(WINDOWS_SHELL.stopDaemon(3742, gone, [bin])))).toEqual({ kind: 'stopped' });
    expect(readFileSync(join(dir, 'args'), 'utf8')).toBe('stop --server --port 3742');
  }, patient(30_000));

  it('reports a stop that failed', () => {
    const bin = join(dir, 'bin');
    fakeProgram(bin, 'ordewell', "console.error('no PID file'); process.exit(1);");
    const out = parseStopOutput(script(WINDOWS_SHELL.stopDaemon(3742, 999_999, [bin])));
    expect(out.kind === 'failed' && out.output).toContain('no PID file');
  }, patient(30_000));

  it('installs with the npm there, passes on what it prints, and finds the ordewell it installed', () => {
    const bin = join(dir, 'bin');
    const shim = windows ? 'ordewell.cmd' : 'ordewell';
    fakeProgram(join(dir, 'package'), 'ordewell', "console.log('0.18.0');");
    // What npm install does, without the network: the program appears in a folder on the search path.
    fakeProgram(join(dir, 'npm'), 'npm', [
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(join(dir, 'args'))}, process.argv.slice(2).join(' '));`,
      `fs.mkdirSync(${JSON.stringify(bin)});`,
      `fs.copyFileSync(${JSON.stringify(join(dir, 'package', shim))}, ${JSON.stringify(join(bin, shim))});`,
      "console.log('added 1 package in 2s');",
    ].join('\n'));
    const out = script(WINDOWS_SHELL.install('install', [join(dir, 'npm'), bin]));
    expect(out).toContain('added 1 package in 2s');
    expect(parseInstallOutput(out)).toEqual({ kind: 'ran', status: 0, version: '0.18.0' });
    expect(readFileSync(join(dir, 'args'), 'utf8')).toBe('install -g ordewell');
  }, patient(30_000));

  it('says npm is missing rather than run anything else', () => {
    const out = script(WINDOWS_SHELL.install('install', [join(dir, 'nothing')]));
    expect(out).toContain('npm is not installed on this machine');
    expect(parseInstallOutput(out)).toEqual({ kind: 'ran', status: 127 });
  }, patient(30_000));

  it('updates with the ordewell there and says the version before and after', () => {
    const bin = join(dir, 'bin');
    const version = join(dir, 'version');
    writeFileSync(version, '0.17.6');
    fakeProgram(bin, 'ordewell', [
      "const fs = require('fs');",
      `if (process.argv[2] === '--version') { console.log(fs.readFileSync(${JSON.stringify(version)}, 'utf8')); process.exit(0); }`,
      `if (process.argv[2] === 'update') { fs.writeFileSync(${JSON.stringify(version)}, '0.18.0'); console.log('Ordewell 0.17.6 -> 0.18.0'); process.exit(0); }`,
      'process.exit(2);',
    ].join('\n'));
    const out = script(WINDOWS_SHELL.install('update', [bin]));
    expect(out).toContain('Ordewell 0.17.6 -> 0.18.0');
    expect(parseInstallOutput(out)).toEqual({ kind: 'ran', status: 0, before: '0.17.6', version: '0.18.0' });
  }, patient(30_000));

  it('passes on a failed update with its status, and says there is nothing to update without an ordewell', () => {
    const bin = join(dir, 'bin');
    fakeProgram(bin, 'ordewell', "if (process.argv[2] === '--version') { console.log('0.17.6'); process.exit(0); } console.error('EACCES'); process.exit(1);");
    const out = script(WINDOWS_SHELL.install('update', [bin]));
    expect(out).toContain('EACCES');
    expect(parseInstallOutput(out)).toEqual({ kind: 'ran', status: 1, before: '0.17.6', version: '0.17.6' });
    expect(parseInstallOutput(script(WINDOWS_SHELL.install('update', [join(dir, 'nothing')])))).toEqual({ kind: 'missing' });
  }, patient(30_000));

  /** The shell a terminal there starts, standing in: it says where it started. */
  function fakeShell(): string {
    const file = join(dir, 'shell');
    writeFileSync(file, '#!/bin/sh\necho "in $(pwd)"\necho "for $TERM_PROGRAM"\n');
    chmodSync(file, 0o755);
    return file;
  }

  it.skipIf(windows)('opens the shell there in the folder', () => {
    const cwd = join(dir, "it's [here]");
    mkdirSync(cwd);
    const out = run(WINDOWS_SHELL.terminal(cwd), '', { ComSpec: fakeShell() });
    expect(out.stdout).toContain(`in ${cwd}`);
    expect(out.stdout).toContain('for Ordewell');
  }, patient(30_000));

  // The real one: Windows runs a `.cmd` through ComSpec, so no `.cmd` can stand in for it.
  it.runIf(windows)('opens this Windows\' own shell there in the folder, as its prompt shows', () => {
    const cwd = join(dir, "it's [here]");
    mkdirSync(cwd);
    expect(run(WINDOWS_SHELL.terminal(cwd)).stdout).toContain(`${cwd}>`);
  }, patient(30_000));

  it('ends a terminal whose folder is gone, saying so', () => {
    const out = run(WINDOWS_SHELL.terminal(join(dir, 'gone')));
    expect(out.stdout).toContain(`There is no folder ${join(dir, 'gone')} on this machine.`);
    expect(out.status).toBe(1);
  }, patient(30_000));

  it('signs in with the agent in the folder, under the account\'s own, and ends as it ends', () => {
    // The profile's `.local\bin`, which the daemon there searches too. A
    // Windows-style folder name means nothing to PowerShell elsewhere.
    const bin = join(dir, '.local', 'bin');
    fakeProgram(bin, 'ordewell-test-agent', [
      "console.log('args ' + process.argv.slice(2).join(' '));",
      "console.log('cwd ' + process.cwd());",
      "console.log('home ' + process.env.AGENT_HOME);",
      'process.exit(7);',
    ].join('\n'));
    const account = { variable: 'AGENT_HOME', home: join(dir, "an account's $folder") };
    const command = WINDOWS_SHELL.login(dir, { argv: ['ordewell-test-agent', 'login', '--device-auth'], account });
    const out = run(command, '', windows ? {} : { PATH: `${bin}:/usr/bin:/bin` });
    expect(out.stdout).toContain('args login --device-auth');
    expect(out.stdout).toContain(`cwd ${dir}`);
    expect(out.stdout).toContain(`home ${account.home}`);
    expect(out.status).toBe(7);
  }, patient(30_000));

  it('says when the agent is not installed there', () => {
    const out = run(WINDOWS_SHELL.login(dir, { argv: ['ordewell-no-such-agent', 'login'] }));
    expect(out.stdout).toContain('ordewell-no-such-agent is not installed on this machine, or is not on your PATH.');
    expect(out.status).toBe(127);
  }, patient(30_000));
});

describe.skipIf(!available)('copying a key to a Windows machine', () => {
  const key = { line: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 me@laptop', blob: 'AAAAC3NzaC1lZDI1NTE5' };
  const old = 'ssh-ed25519 AAAAold other';
  let programData = '';
  let env: Record<string, string> = {};

  beforeEach(() => {
    programData = join(dir, 'ProgramData');
    mkdirSync(join(programData, 'ssh'), { recursive: true });
    env = { ProgramData: programData };
  });

  const userKeys = (): string => join(dir, '.ssh', 'authorized_keys');
  const adminKeys = (): string => join(programData, 'ssh', 'administrators_authorized_keys');

  /** Windows' `whoami` and `icacls`, standing in where there are none. */
  function system(groups: string): void {
    const root = join(dir, 'Windows');
    mkdirSync(join(root, 'System32'), { recursive: true });
    const write = (name: string, body: string): void => {
      writeFileSync(join(root, 'System32', name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(root, 'System32', name), 0o755);
    };
    write('whoami.exe', `echo '${groups}'`);
    write('icacls.exe', `echo "$@" > '${join(dir, 'icacls')}'`);
    env.SystemRoot = root;
  }

  const ADMIN = 'BUILTIN\\Administrators  Alias  S-1-5-32-544  Enabled group';
  const USER = 'BUILTIN\\Users  Alias  S-1-5-32-545  Enabled group';
  const OVERRIDE = 'Port 22\nMatch Group administrators\n  AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys\n';

  it.skipIf(windows)('puts an ordinary account\'s key in its own authorized_keys, once', () => {
    system(USER);
    mkdirSync(join(dir, '.ssh'));
    writeFileSync(userKeys(), old);
    for (let i = 0; i < 2; i++) expect(run(windowsAppendKeyCommand(key), '', env).status).toBe(0);
    expect(readFileSync(userKeys(), 'utf8')).toBe(`${old}\n${key.line}\n`);
    expect(existsSync(adminKeys())).toBe(false);
  }, patient(30_000));

  it.skipIf(windows)('puts an administrator\'s key in administrators_authorized_keys, readable by administrators and the system only', () => {
    system(ADMIN);
    writeFileSync(join(programData, 'ssh', 'sshd_config'), OVERRIDE);
    const out = run(windowsAppendKeyCommand(key), '', env);
    expect(out.stdout).toContain(`The key is in ${adminKeys()}.`);
    expect(readFileSync(adminKeys(), 'utf8')).toBe(`${key.line}\n`);
    expect(readFileSync(join(dir, 'icacls'), 'utf8').trim()).toBe(`${adminKeys()} /inheritance:r /grant *S-1-5-32-544:F /grant *S-1-5-18:F`);
    expect(existsSync(userKeys())).toBe(false);
  }, patient(30_000));

  it.skipIf(windows)('uses an administrator\'s own file where sshd_config does not send administrators elsewhere', () => {
    system(ADMIN);
    writeFileSync(join(programData, 'ssh', 'sshd_config'), 'Port 22\n#Match Group administrators\n');
    expect(run(windowsAppendKeyCommand(key), '', env).status).toBe(0);
    expect(readFileSync(userKeys(), 'utf8')).toBe(`${key.line}\n`);
  }, patient(30_000));

  it.skipIf(windows)('fails, saying why, when the key cannot be written', () => {
    system(USER);
    writeFileSync(join(dir, '.ssh'), 'a file where the folder should be');
    const out = run(windowsAppendKeyCommand(key), '', env);
    expect(out.stdout).toContain('Could not add the key:');
    expect(out.status).toBe(1);
  }, patient(30_000));

  // CI's Windows account is an administrator; the real whoami and icacls answer.
  it.runIf(windows)('adds the key once on a real Windows', () => {
    writeFileSync(join(programData, 'ssh', 'sshd_config'), OVERRIDE);
    for (let i = 0; i < 2; i++) expect(run(windowsAppendKeyCommand(key), '', env).status).toBe(0);
    const written = existsSync(adminKeys()) ? adminKeys() : userKeys();
    expect(readFileSync(written, 'utf8')).toBe(`${key.line}\n`);
  }, patient(60_000));
});

// sshd on Windows hands the command line to its default shell: `cmd.exe /c`
// unless set otherwise, `powershell.exe -c` where it is PowerShell. The script
// still has to reach the inner PowerShell on stdin through either.
describe.runIf(windows)('through the default shell of Windows OpenSSH', () => {
  const key = { line: `ssh-rsa ${'A'.repeat(716)} me@laptop`, blob: 'A'.repeat(716) };

  const shells = {
    cmd: (line: string) => ({ file: 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`] }),
    PowerShell: (line: string) => ({ file: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', line] }),
  };

  function through(shell: keyof typeof shells, line: string, input = '', env: Record<string, string> = {}) {
    const { file, args } = shells[shell](line);
    return spawnSync(file, args, { input, encoding: 'utf8', env: remoteEnv(env), cwd: dir, windowsVerbatimArguments: shell === 'cmd' });
  }

  it.each(['cmd', 'PowerShell'] as const)('lists folders with the script on stdin through %s', (shell) => {
    // Beside the home, where PowerShell leaves folders of its own.
    const root = join(dir, 'code');
    mkdirSync(join(root, 'née'), { recursive: true });
    const out = through(shell, WINDOWS_SHELL.command.join(' '), WINDOWS_SHELL.listFolder(root));
    expect(parseFolderOutput(out.stdout)).toEqual({ ok: true, path: root, folders: ['née'], repos: [] });
  }, patient(60_000));

  it.each(['cmd', 'PowerShell'] as const)('has no sh to run through %s, and says so with a status that is not ssh\'s own', (shell) => {
    const out = through(shell, 'sh -s', 'echo ran\n');
    expect(out.stdout).toBe('');
    expect(out.status).not.toBe(0);
    expect(out.status).not.toBe(255);
  }, patient(60_000));

  it.each(['cmd', 'PowerShell'] as const)('runs the longest key copy through %s', (shell) => {
    mkdirSync(join(dir, 'ProgramData', 'ssh'), { recursive: true });
    const out = through(shell, windowsAppendKeyCommand(key), '', { ProgramData: join(dir, 'ProgramData') });
    expect(out.stdout).toContain('The key is in ');
    expect(out.status).toBe(0);
  }, patient(60_000));

  // A terminal's command reaches sshd's pty path, which writes `"<bash.exe>" -c <command>` without quoting the command.
  const GIT_BASH = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
  it.runIf(existsSync(GIT_BASH))('opens the terminal in the folder through Git Bash (pty)', () => {
    const cwd = join(dir, "it's [here]");
    mkdirSync(cwd);
    const command = remoteShellFor('windows', GIT_BASH).terminal(cwd);
    const out = spawnSync(GIT_BASH, ['-c', command], {
      argv0: `"${GIT_BASH}"`, input: '', encoding: 'utf8', env: remoteEnv(), cwd: dir, windowsVerbatimArguments: true,
    });
    // The shell the terminal starts is cmd here, whose prompt names the folder it is in.
    expect(out.stdout).toContain(`${cwd}>`);
  }, patient(60_000));
});
