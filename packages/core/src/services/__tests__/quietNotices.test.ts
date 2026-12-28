import { describe, expect, it } from 'vitest';
import { SILENT_TASK } from './fixtures/wakeScenarios';
import { replayWakes, type ReplayOptions, type ReplayScenario, type ReplayStep } from './wakeReplayKit';

/**
 * Ten checks that each went quiet once while a pull request's CI ran, and went
 * on by themselves: the shape of a real run in which a notice for each opened
 * a planner turn that did nothing. The minutes are invented.
 */
const BACK_AFTER_MIN = [3, 3, 6, 18, 19, 19, 22, 24, 26, 27];
const HOUR: ReplayOptions = { cacheTtlMs: 5 * 60_000, seenTtlMs: 60 * 60_000 };
const FIVE_MINUTES: ReplayOptions = { cacheTtlMs: 5 * 60_000, seenTtlMs: 5 * 60_000 };

/** One after another, each 60 minutes: ten of silence raise the flag, and it speaks `BACK_AFTER_MIN` later. `seen`: its runner says that it waits for a background command. */
function checksOnCi(seen: boolean): ReplayScenario {
  const steps = BACK_AFTER_MIN.flatMap((backMin, i): ReplayStep[] => {
    const task = `check-${i}`;
    const from = i * 60;
    return [
      { atMin: from, do: 'start', task },
      ...(seen ? [{ atMin: from, do: 'background', task, forMin: 10 + backMin } as const] : [{ atMin: from + 10 + backMin, do: 'output', task } as const]),
      { atMin: from + 10 + backMin + 1, do: 'pass', task },
    ];
  });
  return {
    tasks: BACK_AFTER_MIN.map((_, i) => ({ id: `check-${i}` })),
    steps: [...steps, { atMin: 600, do: 'event', event: { kind: 'run_finished' } }],
  };
}

async function quietWakes(scenario: ReplayScenario, options: ReplayOptions): Promise<number[]> {
  const [watch, act] = [await replayWakes(scenario, { ...options, level: 'watch' }), await replayWakes(scenario, { ...options, level: 'act' })];
  const read = ({ wakes }: typeof act) => wakes.filter((w) => w.kinds.includes('task_idle')).map((w) => w.atMin);
  expect(read(watch)).toEqual(read(act));
  return read(act);
}

describe('quiet notices about tasks that go on by themselves (ADR-0057 R4)', () => {
  it('open no turn where the runner says what the task waits for, however long the cache lasts', async () => {
    for (const cache of [HOUR, FIVE_MINUTES, {}]) expect(await quietWakes(checksOnCi(true), cache)).toEqual([]);
  });

  it('come for the four that last past twenty minutes more, where it does not say and the cache was seen to last an hour', async () => {
    // The second and fourth go 48 minutes after the turn before them, while that turn's prefix is still warm.
    expect(await quietWakes(checksOnCi(false), HOUR)).toEqual([390, 438, 510, 558]);
  });

  it('come after four minutes, as they did, where the cache lasts five or nobody knows', async () => {
    const early = [134, 194, 254, 314, 374, 434, 494, 554];
    expect(await quietWakes(checksOnCi(false), FIVE_MINUTES)).toEqual(early);
    expect(await quietWakes(checksOnCi(false), {})).toEqual(early);
  });

  it('do not come for a task that asks, opens a call or ends while its silence is held', async () => {
    const over = (step: ReplayStep): ReplayScenario => ({ tasks: [{ id: 't' }], steps: [{ atMin: 0, do: 'start', task: 't' }, step, { atMin: 60, do: 'output', task: 't' }] });
    const at = { atMin: 15, task: 't' } as const;
    expect(await quietWakes(over({ ...at, do: 'tool', forMin: 40 }), HOUR)).toEqual([]);
    expect(await quietWakes(over({ ...at, do: 'ask', forMin: 40 }), HOUR)).toEqual([]);
    expect(await quietWakes(over({ ...at, do: 'approval', forMin: 40 }), HOUR)).toEqual([]);
    const ends: ReplayScenario = { tasks: [{ id: 't' }], steps: [{ atMin: 0, do: 'start', task: 't' }, { ...at, do: 'fail', reason: 'exit 1' }] };
    expect(await quietWakes(ends, HOUR)).toEqual([]);
  });
});

describe('a task that is stuck is heard of whatever the cache', () => {
  it.each<[string, ReplayOptions, number]>([
    ['half an hour after its last word where the cache lasts an hour', HOUR, 34],
    ['and no later where it lasts a day', { seenTtlMs: 24 * 60 * 60_000 }, 34],
    ['after fourteen minutes where it lasts five', FIVE_MINUTES, 18],
    ['or where nobody knows', {}, 18],
  ])('%s', async (_name, options, atMin) => {
    expect(await quietWakes(SILENT_TASK, options)).toEqual([atMin]);
  });

  it('after silences that ended before anyone was told, which put it off by nothing', async () => {
    // Flagged at 34 and not at 64, and told at 48, while the prefix the run began with is still warm.
    const steps: ReplayStep[] = [{ atMin: 0, do: 'start', task: 't' }, ...[12, 24].map((atMin): ReplayStep => ({ atMin, do: 'output', task: 't' })), { atMin: 180, do: 'fail', task: 't', reason: 'stopped' }];
    expect(await quietWakes({ tasks: [{ id: 't' }], steps }, HOUR)).toEqual([48]);
  });

  it('with the question of another task, which its silence does not delay', async () => {
    const steps: ReplayStep[] = [
      { atMin: 0, do: 'start', task: 'stuck' }, { atMin: 0, do: 'start', task: 'asks' }, { atMin: 9, do: 'output', task: 'asks' },
      { atMin: 12, do: 'ask', task: 'asks', forMin: 5, detail: 'Which one?' }, { atMin: 18, do: 'pass', task: 'asks' }, { atMin: 19, do: 'fail', task: 'stuck', reason: 'stopped' },
    ];
    expect((await replayWakes({ tasks: [{ id: 'stuck' }, { id: 'asks' }], steps }, HOUR)).wakes[0]).toMatchObject({ atMin: 12.08, kinds: ['task_idle', 'waiting_input'] });
  });
});
