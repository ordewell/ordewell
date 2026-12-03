import { closeSync, openSync, writeSync } from 'fs';
import { join } from 'path';
import { BUILTIN_MANIFESTS } from '../plugins/builtin';
import { connectorFor } from './harness/connectors';
import { globalDataDir } from '../utils/globalDataDir';
import { ensurePrivateDir } from '../utils/privateFile';

/**
 * A runner's first-use notice (its manifest's `firstUseNotice`): once per
 * machine, the first task that starts on that runner says it. The claim is a
 * file per runner in `globalDataDir()`, created exclusively as the trailer
 * disclosure's is, so whichever session starts such a task first is the only
 * one that says it.
 */
const STATE_DIR = 'runner-notices';

/**
 * The notice to say now for a task starting on `runner`, or undefined. Said
 * at most once per machine where the record can be kept; where it cannot,
 * said each time, since a notice about the terms a runner runs under is
 * better repeated than lost. Never throws.
 */
export function claimRunnerFirstUseNotice(runner: string, options: { stateDir?: string; now?: () => number; env?: Readonly<Record<string, string | undefined>> } = {}): string | undefined {
  const notice = BUILTIN_MANIFESTS.find((manifest) => manifest.name === runner)?.firstUseNotice;
  if (!notice) return undefined;
  // The notice speaks of the runner's own account: a start on a key Ordewell hands it says nothing, and claims nothing.
  if (connectorFor(runner)?.onOwnSignIn?.(options.env ?? process.env) === false) return undefined;
  const dir = join(options.stateDir ?? globalDataDir(), STATE_DIR);
  try {
    ensurePrivateDir(dir);
    const fd = openSync(join(dir, `${runner}.json`), 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ shownAt: new Date((options.now ?? Date.now)()).toISOString() }, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
  }
  return notice;
}
