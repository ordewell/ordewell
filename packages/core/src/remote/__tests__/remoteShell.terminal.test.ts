import { spawn, spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POSIX_SHELL, parseStopOutput, shQuote } from '../remoteShell';

// What `ssh -t` hands the remote's login shell is one command line, whichever shell that is.
const LOGIN_SHELLS = ['sh', 'bash', 'zsh', 'fish', 'tcsh'].filter(
  (shell) => process.platform !== 'win32' && spawnSync(shell, ['-c', 'exit 0']).status === 0,
);

describe.skipIf(process.platform === 'win32')('the commands ssh -t runs, POSIX remotes', () => {
  let dir = '';
  let bin = '';
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'remote-term-')));
    bin = join(dir, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** A program on the fake remote that says where it ran, with what. */
  function program(name: string, at = bin, extra: string[] = []): string {
    mkdirSync(at, { recursive: true });
    const file = join(at, name);
    writeFileSync(file, ['#!/bin/sh', `printf '%s|%s|%s\\n' ${shQuote(name)} "$(pwd -P)" "$*"`, ...extra, ''].join('\n'));
    chmodSync(file, 0o755);
    return file;
  }

  // The fakes come first on PATH and no test names a real agent: a script that
  // finds this machine's own `claude` or `kimi` would start its real sign-in.
  function run(command: string, loginShell = 'sh', env: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(loginShell, ['-c', command], {
      encoding: 'utf8', timeout: 20_000, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, ...env },
    });
    return { status: result.status, lines: result.stdout.split('\n').filter(Boolean) };
  }

  it.each(LOGIN_SHELLS)('opens the user\'s own shell as a login shell in the folder, from %s', (loginShell) => {
    const folder = join(dir, "it's $(touch pwned) \"x\" !y");
    mkdirSync(folder);
    const shell = program('myshell');
    const ran = run(POSIX_SHELL.terminal(folder), loginShell, { SHELL: shell });
    expect(ran.lines).toEqual([`myshell|${folder}|-l`]);
    expect(existsSync(join(folder, 'pwned'))).toBe(false);
  });

  it('opens no shell, and says why, where the folder is not there', () => {
    const shell = program('myshell');
    const ran = run(POSIX_SHELL.terminal(join(dir, 'gone')), 'sh', { SHELL: shell });
    expect(ran.status).toBe(1);
    expect(ran.lines).toEqual([`There is no folder ${join(dir, 'gone')} on this machine.`]);
  });

  describe('stopping the daemon for a restart', () => {
    /** Run asynchronously, so a process this test started and the script ends is reaped. */
    const script = (input: string): Promise<string> => new Promise((resolve) => {
      const child = spawn('sh', ['-s'], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, SHELL: '/bin/sh' } });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
      child.on('close', () => resolve(out));
      child.stdin.end(input);
    });

    function ordewell(body: string[]): void {
      writeFileSync(join(bin, 'ordewell'), ['#!/bin/sh', `printf '%s\\n' "$*" > ${shQuote(join(dir, 'args'))}`, ...body, ''].join('\n'));
      chmodSync(join(bin, 'ordewell'), 0o755);
    }

    it('runs the remote\'s own `stop --server` and answers once the daemon\'s process is gone', async () => {
      const daemon = spawn('sleep', ['60']);
      try {
        ordewell([`(sleep 1; kill ${daemon.pid}) >/dev/null 2>&1 &`]);
        expect(parseStopOutput(await script(POSIX_SHELL.stopDaemon(3742, daemon.pid!)))).toEqual({ kind: 'stopped' });
        expect(readFileSync(join(dir, 'args'), 'utf8')).toBe('stop --server --port 3742\n');
        expect(daemon.signalCode ?? daemon.exitCode).not.toBeNull();
      } finally {
        daemon.kill();
      }
    });

    it('passes on why the stop was refused', async () => {
      ordewell(['echo "No server PID file found for port 3742."', 'exit 1']);
      expect(parseStopOutput(await script(POSIX_SHELL.stopDaemon(3742, 999_999)))).toEqual({
        kind: 'failed', output: 'No server PID file found for port 3742.',
      });
    });

    it('takes only a real process id', () => {
      expect(() => POSIX_SHELL.stopDaemon(3742, 0)).toThrow('Not a process id');
    });
  });

  describe('a sign-in', () => {
    // A login shell that adds nothing to PATH, so the well-known folders are what finds the agent.
    const SHELL = '/bin/sh';

    it('runs the agent\'s own login in the folder, found where the daemon would find it', () => {
      const folder = join(dir, 'app');
      mkdirSync(folder);
      program('ow-fake-agent', join(dir, '.claude', 'bin'));
      const ran = run(POSIX_SHELL.login(folder, { argv: ['ow-fake-agent', 'auth', 'login'] }), 'sh', { SHELL, PATH: '/usr/bin:/bin' });
      expect(ran).toEqual({ status: 0, lines: [`ow-fake-agent|${folder}|auth login`] });
    });

    it('finds an agent only the login shell\'s profile puts on PATH', () => {
      const tools = join(dir, 'tools');
      program('ow-fake-profile-agent', tools);
      writeFileSync(join(dir, '.profile'), `echo welcome\nPATH="$PATH:${tools}"; export PATH\n`);
      const ran = run(POSIX_SHELL.login(dir, { argv: ['ow-fake-profile-agent', 'login'] }), 'sh', { SHELL, PATH: '/usr/bin:/bin' });
      expect(ran.lines.at(-1)).toBe(`ow-fake-profile-agent|${dir}|login`);
    });

    it('loads the folder\'s direnv variables when direnv allows it', () => {
      program('ow-fake-agent', bin, ['printf \'account=%s\\n\' "$CODEX_HOME"']);
      writeFileSync(join(bin, 'direnv'), '#!/bin/sh\nshift 2\nCODEX_HOME=/work exec "$@"\n');
      chmodSync(join(bin, 'direnv'), 0o755);
      const ran = run(POSIX_SHELL.login(dir, { argv: ['ow-fake-agent', 'login'] }), 'sh', { SHELL });
      expect(ran.lines).toEqual([`ow-fake-agent|${dir}|login`, 'account=/work']);
    });

    it('signs in without direnv where it refuses the folder', () => {
      program('ow-fake-agent');
      writeFileSync(join(bin, 'direnv'), '#!/bin/sh\necho "direnv: error .envrc is blocked" >&2\nexit 1\n');
      chmodSync(join(bin, 'direnv'), 0o755);
      const ran = run(POSIX_SHELL.login(dir, { argv: ['ow-fake-agent', 'login'] }), 'sh', { SHELL });
      expect(ran).toEqual({ status: 0, lines: [`ow-fake-agent|${dir}|login`] });
    });

    it('says when the agent is not installed there', () => {
      const ran = run(POSIX_SHELL.login(dir, { argv: ['ow-no-such-agent', 'login'] }), 'sh', { SHELL });
      expect(ran).toEqual({ status: 127, lines: ['ow-no-such-agent is not installed on this machine, or is not on your PATH.'] });
    });

    it('signs a runner account in under its own folder, over what direnv sets', () => {
      program('ow-fake-agent', bin, ['printf \'account=%s\\n\' "$CODEX_HOME"']);
      writeFileSync(join(bin, 'direnv'), '#!/bin/sh\nshift 2\nCODEX_HOME=/from-direnv exec "$@"\n');
      chmodSync(join(bin, 'direnv'), 0o755);
      const home = join(dir, "work's $(touch pwned)");
      const ran = run(POSIX_SHELL.login(dir, { argv: ['ow-fake-agent', 'login', '--device-auth'], account: { variable: 'CODEX_HOME', home } }), 'sh', { SHELL });
      expect(ran.lines).toEqual([`ow-fake-agent|${dir}|login --device-auth`, `account=${home}`]);
      expect(existsSync(join(dir, 'pwned'))).toBe(false);
    });

    it('takes only plain words, so a name cannot add a command', () => {
      expect(() => POSIX_SHELL.login(dir, { argv: ['claude; touch pwned'] })).toThrow('Not a plain word');
      expect(() => POSIX_SHELL.login(dir, { argv: ['ow-fake-agent'], account: { variable: 'A=$(id)', home: '/x' } })).toThrow('Not a variable name');
      expect(() => POSIX_SHELL.login(dir, { argv: [] })).toThrow('No login');
    });
  });
});
