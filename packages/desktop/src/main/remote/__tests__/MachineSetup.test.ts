import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ssh, SshRun } from '@ordewell/core/daemon-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MachineSetup, type MachineSetupDeps, type SetupTerminalStep } from '../MachineSetup';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'ow-machine-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKey me@here';
const sshDir = () => join(home, '.ssh');
const configText = () => readFileSync(join(sshDir(), 'config'), 'utf8');

/** What ssh-keygen leaves behind. */
function writeKey(name = 'id_ed25519'): void {
  mkdirSync(sshDir(), { recursive: true });
  writeFileSync(join(sshDir(), name), 'not a real key\n');
  writeFileSync(join(sshDir(), `${name}.pub`), `${PUB}\n`);
}

function world(options: { platform?: NodeJS.Platform; path?: string; answers?: Array<Partial<SshRun>>; server?: string } = {}) {
  const answers = [...(options.answers ?? [])];
  const tested: string[] = [];
  const probed: string[] = [];
  const ssh: Ssh = {
    run: async (target, _script, run) => {
      // Asking the server its name, before the copy; no login.
      if (run?.verbose) {
        probed.push(target);
        const server = options.server ?? 'OpenSSH_9.6';
        return { code: 255, stdout: '', stderr: `debug1: Remote protocol version 2.0, remote software version ${server}\n` };
      }
      tested.push(target);
      return { code: 0, stdout: '', stderr: '', ...answers.shift() };
    },
    forward: () => { throw new Error('the helper forwards nothing'); },
  };
  const deps: MachineSetupDeps = { home, ssh, platform: options.platform ?? 'linux', path: async () => options.path ?? join(home, 'no-bin') };
  return { setup: new MachineSetup(deps), tested, probed };
}

async function step(setup: MachineSetup, owner = 1): Promise<Extract<SetupTerminalStep, { ok: true }>> {
  const found = await setup.terminalStep(owner);
  if (!found.ok) throw new Error(found.message);
  return found;
}

const view = (setup: MachineSetup, owner = 1) => {
  const status = setup.status(owner);
  if (!status.ok) throw new Error(status.message);
  return status.setup;
};

