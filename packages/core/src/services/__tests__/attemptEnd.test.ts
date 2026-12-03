import { describe, it, expect } from 'vitest';
import { AttemptEnder, attemptLeaves, CANCELLED_HOLD, endKeeps, endSays, keptLate, type AttemptEnding, type AttemptLeaves, type EndingAttempt } from '../attemptEnd';
import { PlanStore } from '../PlanStore';
import { createTask, type Task } from '../../models/Task';
import type { AttemptKind } from '../attemptKind';

const repair: AttemptKind = { kind: 'repair', repair: { n: 1, limit: 2 } };
const change: AttemptKind = { kind: 'change' };
const ENDINGS: AttemptEnding[] = ['passed', 'failed', 'unsettled', 'usage-limit', 'turn-failed', 'parked', 'spawn-failed', 'cancelled', 'released', 'skipped', 'retried', 'carried-over', 'completed', 'stopped', 'loaded', 'abandoned'];
const NOTE = { by: 'supervisor', text: 'try the other module' } as const;

interface LetGo {
  keep: boolean;
  landing?: Promise<unknown> | null;
  reason: string;
}

/**
 * One task with a retry's note, and the attempt a run end finds live (or none),
 * behind fakes of everything the ender does past the plan.
 */
function setup(status: Task['status'], live: EndingAttempt | null, letGo: () => Promise<void> = async () => undefined) {
  const store = new PlanStore();
  store.load([createTask({ id: 't1', title: 'T', prompt: 'p', status })], ['claude-code']);
  store.setRetryNote('t1', { ...NOTE });
  const runs: AttemptEnding[] = [];
  const holds: string[] = [];
  const letGos: LetGo[] = [];
  let attempt = live;
  const ender = new AttemptEnder<EndingAttempt>({
    store,
    endRun: (taskId, ending) => {
      expect(taskId).toBe('t1');
      runs.push(ending);
      const ended = attempt ?? undefined;
      attempt = null;
      return ended;
    },
    hold: (_taskId, reason) => holds.push(reason),
    letGo: (_taskId, how) => {
      letGos.push(how);
      return letGo();
    },
  });
  return { store, ender, runs, holds, letGos, task: () => store.get('t1')! };
}

const landing = Promise.resolve();
const attemptOf = (kind: AttemptKind, worktree = true): EndingAttempt => ({ kind, worktree, integration: landing });

/** What an end leaves: the task's status, its hold, whether a retry's note survives, and what its worktree is told. */
interface EndState {
  status: Task['status'];
  hold?: string;
  note: boolean;
  letGo: LetGo | null;
}

/**
 * Each caller as it ends an attempt. `ended` is an attempt that ended its own
 * run (a verdict, a limit, a park, the run's Stop, a load, a spawn its ender
 * left), so its run is not ended again; otherwise the end takes whatever
 * attempt is live. Expected states are ADR-0013's worktree rule, ADR-0015's
 * "a repair that does not land waits on its conflict", ADR-0029's retry note
 * and hold, ADR-0034's failure and ADR-0074's park.
 */
type Row = [caller: string, ending: AttemptEnding, from: { status: Task['status']; live?: EndingAttempt; ended?: EndingAttempt }, EndState];

