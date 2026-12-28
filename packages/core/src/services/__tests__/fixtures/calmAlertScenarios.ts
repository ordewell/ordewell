import { every, type ReplayScenario, type ReplayStep } from '../wakeReplayKit';

/**
 * Synthetic runs shaped like the alerts of a long real session at Act, most of
 * which told its planner that nothing was wrong. Every id, time and size is made up.
 */

const WINDOW = 632_000;
const finished = (atMin: number, detail = '1 of 1 tasks completed'): ReplayStep => ({ atMin, do: 'event', event: { kind: 'run_finished', detail } });
const works = (task: string, fromMin: number, toMin: number): ReplayStep[] => every(fromMin + 4, toMin, 4, (atMin) => ({ atMin, do: 'output', task }));

/** It reads a lot of code: 40% of a large window within minutes, and works on. */
export const READS_A_LOT: ReplayScenario = {
  tasks: [{ id: 'reader' }],
  steps: [
    { atMin: 0, do: 'start', task: 'reader' },
    ...works('reader', 0, 50),
    { atMin: 3, do: 'context', task: 'reader', tokens: 90_000, window: WINDOW },
    { atMin: 9, do: 'context', task: 'reader', tokens: 260_000, window: WINDOW },
    { atMin: 40, do: 'context', task: 'reader', tokens: 510_000, window: WINDOW },
    { atMin: 50, do: 'pass', task: 'reader' },
    finished(50),
  ],
};

/** The model stopped to wait for GitHub's checks, which a command it left in the background watches. */
export const WAITS_ON_CHECKS: ReplayScenario = {
  tasks: [{ id: 'checks' }],
  steps: [
    { atMin: 0, do: 'start', task: 'checks' },
    { atMin: 5, do: 'background', task: 'checks', forMin: 45 },
    { atMin: 55, do: 'pass', task: 'checks' },
    finished(55),
  ],
};

/** A script polls every few minutes without a line, within the six hours it was given. */
export const POLLING_SCRIPT: ReplayScenario = {
  tasks: [{ id: 'poll', script: true, timeoutMs: 360 * 60_000 }],
  steps: [{ atMin: 0, do: 'start', task: 'poll' }, { atMin: 170, do: 'pass', task: 'poll' }, finished(170)],
};

/** A release waits for a build machine in one call whose own time limit is 90 minutes. */
export const WAITS_FOR_A_MACHINE: ReplayScenario = {
  tasks: [{ id: 'release' }],
  steps: [
    { atMin: 0, do: 'start', task: 'release' },
    { atMin: 2, do: 'tool', task: 'release', command: './wait-for-build.sh', timeoutMs: 90 * 60_000, forMin: 80 },
    { atMin: 85, do: 'pass', task: 'release' },
    finished(85),
  ],
};

/** Steady work that takes long, with nothing else to report. */
export const RUNS_LONG: ReplayScenario = {
  tasks: [{ id: 'long' }],
  steps: [{ atMin: 0, do: 'start', task: 'long' }, ...works('long', 0, 100), { atMin: 100, do: 'pass', task: 'long' }, finished(100)],
};

/** The checks polled by hand: the command says "pending" by failing, and each poll sleeps first. */
export const POLLS_BY_HAND: ReplayScenario = {
  tasks: [{ id: 'hand' }],
  steps: [
    { atMin: 0, do: 'start', task: 'hand' },
    ...every(1, 25, 2, (atMin) => ({ atMin, do: 'tool', task: 'hand', command: 'sleep 60; gh pr checks 12', forMin: 1, fails: 'Exit code 8\nbuild pending' })),
    { atMin: 28, do: 'pass', task: 'hand' },
    finished(28),
  ],
};

/** The same, with the sleep in a call of its own. */
export const POLLS_WITH_A_SLEEP_BETWEEN: ReplayScenario = {
  tasks: [{ id: 'hand' }],
  steps: [
    { atMin: 0, do: 'start', task: 'hand' },
    ...every(1, 25, 2, (atMin) => ({ atMin, do: 'tool', task: 'hand', command: 'sleep 60', forMin: 1 })),
    ...every(2.1, 26, 2, (atMin) => ({ atMin, do: 'tool', task: 'hand', command: 'gh pr checks 12', forMin: 0.1, fails: 'Exit code 8\nbuild pending' })),
    { atMin: 28, do: 'pass', task: 'hand' },
    finished(28),
  ],
};

