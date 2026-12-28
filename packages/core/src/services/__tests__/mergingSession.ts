// One session's Merge all, held at the points a race turns on. The two-session suite calls it in its own process and, bundled, in another.

import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { createWorktreeIsolation, type GitExecFn } from '../GitWorktreeIsolation';
import { defaultExecFile } from '../gitExec';
import type { IsolationMergeResult, IsolationRun } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig } from '../../testing';

/** How long the first session leaves the second to start: one kept waiting for its turn never does. */
const HELD_MS = 2_500;

export interface Merging {
  run: IsolationRun;
  /** A folder outside the repository where the two sessions mark how far they are. */
  gate: string;
  /** `first` has its merge under way before `second` starts one, unless `second` is kept from starting. */
  as: 'first' | 'second';
}

export const mark = (gate: string, name: string): void => { mkdirSync(join(gate, name), { recursive: true }); };

/** Until the mark is there, or `limitMs` passed: a session made to wait its turn never leaves it. */
export async function marked(gate: string, name: string, limitMs: number): Promise<void> {
  for (const end = Date.now() + limitMs; !existsSync(join(gate, name)) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
}

export async function mergeAsSession({ run, gate, as }: Merging): Promise<IsolationMergeResult> {
  const checkouts = run.repos.map((repo) => repo.root);
  const exec: GitExecFn = async (file, args, opts) => {
    if (!args.includes('--no-edit') || !opts.cwd || !checkouts.includes(opts.cwd)) return defaultExecFile(file, args, opts);
    if (as === 'second') {
      mark(gate, 'second-starts');
      await marked(gate, 'first-under-way', 10_000);
      return defaultExecFile(file, args, opts);
    }
    mark(gate, 'first-starts');
    await marked(gate, 'second-starts', HELD_MS);
    try {
      return await defaultExecFile(file, args, opts);
    } catch (err) {
      // Stopped on a conflict: git left the merge under way, for this session to abort.
      mark(gate, 'first-under-way');
      await marked(gate, 'second-done', HELD_MS);
      throw err;
    }
  };
  // Behind the first by the whole of its preflight, so that it is the one kept waiting.
  if (as === 'second') await marked(gate, 'first-starts', 60_000);
  const iso = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), checkoutWaitMs: 60_000, resolvePath: async () => process.env.PATH ?? '', execFileImpl: exec });
  try {
    return await iso.mergeIntoCheckedOut(run);
  } finally {
    mark(gate, `${as}-done`);
  }
}
