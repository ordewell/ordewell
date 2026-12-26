import { every, type ReplayScenario, type ReplayStep } from '../wakeReplayKit';

/**
 * Synthetic runs shaped like long real ones. Every id, time and event here is
 * made up: nothing is taken from a session.
 */

const finished = (atMin: number, detail: string): ReplayStep => ({ atMin, do: 'event', event: { kind: 'run_finished', detail } });

/** A runner at ordinary work, which prints every few minutes while its attempt lasts. */
const works = (task: string, fromMin: number, toMin: number): ReplayStep[] => every(fromMin + 4, toMin, 4, (atMin) => ({ atMin, do: 'output', task }));

/**
 * Two `outsideCheckout` scripts that wait for hours, one silent and one that
 * prints a line now and then, beside an ordinary AI task and one that waits
 * for the silent script.
 */
export const SLEEPING_SCRIPTS: ReplayScenario = {
  tasks: [
    { id: 'wait-a', script: true, outsideCheckout: true },
    { id: 'wait-b', script: true, outsideCheckout: true },
    { id: 'quick' },
    { id: 'after', dependencies: ['wait-a'] },
  ],
  steps: [
    { atMin: 0, do: 'start', task: 'wait-a' },
    { atMin: 0, do: 'start', task: 'wait-b' },
    { atMin: 0, do: 'start', task: 'quick' },
    { atMin: 8, do: 'pass', task: 'quick' },
    ...every(30, 300, 45, (atMin) => ({ atMin, do: 'output', task: 'wait-b' })),
    { atMin: 180, do: 'pass', task: 'wait-a' },
    { atMin: 180, do: 'start', task: 'after' },
    ...works('after', 180, 192),
    { atMin: 192, do: 'pass', task: 'after' },
    { atMin: 300, do: 'pass', task: 'wait-b' },
    finished(300, '4 of 4 tasks completed'),
  ],
};

/**
 * AI tasks that open a pull request and then wait on CI: back-to-back
 * ten-minute `gh pr checks --watch` calls, a merge queue polled in nine-minute
 * calls, and one call that waits fifty minutes.
 */
export const WAITING_ON_CI: ReplayScenario = {
  tasks: [{ id: 'checks' }, { id: 'queue' }, { id: 'one-wait' }, { id: 'quick' }],
  steps: [
    { atMin: 0, do: 'start', task: 'checks' },
    { atMin: 0, do: 'start', task: 'queue' },
    { atMin: 0, do: 'start', task: 'one-wait' },
    { atMin: 0, do: 'start', task: 'quick' },
    { atMin: 6, do: 'pass', task: 'quick' },
    ...every(5, 65, 10, (atMin) => ({ atMin, do: 'tool', task: 'checks', forMin: 9.8 })),
    ...every(8, 128, 10, (atMin) => ({ atMin, do: 'tool', task: 'queue', forMin: 9 })),
    { atMin: 4, do: 'tool', task: 'one-wait', forMin: 50 },
    { atMin: 57, do: 'pass', task: 'one-wait' },
    { atMin: 70, do: 'pass', task: 'checks' },
    { atMin: 135, do: 'pass', task: 'queue' },
    finished(135, '4 of 4 tasks completed'),
  ],
};

/**
 * An ordinary run: passes, a failure that blocks work and one that does not,
 * a permission request, a checkpoint, a retry, a merge held at a gate and a
 * landing conflict.
 */
