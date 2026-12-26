import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { OFFICIAL_RELAY_URL, globalEnvFile, readEnvFile, relayUrlProblem, writePrivateFile } from '@ordewell/core';

export const RELAY_ENV = 'ORDEWELL_RELAY_URL';

export type RelaySetting =
  | { url: string; bySwitch?: true }
  /** Set, to something that is no relay's address. */
  | { problem: string }
  | undefined;

/**
 * Whether this computer connects to a relay, and which (ADR-0088). A person who
 * named one in `ORDEWELL_RELAY_URL` has decided. For everyone else it is the
 * switch *Remote access*: Ordewell's own relay, and nothing until it is turned
 * on. The switch is a file every daemon of the computer reads afresh, so
 * turning it needs no restart. No file, or one that cannot be read, is off.
 */
export class RemoteAccess {
  private readonly named: RelaySetting;
  private readonly file: string;

  /** `value` is the variable as this daemon was started with it. */
  constructor(dir: string, private readonly value: string | undefined, private readonly official: string = OFFICIAL_RELAY_URL) {
    this.named = named(value);
    this.file = join(dir, 'remote-access.json');
  }

  get relay(): RelaySetting {
    return this.named ?? (this.isOn() ? { url: this.official, bySwitch: true } : undefined);
  }

  isOn(): boolean {
    try {
      const { v, on } = JSON.parse(readFileSync(this.file, 'utf8')) as { v?: unknown; on?: unknown };
      return v === 1 && on === true;
    } catch {
      return false;
    }
  }

  turn(on: boolean): void {
    if (on) return writePrivateFile(this.file, `${JSON.stringify({ v: 1, on: true })}\n`);
    try {
      unlinkSync(this.file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /** Where the variable is set, in words; undefined while it is not. */
  get setIn(): string | undefined {
    if (!this.named) return undefined;
    const file = globalEnvFile();
    try {
      // A daemon the CLI started was handed the file's lines in its environment.
      if (readEnvFile(file)[RELAY_ENV] === this.value) return file;
    } catch {
      // Then the file did not set it.
    }
    return 'the environment Ordewell was started in';
  }
}

function named(value: string | undefined): RelaySetting {
  if (!value?.trim()) return undefined;
  const url = value.trim();
  const problem = relayUrlProblem(url);
  // The reason alone: the value may hold a password, which is one of the reasons.
  return problem ? { problem: `${RELAY_ENV} is not a relay's address: ${problem}.` } : { url };
}
