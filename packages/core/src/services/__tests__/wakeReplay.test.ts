import { describe, it, expect } from 'vitest';
import { ENDLESS_POLL, ENDLESS_RERUNS, FAILURES_AND_PASSES, HUNG_CALL, HUNG_SCRIPT, HUNG_WATCHER, SILENT_TASK, SLEEPING_SCRIPTS, WAITING_ON_CI } from './fixtures/wakeScenarios';
import { replayCounts, replayWakes, type ReplayCounts, type ReplayScenario } from './wakeReplayKit';

/**
 * Today's wake-ups of each synthetic run. A change to when or why the planner
 * is woken moves these: update them with it, so its effect is stated.
 */
const TODAY: [name: string, scenario: ReplayScenario, counts: ReplayCounts][] = [
  ['scripts that sleep for hours', SLEEPING_SCRIPTS, { wakes: 1, advisoryOnly: 0, byKind: { run_finished: 1 } }],
  ['AI tasks waiting on CI', WAITING_ON_CI, { wakes: 2, advisoryOnly: 1, byKind: { running_long: 1, run_finished: 1 } }],
  ['failures and passes', FAILURES_AND_PASSES, {
    wakes: 7,
    advisoryOnly: 0,
    byKind: { waiting_approval: 1, task_failed: 2, waiting_input: 1, landing_conflict: 1, auto_merge_held: 1, run_finished: 1 },
  }],
];

describe('what wakes the planner over a long run', () => {
  it.each(TODAY)('counts the wakes of %s, at Watch and at Act', async (_name, scenario, counts) => {
    for (const level of ['watch', 'act'] as const) {
      const replay = await replayWakes(scenario, { level });
      expect(replayCounts(replay), level).toEqual(counts);
      expect(replay.pauses, level).toBe(0);
    }
  });
});

/**
 * A task that is really stuck, and when it wakes the planner. No change to when
 * a notice fires may empty one of these: a wait is watched later, never not at all.
 */
const STUCK: [name: string, scenario: ReplayScenario, wakes: [atMin: number, says: string][]][] = [
  ['a script that hangs without a line, at the long-silence ceiling', HUNG_SCRIPT, [
    [124, '"Task wait" has gone quiet (no output for 2h 00m)'],
    [300, '"Task wait" failed: timed out'],
  ]],
  ['a script outside the checkout that hangs, once its own time limit ends it', HUNG_WATCHER, [
    [300, '"Task wait" failed: timed out'],
  ]],
  ['an AI task in one call that never returns, at the open-call ceiling, and again as it runs on', HUNG_CALL, [
    [69, '"Task stuck" may be stuck in one tool call: Bash (gh pr checks 12 --watch) has been open for 1h 00m with no result'],
    [91, 'has been open for 1h 22m with no result'],
    [121, 'has been open for 1h 52m with no result'],
    [181, 'has been open for 2h 52m with no result'],
    [240, '"Task stuck" failed: stopped'],
  ]],
  ['a silent AI task with no call open, as soon as ever', SILENT_TASK, [
    [18, '"Task silent" has gone quiet (no output since 2026-10-11T18:14:00.000Z)'],
    [34, '"Task silent" has run long: 30m 00s running'],
    [64, '"Task silent" has run long: 1h 00m running'],
    [120, '"Task silent" failed: stopped'],
  ]],
  ['an AI task polling without end in back-to-back calls', ENDLESS_POLL, [
    [94, '"Task poll" has run long: 30m 00s running'],
    [184, '"Task poll" has run long: 1h 00m running'],
    [300, '"Task poll" failed: stopped'],
  ]],
  ['an AI task rerunning 45-minute calls without end, an hour later at most than without the pauses', ENDLESS_RERUNS, [
    [94, '"Task rerun" has run long: 30m 00s running'],
    [184, '"Task rerun" has run long: 1h 00m running'],
    [271, '"Task rerun" failed: stopped'],
  ]],
];

describe('a stuck task still wakes the planner', () => {
  it.each(STUCK)('%s', async (_name, scenario, expected) => {
    for (const level of ['watch', 'act'] as const) {
      const { wakes } = await replayWakes(scenario, { level });
      expect(wakes.map((w) => w.atMin), level).toEqual(expected.map(([atMin]) => atMin));
      for (const [i, [, says]] of expected.entries()) expect(wakes[i].text, level).toContain(says);
    }
  });

  it('wakes for failures, passes and what needs a person exactly when it did', async () => {
    const { wakes } = await replayWakes(FAILURES_AND_PASSES);

    expect(wakes.map((w) => [w.atMin, ...w.kinds])).toEqual([
      [5.08, 'waiting_approval'], [9.08, 'task_failed'], [13.08, 'task_failed'], [16.08, 'waiting_input'],
      [22.08, 'landing_conflict'], [33.08, 'auto_merge_held'], [44, 'run_finished'],
    ]);
  });
});
