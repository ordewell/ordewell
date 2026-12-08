import { execFileSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendSshHost, copyKeyCommand, findOnPath, findSshKey, isWindowsSshServer, keygenCommand, parseSetupInput, testSshAlias } from '../setup';
import type { Ssh, SshRun } from '../ssh';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'ow-setup-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const configFile = () => join(home, '.ssh', 'config');
const config = () => readFileSync(configFile(), 'utf8');
function writeConfig(text: string, name = 'config'): void {
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', name), text);
}

const devbox = { alias: 'devbox', user: 'me', host: '192.168.1.20', identityFile: '~/.ssh/id_ed25519' };
const BLOCK = [
  '# >>> added by Ordewell: devbox >>>',
  'Host devbox',
  '    HostName 192.168.1.20',
  '    User me',
  '    IdentityFile ~/.ssh/id_ed25519',
  '# <<< added by Ordewell: devbox <<<',
  '',
].join('\n');

describe('appendSshHost', () => {
  it('makes ~/.ssh/config with a marked block when there is none', () => {
    expect(appendSshHost(home, devbox)).toEqual({ ok: true });
    expect(config()).toBe(BLOCK);
  });

  it.skipIf(process.platform === 'win32')('keeps a new folder and file private (file modes are POSIX)', () => {
    appendSshHost(home, devbox);
    expect(statSync(join(home, '.ssh')).mode & 0o777).toBe(0o700);
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['ends with a newline', 'Host old\n    User x\n\nHost *\n    ServerAliveInterval 30\n', '\n'],
    ['does not end with one', 'Host old\n    User x', '\n\n'],
  ])('only appends to a config that %s, leaving every byte before it as it was', (_what, before, gap) => {
    writeConfig(before);
    expect(appendSshHost(home, devbox).ok).toBe(true);
    expect(config()).toBe(`${before}${gap}${BLOCK}`);
  });

  it('writes the line endings the file already uses', () => {
    writeConfig('Host old\r\n    User x\r\n');
    appendSshHost(home, devbox);
    expect(config()).toBe(`Host old\r\n    User x\r\n\r\n${BLOCK.replace(/\n/g, '\r\n')}`);
  });

  it.each([
    ['a Host line', 'Host devbox\n    User x\n'],
    ['one of several names on a line', 'Host other devbox\n'],
    ['another case', 'Host DevBox\n'],
    ['the key=value spelling', 'host="devbox"\n'],
  ])('refuses a name the config already has as %s, and writes nothing', (_what, before) => {
    writeConfig(before);
    const result = appendSshHost(home, devbox);
    expect(result).toEqual({ ok: false, message: '~/.ssh/config already has a host named devbox. Pick another name.' });
    expect(config()).toBe(before);
  });

  it('refuses a name an included file has', () => {
    writeConfig('Include extra\n');
    writeConfig('Host devbox\n', 'extra');
    expect(appendSshHost(home, devbox).ok).toBe(false);
    expect(config()).toBe('Include extra\n');
  });

  it('takes a name that only a pattern matches', () => {
    writeConfig('Host dev*\n    User x\n');
    expect(appendSshHost(home, devbox).ok).toBe(true);
  });

  it('doubles a % in the address, which ssh would otherwise read as a token', () => {
    appendSshHost(home, { ...devbox, host: 'fe80::1%en0' });
    expect(config()).toContain('    HostName fe80::1%%en0\n');
  });

  it.each([
    [{ alias: 'a b' }],
    [{ alias: 'x\nHost *' }],
    [{ host: 'h\n    ProxyCommand sh' }],
    [{ user: 'me\nProxyCommand sh' }],
    [{ identityFile: '~/.ssh/key\nProxyCommand sh' }],
  ])('writes no line the caller did not mean: %j', (bad) => {
    expect(appendSshHost(home, { ...devbox, ...bad }).ok).toBe(false);
    expect(() => config()).toThrow();
  });

  it('refuses when the config cannot be read, rather than append blind', () => {
    mkdirSync(configFile(), { recursive: true });
    expect(appendSshHost(home, devbox)).toMatchObject({ ok: false });
  });
});

