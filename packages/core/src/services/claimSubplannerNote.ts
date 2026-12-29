import { closeSync, openSync, writeSync } from 'fs';
import { join } from 'path';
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
 * be seen. Never throws: a runner that cannot be recorded is not shown, since
 * nothing would then stop the note at every session.
 */
export function claimSubplannerNote(runners: readonly string[], options: { stateDir?: string; now?: () => number } = {}): boolean {
  const dir = join(options.stateDir ?? globalDataDir(), STATE_DIR);
  const shownAt = new Date((options.now ?? Date.now)()).toISOString();
  let fresh = false;
  for (const runner of new Set(runners)) {
    try {
      ensurePrivateDir(dir);
      // An account's id holds a `:`, which a Windows file name cannot.
      const fd = openSync(join(dir, `${encodeURIComponent(runner)}.json`), 'wx', 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ shownAt }, null, 2)}\n`);
      } finally {
        closeSync(fd);
      }
      fresh = true;
    } catch {
      // Shown before, or a record that cannot be kept.
    }
  }
  return fresh;
}
