// One session's start of a run, held before its first task has a worktree. The parallel-start suite calls it, bundled, in a process of its own.

import { writeFileSync } from 'fs';
import { join } from 'path';
import type { IsolationRun, RunOwner } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig } from '../../testing';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { LeaseHost } from '../sessionLease';
import { task } from './gitWorktreeIsolationKit';
import { mark, marked } from './mergingSession';

export interface Starting {
  dir: string;
  /** The session whose lease this process holds. */
  session: string;
  /** Whose run it starts: that session's own, unless a child of it is named. */
  owner?: RunOwner;
  /** A folder outside the repository: `started` once the run stands (its record in `run.json`), and it waits there for `go`. */
  gate: string;
}

/** The first task's folder, prepared once the test says `go`. */
export async function startAsSession({ dir, session, owner, gate }: Starting): Promise<{ run: IsolationRun; cwd: string }> {
  const lease = new LeaseHost().lease(() => undefined);
  lease.claim(session, dir);
  const iso = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
  const run = await iso.startRun(dir, undefined, owner ?? { session });
  writeFileSync(join(gate, 'run.json'), JSON.stringify(run));
  mark(gate, 'started');
  await marked(gate, 'go', 60_000);
  const { cwd } = await iso.prepare(task(1, 'First'), run);
  lease.release();
  return { run, cwd };
}
