import { describe, it, expect } from 'vitest';
import { FAILURES_AND_PASSES, SLEEPING_SCRIPTS, WAITING_ON_CI } from './fixtures/wakeScenarios';
import { replayCounts, replayWakes, type ReplayCounts, type ReplayScenario } from './wakeReplayKit';

/**
 * Today's wake-ups of each synthetic run. A change to when or why the planner
 * is woken moves these: update them with it, so its effect is stated.
 */
const TODAY: [name: string, scenario: ReplayScenario, counts: ReplayCounts][] = [
  ['scripts that sleep for hours', SLEEPING_SCRIPTS, { wakes: 4, advisoryOnly: 3, byKind: { task_idle: 4, run_finished: 1 } }],
  ['AI tasks waiting on CI', WAITING_ON_CI, { wakes: 4, advisoryOnly: 3, byKind: { running_long: 6, run_finished: 1 } }],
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