const kept = (reason: string, waits = true): LetGo => ({ keep: true, landing: waits ? landing : undefined, reason });
const TABLE: Row[] = [
  // The user's controls, which end whatever attempt is live.
  ['cancel', 'cancelled', { status: 'in_progress', live: attemptOf(change) }, { status: 'pending', hold: CANCELLED_HOLD, note: false, letGo: kept('cancelled') }],
  ['cancel of a repair', 'cancelled', { status: 'in_progress', live: attemptOf(repair) }, { status: 'awaiting_user', note: true, letGo: kept('cancelled') }],
  ['cancel with no attempt yet', 'cancelled', { status: 'in_progress' }, { status: 'pending', hold: CANCELLED_HOLD, note: false, letGo: { keep: true, landing: undefined, reason: 'cancelled' } }],
  ['delete', 'released', { status: 'in_progress', live: attemptOf(change) }, { status: 'pending', hold: CANCELLED_HOLD, note: false, letGo: { keep: false, landing, reason: 'left the plan' } }],
  ['skip of a failed task', 'skipped', { status: 'failed' }, { status: 'failed', note: true, letGo: { keep: true, landing: undefined, reason: 'skipped' } }],
  ['skip of a task waiting for input', 'skipped', { status: 'awaiting_user', live: attemptOf(change) }, { status: 'awaiting_user', note: true, letGo: kept('skipped') }],
  ['retry', 'retried', { status: 'in_progress', live: attemptOf(change) }, { status: 'in_progress', note: true, letGo: { keep: false, landing, reason: 'retried' } }],
  ['retry of a failed task', 'retried', { status: 'failed' }, { status: 'failed', note: true, letGo: { keep: false, landing: undefined, reason: 'retried' } }],
  ['retry carried to another runner', 'carried-over', { status: 'awaiting_user', live: attemptOf(change) }, { status: 'awaiting_user', note: true, letGo: null }],
  ['mark complete', 'completed', { status: 'in_progress', live: attemptOf(change) }, { status: 'in_progress', note: true, letGo: null }],
  // The run's own ends, and an attempt that ended itself.
  ['run stop', 'stopped', { status: 'in_progress', ended: attemptOf(change) }, { status: 'pending', note: false, letGo: kept('stopped') }],
  ['run stop of a repair', 'stopped', { status: 'in_progress', ended: attemptOf(repair) }, { status: 'awaiting_user', note: true, letGo: kept('stopped') }],
  ['run stop of an attempt in the checkout', 'stopped', { status: 'in_progress', ended: attemptOf(change, false) }, { status: 'pending', note: false, letGo: null }],
  ['plan load', 'loaded', { status: 'in_progress', ended: attemptOf(change) }, { status: 'in_progress', note: true, letGo: null }],
  ['plan load of a repair', 'loaded', { status: 'in_progress', ended: attemptOf(repair) }, { status: 'in_progress', note: true, letGo: kept('stopped') }],
  ['pass', 'passed', { status: 'in_progress', ended: attemptOf(change) }, { status: 'in_progress', note: true, letGo: null }],
  ['failure', 'failed', { status: 'in_progress', ended: attemptOf(change) }, { status: 'failed', note: true, letGo: kept('failed', false) }],
  ['failure of a repair', 'failed', { status: 'in_progress', ended: attemptOf(repair) }, { status: 'awaiting_user', note: true, letGo: kept('failed', false) }],
  ['verdict that could not be settled', 'unsettled', { status: 'in_progress', ended: attemptOf(change) }, { status: 'failed', note: true, letGo: kept('unsettled', false) }],
  ['usage limit', 'usage-limit', { status: 'awaiting_user', ended: attemptOf(change) }, { status: 'awaiting_user', note: true, letGo: kept('usage limit', false) }],
  ['failed turn', 'turn-failed', { status: 'awaiting_user', ended: attemptOf(change) }, { status: 'awaiting_user', note: true, letGo: kept('turn failed', false) }],
  ['park', 'parked', { status: 'in_progress', ended: attemptOf(change) }, { status: 'pending', note: false, letGo: kept('parked', false) }],
  // A spawn its ender ended while it opened: the note is the attempt's that never ran (ADR-0029), and what the spawn made is the spawn's to let go.
  ['abandoned spawn', 'abandoned', { status: 'in_progress', ended: attemptOf(change) }, { status: 'pending', note: true, letGo: null }],
  ['abandoned repair', 'abandoned', { status: 'in_progress', ended: attemptOf(repair) }, { status: 'awaiting_user', note: true, letGo: null }],
];

