import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { git } from './gitWorktreeIsolationKit';
import { expectNoHumanWait, fakeClock, hasGit, runScenario, task, type ScenarioResult } from './scenarioKit';

/**
 * A run whose group holds the user's uncommitted edits, with nobody at the
 * keyboard. At Act the start no longer waits on them: every repository
 * isolates from its committed HEAD, the user is told once which repositories
 * were dirty, a landing that touches a file the user is still editing is
 * said, and Merge all's own check stays what stops a merge over those edits.
 * Below Act the start is turned away as it always was.
 */

const MINUTE = 60_000;

const merges = (result: ScenarioResult) => result.messages.flatMap((m) => (m.type === 'isolation_merge' ? [m.result.outcome] : []));
const said = (result: ScenarioResult, level: 'info' | 'warn', pattern: RegExp) => result.notices.filter((n) => n.level === level && pattern.test(n.message));

describe.skipIf(!hasGit)('a dirty repository at the start of a run at Act', () => {
  it('that the run never touches: the run isolates from HEAD, says so once, and merges, the edits left as they were', async () => {
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      dirtyFiles: { 'lib/README.md': 'lib, being edited\n' },
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: join('app', 'feature.txt'), content: 'feature\n' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result, { strict: true });
    expect(merges(result)).toEqual(['merged']);
    expect(readFileSync(join(result.workspace, 'app', 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(readFileSync(join(result.workspace, 'lib', 'README.md'), 'utf8')).toBe('lib, being edited\n');
    expect(git(join(result.workspace, 'lib'), 'stash', 'list')).toBe('');
    const started = said(result, 'info', /uncommitted/);
    expect(started).toHaveLength(1);
    expect(started[0]!.message).toMatch(/lib \(1 tracked file\)/);
    expect(started[0]!.message).toMatch(/committed HEAD/);
    expect(result.messages.some((m) => m.type === 'isolation_blocked')).toBe(false);
  });

  it('that the run touches elsewhere: its work merges beside the edits, and no landing is said to overlap them', async () => {
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      dirtyFiles: { 'app/README.md': 'app, being edited\n' },
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: join('app', 'feature.txt'), content: 'feature\n' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result, { strict: true });
    expect(merges(result)).toEqual(['merged']);
    expect(readFileSync(join(result.workspace, 'app', 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(readFileSync(join(result.workspace, 'app', 'README.md'), 'utf8')).toBe('app, being edited\n');
    expect(said(result, 'info', /uncommitted/)[0]!.message).toMatch(/app \(1 tracked file\)/);
    expect(said(result, 'warn', /without committing/)).toEqual([]);
  });

  it('that the run changes too: each landing is said once, Merge all holds, and merges by itself once the user puts the edit back', async () => {
    const clock = fakeClock();
    let putBackAt = 0;
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel: 'act', autonomy: 'full', autorun: true, clock,
      settings: { mergeAtGatesAutomatically: true },
      afterConclusionMs: 45 * MINUTE,
      dirtyFiles: { 'app/README.md': 'app, being edited\n' },
      plan: [task('t1', 1), task('t2', 2, { dependencies: ['t1'] })],
      runnerScript: {
        t1: [{ do: 'write', file: join('app', 'README.md'), content: 'app, by the run\n' }, { do: 'complete' }],
        t2: [
          { do: 'write', file: join('app', 'README.md'), content: 'app, by the run again\n' },
          // The user gives their edit up a minute and a half on: after Merge all first stopped on it.
          { do: 'user', act: (root) => { setTimeout(() => { putBackAt = clock.elapsed(); git(join(root, 'app'), 'checkout', '-q', '--', 'README.md'); }, 1.5 * MINUTE); } },
          { do: 'complete' },
        ],
      },
    });

    expectNoHumanWait(result);
    const overlap = said(result, 'warn', /without committing/);
    expect(overlap).toHaveLength(1);
    expect(overlap[0]!.message).toMatch(/Task "Task t1"/);
    expect(overlap[0]!.message).toMatch(/"README\.md"/);
    expect(overlap[0]!.message).toMatch(/`app`/);
    expect(merges(result)).toEqual(['blocked', 'merged']);
    expect(putBackAt).toBeGreaterThan(0);
    expect(readFileSync(join(result.workspace, 'app', 'README.md'), 'utf8')).toBe('app, by the run again\n');
    expect(git(join(result.workspace, 'app'), 'stash', 'list')).toBe('');
  });
});

describe.skipIf(!hasGit)('a dirty lone repository at the start of a run at Act', () => {
  it('starts from committed HEAD, says so of the checkout, and merges beside the edit', async () => {
    const result = await runScenario({
      workspace: 'git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      dirtyFiles: { 'README.md': 'hello, being edited\n' },
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: 'feature.txt', content: 'feature\n' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result, { strict: true });
    expect(merges(result)).toEqual(['merged']);
    expect(said(result, 'info', /committed HEAD/).map((n) => n.message)).toEqual([expect.stringMatching(/in your checkout \(1 tracked file\)/)]);
    expect(readFileSync(join(result.workspace, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(readFileSync(join(result.workspace, 'README.md'), 'utf8')).toBe('hello, being edited\n');
  });

  it('whose edit the run changes too: the landing is said, and git\'s refusal holds the merge back, waited out with the edit left as it was', async () => {
    const result = await runScenario({
      workspace: 'git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      horizonMs: 10 * MINUTE,
      dirtyFiles: { 'README.md': 'hello, being edited\n' },
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: 'README.md', content: 'hello, by the run\n' }, { do: 'complete' }] },
    });

    expect(said(result, 'warn', /without committing/).map((n) => n.message)).toEqual([expect.stringMatching(/"README\.md", which you are editing in your checkout/)]);
    // A lone repository's Merge all has no preflight: git itself refuses, which is a block the checkout clears (ADR-0014, ADR-0029).
    expect(merges(result)).toEqual(['blocked']);
    expect(readFileSync(join(result.workspace, 'README.md'), 'utf8')).toBe('hello, being edited\n');
    expect(git(result.workspace, 'stash', 'list')).toBe('');
  });
});

describe.skipIf(!hasGit)('a file the user starts editing during a run at Act', () => {
  it('is caught at the landing that brings it, by the checkout as it is then, and only said', async () => {
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      horizonMs: 45 * MINUTE,
      plan: [task('t1', 1)],
      runnerScript: {
        t1: [
          { do: 'write', file: join('lib', 'README.md'), content: 'lib, by the run\n' },
          { do: 'user', act: (root) => writeFileSync(join(root, 'lib', 'README.md'), 'lib, by hand\n') },
          { do: 'complete' },
        ],
      },
    });

    // A clean start says nothing of uncommitted edits.
    expect(said(result, 'info', /uncommitted/)).toEqual([]);
    const overlap = said(result, 'warn', /without committing/);
    expect(overlap).toHaveLength(1);
    expect(overlap[0]!.message).toMatch(/"README\.md".*`lib`/);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(merges(result)).toEqual(['blocked']);
    expect(readFileSync(join(result.workspace, 'lib', 'README.md'), 'utf8')).toBe('lib, by hand\n');
  });
});

describe.skipIf(!hasGit)('a dirty repository at the start of a run below Act', () => {
  it.each(['watch', 'off'] as const)('at %s, still turns the start away for the user to stash or share, as it always has', async (supervisorLevel) => {
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel, autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      horizonMs: 10 * MINUTE,
      dirtyFiles: { 'lib/README.md': 'lib, being edited\n' },
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: join('app', 'feature.txt'), content: 'feature\n' }, { do: 'complete' }] },
    });

    expect(result.openWaits).toEqual([expect.objectContaining({ kind: 'awaiting-user', source: 'blocked-run' })]);
    expect(result.openWaits[0]!.reason).toMatch(/uncommitted changes in lib/);
    expect(result.messages.filter((m) => m.type === 'isolation_blocked')).toHaveLength(1);
    expect(result.runner.log.filter((e) => e.kind === 'spawn')).toEqual([]);
    expect(said(result, 'info', /committed HEAD/)).toEqual([]);
    expect(git(join(result.workspace, 'lib'), 'stash', 'list')).toBe('');
  });
});

describe.skipIf(!hasGit)('a repository git cannot read the status of', () => {
  it('still runs the whole group shared in the workspace root at Act, as it always has', async () => {
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      dirtyFiles: { 'lib/README.md': 'lib, being edited\n', 'app/.git/index': 'not an index' },
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: join('app', 'feature.txt'), content: 'feature\n' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result, { strict: true });
    expect(said(result, 'info', /Not a git repository/)).toHaveLength(1);
    expect(said(result, 'info', /committed HEAD/)).toEqual([]);
    // Shared: the task wrote straight into the user's checkout.
    expect(readFileSync(join(result.workspace, 'app', 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(merges(result)).toEqual([]);
  });
});

describe('a folder that is no repository', () => {
  it('runs at Act in place, with nothing said of uncommitted edits', async () => {
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: 'one.txt', content: 'one\n' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result, { strict: true });
    expect(readFileSync(join(result.workspace, 'one.txt'), 'utf8')).toBe('one\n');
    expect(said(result, 'info', /committed HEAD/)).toEqual([]);
    expect(said(result, 'warn', /without committing/)).toEqual([]);
  });
});
