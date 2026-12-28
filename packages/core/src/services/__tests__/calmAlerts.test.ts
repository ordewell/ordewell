import { describe, expect, it } from 'vitest';
import {
  A_QUESTION_COMES, COMPACTED, FAILING_LOOP, NOTHING_ELSE_BUT_A_RESTART, NOTHING_ELSE_HAPPENS, POLLING_SCRIPT, POLLS_BY_HAND,
  POLLS_WITH_A_SLEEP_BETWEEN, READS_A_LOT, RUNS_LONG, TEST_FIRST, WAITS_FOR_A_MACHINE, WAITS_ON_CHECKS,
} from './fixtures/calmAlertScenarios';
import { SILENT_TASK } from './fixtures/wakeScenarios';
import { replayWakes, type ReplayScenario } from './wakeReplayKit';

/** The turns a run opened, at Watch and at Act alike: when, and for what. */
async function turns(scenario: ReplayScenario): Promise<[atMin: number, ...kinds: string[]][]> {
  const [watch, act] = [await replayWakes(scenario, { level: 'watch' }), await replayWakes(scenario, { level: 'act' })];
  const read = ({ wakes }: typeof act) => wakes.map((w): [number, ...string[]] => [w.atMin, ...w.kinds]);
  expect(read(watch)).toEqual(read(act));
  return read(act);
}

describe('an alert that points to no trouble opens no turn (ADR-0057 R4)', () => {
  it.each<[string, ReplayScenario, number]>([
    ['a task that reads a lot of code', READS_A_LOT, 50],
    ['a task that waits for checks a background command watches', WAITS_ON_CHECKS, 55],
    ['a script that polls without a line, within half its time limit', POLLING_SCRIPT, 170],
    ['a release that waits for a machine, within its command\'s own time limit', WAITS_FOR_A_MACHINE, 85],
    ['a task that takes long', RUNS_LONG, 100],
    ['checks polled by hand', POLLS_BY_HAND, 28],
    ['checks polled by hand, asleep between two polls', POLLS_WITH_A_SLEEP_BETWEEN, 28],
    ['test-first work whose test fails another way each time', TEST_FIRST, 10],
  ])('%s', async (_name, scenario, endMin) => {
    expect(await turns(scenario)).toEqual([[endMin, 'run_finished']]);
  });

  it('is told in the next update that comes for another reason', async () => {
    const { wakes } = await replayWakes(A_QUESTION_COMES, { level: 'act' });
    expect(wakes.map((w) => [w.atMin, ...w.kinds])).toEqual([[25.08, 'running_long', 'waiting_input'], [60, 'run_finished']]);
    expect(wakes[0].text).toContain('context reached its threshold');
  });

  it('opens one turn for all that gathered, two hours after the first', async () => {
    expect((await turns(NOTHING_ELSE_HAPPENS))[0]).toEqual([130, 'running_long', 'running_long']);
  });

  it('keeps that time over a restart', async () => {
    expect((await turns(NOTHING_ELSE_BUT_A_RESTART))[0]).toEqual([130, 'running_long', 'running_long']);
  });
});

describe('an alert that points to trouble opens a turn at once', () => {
  it('a large context its runner compacted', async () => {
    expect((await turns(COMPACTED))[0]).toEqual([20.08, 'running_long']);
  });

  it('a task that prints nothing with no command running', async () => {
    expect((await turns(SILENT_TASK))[0]).toEqual([14.08, 'task_idle']);
  });

  it('the same command failing the same way, at the fifth time and each doubling', async () => {
    const { wakes } = await replayWakes(FAILING_LOOP, { level: 'act' });
    expect(wakes.map((w) => w.atMin)).toEqual([5.28, 10.28, 20.28, 22]);
    expect(wakes[0].text).toContain('"Task loop" repeats a call that fails the same way: Bash (npm test -- parser) failed 5 times');
  });
});
