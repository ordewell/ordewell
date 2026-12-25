import { createHash } from 'crypto';
import { closeSync, openSync, writeSync } from 'fs';
import { join } from 'path';
import { globalDataDir } from '../utils/globalDataDir';
import { ensurePrivateDir } from '../utils/privateFile';
import { feedbackAsked, inCi, truthy } from './FirstRunFeedback';

/**
 * The hint to `ordewell report` (docs/sharing-a-run.md) a surface a person is
 * at says once per workspace, after the first merge of a run's work there. It
 * asks for nothing and sends nothing. The claim is a file per workspace in
 * `globalDataDir()`, created exclusively as the first-run feedback notice's
 * is (ADR-0075): never in the workspace, where it could end up in a commit.
 */
export interface ShareHintOptions {
  /** The workspace the merge landed in. */
  workspace: string;
  /** Whether a person is at this surface; false for a headless command or a test's window. */
  interactive: boolean;
  env?: Record<string, string | undefined>;
  /** Where the record lives; `globalDataDir()` by default. */
  stateDir?: string;
  now?: () => number;
}

/**
 * Whether this surface says the hint now. True at most once per workspace: the
 * claim is the record, written before anything is shown. Off wherever the
 * first-run feedback notice is off (`ORDEWELL_NO_FEEDBACK_NOTICE`, CI), and
 * not before this machine has been shown that notice: a merge can be the
 * moment for both, and only one may show. So a surface asks for the hint
 * first, then for the notice. Never throws: a record that cannot be written is
 * not shown.
 */
export function claimShareHint(options: ShareHintOptions): boolean {
  const env = options.env ?? process.env;
  if (!options.interactive || inCi(env) || truthy(env.ORDEWELL_NO_FEEDBACK_NOTICE)) return false;
  const dir = options.stateDir ?? globalDataDir();
  if (!feedbackAsked(dir)) return false;
  const key = createHash('sha256').update(options.workspace).digest('hex').slice(0, 16);
  const shownAt = new Date((options.now ?? Date.now)()).toISOString();
  try {
    ensurePrivateDir(dir);
    const fd = openSync(join(dir, `share-hint-${key}.json`), 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ shownAt }, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}
