import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { git } from './gitWorktreeIsolationKit';
import { expectNoHumanWait, fakeClock, hasGit, runScenario, task, type RunnerStep, type ScenarioResult } from './scenarioKit';

/**
 * What keeps an automatic Merge all back in a group of repositories, with
 * nobody at the keyboard. A repository the run never touched takes no merge,
 * so nothing its user does there holds the run (ADR-0042). One the run did
 * touch, taken off the branch the run started on, holds the merge until it is
 * back: at every supervisor level Ordewell looks again by itself, on a growing
 * schedule and without touching the checkout, and merges once it is. One the
 * user committed over the same lines waits for the user, and is tried again
 * once their checked-out HEAD moves there.
 */

const MINUTE = 60_000;

/** The one task writes into `app` alone; `user` is what the person does to their checkout meanwhile. */
const touchesApp = (user: (workspace: string) => void): RunnerStep[] => [
  { do: 'write', file: join('app', 'feature.txt'), content: 'feature\n' },
  { do: 'user', act: user },
  { do: 'complete' },
];

const merges = (result: ScenarioResult) => result.messages.flatMap((m) => (m.type === 'isolation_merge' ? [m.result.outcome] : []));

describe.skipIf(!hasGit)('a repository the run never touched', () => {
  it.each([
    ['is on another branch', (lib: string) => git(lib, 'checkout', '-q', '-b', 'other')],
    ['is on another branch, with commits and edits', (lib: string) => {
      git(lib, 'checkout', '-q', '-b', 'other');
      writeFileSync(join(lib, 'README.md'), 'lib, by hand\n');
      git(lib, 'commit', '-qam', 'by hand');
      writeFileSync(join(lib, 'README.md'), 'lib, being edited\n');
    }],
  ])('never keeps the merge back when it %s, and is left as the user left it', async (_, change) => {
    let lib = { branch: '', head: '', readme: '' };
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      plan: [task('t1', 1)],
      runnerScript: {
        t1: touchesApp((workspace) => {
          const root = join(workspace, 'lib');
          change(root);
          lib = { branch: git(root, 'branch', '--show-current'), head: git(root, 'rev-parse', 'HEAD'), readme: readFileSync(join(root, 'README.md'), 'utf8') };
        }),
      },
    });

    expectNoHumanWait(result, { strict: true });
    expect(merges(result)).toEqual(['merged']);
    expect(readFileSync(join(result.workspace, 'app', 'feature.txt'), 'utf8')).toBe('feature\n');
    const root = join(result.workspace, 'lib');
    expect({ branch: git(root, 'branch', '--show-current'), head: git(root, 'rev-parse', 'HEAD'), readme: readFileSync(join(root, 'README.md'), 'utf8') }).toEqual(lib);
    expect(result.notified).toEqual([]);
  });
});

describe.skipIf(!hasGit)('a repository the run touched, taken off its branch', () => {
  it.each(['act', 'watch', 'off'] as const)('holds the merge at %s until it is back on its branch, then merges by itself, telling the user once', async (supervisorLevel) => {
    const clock = fakeClock();
    let elsewhere = '';
    let movedAt = 0;
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel, autonomy: 'full', autorun: true, clock,
      settings: { mergeAtGatesAutomatically: true },
      afterConclusionMs: 45 * MINUTE,
      plan: [task('t1', 1)],
      runnerScript: {
        t1: touchesApp((root) => {
          const app = join(root, 'app');
          git(app, 'checkout', '-q', '-b', 'elsewhere');
          elsewhere = git(app, 'rev-parse', 'HEAD');
          movedAt = clock.elapsed();
          // Back on main a minute and a half later: after Ordewell's first look, before its second.
          setTimeout(() => git(app, 'checkout', '-q', 'main'), 1.5 * MINUTE);
        }),
      },
    });

    expectNoHumanWait(result);
    // Blocked once, then merged: the looks in between asked git and merged nothing.
    expect(merges(result)).toEqual(['blocked', 'merged']);
    const app = join(result.workspace, 'app');
    expect(git(app, 'branch', '--show-current')).toBe('main');
    expect(readFileSync(join(app, 'feature.txt'), 'utf8')).toBe('feature\n');
    // The branch the user was on is as they left it.
    expect(git(app, 'rev-parse', 'elsewhere')).toBe(elsewhere);
    // Looked at after one minute (still off), then two more: three minutes on.
    expect(result.elapsedMs - movedAt).toBeGreaterThanOrEqual(3 * MINUTE);
    expect(result.elapsedMs - movedAt).toBeLessThan(4 * MINUTE);
    expect(result.notified).toHaveLength(1);
    expect(result.notified[0]!.env.ORDEWELL_ESCALATION_REASON).toMatch(/app is on elsewhere; this run started on main/);
    expect(result.waits).toHaveLength(1);
    expect(result.waits[0]).toMatchObject({ kind: 'awaiting-user', source: 'merge-all' });
  });

});