describe('AttemptEnder: every caller ends an attempt one way', () => {
  it.each(TABLE)('%s', async (_caller, ending, from, expected) => {
    const env = setup(from.status, from.live ?? null);
    const { attempt, released } = from.ended ? env.ender.end('t1', ending, from.ended) : env.ender.end('t1', ending);
    await released;

    // An attempt that ended itself is not ended again; any other end takes the live one.
    expect(env.runs).toEqual(from.ended ? [] : [ending]);
    expect(attempt).toBe(from.ended ?? from.live);
    expect(env.task().status).toBe(expected.status);
    expect(env.holds).toEqual(expected.hold ? [expected.hold] : []);
    expect(env.task().retryNote).toEqual(expected.note ? NOTE : undefined);
    expect(env.letGos).toEqual(expected.letGo ? [expected.letGo] : []);
  });

  it('settles a task the end found no attempt of only when it is still shown in progress', async () => {
    const env = setup('pending', null);
    await env.ender.end('t1', 'cancelled').released;
    expect(env.task().status).toBe('pending');
    expect(env.holds).toEqual([]);
    expect(env.task().retryNote).toEqual(NOTE);
  });

  it('settles the task before its worktree goes, so no tick finds it in progress with nothing behind it', async () => {
    let letGo: () => void = () => undefined;
    const env = setup('in_progress', attemptOf(change), () => new Promise<void>((resolve) => { letGo = resolve; }));
    const { released } = env.ender.end('t1', 'cancelled');
    expect(env.task().status).toBe('pending');
    letGo();
    await released;
  });

  it('lets a carried-over retry go only once the landing in flight has settled', async () => {
    const env = setup('awaiting_user', null);
    let land: () => void = () => undefined;
    const integration = new Promise<void>((resolve) => { land = resolve; });
    let done = false;
    const { released } = env.ender.end('t1', 'carried-over', { kind: change, worktree: true, integration });
    void released.then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    land();
    await released;
    expect(done).toBe(true);
  });
});

type PolicyRow = [AttemptEnding, AttemptKind | null, Partial<AttemptLeaves>];

// ADR-0013's worktree rule and ADR-0015's "a repair that does not land waits on its conflict", end by end.
const POLICY: PolicyRow[] = [
  ['stopped', repair, { status: 'conflict', worktree: 'keep', reaches: 'attempt', waitsForLanding: true }],
  ['stopped', change, { status: 'pending', hold: null, worktree: 'keep', reaches: 'attempt', waitsForLanding: true }],
  ['loaded', repair, { status: null, worktree: 'keep', reaches: 'attempt', waitsForLanding: true }],
  ['loaded', change, { status: null, worktree: 'untouched' }],
  ['cancelled', repair, { status: 'conflict', hold: null, worktree: 'keep', reaches: 'task', waitsForLanding: true }],
  ['cancelled', change, { status: 'pending', hold: CANCELLED_HOLD, worktree: 'keep', reaches: 'task', waitsForLanding: true }],
  ['cancelled', null, { status: 'pending', hold: CANCELLED_HOLD, worktree: 'keep', reaches: 'task' }],
  ['released', repair, { status: 'conflict', hold: null, worktree: 'remove', reaches: 'task', waitsForLanding: true }],
  ['released', change, { status: 'pending', hold: CANCELLED_HOLD, worktree: 'remove', reaches: 'task', waitsForLanding: true }],
  ['failed', repair, { status: 'conflict', worktree: 'keep', reaches: 'attempt', waitsForLanding: false }],
  ['failed', change, { status: 'failed', worktree: 'keep', reaches: 'attempt', waitsForLanding: false }],
  ['unsettled', repair, { status: 'conflict', worktree: 'keep', waitsForLanding: false }],
  ['unsettled', change, { status: 'failed', worktree: 'keep', waitsForLanding: false }],
  ['usage-limit', repair, { status: null, worktree: 'keep', reaches: 'attempt', waitsForLanding: false }],
  ['usage-limit', change, { status: null, worktree: 'keep', reaches: 'attempt', waitsForLanding: false }],
  ['skipped', repair, { status: null, worktree: 'keep', reaches: 'task', waitsForLanding: true }],
  ['skipped', null, { status: null, worktree: 'keep', reaches: 'task', waitsForLanding: true }],
  ['retried', repair, { status: null, worktree: 'remove', reaches: 'task', waitsForLanding: true }],
  ['retried', null, { status: null, worktree: 'remove', reaches: 'task', waitsForLanding: true }],
  ['abandoned', repair, { status: 'conflict', worktree: 'untouched' }],
  ['abandoned', change, { status: 'pending', hold: null, worktree: 'untouched' }],
];