export const FAILURES_AND_PASSES: ReplayScenario = {
  tasks: [
    { id: 'model' }, { id: 'api' }, { id: 'docs' }, { id: 'ui', dependencies: ['api'] },
    { id: 'migrate' }, { id: 'release' },
  ],
  steps: [
    ...['model', 'api', 'docs', 'migrate', 'release'].map((task): ReplayStep => ({ atMin: 0, do: 'start', task })),
    ...works('model', 0, 6),
    ...works('api', 0, 9),
    ...works('docs', 0, 12),
    ...works('migrate', 0, 22),
    ...works('release', 0, 16),
    ...works('release', 25, 27),
    ...works('api', 20, 33),
    ...works('ui', 34, 40),
    { atMin: 5, do: 'approval', task: 'migrate', forMin: 3 },
    { atMin: 6, do: 'pass', task: 'model' },
    { atMin: 9, do: 'fail', task: 'api', reason: 'the tests fail' },
    { atMin: 12, do: 'fail', task: 'docs', reason: 'the link check fails' },
    { atMin: 16, do: 'ask', task: 'release', forMin: 9, detail: 'at a checkpoint: Publish the draft?' },
    { atMin: 20, do: 'start', task: 'api' },
    { atMin: 22, do: 'conflict', task: 'migrate' },
    { atMin: 30, do: 'start', task: 'migrate' },
    ...works('migrate', 30, 44),
    { atMin: 27, do: 'pass', task: 'release' },
    { atMin: 33, do: 'pass', task: 'api' },
    { atMin: 33, do: 'event', event: { kind: 'auto_merge_held', taskId: 'ui', taskIds: ['api'] } },
    { atMin: 34, do: 'start', task: 'ui' },
    { atMin: 40, do: 'pass', task: 'ui' },
    { atMin: 44, do: 'pass', task: 'migrate' },
    finished(44, '5 of 6 tasks completed, 1 failed'),
  ],
};

/** A long script that hangs without a line, until its own time limit ends it at five hours. */
export const HUNG_SCRIPT: ReplayScenario = {
  tasks: [{ id: 'wait', script: true, timeoutMs: 300 * 60_000 }],
  steps: [
    { atMin: 0, do: 'start', task: 'wait' },
    { atMin: 300, do: 'fail', task: 'wait', reason: 'timed out' },
    finished(300, '0 of 1 tasks completed, 1 failed'),
  ],
};

/** The same, waiting on CI outside the checkout. */
export const HUNG_WATCHER: ReplayScenario = { ...HUNG_SCRIPT, tasks: [{ id: 'wait', script: true, outsideCheckout: true, timeoutMs: 300 * 60_000 }] };

/** An AI task whose one tool call never returns, stopped at four hours. */
export const HUNG_CALL: ReplayScenario = {
  tasks: [{ id: 'stuck' }],
  steps: [
    { atMin: 0, do: 'start', task: 'stuck' },
    { atMin: 5, do: 'tool', task: 'stuck' },
    { atMin: 240, do: 'fail', task: 'stuck', reason: 'stopped' },
    finished(240, '0 of 1 tasks completed, 1 failed'),
  ],
};

/** An AI task that prints for a while and then nothing more, with no call open, stopped at two hours. */
export const SILENT_TASK: ReplayScenario = {
  tasks: [{ id: 'silent' }],
  steps: [
    { atMin: 0, do: 'start', task: 'silent' },
    { atMin: 4, do: 'output', task: 'silent' },
    { atMin: 120, do: 'fail', task: 'silent', reason: 'stopped' },
    finished(120, '0 of 1 tasks completed, 1 failed'),
  ],
};

/** An AI task that reruns a failing 45-minute suite without end, no call of which reaches the hour, stopped as the sixth returns. */
export const ENDLESS_RERUNS: ReplayScenario = {
  tasks: [{ id: 'rerun' }],
  steps: [
    { atMin: 0, do: 'start', task: 'rerun' },
    ...every(1, 230, 45, (atMin) => ({ atMin, do: 'tool', task: 'rerun', forMin: 44.8 })),
    { atMin: 271, do: 'fail', task: 'rerun', reason: 'stopped' },
    finished(271, '0 of 1 tasks completed, 1 failed'),
  ],
};

/** An AI task that polls without end for what never comes, in back-to-back ten-minute calls, stopped at five hours. */
export const ENDLESS_POLL: ReplayScenario = {
  tasks: [{ id: 'poll' }],
  steps: [
    { atMin: 0, do: 'start', task: 'poll' },
    ...every(1, 290, 10, (atMin) => ({ atMin, do: 'tool', task: 'poll', forMin: 9.8 })),
    { atMin: 300, do: 'fail', task: 'poll', reason: 'stopped' },
    finished(300, '0 of 1 tasks completed, 1 failed'),
  ],
};
