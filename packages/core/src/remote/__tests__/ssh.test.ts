import { spawn } from 'child_process';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { sshProblem, systemSsh, type SshRun } from '../ssh';

const FAKE = join(__dirname, 'fixtures', 'fake-ssh.mjs');
const viaFake = systemSsh({ spawn: (_command, args, options) => spawn(process.execPath, [FAKE, ...args], options) });

describe('systemSsh', () => {
  it('runs sh -s on the target and hands it the script on stdin, never on the command line', async () => {
    const run = await viaFake.run('me@devbox', "echo 'hi'\n");
    expect(run.code).toBe(3);
    expect(run.stdout).toBe("echo 'hi'\n");
    expect(JSON.parse(run.stderr)).toEqual(['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '--', 'me@devbox', 'sh', '-s']);
  });

  it('hands over the script\'s output as it comes, and keeps all of it for the answer', async () => {
    const chunks: string[] = [];
    const run = await viaFake.run('devbox', 'line one\nline two\n', { onOutput: (chunk) => chunks.push(chunk) });
    expect(chunks.join('')).toBe('line one\nline two\n');
    expect(run.stdout).toBe('line one\nline two\n');
  });

  it('holds a forward open until it is closed', async () => {
    const forward = viaFake.forward('devbox', 50123, 3742);
    let ended = false;
    void forward.exited.then(() => { ended = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ended).toBe(false);
    forward.close();
    const run = await forward.exited;
    expect(JSON.parse(run.stderr)).toContain('127.0.0.1:50123:127.0.0.1:3742');
  });

  it('says when ssh itself cannot be started', async () => {
    const missing = systemSsh({ command: join(__dirname, 'no-such-ssh') });
    expect((await missing.run('devbox', '')).spawnError).toBeDefined();
  });

  it('reads the user\'s own ssh config unless a test names another', () => {
    const seen: string[][] = [];
    const recording = systemSsh({
      configFile: '/tmp/test-ssh-config',
      spawn: (command, args, options) => { seen.push(args); return spawn(process.execPath, ['-e', ''], options); },
    });
    void recording.run('devbox', '');
    expect(seen[0].slice(0, 2)).toEqual(['-F', '/tmp/test-ssh-config']);
  });
});

describe('sshProblem', () => {
  const failed = (stderr: string): SshRun => ({ code: 255, stdout: '', stderr });

  it.each([
    ['Host key verification failed.', 'prompt', 'accept its host key'],
    ['No ED25519 host key is known for devbox and you have requested strict checking.\nHost key verification failed.', 'prompt', 'accept its host key'],
    ['me@devbox: Permission denied (publickey,password).', 'prompt', 'password or a key passphrase'],
    ['@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.', 'host-key-changed', 'has changed'],
    ['ssh: Could not resolve hostname nowhere: nodename nor servname provided, or not known', 'unresolved', 'Could not find a machine named devbox'],
    ['ssh: connect to host devbox port 22: Connection refused', 'unreachable', 'port 22: Connection refused. Is SSH turned on there?'],
    ['ssh: connect to host devbox port 22: Operation timed out', 'unreachable', 'did not answer: ssh: connect to host devbox port 22: Operation timed out.'],
    ['kex_exchange_identification: something odd', 'ssh', 'ssh could not connect to devbox: kex_exchange_identification: something odd.'],
  ])('reads %j as %s', (stderr, kind, words) => {
    const problem = sshProblem('devbox', failed(stderr));
    expect(problem.kind).toBe(kind);
    expect(problem.message).toContain(words);
  });

  it('offers the one command that answers a prompt: connecting from a terminal', () => {
    expect(sshProblem('me@devbox', failed('Permission denied (publickey).')).command).toBe('ssh me@devbox');
  });

  it('never words a prompt it would answer itself', () => {
    expect(sshProblem('devbox', failed('Permission denied (publickey).')).message).toContain('never asks');
  });
});
