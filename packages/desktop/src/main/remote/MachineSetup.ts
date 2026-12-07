import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  aliasTaken,
  appendSshHost,
  copyKeyCommand,
  findOnPath,
  findSshKey,
  hasSshAlias,
  isWindowsSshServer,
  keygenCommand,
  parseSetupInput,
  testSshAlias,
  type SetupCommand,
  type Ssh,
} from '@ordewell/core/daemon-client';
import type { MachineSetupResult, MachineSetupView } from '../../shared/bridge';

export interface MachineSetupDeps {
  home: string;
  platform: NodeJS.Platform;
  ssh: Ssh;
  /** The PATH the setup's terminal runs with, searched for `ssh-copy-id`. */
  path(): Promise<string | undefined>;
}

/** What the setup's terminal runs now, and what its end means. */
export type SetupTerminalStep =
  | ({ ok: true; exited(exitCode: number, signal?: number): void } & SetupCommand)
  | { ok: false; message: string };

interface Setup {
  target: string;
  user: string;
  host: string;
  alias: string;
  /** The key's file name in `~/.ssh`. */
  key: string;
  step: MachineSetupView['step'];
  problem?: MachineSetupView['problem'];
}

const NOT_STARTED = { ok: false as const, message: 'Start the setup first.' };

/**
 * The setup helper's steps (ADR-0084 M13), one at a time per window: make a key
 * if there is none, copy it, save the name, test it. The page names only the
 * machine and the name; every program run, and what its exit means, is decided
 * here. The password and the passphrase are typed into ssh's own prompts: no
 * step reads or keeps what the terminal carries.
 */
export class MachineSetup {
  private readonly setups = new Map<number, Setup>();

  constructor(private readonly deps: MachineSetupDeps) {}

  /** Begin again for a window, replacing whatever it had. Nothing runs yet. */
  start(owner: number, userAtHost: string, name: string): MachineSetupResult {
    this.setups.delete(owner);
    const input = parseSetupInput(userAtHost, name);
    if (!input.ok) return input;
    if (hasSshAlias(this.deps.home, input.alias)) return { ok: false, message: aliasTaken(input.alias) };
    const key = findSshKey(this.deps.home);
    if (key.kind === 'no-private') return { ok: false, message: `~/.ssh/${key.name}.pub has no private key beside it. Move it aside, then try again.` };
    if (key.kind === 'no-public') {
      return {
        ok: false,
        message: `~/.ssh/${key.name} has no public key beside it. Make ${key.name}.pub, then try again.`,
        // PowerShell's > writes UTF-16, which ssh cannot read, so Windows gets no command to copy.
        ...(this.deps.platform === 'win32' ? {} : { command: `ssh-keygen -y -f ~/.ssh/${key.name} > ~/.ssh/${key.name}.pub` }),
      };
    }
    const { target, user, host, alias } = input;
    this.setups.set(owner, { target, user, host, alias, key: key.name, step: key.kind === 'found' ? 'copy' : 'key' });
    return this.status(owner);
  }

  status(owner: number): MachineSetupResult {
    const setup = this.setups.get(owner);
    if (!setup) return NOT_STARTED;
    const { target, alias, step, problem } = setup;
    return { ok: true, setup: { target, alias, step, ...(problem ? { problem } : {}) } };
  }

  async terminalStep(owner: number): Promise<SetupTerminalStep> {
    const setup = this.setups.get(owner);
    if (!setup) return NOT_STARTED;
    const { step } = setup;
    if (step !== 'key' && step !== 'copy') return { ok: false, message: 'There is nothing left to run in a terminal.' };
    let command: SetupCommand;
    try {
      const found = await this.commandFor(setup);
      if (!found) return { ok: false, message: `~/.ssh/${setup.key}.pub does not hold a public key.` };
      command = found;
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    return {
      ok: true,
      ...command,
      exited: (exitCode, signal) => {
        // A terminal of a setup since cancelled or replaced, or of a step since passed, says nothing.
        if (this.setups.get(owner) !== setup || setup.step !== step) return;
        const passed = exitCode === 0 && !signal;
        if (step === 'key') this.keyMade(setup, passed);
        else this.keyCopied(setup, passed);
      },
    };
  }

  /** Log in by the saved name without a prompt; the setup is done once that works. */
  async test(owner: number): Promise<MachineSetupResult> {
    const setup = this.setups.get(owner);
    if (!setup) return NOT_STARTED;
    if (setup.step !== 'test' && setup.step !== 'done') return { ok: false, message: 'Copy the key first.' };
    const result = await testSshAlias(this.deps.ssh, setup.alias);
    if (result.ok) {
      setup.step = 'done';
      delete setup.problem;
    } else if (result.problem.kind === 'prompt') {
      setup.step = 'test';
      setup.problem = {
        message: `The test failed: ssh still asks for a password or a passphrase for ${setup.alias}. If your key has a passphrase, add it to the ssh agent, then test again.`,
        command: this.deps.platform === 'win32' ? `ssh-add "${join(this.deps.home, '.ssh', setup.key)}"` : `ssh-add ~/.ssh/${setup.key}`,
      };
    } else {
      setup.step = 'test';
      const { message, command } = result.problem;
      setup.problem = { message: `The test failed. ${message}`, ...(command !== undefined ? { command } : {}) };
    }
    return this.status(owner);
  }

  cancel(owner: number): void {
    this.setups.delete(owner);
  }

  private async commandFor(setup: Setup): Promise<SetupCommand | undefined> {
    const folder = join(this.deps.home, '.ssh');
    if (setup.step === 'key') {
      // ssh-keygen writes into the folder but does not make it when it is given a path.
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      return keygenCommand(join(folder, setup.key));
    }
    const publicKeyPath = join(folder, `${setup.key}.pub`);
    const publicKey = readFileSync(publicKeyPath, 'utf8');
    // A Windows machine keeps its keys elsewhere, so it is told apart before the copy.
    const windows = await isWindowsSshServer(this.deps.ssh, setup.target);
    const sshCopyId = windows || this.deps.platform === 'win32' ? undefined : findOnPath('ssh-copy-id', await this.deps.path());
    return copyKeyCommand({
      target: setup.target,
      publicKeyPath,
      publicKey,
      ...(windows ? { windows } : {}),
      ...(sshCopyId !== undefined ? { sshCopyId } : {}),
    });
  }

  private keyMade(setup: Setup, passed: boolean): void {
    if (passed && findSshKey(this.deps.home).kind === 'found') {
      setup.step = 'copy';
      delete setup.problem;
    } else {
      setup.problem = { message: 'ssh-keygen did not make a key. Try again.' };
    }
  }

  private keyCopied(setup: Setup, passed: boolean): void {
    if (!passed) {
      setup.problem = { message: `The key was not copied to ${setup.target}. Check the password and that SSH is on there, then try again.` };
      return;
    }
    const saved = appendSshHost(this.deps.home, { alias: setup.alias, user: setup.user, host: setup.host, identityFile: `~/.ssh/${setup.key}` });
    if (saved.ok) {
      setup.step = 'test';
      delete setup.problem;
    } else {
      setup.problem = { message: saved.message };
    }
  }
}
