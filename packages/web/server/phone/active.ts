import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, writePrivateFile } from '@ordewell/core';

/**
 * When somebody last used Ordewell at this computer (ADR-0088, "Silence while
 * you are here"), in `active.json`, which every daemon reads: the one that runs
 * a session need not be the one the person is looking at. It decides only
 * whether a phone is told, so a file lost or damaged says nobody was here.
 */
export class LastActive {
  constructor(private readonly dir: string) {}

  note(now: number): void {
    ensurePrivateDir(this.dir);
    writePrivateFile(this.file, `${JSON.stringify({ v: 1, at: new Date(now).toISOString() }, null, 2)}\n`);
  }

  /** In milliseconds. Undefined for never, and for a time still to come: a clock put back must not silence a phone until then. */
  at(now: number): number | undefined {
    try {
      const { v, at } = JSON.parse(readFileSync(this.file, 'utf8')) as { v?: unknown; at?: unknown };
      const time = v === 1 && typeof at === 'string' ? Date.parse(at) : NaN;
      return time <= now ? time : undefined;
    } catch {
      return undefined;
    }
  }

  private get file(): string {
    return join(this.dir, 'active.json');
  }
}