describe('MachineSetup', () => {
  it('makes a key, copies it, saves the name and tests it, in that order', async () => {
    const { setup, tested } = world();
    expect(setup.start(1, 'me@build.local', 'devbox')).toEqual({ ok: true, setup: { target: 'me@build.local', alias: 'devbox', step: 'key' } });

    const keygen = await step(setup);
    expect(keygen).toMatchObject({ file: 'ssh-keygen', args: ['-t', 'ed25519', '-f', join(sshDir(), 'id_ed25519')] });
    // ssh-keygen writes into the folder but does not make it when it is named a path.
    expect(existsSync(sshDir())).toBe(true);
    writeKey();
    keygen.exited(0);
    expect(view(setup).step).toBe('copy');

    const copy = await step(setup);
    expect(copy.file).toBe('ssh');
    expect(copy.args).toContain('me@build.local');
    expect(existsSync(join(sshDir(), 'config'))).toBe(false);
    copy.exited(0);
    expect(view(setup).step).toBe('test');
    expect(configText()).toContain('Host devbox\n    HostName build.local\n    User me\n    IdentityFile ~/.ssh/id_ed25519\n');
    expect(tested).toEqual([]);

    expect(await setup.test(1)).toEqual({ ok: true, setup: { target: 'me@build.local', alias: 'devbox', step: 'done' } });
    expect(tested).toEqual(['devbox']);
  });

  it('starts at the copy when there is a key already, and copies it with ssh-copy-id where there is one', async () => {
    writeKey('id_rsa');
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh-copy-id'), '#!/bin/sh\n');
    chmodSync(join(bin, 'ssh-copy-id'), 0o755);
    const { setup } = world({ path: bin });
    expect(setup.start(1, 'me@box', 'box')).toMatchObject({ ok: true, setup: { step: 'copy' } });
    const copy = await step(setup);
    expect(copy).toMatchObject({ file: join(bin, 'ssh-copy-id'), args: ['-i', join(sshDir(), 'id_rsa.pub'), 'me@box'] });
    copy.exited(0);
    expect(configText()).toContain('IdentityFile ~/.ssh/id_rsa\n');
  });

  it('copies the key to a Windows machine with PowerShell, even where this computer has ssh-copy-id', async () => {
    writeKey();
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh-copy-id'), '#!/bin/sh\n');
    chmodSync(join(bin, 'ssh-copy-id'), 0o755);
    const { setup, probed, tested } = world({ path: bin, server: 'OpenSSH_for_Windows_9.5' });
    setup.start(1, 'me@winbox', 'winbox');
    const copy = await step(setup);
    expect(probed).toEqual(['me@winbox']);
    expect(tested).toEqual([]);
    expect(copy.file).toBe('ssh');
    expect(copy.args.at(-1)).toMatch(/^powershell .*-EncodedCommand [A-Za-z0-9+/=]+$/);
  });

  it('never looks for ssh-copy-id on Windows', async () => {
    writeKey();
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh-copy-id'), '#!/bin/sh\n');
    chmodSync(join(bin, 'ssh-copy-id'), 0o755);
    const { setup } = world({ platform: 'win32', path: bin });
    setup.start(1, 'me@box', 'box');
    expect((await step(setup)).file).toBe('ssh');
  });

  it('refuses what is typed wrong, and a name ~/.ssh/config already has, before anything runs', () => {
    const { setup } = world();
    expect(setup.start(1, 'box', 'box')).toEqual({ ok: false, message: 'Type the machine as user@host.' });
    mkdirSync(sshDir());
    writeFileSync(join(sshDir(), 'config'), 'Host box\n');
    expect(setup.start(1, 'me@box', 'box')).toEqual({ ok: false, message: '~/.ssh/config already has a host named box. Pick another name.' });
    expect(setup.status(1).ok).toBe(false);
  });

  it('will not make a key over half a pair', () => {
    mkdirSync(sshDir());
    writeFileSync(join(sshDir(), 'id_ed25519'), 'a private key alone\n');
    expect(world().setup.start(1, 'me@box', 'box')).toEqual({
      ok: false,
      message: '~/.ssh/id_ed25519 has no public key beside it. Make id_ed25519.pub, then try again.',
      command: 'ssh-keygen -y -f ~/.ssh/id_ed25519 > ~/.ssh/id_ed25519.pub',
    });
    rmSync(join(sshDir(), 'id_ed25519'));
    writeFileSync(join(sshDir(), 'id_ed25519.pub'), `${PUB}\n`);
    expect(world().setup.start(1, 'me@box', 'box')).toEqual({
      ok: false, message: '~/.ssh/id_ed25519.pub has no private key beside it. Move it aside, then try again.',
    });
  });

  it.each([
    ['ssh-keygen failed', 1, undefined],
    ['its terminal was closed', 0, 1],
  ])('stays at the key when %s', async (_what, exitCode, signal) => {
    const { setup } = world();
    setup.start(1, 'me@box', 'box');
    (await step(setup)).exited(exitCode, signal);
    expect(view(setup)).toMatchObject({ step: 'key', problem: { message: 'ssh-keygen did not make a key. Try again.' } });
  });

  it('saves nothing when the key was not copied, and can try again', async () => {
    writeKey();
    const { setup } = world();
    setup.start(1, 'me@box', 'box');
    (await step(setup)).exited(255);
    expect(view(setup)).toMatchObject({
      step: 'copy',
      problem: { message: 'The key was not copied to me@box. Check the password and that SSH is on there, then try again.' },
    });
    expect(existsSync(join(sshDir(), 'config'))).toBe(false);
    (await step(setup)).exited(0);
    expect(view(setup)).toEqual({ target: 'me@box', alias: 'box', step: 'test' });
  });

  it('says so when the name was taken while the password was typed, and adds no second host', async () => {
    writeKey();
    const { setup } = world();
    setup.start(1, 'me@box', 'box');
    const copy = await step(setup);
    writeFileSync(join(sshDir(), 'config'), 'Host box\n');
    copy.exited(0);
    expect(view(setup)).toMatchObject({ step: 'copy', problem: { message: '~/.ssh/config already has a host named box. Pick another name.' } });
    expect(configText()).toBe('Host box\n');
  });

  it.each<[NodeJS.Platform, () => string]>([
    ['linux', () => 'ssh-add ~/.ssh/id_ed25519'],
    ['win32', () => `ssh-add "${join(sshDir(), 'id_ed25519')}"`],
  ])('reports a test that would still prompt on %s, with the command for its shell, and tests again', async (platform, command) => {
    writeKey();
    const { setup } = world({ platform, answers: [{ code: 255, stderr: 'me@box: Permission denied (publickey,password).' }] });
    setup.start(1, 'me@box', 'box');
    (await step(setup)).exited(0);
    expect(await setup.test(1)).toMatchObject({
      ok: true,
      setup: {
        step: 'test',
        problem: {
          message: 'The test failed: ssh still asks for a password or a passphrase for box. If your key has a passphrase, add it to the ssh agent, then test again.',
          command: command(),
        },
      },
    });
    expect(await setup.test(1)).toEqual({ ok: true, setup: { target: 'me@box', alias: 'box', step: 'done' } });
  });

  it('passes on why the machine did not answer', async () => {
    writeKey();
    const { setup } = world({ answers: [{ code: 255, stderr: 'ssh: connect to host box port 22: Connection refused' }] });
    setup.start(1, 'me@box', 'box');
    (await step(setup)).exited(0);
    const tried = await setup.test(1);
    expect(tried.ok && tried.setup.problem?.message).toBe('The test failed. box did not answer: ssh: connect to host box port 22: Connection refused. Is SSH turned on there?');
  });

  it('runs each step only in its turn, for the window that started it', async () => {
    const { setup, tested } = world();
    expect(await setup.terminalStep(1)).toEqual({ ok: false, message: 'Start the setup first.' });
    expect(await setup.test(1)).toEqual({ ok: false, message: 'Start the setup first.' });
    writeKey();
    setup.start(1, 'me@box', 'box');
    expect(await setup.terminalStep(2)).toEqual({ ok: false, message: 'Start the setup first.' });
    expect(await setup.test(1)).toEqual({ ok: false, message: 'Copy the key first.' });
    (await step(setup)).exited(0);
    expect(await setup.terminalStep(1)).toEqual({ ok: false, message: 'There is nothing left to run in a terminal.' });
    expect(tested).toEqual([]);
  });

  it('writes nothing for a terminal that outlived its setup', async () => {
    writeKey();
    const { setup } = world();
    setup.start(1, 'me@box', 'box');
    const copy = await step(setup);
    setup.cancel(1);
    copy.exited(0);
    expect(existsSync(join(sshDir(), 'config'))).toBe(false);

    setup.start(1, 'me@box', 'box');
    const first = await step(setup);
    setup.start(1, 'you@other', 'other');
    first.exited(0);
    expect(existsSync(join(sshDir(), 'config'))).toBe(false);
  });

  it('copies nothing from a file that holds no public key', async () => {
    writeKey();
    writeFileSync(join(sshDir(), 'id_ed25519.pub'), 'rubbish\n');
    const { setup } = world();
    setup.start(1, 'me@box', 'box');
    expect(await setup.terminalStep(1)).toEqual({ ok: false, message: '~/.ssh/id_ed25519.pub does not hold a public key.' });
  });
});
