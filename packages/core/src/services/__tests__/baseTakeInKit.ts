// Helpers shared by the GitWorktreeIsolation.baseTakeIn files.

import { expect } from 'vitest';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type { IsolationRun, IWorktreeIsolation, TookIn } from '../../interfaces/IWorktreeIsolation';
import { git, task } from './gitWorktreeIsolationKit';

/** What a session does with a take-in: saves the record, and says it. */
export function watching(): { persist: () => void; took: (took: readonly TookIn[]) => void; said: TookIn[][] } {
  const said: TookIn[][] = [];
  return { persist: () => undefined, took: (took) => { said.push([...took]); }, said };
}

export function write(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

export function userCommits(dir: string, files: Record<string, string>, message = 'The user goes on'): string {
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Land a task that writes `files`, its worktree cut with a take-in before it. */
export async function landAfterTakeIn(iso: IWorktreeIsolation, run: IsolationRun, order: number, files: Record<string, string>): Promise<void> {
  const t = task(order, `Task ${order}`);
  const { cwd } = await iso.prepare(t, run, 'fresh', { takeIn: watching() });
  write(cwd, files);
  expect(await iso.integrate(t, run)).toBe('merged');
}

/** The files a review diff names. */
export const filesIn = (diff: string): string[] => [...diff.matchAll(/^diff --git a\/(\S+) b\//gm)].map(([, file]) => file).sort();
