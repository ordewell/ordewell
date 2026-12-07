import { createHash, randomUUID } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import * as os from 'os';
import { join } from 'path';
import type { MachineIdentity } from '../models/Machine';
import { globalDataDir } from './globalDataDir';

/**
 * This computer, as its clients and its daemon name it. The id is kept beside
 * the daemon's token files: a client here reads the same folder the daemon
 * does, or it could not have presented the token.
 */
export function thisMachine({ hostname = os.hostname }: { hostname?: () => string } = {}): MachineIdentity {
  const name = hostname().replace(/\.local$/i, '') || 'This computer';
  return { id: machineId(name), name };
}

function machineId(name: string): string {
  const file = join(globalDataDir(), 'machine-id');
  const saved = read(file);
  if (saved) return saved;
  const minted = randomUUID();
  try {
    mkdirSync(globalDataDir(), { recursive: true });
    // `wx`: of two processes starting at once, one writes and the other reads what it wrote.
    writeFileSync(file, minted, { flag: 'wx' });
    return minted;
  } catch {
    // Nowhere to keep one: derived from the name, so every process here still agrees.
    return read(file) ?? `host-${createHash('sha256').update(name).digest('hex').slice(0, 32)}`;
  }
}

function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}
