import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { withFileLock } from '../utils/fileLock';
import { globalDataDir } from '../utils/globalDataDir';
import { ensurePrivateDir } from '../utils/privateFile';

/**
 * Which runners this computer has shown the note on subplanners for
 * (`subplannerNote.ts`, ADR-0055 D22): a file per runner, created exclusively
 * as the first-run feedback notice's is (ADR-0075), so of all surfaces only the
 * first shows it, and it comes again only for a runner it was never about.
 */
const STATE_DIR = 'subplanner-notes';

/**
 * Whether the caller shows the note for `runners` now, recording all of them
 * if so: true where any of them is new. Call it only as the note is about to
 * be seen. Two processes that ask at once for the same runners would each win
 * one of them, so the whole claim is one step under a lock. Never throws: a
 * runner that cannot be recorded is not shown, since nothing would then stop
 * the note at every session.
 */
export function claimSubplannerNote(runners: readonly string[], options: { stateDir?: string; now?: () => number } = {}): boolean {
  if (runners.length === 0) return false;
  const dir = join(options.stateDir ?? globalDataDir(), STATE_DIR);
  // An account's id holds a `:`, which a Windows file name cannot.
  const record = (runner: string): string => join(dir, `${encodeURIComponent(runner)}.json`);
  try {
    // Nearly every session finds it shown: that needs no lock.
    if (runners.every((runner) => existsSync(record(runner)))) return false;
    ensurePrivateDir(dir);
    return withFileLock(join(dir, 'claim'), () => {
      let fresh = false;
      for (const runner of new Set(runners)) if (create(record(runner), (options.now ?? Date.now)())) fresh = true;
      return fresh;
    }, 'record the note on subplanners');
  } catch {
    return false;
  }
}

function create(file: string, now: number): boolean {
  try {
    writeFileSync(file, `${JSON.stringify({ shownAt: new Date(now).toISOString() }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    // Shown before, or a record that cannot be kept.
    return false;
  }
}