describe('attemptLeaves', () => {
  it.each(POLICY)('%s, %o', (ending, kind, expected) => {
    expect(attemptLeaves(ending, kind)).toMatchObject(expected);
  });


  it('never leaves a repair not started or failed, whatever ends it (ADR-0015)', () => {
    // A repair never parks: only a change task's work lands, so only it waits for another's (ADR-0074).
    for (const ending of ENDINGS.filter((e) => e !== 'parked')) expect(['conflict', null]).toContain(attemptLeaves(ending, repair).status);
  });

  it('never removes a repair worktree an end keeps for any other attempt (ADR-0013)', () => {
    for (const ending of ENDINGS) {
      if (attemptLeaves(ending, change).worktree === 'keep') expect(attemptLeaves(ending, repair).worktree).toBe('keep');
    }
  });

  it('holds only a task a cancel puts back to not started', () => {
    for (const ending of ENDINGS) {
      for (const kind of [repair, change, null]) {
        const left = attemptLeaves(ending, kind);
        if (left.hold) expect(left.status).toBe('pending');
      }
    }
  });

  it('reads every kind but a repair as a plain attempt', () => {
    const kinds: AttemptKind[] = [change, { kind: 'readOnly' }, { kind: 'ops' }, { kind: 'carryOver', from: 'codex' }, { kind: 'delegated', readOnly: false }];
    for (const ending of ENDINGS) for (const kind of kinds) expect(attemptLeaves(ending, kind)).toEqual(attemptLeaves(ending, null));
  });
});

describe('what an ending tells the attempt\'s own run', () => {
  it('stops the runner for every ending but the run\'s Stop and a load, a verdict\'s included (ADR-0018, L1)', () => {
    expect(ENDINGS.filter((e) => !attemptLeaves(e, change).stopsRunner)).toEqual(['stopped', 'loaded']);
  });

  it('keeps a live attempt every control ends as stopped, for the next attempt\'s running-long threshold (ADR-0018 W1)', () => {
    expect(ENDINGS.filter((e) => attemptLeaves(e, change).recordsStopped)).toEqual(['cancelled', 'released', 'skipped', 'retried', 'carried-over', 'stopped']);
  });

  it('says what becomes of a workspace still being made only where the end lets the worktree go', () => {
    expect(ENDINGS.filter((e) => !endSays(e))).toEqual(['passed', 'spawn-failed', 'carried-over', 'completed', 'loaded', 'abandoned']);
  });
});

describe('endKeeps and keptLate', () => {
  it.each<[AttemptEnding, boolean]>([
    ['stopped', true], ['loaded', false], ['cancelled', true], ['released', false], ['skipped', true], ['retried', false], ['completed', false],
  ])('%s keeps a plain attempt workspace: %s', (ending, keeps) => {
    expect(endKeeps(ending)).toBe(keeps);
  });

  it('keeps a repair workspace let go late, whatever its ender decided', () => {
    expect(keptLate(repair, false)).toBe(true);
    expect(keptLate(change, false)).toBe(false);
    expect(keptLate(change, true)).toBe(true);
  });
});
