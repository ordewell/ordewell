import { describe, expect, it } from 'vitest';
import { parseSshTarget, sshForwardArgs as forwardArgs, sshRunArgs as runArgs, sshTerminalArgs as terminalArgs } from '../sshArgs';

describe('parseSshTarget', () => {
  it.each(['devbox', 'me@devbox', 'me.name@host.example.com', 'ops_1@10.0.0.5', 'fe80::1%en0', 'me@build-2'])('takes %s', (input) => {
    expect(parseSshTarget(`  ${input} `)).toEqual({ ok: true, target: input });
  });

  it.each([
    ['', 'Type a host'],
    ['-oProxyCommand=touch /tmp/x', 'cannot start with -'],
    ['me@-oProxyCommand=x', 'cannot start with -'],
    ['host; rm -rf ~', 'letters, digits'],
    ['a b', 'letters, digits'],
    ['$(id)@host', 'letters, digits'],
    ['me@', 'letters, digits'],
    ['@host', 'letters, digits'],
    ['a@b@c', 'letters, digits'],
    ['host\n-oProxyCommand=x', 'letters, digits'],
    ['x'.repeat(256), 'too long'],
  ])('refuses %j', (input, words) => {
    const parsed = parseSshTarget(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain(words);
  });
});

describe('ssh arguments', () => {
  it('runs a fixed `sh -s` behind --, so the host can never be read as an option and no path reaches the command line', () => {
    expect(runArgs('me@devbox')).toEqual([
      '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '--', 'me@devbox', 'sh', '-s',
    ]);
  });

  it('forwards one loopback port to the remote loopback port and fails rather than run without it', () => {
    expect(forwardArgs('devbox', 50123, 3742)).toEqual([
      '-N', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      '-L', '127.0.0.1:50123:127.0.0.1:3742', '--', 'devbox',
    ]);
  });

  it('runs a terminal\'s command with a pty there, where ssh may ask the person itself', () => {
    expect(terminalArgs('me@devbox', 'exec sh')).toEqual([
      '-t', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', 'me@devbox', 'exec sh',
    ]);
    expect(() => terminalArgs('-oProxyCommand=x', 'exec sh')).toThrow();
  });

  it('refuses a target that was never checked', () => {
    expect(() => runArgs('-oProxyCommand=x')).toThrow();
    expect(() => forwardArgs('devbox', 0, 3742)).toThrow();
  });
});
