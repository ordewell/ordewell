import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeDir } from '@ordewell/core/testing';
import { stripAnsi } from '../../tui/ansi';
import { runDemo } from '../demo';

/**
 * `ordewell demo` end to end: the real orchestrator, scheduler and git
 * worktrees, driven by the demo's scripted runners in a throwaway repository,
 * at no pace so it runs in a moment.
 */

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

function tempRoot(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-demo-test-')));
  roots.push(dir);
  return dir;
}

function terminal() {
  const chunks: string[] = [];
  return { isTTY: true, columns: 100, write: (text: string) => { chunks.push(text); return true; }, text: () => stripAnsi(chunks.join('')) };
}

describe.skipIf(!hasGit)('ordewell demo, end to end', () => {
  it('runs six scripted tasks through the real engine, a check failing once and passing after its fix, and says it was scripted', async () => {
    const tmp = tempRoot();
    const out = terminal();
    const homeBefore = process.env.HOME;

    const code = await runDemo({ out, pace: 0, tmpRoot: tmp });
    const text = out.text();

    expect(code).toBe(0);
    // Said plainly at the start and at the end.
    expect(text.trimStart().split('\n').slice(0, 3).join('\n')).toContain('Scripted demo: no real agent ran.');
    expect(text.trimEnd().split('\n').slice(-10).join('\n')).toContain('Scripted demo: no real agent ran.');
    expect(text).toMatch(/install a coding agent/i);
    expect(text).toMatch(/run `ordewell`/);
    expect(text).toContain('npm i -g ordewell');
    expect(text).toContain('https://github.com/ordewell/ordewell');

    // The plan: six tasks, the sixth added by an edit before the run.
    for (const order of [1, 2, 3, 4, 5, 6]) expect(text).toMatch(new RegExp(`#${order} `));
    expect(text).toMatch(/edit the plan/i);

    // Every runner is a named scripted stand-in.
    for (const name of ['Ada', 'Bo', 'Cy', 'Dee']) expect(text).toContain(`scripted runner ${name}`);

    // The check found the planted bug in round 1, and passed in round 2 after the fix landed.
    expect(text).toMatch(/round 1 of 3 failed/);
    // Worked out by hand: a comma and two spaces become three dashes, the "!" a fourth.
    expect(text).toContain('slugify("Hello,  World!") gives "hello---world-", not "hello-world"');
    expect(text).toMatch(/round 2 of 3 passed/);

    // Work landed on an integration branch, then on main.
    expect(text).toMatch(/ordewell\/[0-9a-z]+\/integration/);
    expect(text).toMatch(/done on evidence: 6 of 6 tasks passed/i);

    // Nothing is left behind, and the process's own environment is as it was.
    expect(readdirSync(tmp)).toEqual([]);
    expect(process.env.HOME).toBe(homeBefore);
  });

  it('stops on Ctrl-C mid-run, exits 130, and removes everything it made', async () => {
    const tmp = tempRoot();
    const abort = new AbortController();
    const chunks: string[] = [];
    // Aborted once a task's worktree exists, so there is something to clean up.
    const out = { isTTY: true, write: (text: string) => { chunks.push(text); if (text.includes('worktree on')) abort.abort(); return true; } };

    const code = await runDemo({ out, pace: 0.05, tmpRoot: tmp, signal: abort.signal });
    const text = stripAnsi(chunks.join(''));

    expect(code).toBe(130);
    expect(text).toContain('Stopped. The throwaway repository is deleted.');
    expect(text.trimEnd().split('\n').slice(-9).join('\n')).toContain('Scripted demo: no real agent ran.');
    expect(text).not.toContain('Done on evidence');
    // The engine's stop notice offers worktrees the demo is about to delete.
    expect(text).not.toContain('kept in their worktrees');
    expect(readdirSync(tmp)).toEqual([]);
  });
});