describe('parseSetupInput', () => {
  it('splits user@host and keeps the short name', () => {
    expect(parseSetupInput('  me@build.local ', ' devbox ')).toEqual({ ok: true, target: 'me@build.local', user: 'me', host: 'build.local', alias: 'devbox' });
  });

  it.each([
    ['build.local', 'devbox', 'Type the machine as user@host.'],
    ['', 'devbox', 'Type the machine as user@host.'],
    ['-oProxyCommand=x@h', 'devbox', 'A host cannot start with -.'],
    ['me@h; rm -rf ~', 'devbox', 'A host holds only letters, digits, dots, dashes and underscores, as host or user@host.'],
    ['me@h', '', 'A short name holds up to 32 letters, digits, dashes and underscores, and starts with a letter or digit.'],
    ['me@h', 'github.com', 'A short name holds up to 32 letters, digits, dashes and underscores, and starts with a letter or digit.'],
    ['me@h', '-x', 'A short name holds up to 32 letters, digits, dashes and underscores, and starts with a letter or digit.'],
  ])('refuses %j named %j', (target, alias, message) => {
    expect(parseSetupInput(target, alias)).toEqual({ ok: false, message });
  });
});

function writeKey(name: string, { pub = true, secret = true } = {}): void {
  mkdirSync(join(home, '.ssh'), { recursive: true });
  if (secret) writeFileSync(join(home, '.ssh', name), 'not a real key\n');
  if (pub) writeFileSync(join(home, '.ssh', `${name}.pub`), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKey me@here\n');
}

describe('findSshKey', () => {
  it('has none to use in an empty home, and names the ed25519 one to make', () => {
    expect(findSshKey(home)).toEqual({ kind: 'none', name: 'id_ed25519' });
  });

  it('takes the ed25519 key before an RSA one', () => {
    writeKey('id_rsa');
    writeKey('id_ed25519');
    expect(findSshKey(home)).toEqual({ kind: 'found', name: 'id_ed25519' });
  });

  it('takes any default key ssh would offer by itself', () => {
    writeKey('id_rsa');
    expect(findSshKey(home)).toEqual({ kind: 'found', name: 'id_rsa' });
  });

  it('never makes a key over half of one', () => {
    writeKey('id_ed25519', { pub: false });
    expect(findSshKey(home)).toEqual({ kind: 'no-public', name: 'id_ed25519' });
    rmSync(join(home, '.ssh'), { recursive: true });
    writeKey('id_ed25519', { secret: false });
    expect(findSshKey(home)).toEqual({ kind: 'no-private', name: 'id_ed25519' });
  });
});

describe('the commands run in a terminal', () => {
  const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKey+/9= me@here';

  it('makes an ed25519 key, leaving the passphrase to ssh-keygen\'s own prompt', () => {
    expect(keygenCommand('/home/me/.ssh/id_ed25519')).toEqual({ file: 'ssh-keygen', args: ['-t', 'ed25519', '-f', '/home/me/.ssh/id_ed25519'] });
  });

  it('copies the key with ssh-copy-id where there is one', () => {
    expect(copyKeyCommand({ target: 'me@box', publicKeyPath: '/h/.ssh/id_ed25519.pub', publicKey: PUB, sshCopyId: '/usr/bin/ssh-copy-id' }))
      .toEqual({ file: '/usr/bin/ssh-copy-id', args: ['-i', '/h/.ssh/id_ed25519.pub', 'me@box'] });
  });

  it('otherwise runs one ssh command that may ask for the password', () => {
    const command = copyKeyCommand({ target: 'me@box', publicKeyPath: 'C:\\Users\\me\\.ssh\\id_ed25519.pub', publicKey: PUB });
    expect(command?.file).toBe('ssh');
    expect(command?.args.slice(0, 4)).toEqual(['-o', 'ConnectTimeout=15', '--', 'me@box']);
    expect(command?.args).toHaveLength(5);
    expect(command?.args.join(' ')).not.toContain('BatchMode');
    // One line that bash, zsh, fish and csh all hand to sh unchanged: one quoted word, with nothing they read inside it.
    const remote = command?.args[4] ?? '';
    expect(remote).toMatch(/^exec sh -c '[^'\\!\n]*'$/);
  });

  it('to a Windows machine, runs PowerShell there, whatever this computer has to copy keys with', () => {
    const command = copyKeyCommand({ target: 'me@box', publicKeyPath: '/p', publicKey: PUB, sshCopyId: '/usr/bin/ssh-copy-id', windows: true });
    expect(command?.file).toBe('ssh');
    // -n: ssh asks for the password at the terminal itself, and PowerShell there gets no input to wait on.
    expect(command?.args.slice(0, 5)).toEqual(['-n', '-o', 'ConnectTimeout=15', '--', 'me@box']);
    expect(command?.args).toHaveLength(6);
    const [line] = command?.args.slice(5) ?? [];
    expect(line).toMatch(/^powershell( -[A-Za-z]+)+( Text)? -EncodedCommand [A-Za-z0-9+/=]+$/);
    const script = Buffer.from(line?.split(' ').at(-1) ?? '', 'base64').toString('utf16le');
    expect(script).toContain(`$line = '${PUB}'`);
    expect(script).toContain('administrators_authorized_keys');
  });

  it.each(['', 'not a key', 'ssh-ed25519', 'ssh-ed25519 AAA"; rm -rf ~; "', '-----BEGIN OPENSSH PRIVATE KEY-----'])('copies nothing that is not a public key: %j', (publicKey) => {
    expect(copyKeyCommand({ target: 'me@box', publicKeyPath: '/p', publicKey })).toBeUndefined();
  });

  it('refuses a target ssh could read as an option', () => {
    expect(() => copyKeyCommand({ target: '-oProxyCommand=x', publicKeyPath: '/p', publicKey: PUB })).toThrow();
  });

  // The remote command is run by a real sh, as the other machine's login shell would hand it over.
  describe.skipIf(process.platform === 'win32')('the command on the other machine (POSIX sh)', () => {
    const authorized = () => join(home, '.ssh', 'authorized_keys');
    const runThere = (publicKey: string) => {
      const command = copyKeyCommand({ target: 'me@box', publicKeyPath: '/p', publicKey });
      execFileSync('/bin/sh', ['-c', command?.args[4] ?? ''], { env: { HOME: home, PATH: process.env.PATH } });
    };

    it('makes ~/.ssh and authorized_keys, private, with the key in it', () => {
      runThere(PUB);
      expect(readFileSync(authorized(), 'utf8')).toBe(`${PUB}\n`);
      expect(statSync(join(home, '.ssh')).mode & 0o777).toBe(0o700);
      expect(statSync(authorized()).mode & 0o777).toBe(0o600);
    });

    it('adds the key on a line of its own, keeping the others, and only once', () => {
      mkdirSync(join(home, '.ssh'));
      writeFileSync(authorized(), 'ssh-rsa AAAAold other@there');
      runThere(PUB);
      runThere(PUB);
      expect(readFileSync(authorized(), 'utf8')).toBe(`ssh-rsa AAAAold other@there\n${PUB}\n`);
    });

    it('turns a comment that would mean something to a shell into plain text', () => {
      runThere('ssh-ed25519 AAAAC3Nz it\'s $(touch pwned) `id`!');
      expect(readFileSync(authorized(), 'utf8')).toBe('ssh-ed25519 AAAAC3Nz it-s---touch-pwned---id--\n');
      expect(() => statSync(join(home, 'pwned'))).toThrow();
    });

    it('fails when the key cannot be written', () => {
      writeFileSync(join(home, '.ssh'), 'a file where the folder goes');
      expect(() => runThere(PUB)).toThrow();
    });
  });
});

describe.skipIf(process.platform === 'win32')('findOnPath (execute bits are POSIX)', () => {
  it('finds an executable in a PATH folder, and nothing else', () => {
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh-copy-id'), '#!/bin/sh\n');
    expect(findOnPath('ssh-copy-id', bin)).toBeUndefined();
    chmodSync(join(bin, 'ssh-copy-id'), 0o755);
    expect(findOnPath('ssh-copy-id', ['', join(home, 'none'), bin].join(':'))).toBe(join(bin, 'ssh-copy-id'));
    expect(findOnPath('ssh-copy-id', undefined)).toBeUndefined();
  });
});

describe('testSshAlias', () => {
  function sshSaying(run: Partial<SshRun>) {
    const calls: Array<{ target: string; script: string; command?: readonly string[]; verbose?: boolean }> = [];
    const ssh: Ssh = {
      run: async (target, script, options) => {
        calls.push({ target, script, ...(options?.command ? { command: options.command } : {}), ...(options?.verbose ? { verbose: true } : {}) });
        return { code: 0, stdout: '', stderr: '', ...run };
      },
      forward: () => { throw new Error('the test of an alias forwards nothing'); },
    };
    return { ssh, calls };
  }

  // `exit 0` is a command sh, cmd and PowerShell all take, so the test needs no knowing which the machine has.
  it('logs in by the saved name, with nothing to do there', async () => {
    const { ssh, calls } = sshSaying({});
    expect(await testSshAlias(ssh, 'devbox')).toEqual({ ok: true });
    expect(calls).toEqual([{ target: 'devbox', script: '', command: ['exit', '0'] }]);
  });

  it('says plainly that ssh would still ask for something', async () => {
    const { ssh } = sshSaying({ code: 255, stderr: 'me@box: Permission denied (publickey,password).' });
    expect(await testSshAlias(ssh, 'devbox')).toMatchObject({ ok: false, problem: { kind: 'prompt' } });
  });

  it('fails on any exit but 0', async () => {
    const { ssh } = sshSaying({ code: 1 });
    expect(await testSshAlias(ssh, 'devbox')).toMatchObject({ ok: false, problem: { kind: 'ssh' } });
  });
});

describe('isWindowsSshServer', () => {
  // The server names itself before any login, so no password is asked to learn this.
  const banner = (name: string): string => `debug1: Local version string SSH-2.0-OpenSSH_10.2\ndebug1: Remote protocol version 2.0, remote software version ${name}\r\n`;

  function answering(stderr: string) {
    const calls: unknown[] = [];
    const ssh: Ssh = {
      run: async (target, script, options) => { calls.push({ target, script, options }); return { code: 255, stdout: '', stderr }; },
      forward: () => { throw new Error('nothing is forwarded'); },
    };
    return { ssh, calls };
  }

  it('knows Windows\' own server by its name, without logging in', async () => {
    const { ssh, calls } = answering(`${banner('OpenSSH_for_Windows_9.5')}me@box: Permission denied (publickey,password).`);
    expect(await isWindowsSshServer(ssh, 'me@box')).toBe(true);
    expect(calls).toEqual([{ target: 'me@box', script: '', options: { command: ['exit'], verbose: true, timeoutMs: 30_000 } }]);
  });

  it.each(['OpenSSH_9.6p1 Ubuntu-3ubuntu13', 'dropbear_2022.83'])('takes %s for no Windows', async (name) => {
    expect(await isWindowsSshServer(answering(banner(name)).ssh, 'me@box')).toBe(false);
  });

  it('judges the machine asked for, not one jumped through', async () => {
    expect(await isWindowsSshServer(answering(banner('OpenSSH_for_Windows_8.1') + banner('OpenSSH_9.6')).ssh, 'me@box')).toBe(false);
    expect(await isWindowsSshServer(answering(banner('OpenSSH_9.6') + banner('OpenSSH_for_Windows_8.1')).ssh, 'me@box')).toBe(true);
  });

  it('is false when the machine did not answer', async () => {
    expect(await isWindowsSshServer(answering('ssh: connect to host box port 22: Connection refused').ssh, 'me@box')).toBe(false);
  });
});