/** Its runner compacted a large context by itself, 20 minutes in. */
export const COMPACTED: ReplayScenario = {
  tasks: [{ id: 'big' }],
  steps: [
    { atMin: 0, do: 'start', task: 'big' },
    ...works('big', 0, 40),
    { atMin: 20, do: 'compaction', task: 'big', toTokens: 40_000 },
    { atMin: 40, do: 'pass', task: 'big' },
    finished(40),
  ],
};

/** The same failing command over and over, an edit of the file between two tries, its timings differing. */
export const FAILING_LOOP: ReplayScenario = {
  tasks: [{ id: 'loop' }],
  steps: [
    { atMin: 0, do: 'start', task: 'loop' },
    ...every(1, 21, 1, (atMin) => ({ atMin, do: 'tool', task: 'loop', command: 'npm test -- parser', forMin: 0.2, fails: `FAIL parser.test.ts > reads a list\nDuration ${atMin}.3s` })),
    ...every(1.5, 21, 1, (atMin) => ({ atMin, do: 'tool', task: 'loop', command: `edit ${atMin}`, forMin: 0.1 })),
    { atMin: 22, do: 'pass', task: 'loop' },
    finished(22),
  ],
};

/** Ordinary test-first work: the same command fails each time in another way, then passes. */
export const TEST_FIRST: ReplayScenario = {
  tasks: [{ id: 'tdd' }],
  steps: [
    { atMin: 0, do: 'start', task: 'tdd' },
    ...['list', 'map', 'set', 'tree', 'heap', 'graph', 'queue'].map((name, i): ReplayStep => ({ atMin: 1 + i, do: 'tool', task: 'tdd', command: 'npm test -- parser', forMin: 0.2, fails: `FAIL reads a ${name}` })),
    { atMin: 10, do: 'pass', task: 'tdd' },
    finished(10),
  ],
};

/** Two tasks work on for five hours, each with an alert of its own that means nothing. */
export const NOTHING_ELSE_HAPPENS: ReplayScenario = {
  tasks: [{ id: 'one' }, { id: 'two' }],
  steps: [
    { atMin: 0, do: 'start', task: 'one' },
    { atMin: 0, do: 'start', task: 'two' },
    ...works('one', 0, 200),
    ...works('two', 0, 200),
    { atMin: 10, do: 'context', task: 'one', tokens: 260_000, window: WINDOW },
    { atMin: 20, do: 'context', task: 'two', tokens: 260_000, window: WINDOW },
    { atMin: 200, do: 'pass', task: 'one' },
    { atMin: 200, do: 'pass', task: 'two' },
    finished(200, '2 of 2 tasks completed'),
  ],
};

/** The same, with Ordewell stopped and started an hour in. */
export const NOTHING_ELSE_BUT_A_RESTART: ReplayScenario = { ...NOTHING_ELSE_HAPPENS, steps: [...NOTHING_ELSE_HAPPENS.steps, { atMin: 60, do: 'restart' }] };

/** An alert that means nothing, then a question for another reason. */
export const A_QUESTION_COMES: ReplayScenario = {
  tasks: [{ id: 'reader' }, { id: 'asks' }],
  steps: [
    { atMin: 0, do: 'start', task: 'reader' },
    { atMin: 0, do: 'start', task: 'asks' },
    ...works('reader', 0, 60),
    ...works('asks', 0, 25),
    { atMin: 9, do: 'context', task: 'reader', tokens: 260_000, window: WINDOW },
    { atMin: 25, do: 'ask', task: 'asks', forMin: 5, detail: 'Which port?' },
    { atMin: 38, do: 'pass', task: 'asks' },
    { atMin: 60, do: 'pass', task: 'reader' },
    finished(60, '2 of 2 tasks completed'),
  ],
};