describe.skipIf(!hasGit)('a repository the run touched, where the user committed over the same lines', () => {
  it('is no wait the checkout clears: at Act the supervisor is woken, as it always was, and nothing is retried while the user\'s HEAD stays', async () => {
    const wakes: string[] = [];
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      plan: [task('t1', 1)],
      runnerScript: {
        t1: [
          { do: 'write', file: join('app', 'README.md'), content: 'app, by the run\n' },
          { do: 'user', act: (root) => { writeFileSync(join(root, 'app', 'README.md'), 'app, by hand\n'); git(join(root, 'app'), 'commit', '-qam', 'by hand'); } },
          { do: 'complete' },
        ],
      },
      supervisor: ({ message }) => { wakes.push(message); },
      horizonMs: 45 * MINUTE,
      afterConclusionMs: 40 * MINUTE,
    });

    expect(merges(result)).toEqual(['blocked']);
    expect(wakes.some((m) => m.includes('automatic Merge all at the end of the run stopped'))).toBe(true);
    expect(result.openWaits).toContainEqual(expect.objectContaining({ source: 'merge-all' }));
    expect(result.openWaits.find((w) => w.source === 'merge-all')?.reason).toMatch(/app would conflict in README\.md: put that right with git\. Ordewell tries again by itself once your checked-out branch moves in app, or when you use Merge all\./);
    expect(readFileSync(join(result.workspace, 'app', 'README.md'), 'utf8')).toBe('app, by hand\n');
  });

  it.each(['act', 'off'] as const)('at %s, is tried again once the user moves their HEAD there, and merges, telling them once', async (supervisorLevel) => {
    const clock = fakeClock();
    let resolvedAt = 0;
    const result = await runScenario({
      workspace: 'git-group', supervisorLevel, autonomy: 'full', autorun: true, clock,
      settings: { mergeAtGatesAutomatically: true },
      plan: [task('t1', 1)],
      runnerScript: {
        t1: [
          { do: 'write', file: join('app', 'README.md'), content: 'app, by the run\n' },
          { do: 'user', act: (root) => {
            const app = join(root, 'app');
            writeFileSync(join(app, 'README.md'), 'app, by hand\n');
            git(app, 'commit', '-qam', 'by hand');
            // The user settles it their way a minute and a half on: their branch now says what the run's does.
            setTimeout(() => {
              writeFileSync(join(app, 'README.md'), 'app, by the run\n');
              git(app, 'commit', '-qam', 'take the run\'s');
              resolvedAt = clock.elapsed();
            }, 1.5 * MINUTE);
          } },
          { do: 'complete' },
        ],
      },
      afterConclusionMs: 45 * MINUTE,
    });

    expect(merges(result)).toEqual(['blocked', 'merged']);
    // Looked at a minute on (no move yet), then two more: the move is seen at the second look.
    expect(result.elapsedMs - resolvedAt).toBeLessThan(2 * MINUTE);
    const app = join(result.workspace, 'app');
    expect(readFileSync(join(app, 'README.md'), 'utf8')).toBe('app, by the run\n');
    expect(git(app, 'status', '--porcelain')).toBe('');
    expect(result.notified).toHaveLength(1);
  });
});

describe('a folder that is no repository', () => {
  it('runs at Act with merging at gates on and nothing to merge, asking nobody and telling nobody', async () => {
    const result = await runScenario({
      workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: 'one.txt' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result, { strict: true });
    expect(merges(result)).toEqual([]);
    expect(result.notified).toEqual([]);
  });
});
