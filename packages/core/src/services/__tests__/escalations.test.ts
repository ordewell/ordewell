import { describe, expect, it } from 'vitest';
import { escalationAct, escalations, type Escalation, type EscalationInput, type EscalationRun } from '../escalations';
import { planStartWaits } from '../readiness';
import { redactAgentText } from '../../utils/redactSecrets';
import { createTask, type Task } from '../../models/Task';
import type { PendingApproval } from '../PendingApprovals';
import type { RunMergeView } from '../SessionMessage';

// Spread over the result: createTask keeps only what a new task can have, and these are tasks mid-run.
const task = (id: string, order: number, over: Partial<Task> = {}): Task =>
  ({ ...createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, status: 'approved', ...over }), ...over });

const OPEN: EscalationRun = { open: true, advancing: false, merging: false, autoMerges: false, mergesAtClose: false, merge: null, mergeHold: [], opsInCheckout: [], id: null, blocked: null };

const failedVerdict = (reported: 'failed' | 'blocked'): Task['verdict'] => ({ outcome: 'fail', reason: 'it did not hold', checks: [], decidedAt: '2026-10-30T00:00:00Z', reported });

const runnerRequest = (id: string, taskId: string, over: Partial<PendingApproval['request']> = {}): PendingApproval => ({
  id, createdAt: '2026-10-30T00:00:00Z', request: { kind: 'runner_tool', subject: 'rm -rf build', scope: 'rm', taskId, ...over },
});

interface Setup {
  run?: Partial<EscalationRun>;
  approvals?: PendingApproval[];
  live?: string[];
  attempts?: Record<string, number>;
  checkpoints?: Record<string, string>;
  /** Tasks whose question the planner above still answers. */
  plannerAnswers?: string[];
  /** Task id → why its live attempt's last turn failed, in its runner's words. */
  turnFailures?: Record<string, string>;
  /** Task id → what its runner said last. */
  said?: Record<string, string>;
  added?: string[];
  onHold?: Record<string, string>;
  unmerged?: string[];
  queued?: string[];
  startsHeld?: boolean;
  merging?: boolean;
  /** Conflicted task id → the task out to resolve it. */
  resolvers?: Record<string, string>;
  startsAlone?: string[];
  /** Task id → the user's exclusion that names something in its script. */
  excluded?: Record<string, string>;
  /** Tasks whose conflict holds nothing a resolver could take (a landing git refused). */
  unresolvable?: string[];
  /** Loops' checks between rounds that nothing will run. */
  stranded?: string[];
  /** Tasks a loop carried on with no scheduler starts. */
  carried?: string[];
  /** Filled with each task whose attempt the list read. */
  attemptsRead?: string[];
}

function listFor(tasks: Task[], setup: Setup = {}): Escalation[] {
  const all = tasks.flatMap(function walk(t): Task[] { return [t, ...t.subtasks.flatMap(walk)]; });
  const byId = new Map(all.map((t) => [t.id, t]));
  const unmerged = new Set(setup.unmerged ?? []);
  const onHold = new Map(Object.entries(setup.onHold ?? {}));
  const waits = planStartWaits({
    store: {
      allTasks: all,
      get: (id) => byId.get(id),
      isCompleted: (id) => byId.get(id)?.status === 'completed',
      isSkipped: (id) => byId.get(id)?.status === 'skipped',
      isOps: (id) => byId.get(id)?.ops === true || byId.get(id)?.type === 'script',
      placeOf: (id) => (byId.get(id)?.order ?? 1) - 1,
      resolveTaskRunner: (t) => t.assignedRunner,
    },
    onHold,
    approved: (id) => !(setup.added ?? []).includes(id),
    runs: { openTaskState: () => undefined, awaitsMerge: (id) => unmerged.has(id) },
    merging: setup.merging ?? false,
    startsHeld: setup.startsHeld ?? false,
    completing: new Set(),
    queued: new Set(setup.queued ?? []),
    conflictResolver: (id) => setup.resolvers?.[id],
  });
  const input: EscalationInput = {
    tasks,
    waits,
    approvals: setup.approvals ?? [],
    attempt: (t) => {
      setup.attemptsRead?.push(t.id);
      return setup.attempts?.[t.id] ?? 0;
    },
    live: (id) => (setup.live ?? []).includes(id),
    checkpoint: (id) => setup.checkpoints?.[id],
    ...(setup.plannerAnswers ? { plannerAnswers: (id: string) => setup.plannerAnswers!.includes(id) } : {}),
    turnFailure: (id) => setup.turnFailures?.[id],
    question: (id) => (setup.said?.[id] ? { ask: setup.said[id] } : undefined),
    waitsForApproval: (id) => (setup.added ?? []).includes(id),
    exclusion: ({ id }) => (setup.excluded?.[id] ? { rule: setup.excluded[id] } : undefined),
    startQueued: (id) => (setup.startsAlone ?? []).includes(id),
    resolvable: (id) => !(setup.unresolvable ?? []).includes(id),
    holdReason: (id) => onHold.get(id),
    loopRunsOn: (id) => !(setup.stranded ?? []).includes(id),
    carried: (id) => (setup.carried ?? []).includes(id),
    run: { ...OPEN, ...setup.run },
  };
  return escalations(input);
}

describe('what the list reads', () => {
  it('reads the attempt of no task nothing waits on: after a reload each read is a directory listing', () => {
    const attemptsRead: string[] = [];

    listFor([
      task('done', 1, { status: 'completed' }),
      task('next', 2, { dependencies: ['failed'] }),
      task('failed', 3, { status: 'failed', verdict: failedVerdict('failed') }),
    ], { attemptsRead });

    expect(attemptsRead).toEqual(['failed']);
  });
});

describe('a task that failed before it reached a verdict', () => {
  // A start the agent refused records why only in its output summary: "It failed." named nothing to act on.
  it('says why from what its attempt recorded, redacted as the runner\'s words are', () => {
    const said = 'Qwen Code does not know the model "x" on key sk-or-v1-0123456789abcdef0123456789abcdef';
    const [entry] = listFor([task('t1', 1, { status: 'failed', outputSummary: { reviewReason: said, logTail: said, capturedAt: '' } })], { attempts: { t1: 1 } });
    expect(entry).toMatchObject({ kind: 'failed', reason: redactAgentText(said) });
    expect(entry.reason).not.toContain('0123456789abcdef');
  });

  it('keeps the verdict\'s reason first, and says only that it failed when nothing was recorded', () => {
    const recorded = { reviewReason: 'an older summary', logTail: '', capturedAt: '' };
    expect(listFor([task('t1', 1, { status: 'failed', verdict: failedVerdict('failed'), outputSummary: recorded })], { attempts: { t1: 1 } })[0].reason).toBe('it did not hold');
    expect(listFor([task('t1', 1, { status: 'failed' })], { attempts: { t1: 1 } })[0].reason).toBe('It failed.');
  });
});

describe('a manual task that failed', () => {
  // No runner can try it again, so its row offers no Retry and neither does the list.
  it('offers no Retry, and stays the user\'s to skip or mark complete', () => {
    const [entry] = listFor([task('t1', 1, { type: 'user', status: 'failed' })]);

    expect(entry.kind).toBe('failed');
    expect(entry.options.map((o) => o.id)).toEqual(['skip', 'complete']);
    expect(entry.guide?.why).toBe('It failed.');
    expect(entry.guide?.recommended).toEqual({ option: null, reason: 'Mark it complete only once you have done it yourself.' });
  });
});

describe('a loop\'s check between rounds that nothing will run (ADR-0045 L5)', () => {
  const check = (bodyStatus: Task['status'] = 'completed') => [
    task('c', 1, { status: 'failed', verdict: failedVerdict('failed'), loop: { body: ['b'], maxRounds: 3 } }),
    task('b', 2, { status: bodyStatus, dependencies: ['c'] }),
  ];

  it('offers its next round once its body has landed', () => {
    const [entry] = listFor(check(), { stranded: ['c'] });
    expect(entry).toMatchObject({ kind: 'failed', reason: 'Its fix has landed, and nothing runs its round 2 of 3.' });
    expect(entry.options[0]).toEqual({ id: 'run', label: 'Start round 2 of 3' });
    expect(entry.options.map((o) => o.id)).toContain('retry');
  });

  it('says what is left before that, with no start the seam would refuse', () => {
    const [entry] = listFor(check('pending'), { stranded: ['c'] });
    expect(entry.reason).toBe('Its loop stopped between rounds: nothing runs it again, and #2 has not landed. Execute the plan and the loop goes on.');
    expect(entry.options.map((o) => o.id)).not.toContain('run');
  });

  it('is left out once anything will run it', () => {
    expect(listFor(check('pending')).filter((e) => e.task?.id === 'c')).toEqual([]);
  });
});

describe('a task being redone by its replacement (the replaces link)', () => {
  const failed = () => task('old', 1, { status: 'failed', verdict: failedVerdict('failed') });

  const oldOf = (list: Escalation[]) => list.filter((e) => e.task?.id === 'old');

  it.each(['approved', 'pending'] as const)('leaves out a failed task whose replacement is %s and ready to start', (status) => {
    expect(oldOf(listFor([failed(), task('redo', 2, { status, replaces: ['old'] })]))).toEqual([]);
  });

  it('leaves out a failed task whose replacement is running', () => {
    expect(oldOf(listFor([failed(), task('redo', 2, { status: 'in_progress', replaces: ['old'] })], { live: ['redo'] }))).toEqual([]);
  });

  it('keeps a failed task listed, unchanged, while its replacement waits on the user mid-attempt', () => {
    const alone = listFor([failed()]);
    expect(oldOf(listFor([failed(), task('redo', 2, { status: 'awaiting_user', replaces: ['old'] })]))).toEqual(alone);
  });

  it.each([
    ['a user task it depends on', [failed(), task('redo', 2, { dependencies: ['x'], replaces: ['old'] }), task('x', 3, { type: 'user' })], {}],
    ['a task that waits on the task it redoes', [failed(), task('redo', 2, { dependencies: ['x'], replaces: ['old'] }), task('x', 3, { dependencies: ['old'] })], {}],
    ['the task it redoes', [failed(), task('redo', 2, { dependencies: ['old'], replaces: ['old'] })], {}],
    ['a hold', [failed(), task('redo', 2, { replaces: ['old'] })], { onHold: { redo: 'could not connect' } }],
    ['a conflict resolver', [failed(), task('redo', 2, { replaces: ['old'] })], { resolvers: { redo: 'fix' } }],
    ['a held start', [failed(), task('redo', 2, { replaces: ['old'] })], { startsHeld: true }],
  ] as [string, Task[], Setup][])('keeps a failed task listed while its replacement waits behind %s', (_why, tasks, setup) => {
    expect(oldOf(listFor(tasks, setup)).map((e) => e.kind)).toEqual(['failed']);
  });

  it('lists the task again the moment the replacement stops being ready, and drops it again when it is', () => {
    const redo = (over: Partial<Task>) => [failed(), task('redo', 2, { replaces: ['old'], ...over })];
    expect(oldOf(listFor(redo({})))).toEqual([]);
    expect(oldOf(listFor(redo({ dependencies: ['x'] }).concat(task('x', 3, { type: 'user' }))))).toHaveLength(1);
    expect(oldOf(listFor(redo({}), { startsHeld: true }))).toHaveLength(1);
  });

  it.each(['failed', 'skipped'] as const)('lists it again, unchanged, once the replacement is %s', (status) => {
    const alone = listFor([failed()]);
    const list = listFor([failed(), task('redo', 2, { status, replaces: ['old'] })]);
    expect(list.filter((e) => e.task?.id === 'old')).toEqual(alone);
  });

  it('keeps a failed task with nothing after it and no replacement listed', () => {
    expect(listFor([failed()]).map((e) => e.kind)).toEqual(['failed']);
  });
});

describe('a task added after the plan was run (ADR-0035)', () => {
  // One verb: a plan is run, never approved, so its reason names the run.
  it('says it was added since the plan ran, and names no approve', () => {
    const [entry] = listFor([task('b', 1)], { added: ['b'] });
    expect(entry.kind).toBe('unapproved');
    expect(entry.reason).toBe('Added since you ran the plan, so it waits for you to start it.');
  });
});

describe('a script nobody approved (ADR-0035)', () => {
  const script = (over: Partial<Task> = {}) => task('b', 2, { type: 'script', commands: [['git', 'push', 'origin', 'main']], ...over });
  const RULE = 'Your planner allowlist excludes a command in it ("!git push").';

  it('says no rule is behind one that none holds, nor that it came late, which is not known', () => {
    const [entry] = listFor([script()], { added: ['b'] });
    expect(entry).toMatchObject({ kind: 'unapproved', reason: 'It is ready, and waits for you to start it.', script: 'git push origin main', guide: { why: 'It is ready, and waits for you to start it.', recommended: { option: 'run' } } });
  });

  it('names the rule at a merge gate too, whose Force start would run it', () => {
    const gate = listFor([task('a', 1, { status: 'completed' }), script({ dependencies: ['a'] })], { added: ['b'], unmerged: ['a'], excluded: { b: '!git push' } }).find((e) => e.task?.id === 'b')!;
    expect(gate).toMatchObject({ kind: 'merge-gate', script: 'git push origin main' });
    expect(gate.reason).toContain(RULE);
    expect(gate.guide?.why).toContain(RULE);
    expect(gate.options.find((o) => o.id === 'force-start')?.confirm).toContain(RULE);
    expect(gate.options.find((o) => o.id === 'merge-all')?.confirm ?? '').not.toContain(RULE);
  });

  it('names the rule on hold too, and advises neither start', () => {
    const [entry] = listFor([script()], { added: ['b'], onHold: { b: 'cancelled' }, excluded: { b: '!git push' } });
    expect(entry).toMatchObject({ kind: 'on-hold', script: 'git push origin main', guide: { recommended: { option: null } } });
    expect(entry.guide?.why).toContain(RULE);
    expect(entry.reason).toContain(RULE);
  });

  it('shows no script the user approved', () => {
    expect(listFor([script()], { onHold: { b: 'cancelled' } })[0].script).toBeUndefined();
  });
});

describe('a loop carried on with no scheduler (ADR-0045 L5)', () => {
  const closed = { run: { open: false } };
  const body = () => [task('b', 1, { status: 'approved' })];

  it('opens the run for its own tasks, and no others', () => {
    expect(listFor(body(), { ...closed, added: ['b'] })).toEqual([]);
    expect(listFor(body(), { ...closed, added: ['b'], carried: ['b'] }).map((e) => e.kind)).toEqual(['unapproved']);
  });
});

/** Each row's id, and the option ids it offers: what the table pins. */
describe('a question of a child plan', () => {
  const asking = (type: 'delegated' | 'ai') => task('d', 1, { type, status: 'awaiting_user', awaitingReason: 'checkpoint', ...(type === 'delegated' ? { goal: 'Reach it', budget: { tokens: 1 } } : {}) });
  const setup = { live: ['d'], checkpoints: { d: 'Which API?' } };

  it('is no person\'s while the planner above it answers, and is once that left it', () => {
    expect(listFor([asking('delegated')], { ...setup, plannerAnswers: ['d'] })).toEqual([]);
    expect(listFor([asking('delegated')], setup)).toMatchObject([{ kind: 'checkpoint', reason: 'The child plan of #1 asks: Which API?' }]);
  });

  it('leaves a runner\'s own checkpoint on the list, whoever may answer first', () => {
    expect(listFor([asking('ai')], { ...setup, plannerAnswers: ['d'] })).toHaveLength(1);
  });
});

const shape = (list: readonly Escalation[]) => list.map(({ id, kind, options }) => ({ id, kind, options: options.map((o) => o.id) }));

const continuable: Partial<Task> = { runnerSessionId: 'sess-1', runnerSessionOwner: 'claude-code', assignedRunner: 'claude-code' };

describe('a wait whose Retry a dependency has taken away', () => {
  it.each([
    ['a conflict', 'conflict', {}],
    ['changed files', 'files-changed', {}],
    ['a refused landing', 'landing-failed', {}],
    ['a pause with no session', 'usage-limit', {}],
  ] as const)('names what holds it: %s', (_name, awaitingReason, over) => {
    const [entry] = listFor([task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason, dependencies: ['t1'], ...over })], { attempts: { t2: 1 } });

    expect(entry.reason).toContain('It waits on #1: nothing can start it again before then.');
  });
});

describe('an ops task whose unrequested change was put back', () => {
  it('names the files and where their diff is kept', () => {
    const [entry] = listFor([task('t1', 1, { status: 'awaiting_user', awaitingReason: 'files-changed', ops: true, opsReverted: { files: ['src/v.ts', 'b.md'], patch: '/ws/.ordewell/reverted/t1-1.patch' } })], { attempts: { t1: 1 } });

    expect(entry.reason).toBe('It changed tracked files its brief does not name (src/v.ts, b.md), which were put back as they were before it; their diff is kept in /ws/.ordewell/reverted/t1-1.patch. That change belongs in a change task this one depends on.');
  });
});

describe('a passed task whose landing git refused', () => {
  it('says its work is kept and what lands it, never that it conflicts', () => {
    const [entry] = listFor([task('t1', 1, { status: 'awaiting_user', awaitingReason: 'landing-failed' })], { attempts: { t1: 1 } });

    expect(entry.reason).toMatch(/git refused/);
    expect(entry.reason).toMatch(/kept/);
    expect(entry.reason).not.toMatch(/conflict/i);
    expect(entry.options.find((o) => o.id === 'land')?.label).toBe('Land its work');
  });

  it('names the repo it wrote and did not declare, which git never refused (ADR-0014)', () => {
    const verdict = { outcome: 'pass' as const, reason: 'done', checks: [], decidedAt: '', undeclaredWrites: ['web'] };
    const [entry] = listFor([task('t1', 1, { status: 'awaiting_user', awaitingReason: 'landing-failed', repos: ['api'], verdict })], { attempts: { t1: 1 } });

    expect(entry.reason).toBe('It passed, but it wrote web, which is not among its repos, so none of its work landed. The work is kept: add it to its repos, then land it.');
    expect(entry.reason).not.toMatch(/git/);
  });

  it('offers a retry, not a landing, for a written run snapshot, whose write is gone and may not be its own (ADR-0014)', () => {
    const verdict = { outcome: 'pass' as const, reason: 'done', checks: [], decidedAt: '', lostSnapshotWrites: ['web'] };
    const [entry] = listFor([task('t1', 1, { status: 'awaiting_user', awaitingReason: 'landing-failed', repos: ['api'], verdict })], { attempts: { t1: 1 } });

    expect(entry.reason).toContain('It passed, but the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too, so none of its work landed. That write is gone: retry it');
    expect(entry.reason).not.toMatch(/it wrote web|git refused|kept/);
    expect(entry.options.map((o) => o.id)).not.toContain('land');
  });
});

describe('what waits on a person, task by task', () => {
  const failed: Partial<Task> = { status: 'failed', verdict: failedVerdict('blocked') };

  it.each<[string, Task[], Setup, ReturnType<typeof shape>]>([
    ['a runner approval, with its own answers', [task('t1', 1, { status: 'in_progress' })], { live: ['t1'], attempts: { t1: 2 }, approvals: [runnerRequest('ap-1', 't1')] },
      [{ id: 'approval:t1:2:ap-1', kind: 'approval', options: ['allow', 'deny'] }]],
    ['a runner approval that offers a grant for the task', [task('t1', 1, { status: 'in_progress' })], { live: ['t1'], attempts: { t1: 1 }, approvals: [runnerRequest('ap-2', 't1', { allowForTask: true })] },
      [{ id: 'approval:t1:1:ap-2', kind: 'approval', options: ['allow', 'allow-for-task', 'deny'] }]],
    ['two approvals on one task, each its own', [task('t1', 1, { status: 'in_progress' })], { live: ['t1'], attempts: { t1: 1 }, approvals: [runnerRequest('ap-1', 't1'), runnerRequest('ap-2', 't1')] },
      [{ id: 'approval:t1:1:ap-1', kind: 'approval', options: ['allow', 'deny'] }, { id: 'approval:t1:1:ap-2', kind: 'approval', options: ['allow', 'deny'] }]],
    ['a checkpoint with its runner there', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'checkpoint' })], { live: ['t1'], attempts: { t1: 3 }, checkpoints: { t1: 'Ship it?' }, run: { advancing: true } },
      [{ id: 'checkpoint:t1:3', kind: 'checkpoint', options: ['approve', 'reject', 'skip'] }]],
    ['a checkpoint reloaded from disk, with no runner left to hear it', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'checkpoint' })], { attempts: { t1: 3 } },
      [{ id: 'checkpoint:t1:3', kind: 'checkpoint', options: ['retry', 'skip', 'complete'] }]],
    ['input, with its runner there', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'input' })], { live: ['t1'], attempts: { t1: 1 }, run: { advancing: true } },
      [{ id: 'input:t1:1', kind: 'input', options: ['reply', 'skip'] }]],
    ['input reloaded from disk', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'input' })], { attempts: { t1: 1 } },
      [{ id: 'input:t1:1', kind: 'input', options: ['retry', 'skip', 'complete'] }]],
    ['an awaiting task saved with no reason reads as input', [task('t1', 1, { status: 'awaiting_user' })], { attempts: { t1: 1 } },
      [{ id: 'input:t1:1', kind: 'input', options: ['retry', 'skip', 'complete'] }]],
    ['a landing conflict', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'conflict' })], { attempts: { t1: 1 } },
      [{ id: 'conflict:t1:1', kind: 'conflict', options: ['resolve-conflict', 'retry', 'skip', 'complete'] }]],
    ['a landing git refused, which holds no conflict to resolve', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'conflict' })], { attempts: { t1: 1 }, unresolvable: ['t1'] },
      [{ id: 'conflict:t1:1', kind: 'conflict', options: ['retry', 'skip', 'complete'] }]],
    ['a passed task whose landing git refused, which lands its kept work once git can', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'landing-failed' })], { attempts: { t1: 1 } },
      [{ id: 'landing-failed:t1:1', kind: 'landing-failed', options: ['land', 'retry', 'skip', 'complete'] }]],
    ['a refused landing behind a dependency yet to run: landing kept work starts nothing', [task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason: 'landing-failed', dependencies: ['t1'] })], { attempts: { t2: 1 } },
      [{ id: 'landing-failed:t2:1', kind: 'landing-failed', options: ['land', 'skip', 'complete'] }]],
    ['an ops task that changed tracked files', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'files-changed', ops: true })], { attempts: { t1: 1 } },
      [{ id: 'files-changed:t1:1', kind: 'files-changed', options: ['retry', 'skip', 'complete'] }]],
    ['an ops task whose unrequested change was put back at Act', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'files-changed', ops: true, opsReverted: { files: ['src/v.ts'], patch: '/ws/.ordewell/reverted/t1-1.patch' } })], { attempts: { t1: 1 } },
      [{ id: 'files-changed:t1:1', kind: 'files-changed', options: ['move-change', 'retry', 'skip', 'complete'] }]],
    ['a usage-limit pause with no scheduled resume', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'usage-limit', ...continuable })], { attempts: { t1: 1 } },
      [{ id: 'usage-limit:t1:1', kind: 'usage-limit', options: ['resume', 'skip', 'complete'] }]],
    ['a usage-limit pause with no session to resume', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'usage-limit' })], { attempts: { t1: 1 } },
      [{ id: 'usage-limit:t1:1', kind: 'usage-limit', options: ['retry', 'skip', 'complete'] }]],
    ['a failed task, with Mark complete held back while the run could still move it', [task('t1', 1, failed)], { attempts: { t1: 2 }, run: { advancing: true } },
      [{ id: 'failed:t1:2', kind: 'failed', options: ['retry', 'skip'] }]],
    ['a failed task once the run has ended on it', [task('t1', 1, failed)], { attempts: { t1: 2 } },
      [{ id: 'failed:t1:2', kind: 'failed', options: ['retry', 'skip', 'complete'] }]],
    ['a failed task with a session to continue', [task('t1', 1, { ...failed, ...continuable })], { attempts: { t1: 1 } },
      [{ id: 'failed:t1:1', kind: 'failed', options: ['retry', 'continue', 'skip', 'complete'] }]],
    ['a failed task behind a dependency yet to run, which the seam would neither retry nor continue', [task('t1', 1), task('t2', 2, { ...failed, ...continuable, dependencies: ['t1'] })], { attempts: { t2: 1 } },
      [{ id: 'failed:t2:1', kind: 'failed', options: ['skip', 'complete'] }]],
    ['a failed ops task behind its merge gate', [task('t1', 1, { status: 'completed' }), task('t2', 2, { ...failed, ops: true, dependencies: ['t1'] })], { attempts: { t2: 1 }, unmerged: ['t1'] },
      [{ id: 'failed:t2:1', kind: 'failed', options: ['skip', 'complete'] }]],
    ['a checkpoint no runner is left to hear, behind a dependency yet to run', [task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason: 'checkpoint', dependencies: ['t1'] })], { attempts: { t2: 1 } },
      [{ id: 'checkpoint:t2:1', kind: 'checkpoint', options: ['skip', 'complete'] }]],
    ['a wait for input no runner is left to read, behind a dependency yet to run', [task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason: 'input', dependencies: ['t1'] })], { attempts: { t2: 1 } },
      [{ id: 'input:t2:1', kind: 'input', options: ['skip', 'complete'] }]],
    ['a conflict behind a dependency yet to run', [task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason: 'conflict', dependencies: ['t1'] })], { attempts: { t2: 1 } },
      [{ id: 'conflict:t2:1', kind: 'conflict', options: ['resolve-conflict', 'skip', 'complete'] }]],
    ['a conflict whose resolver nothing starts, behind a dependency yet to run', [task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason: 'conflict', dependencies: ['t1'] }), task('r', 3, { status: 'approved', dependencies: ['t1'] })], { attempts: { t2: 1 }, resolvers: { t2: 'r' }, run: { open: false } },
      [{ id: 'conflict:t2:1', kind: 'conflict', options: ['start-resolver', 'skip', 'complete'] }]],
    ['changed files behind a dependency yet to run', [task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason: 'files-changed', dependencies: ['t1'] })], { attempts: { t2: 1 } },
      [{ id: 'files-changed:t2:1', kind: 'files-changed', options: ['skip', 'complete'] }]],
    ['a pause with no session to resume, behind a dependency yet to run', [task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason: 'usage-limit', dependencies: ['t1'] })], { attempts: { t2: 1 } },
      [{ id: 'usage-limit:t2:1', kind: 'usage-limit', options: ['skip', 'complete'] }]],
    ['a pause with a session behind a dependency yet to run: a resume goes on with the attempt, which no dependency holds', [task('t1', 1), task('t2', 2, { status: 'awaiting_user', awaitingReason: 'usage-limit', dependencies: ['t1'], ...continuable })], { attempts: { t2: 1 } },
      [{ id: 'usage-limit:t2:1', kind: 'usage-limit', options: ['resume', 'skip', 'complete'] }]],
    ['a loop out of rounds', [task('c', 1, { status: 'failed', verdict: failedVerdict('failed'), loop: { body: ['b'], maxRounds: 2 }, loopRound: 2 }), task('b', 2, { status: 'skipped', dependencies: ['c'] })], { attempts: { c: 2 } },
      [{ id: 'out-of-rounds:c:2', kind: 'out-of-rounds', options: ['retry', 'skip', 'complete'] }]],
    ['a loop stopped by a skipped body task, whose check is the only thing left to list', [task('c', 1, { status: 'failed', verdict: failedVerdict('failed'), loop: { body: ['b'], maxRounds: 3 } }), task('b', 2, { status: 'skipped', dependencies: ['c'] })], { attempts: { c: 1 } },
      [{ id: 'failed:c:1', kind: 'failed', options: ['skip', 'complete'] }]],
    ['a loop stopped by a failed body task lists the body task once, not its check', [task('c', 1, { status: 'failed', verdict: failedVerdict('failed'), loop: { body: ['b'], maxRounds: 3 } }), task('b', 2, { ...failed, dependencies: ['c'] })], { attempts: { b: 1, c: 1 } },
      [{ id: 'failed:b:1', kind: 'failed', options: ['retry', 'skip', 'complete'] }]],
    ['a blocked dependent lists its cause, once', [task('t1', 1, failed), task('t2', 2, { dependencies: ['t1'] }), task('t3', 3, { dependencies: ['t2'] })], { attempts: { t1: 1 } },
      [{ id: 'failed:t1:1', kind: 'failed', options: ['retry', 'skip', 'complete'] }]],
    ['a subtask is listed as a task is', [task('t1', 1, { status: 'in_progress', subtasks: [task('s1', 1, { status: 'awaiting_user', awaitingReason: 'input' })] })], { live: ['s1'], attempts: { s1: 1 }, run: { advancing: true } },
      [{ id: 'input:s1:1', kind: 'input', options: ['reply', 'skip'] }]],
  ])('%s', (_name, tasks, setup, expected) => {
    expect(shape(listFor(tasks, setup))).toEqual(expected);
  });

  it.each<[string, Task[], Setup]>([
    ['a usage-limit pause with a scheduled resume', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'usage-limit', resumeAt: '2026-10-30T12:00:00Z' })], {}],
    ['a loop check between rounds', [task('c', 1, { status: 'failed', verdict: failedVerdict('failed'), loop: { body: ['b'], maxRounds: 3 } }), task('b', 2, { status: 'in_progress', dependencies: ['c'] })], { live: ['b'] }],
    ['a task at work', [task('t1', 1, { status: 'in_progress' })], { live: ['t1'] }],
    ['a completed task', [task('t1', 1, { status: 'completed' })], {}],
    ['a skipped task', [task('t1', 1, { status: 'skipped' })], {}],
    ['a planner approval, which times out by itself and has no task', [task('t1', 1, { status: 'in_progress' })], { live: ['t1'], approvals: [{ id: 'ap-3', createdAt: '2026-10-30T00:00:00Z', request: { kind: 'shell_command', subject: 'npm test', scope: 'npm' } }] }],
    ['a runner approval of a task the plan no longer holds', [task('t1', 1, { status: 'in_progress' })], { live: ['t1'], approvals: [runnerRequest('ap-4', 'gone')] }],
  ])('leaves out %s', (_name, tasks, setup) => {
    expect(listFor(tasks, setup)).toEqual([]);
  });
});

describe('what only a person can start', () => {
  const landed = { taskId: 't1', order: 1, title: 'Task t1' };
  const merge: RunMergeView = { waitingAtGate: false, paused: false, repos: [], landed: [landed] };
  // Pinned, not recomputed: a change of what the id is built from retells every live Merge all.
  const MERGE_ALL = 'merge-all:r1:da4b67039c7c';
  const AT_GATE = 'merge-gate:t2:0:da4b67039c7c';
  const gated: Task[] = [task('t1', 1, { status: 'completed' }), task('t2', 2, { type: 'script', commands: [['npm', 'publish']], dependencies: ['t1'] })];

  it.each<[string, Task[], Setup, ReturnType<typeof shape>]>([
    ['a task at its merge gate', gated, { unmerged: ['t1'], run: { merge: { ...merge, waitingAtGate: true }, id: 'r1' } },
      [{ id: AT_GATE, kind: 'merge-gate', options: ['merge-all', 'force-start'] }]],
    ['a gate whose automatic merge waits for an ops task in the checkout', gated, { unmerged: ['t1'], run: { autoMerges: true, opsInCheckout: ['#3 "Deploy"'], merge: { ...merge, waitingAtGate: true }, id: 'r1' } },
      [{ id: AT_GATE, kind: 'merge-gate', options: ['merge-all', 'force-start'] }]],
    ['a user task at its merge gate', [task('t1', 1, { status: 'completed' }), task('t2', 2, { type: 'user', dependencies: ['t1'] })], { unmerged: ['t1'], run: { merge: { ...merge, waitingAtGate: true }, id: 'r1' } },
      [{ id: AT_GATE, kind: 'merge-gate', options: ['merge-all', 'complete'] }]],
    ['a user task done by hand', [task('t1', 1, { type: 'user' })], {},
      [{ id: 'by-hand:t1:0', kind: 'by-hand', options: ['complete'] }]],
    ['a user task added since the approval, which needs none', [task('t1', 1, { type: 'user' })], { added: ['t1'] },
      [{ id: 'by-hand:t1:0', kind: 'by-hand', options: ['complete'] }]],
    ['a task added since the user approved the plan', [task('t1', 1)], { added: ['t1'] },
      [{ id: 'unapproved:t1:0', kind: 'unapproved', options: ['run'] }]],
    ['a task on hold', [task('t1', 1)], { onHold: { t1: 'cancelled; retry or force start to run it again' } },
      [{ id: 'on-hold:t1:0', kind: 'on-hold', options: ['retry', 'force-start'] }]],
    ['a task on hold through a planner turn, whose start hold decides nothing here', [task('t1', 1)], { onHold: { t1: 'cancelled; retry or force start to run it again' }, startsHeld: true },
      [{ id: 'on-hold:t1:0', kind: 'on-hold', options: ['retry', 'force-start'] }]],
    ['a task at its merge gate through a planner turn', gated, { unmerged: ['t1'], startsHeld: true, run: { merge: { ...merge, waitingAtGate: true }, id: 'r1' } },
      [{ id: AT_GATE, kind: 'merge-gate', options: ['merge-all', 'force-start'] }]],
    ['a user task on hold, which no runner starts', [task('t1', 1, { type: 'user' })], { onHold: { t1: 'marked not done; retry or force start to run it again' } },
      [{ id: 'on-hold:t1:0', kind: 'on-hold', options: ['complete'] }]],
    ['a reverted task behind a dependency, which the seam would not retry yet', [task('t1', 1), task('t2', 2, { dependencies: ['t1'], reverted: true })], { onHold: { t1: 'stopped', t2: 'reverted; retry or force start to run it again' } },
      [{ id: 'on-hold:t1:0', kind: 'on-hold', options: ['retry', 'force-start'] }, { id: 'on-hold:t2:0', kind: 'on-hold', options: ['force-start'] }]],
    ['a reverted task behind a failed dependency', [task('t1', 1, { status: 'failed' }), task('t2', 2, { dependencies: ['t1'], reverted: true })], { attempts: { t1: 1 }, onHold: { t2: 'reverted; retry or force start to run it again' } },
      [{ id: 'failed:t1:1', kind: 'failed', options: ['retry', 'skip', 'complete'] }, { id: 'on-hold:t2:0', kind: 'on-hold', options: ['force-start'] }]],
    ['a task with nothing to run', [task('t1', 1, { prompt: undefined })], {},
      [{ id: 'no-prompt:t1:0', kind: 'no-prompt', options: ['skip'] }]],
    ['landed work with nothing left to move it', [task('t1', 1, { status: 'completed' })], { run: { open: false, merge, id: 'r1' } },
      [{ id: MERGE_ALL, kind: 'merge-all', options: ['merge-all'] }]],
    ['a merge owed beside a failure the run ended on', [task('t1', 1, { status: 'completed' }), task('t2', 2, { status: 'failed' })], { attempts: { t2: 1 }, run: { merge, id: 'r1' } },
      [{ id: 'failed:t2:1', kind: 'failed', options: ['retry', 'skip', 'complete'] }, { id: MERGE_ALL, kind: 'merge-all', options: ['merge-all'] }]],
    ['a run a dirty checkout turned away, first', [task('t1', 1, { status: 'failed' })], { attempts: { t1: 1 }, run: { blocked: { start: 4, repos: ['.'] }, advancing: true } },
      [{ id: 'blocked-run:4', kind: 'blocked-run', options: ['stash', 'run-without-isolation'] }, { id: 'failed:t1:1', kind: 'failed', options: ['retry', 'skip'] }]],
  ])('%s', (_name, tasks, setup, expected) => {
    expect(shape(listFor(tasks, setup))).toEqual(expected);
  });

  it.each<[string, Task[], Setup]>([
    ['a task ready to start', [task('t1', 1)], {}],
    ['a task waiting on a dependency still at work', [task('t1', 1, { status: 'in_progress' }), task('t2', 2, { dependencies: ['t1'] })], { live: ['t1'] }],
    ['a user task waiting on a dependency still at work', [task('t1', 1, { status: 'in_progress' }), task('t2', 2, { type: 'user', dependencies: ['t1'] })], { live: ['t1'] }],
    ['a task added since the approval, its dependency still at work', [task('t1', 1, { status: 'in_progress' }), task('t2', 2, { dependencies: ['t1'] })], { live: ['t1'], added: ['t2'] }],
    ['a held task, its dependency still at work', [task('t1', 1, { status: 'in_progress' }), task('t2', 2, { dependencies: ['t1'] })], { live: ['t1'], onHold: { t2: 'cancelled' } }],
    ['a body task waiting for its check', [task('c', 1, { status: 'in_progress', loop: { body: ['b'], maxRounds: 3 } }), task('b', 2, { dependencies: ['c'] })], { live: ['c'] }],
    ['a force start queued behind its dependency', [task('t1', 1, { status: 'in_progress' }), task('t2', 2, { dependencies: ['t1'] })], { live: ['t1'], queued: ['t2'] }],
    ['a gate that merges by itself', gated, { unmerged: ['t1'], run: { autoMerges: true, id: 'r1' } }],
    ['a task held back by a planner turn', [task('t1', 1, { type: 'script', commands: [['ls']] })], { startsHeld: true }],
    ['an ops task behind a Merge all under way', [task('t1', 1, { type: 'script', commands: [['ls']] })], { merging: true }],
    ['a task on a runner that waits on its reset', [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'usage-limit', resumeAt: '2026-10-30T12:00:00Z' }), task('t2', 2)], {}],
    ['a task nobody approved, in a run a lone start opened', [task('t1', 1)], { added: [] }],
    ['landed work while the run still moves', [task('t1', 1, { status: 'completed' }), task('t2', 2, { status: 'in_progress' })], { live: ['t2'], run: { advancing: true, merge, id: 'r1' } }],
    ['landed work a Merge all is already merging', [task('t1', 1, { status: 'completed' })], { run: { merging: true, merge, id: 'r1' } }],
    ['landed work the run\'s close is about to merge by itself', [task('t1', 1, { status: 'completed' })], { run: { open: false, mergesAtClose: true, merge, id: 'r1' } }],
    ['a user task with no run open', [task('t1', 1, { type: 'user' })], { run: { open: false } }],
    ['a merge gate with no run open', gated, { unmerged: ['t1'], run: { open: false } }],
    ['a task on hold with no run open', [task('t1', 1)], { onHold: { t1: 'cancelled' }, run: { open: false } }],
  ])('leaves out %s', (_name, tasks, setup) => {
    expect(listFor(tasks, setup)).toEqual([]);
  });

  it('names a gate\'s unmerged work, and asks before a start goes past it', () => {
    const [only] = listFor(gated, { unmerged: ['t1'], run: { id: 'r1' } });
    expect(only.reason).toBe('Waits for Merge all: the work of #1 is not merged into your branch yet.');
    expect(only.options.find((o) => o.id === 'force-start')?.confirm).toBe('It waits for Merge all: the work of #1 is not merged into your branch yet, so it would act without it. Starting it now is kept on the task.');
  });

  it('says what an automatic merge that stopped for the user needs from them, and that it tries again by itself', () => {
    const stop = { outcome: 'conflict' as const, repo: 'web', files: ['a.ts', 'b.ts'] };
    const [only] = listFor(gated, { unmerged: ['t1'], run: { id: 'r1', mergeWait: { stop, byItself: false, blocked: [], nextLookAt: 0 } } });
    expect(only.reason).toBe('Waits for Merge all: the work of #1 is not merged into your branch yet. Automatic merging stopped: merging into web conflicts in a.ts, b.ts: merge it with git and resolve the conflict, or change your branch so it no longer conflicts. Ordewell tries again by itself once your checked-out branch moves in web, or when you use Merge all.');
  });

  it('asks nothing for a conflict an agent repairs', () => {
    const stop = { outcome: 'conflict' as const, repo: '.', files: ['a.ts'], repairedBy: { taskId: 't9', title: 'Resolve conflicts with main' } };
    const [only] = listFor(gated, { unmerged: ['t1'], run: { id: 'r1', mergeWait: { stop, byItself: false, blocked: [], nextLookAt: 0 } } });
    expect(only.reason).toBe('Waits for Merge all: the work of #1 is not merged into your branch yet. It met a conflict, which "Resolve conflicts with main" repairs: it merges by itself once that has landed.');
  });

  it('says what a stopped automatic merge waits out in the user\'s checkout', () => {
    const blocked = [{ repo: '.', reason: 'uncommitted-changes' as const, files: ['x'] }];
    const [only] = listFor(gated, { unmerged: ['t1'], run: { id: 'r1', mergeWait: { stop: { outcome: 'blocked', blocked }, byItself: true, blocked, nextLookAt: 0 } } });
    expect(only.reason).toBe('Waits for Merge all: the work of #1 is not merged into your branch yet. It is held back because your checkout has uncommitted changes to x; Ordewell looks again by itself and merges once that clears.');
  });

  it('carries what the user\'s checkout holds the merge back with, on the gate and on Merge all, so a surface can offer to clear it', () => {
    const blocked = [{ repo: 'web', reason: 'uncommitted-changes' as const, files: ['a.ts'] }, { repo: 'api', reason: 'index-locked' as const, files: [] }];
    const mergeWait = { stop: { outcome: 'blocked' as const, blocked }, byItself: true, blocked, nextLookAt: 0 };
    const [gate] = listFor(gated, { unmerged: ['t1'], run: { id: 'r1', mergeWait } });
    const [all] = listFor([task('t1', 1, { status: 'completed' })], { run: { open: false, merge, id: 'r1', mergeWait } });
    expect(gate.heldBy).toEqual(blocked);
    expect(all.heldBy).toEqual(blocked);
  });

  it('carries no blocks for a stop that waits for the user, nor while nothing holds the merge', () => {
    const stop = { outcome: 'conflict' as const, repo: 'web', files: ['a.ts'] };
    expect(listFor(gated, { unmerged: ['t1'], run: { id: 'r1', mergeWait: { stop, byItself: false, blocked: [], nextLookAt: 0 } } })[0]).not.toHaveProperty('heldBy');
    expect(listFor(gated, { unmerged: ['t1'], run: { id: 'r1' } })[0]).not.toHaveProperty('heldBy');
  });

  it('names a Merge all by what it would merge, so work landing later is another wait', () => {
    const done = [task('t1', 1, { status: 'completed' }), task('t2', 2, { status: 'completed' })];
    const idOf = (taskIds: string[], attempts: Record<string, number>, id = 'r1') =>
      listFor(done, { attempts, run: { open: false, id, merge: { ...merge, landed: taskIds.map((taskId, order) => ({ taskId, order, title: taskId })) } } })[0].id;
    const first = idOf(['t1'], { t1: 1 });

    expect(idOf(['t1'], { t1: 1, t2: 1 })).toBe(first);
    expect(idOf(['t2'], { t1: 1, t2: 1 })).not.toBe(first);
    expect(idOf(['t1', 't2'], { t1: 1, t2: 1 })).not.toBe(first);
    expect(idOf(['t1'], { t1: 2 })).not.toBe(first);
    expect(idOf(['t1'], { t1: 1 }, 'r2')).not.toBe(first);
  });

  it('holds no task on a run\'s own wait', () => {
    expect(listFor([task('t1', 1, { status: 'completed' })], { run: { open: false, merge, id: 'r1' } })).toEqual([{
      id: MERGE_ALL,
      kind: 'merge-all',
      reason: 'The run\'s landed work waits for Merge all: #1.',
      options: [{ id: 'merge-all', label: 'Merge all' }],
      // The handoff noted no branch here: the guide names the one checked out.
      guide: {
        brief: true,
        why: 'The work of 1 task is not in the branch you have checked out yet.',
        recommended: { option: 'merge-all', reason: 'Look over the changes first.' },
        effects: { 'merge-all': 'Merges the run\'s work into the branch you have checked out: all of it, or none.' },
        afterwards: { byItself: false, text: 'Merging starts nothing new.' },
      },
    }]);
  });

  it('asks before a Merge all beside a running ops task, after what it would carry past its check (ADR-0020)', () => {
    const [only] = listFor([task('t1', 1, { status: 'completed' })], { run: { open: false, merge, id: 'r1', mergeHold: ['#2 "Check"'], opsInCheckout: ['#3 "Deploy"'] } });
    expect(only.options).toEqual([{
      id: 'merge-all',
      label: 'Merge all',
      confirm: 'This merges work no check has passed: #2 "Check" has not. Ops task #3 "Deploy" is running in your checkout. Merge all rewrites files there that it may be reading, building or committing: merge beside it only if it works outside your checkout.',
    }]);
  });
});

describe('a conflict with a resolver out to it (ADR-0015)', () => {
  const conflicted = () => task('t1', 1, { status: 'awaiting_user', awaitingReason: 'conflict' });
  const closed = { open: false };

  it('leaves the conflict out while the resolver works on it, a scheduler will start it, or it is queued', () => {
    const resolvers = { t1: 'r1' };
    expect(listFor([conflicted(), task('r1', 2, { status: 'in_progress' })], { resolvers, live: ['r1'], run: closed })).toEqual([]);
    expect(listFor([conflicted(), task('r1', 2, { status: 'approved' })], { resolvers })).toEqual([]);
    expect(listFor([conflicted(), task('r1', 2, { status: 'approved' })], { resolvers, startsAlone: ['r1'], run: closed })).toEqual([]);
  });

  it('lists the resolver in its place once it is the wait, and the same wait only once', () => {
    const failed = task('r1', 2, { status: 'failed', verdict: { outcome: 'fail', reason: 'no', checks: [], decidedAt: '' } });
    expect(shape(listFor([conflicted(), failed], { resolvers: { t1: 'r1' } })).map((e) => [e.kind, e.id])).toEqual([['failed', 'failed:r1:0']]);
    expect(shape(listFor([conflicted(), task('r1', 2)], { resolvers: { t1: 'r1' }, onHold: { r1: 'stopped' } })).map((e) => e.kind)).toEqual(['on-hold']);
  });

  it('offers to start a resolver nothing will start, and never a second one', () => {
    const [listed] = listFor([conflicted(), task('r1', 2, { status: 'approved' })], { resolvers: { t1: 'r1' }, run: closed });

    expect(listed).toMatchObject({ kind: 'conflict', resolver: 'r1', task: { id: 't1' } });
    expect(listed.options.map((o) => o.id)).toEqual(['start-resolver', 'retry', 'skip', 'complete']);
    expect(escalationAct(listed, 'start-resolver')).toEqual({ kind: 'command', command: { command: 'run_task', task: 'r1' } });
  });
});

describe('an escalation\'s other fields', () => {
  it('names its task, attempt, approval and reason, and has no deadline or default', () => {
    const [only] = listFor([task('t1', 1, { status: 'in_progress' })], { live: ['t1'], attempts: { t1: 2 }, approvals: [runnerRequest('ap-1', 't1')] });
    expect(only).toEqual({
      id: 'approval:t1:2:ap-1',
      kind: 'approval',
      task: { id: 't1', ref: '#1', title: 'Task t1' },
      attempt: 2,
      approval: 'ap-1',
      reason: 'Its runner asks: rm -rf build',
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny', note: 'optional' },
      ],
      guide: {
        brief: true,
        why: 'Its runner asks for your permission.',
        recommended: { option: null, reason: 'Only you can tell whether it is safe.' },
        effects: {
          allow: 'Lets its runner do this once.',
          deny: 'Refuses it, and the task goes on without it.',
        },
        afterwards: { byItself: true, text: 'The run then carries on by itself.' },
      },
    });
  });

  it('carries the whole checkpoint question as its reason', () => {
    const [only] = listFor([task('t1', 1, { status: 'awaiting_user', awaitingReason: 'checkpoint' })], { live: ['t1'], checkpoints: { t1: 'Ship it?' }, run: { advancing: true } });
    expect(only.reason).toBe('Checkpoint: Ship it?');
  });

  it('names the error a wait for input follows when its turn failed (ADR-0018 E1)', () => {
    const waiting = task('t1', 1, { status: 'awaiting_user', awaitingReason: 'input' });
    const [failed] = listFor([waiting], { live: ['t1'], turnFailures: { t1: 'API Error: 502 Bad Gateway' }, run: { advancing: true } });
    expect(failed.reason).toBe('Waiting for your input. Its turn failed: API Error: 502 Bad Gateway');
    const [plain] = listFor([waiting], { live: ['t1'], run: { advancing: true } });
    expect(plain.reason).toBe('Waiting for your input.');
  });

  it('holds what a runner that waits for a reply asks, in a field of its own beside the sentence an older surface shows', () => {
    const waiting = task('t1', 1, { status: 'awaiting_user', awaitingReason: 'input' });
    const [asks] = listFor([waiting], { live: ['t1'], said: { t1: 'Postgres or SQLite?' }, run: { advancing: true } });
    expect(asks).toMatchObject({ reason: 'Waiting for your input.', question: { ask: 'Postgres or SQLite?' }, guide: { why: 'It waits for your reply.' } });
    const [failed] = listFor([waiting], { live: ['t1'], said: { t1: 'Postgres or SQLite?' }, turnFailures: { t1: '502 Bad Gateway' }, run: { advancing: true } });
    expect(failed).not.toHaveProperty('question');
    const [gone] = listFor([waiting], { said: { t1: 'Postgres or SQLite?' }, run: { advancing: true } });
    expect(gone).not.toHaveProperty('question');
  });

  it('holds the first step of a task that is the person\'s own, on hold or not, where it says more than the title', () => {
    const mine = (over: Partial<Task> = {}) => task('t1', 1, { type: 'user', userSteps: [{ order: 1, instruction: 'Open the console', completed: false }, { order: 2, instruction: 'Copy the key', completed: false }], ...over });
    const question = { ask: 'Open the console', whole: '1. Open the console\n2. Copy the key' };
    const [own] = listFor([mine()]);
    expect(own).toMatchObject({ kind: 'by-hand', reason: 'A manual task: it is yours to do, and to mark complete.', question });
    expect(own.guide?.why).toBe('This task is yours to do.');
    expect(listFor([mine()], { onHold: { t1: 'you stopped it' } })[0]).toMatchObject({ kind: 'on-hold', question });
    expect(listFor([mine({ title: 'Open the console', userSteps: [{ order: 1, instruction: 'Open the console', completed: false }] })])[0]).not.toHaveProperty('question');
  });

  it('redacts a key the turn error carries, as any text a runner wrote', () => {
    const key = 'sk-ant-api03-' + 'A1b2C3d4E5'.repeat(9) + '-AAAAAA';
    const waiting = task('t1', 1, { status: 'awaiting_user', awaitingReason: 'input' });
    const [failed] = listFor([waiting], { live: ['t1'], turnFailures: { t1: `API Error: 401 invalid x-api-key ${key}` }, run: { advancing: true } });
    expect(redactAgentText(`x ${key}`)).not.toContain(key);
    expect(failed.reason).not.toContain(key);
  });

  it('asks before an AI task is marked complete, and not before a manual one is', () => {
    const [ai] = listFor([task('t1', 1, { status: 'awaiting_user', awaitingReason: 'files-changed', ops: true })]);
    expect(ai.options.find((o) => o.id === 'complete')?.confirm).toMatch(/^Mark task #1 "Task t1" complete\? You vouch/);
    const [manual] = listFor([task('t1', 1, { type: 'user' })]);
    expect(manual.options.find((o) => o.id === 'complete')?.confirm).toBeUndefined();
  });
});

describe('what an id names', () => {
  const ids = (tasks: Task[], setup: Setup = {}) => listFor(tasks, setup).map((e) => e.id);
  const waiting = (over: Partial<Task> = {}) => [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'input', ...over })];

  it('adds the waits the attempt has ended, and nothing for its first', () => {
    expect(ids(waiting(), { attempts: { t1: 1 } })).toEqual(['input:t1:1']);
    expect(ids(waiting({ waitsEnded: 2 }), { attempts: { t1: 1 } })).toEqual(['input:t1:1:2']);
  });

  it('adds them to a wait with no attempt, and a task waiting for approval again', () => {
    expect(ids([task('t1', 1, { type: 'user', waitsEnded: 2 })])).toEqual(['by-hand:t1:0:2']);
    expect(ids([task('t1', 1, { waitsEnded: 1 })], { added: ['t1'] })).toEqual(['unapproved:t1:0:1']);
  });

  it('names what a merge gate waits to have merged, so another gate is another wait', () => {
    const gated = [task('t1', 1, { status: 'completed' }), task('t2', 2, { type: 'script', commands: [['npm', 'publish']], dependencies: ['t1'] })];
    const merge: RunMergeView = { waitingAtGate: true, paused: false, repos: [], landed: [{ taskId: 't1', order: 1, title: 'Task t1' }] };
    const first = ids(gated, { unmerged: ['t1'], attempts: { t1: 1 }, run: { merge, id: 'r1' } });
    const retried = ids(gated, { unmerged: ['t1'], attempts: { t1: 2 }, run: { merge, id: 'r1' } });

    expect(first).toEqual(['merge-gate:t2:0:4db5deff3c79']);
    expect(retried).toEqual(['merge-gate:t2:0:19bbd5473f96']);
  });

  it('keeps the attempt alone in naming a run\'s own waits', () => {
    expect(ids([], { run: { blocked: { start: 3, repos: ['.'] } } })).toEqual(['blocked-run:3']);
  });

  it('offers the last commit on a blocked run that can start from it, and says no more than that there are changes', () => {
    const [entry] = listFor([], { run: { blocked: { start: 1, repos: ['web', 'api'], fromLastCommit: true } } });
    expect(entry?.options).toEqual([
      { id: 'stash', label: 'Stash and continue' },
      { id: 'from-last-commit', label: 'Start from my last commit' },
      { id: 'run-without-isolation', label: 'Run without isolation' },
    ]);
    expect(entry?.reason).toBe('You have uncommitted changes in web, api.');
    expect(entry?.guide?.effects['from-last-commit']).toBe('Your edits stay as they are, and the agents do not see them.');
    // What is advised is as it was.
    expect(entry?.guide?.recommended.option).toBe('stash');
  });

  it('names the dirty repositories of a blocked run, for the card to list their changes (ADR-0062 G9)', () => {
    const [single] = listFor([], { run: { blocked: { start: 1, repos: ['.'] } } });
    expect(single).toMatchObject({ repos: ['.'], reason: 'Tracked files have uncommitted changes, so tasks cannot run in isolated worktrees.' });
    const [group] = listFor([], { run: { blocked: { start: 2, repos: ['web', 'api'] } } });
    expect(group).toMatchObject({ repos: ['web', 'api'], reason: 'Tracked files have uncommitted changes in web, api, so tasks cannot run in isolated worktrees.' });
  });
});

describe('a planner reply to a wake-up that waits on the user (ADR-0053, ADR-0029)', () => {
  const at = '2026-11-14T10:00:00.000Z';
  const closed = { open: false, plannerWaits: at };

  it('is the run\'s own wait once nothing is left to run, answered in the conversation', () => {
    const [entry, ...rest] = listFor([task('t1', 1, { status: 'completed' })], { run: closed });
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ id: `planner:${at}`, kind: 'planner', options: [] });
    expect(entry.task).toBeUndefined();
    expect(entry.reason).toContain('Reply to the planner');
  });

  it('is listed beside a failed task, which a run that ended on it leaves open', () => {
    expect(shape(listFor([task('t1', 1, { status: 'completed' })], { run: { open: true, plannerWaits: at } })).map((e) => e.kind)).toEqual(['planner']);
  });

  it('comes after the work waiting to be merged', () => {
    const merge: RunMergeView = { waitingAtGate: false, paused: false, repos: [], landed: [{ taskId: 't1', order: 1, title: 'Task t1' }] };
    expect(shape(listFor([task('t1', 1, { status: 'completed' })], { attempts: { t1: 1 }, run: { ...closed, merge, id: 'r1' } })).map((e) => e.kind))
      .toEqual(['merge-all', 'planner']);
  });

  it.each<[string, Partial<EscalationRun>]>([
    ['while something moves a task on unasked', { open: false, advancing: true, plannerWaits: at }],
    ['when no reply waits', { open: false }],
  ])('is left out %s', (_name, run) => {
    expect(listFor([task('t1', 1, { status: 'completed' })], { run })).toEqual([]);
  });
});

describe('a task its runner started in another mode (ADR-0018 B2)', () => {
  const refusal = { runner: 'claude-code', runnerLabel: 'Claude Code', asked: { mode: 'auto', label: 'Auto' }, offered: { mode: 'default', label: 'Ask before edits' } };
  const refused = (over: Partial<Task> = {}) => task('t1', 1, {
    assignedRunner: 'claude-code', taskMode: 'auto', status: 'failed',
    verdict: { outcome: 'fail', reason: 'Claude Code started in Ask before edits mode, not Auto.', checks: [], decidedAt: '2026-11-21T00:00:00Z', modeRefusal: refusal },
    ...over,
  });
  const alike = (id: string, order: number) => task(id, order, { assignedRunner: 'claude-code', taskMode: 'auto' });
  const hold = 'Claude Code did not start #1 in Auto mode, so this task would fail the same way: switch it to Ask before edits, or retry it';

  it('offers the mode the runner started in first, as the user\'s own switch, beside a plain retry', () => {
    const [entry] = listFor([refused()], { attempts: { t1: 1 } });

    expect(entry).toMatchObject({ kind: 'failed', reason: 'Claude Code started in Ask before edits mode, not Auto.' });
    expect(entry.options.map((o) => [o.id, o.label])).toEqual([
      ['switch-mode', 'Use Ask before edits and retry'],
      ['retry', 'Retry'],
      ['skip', 'Skip'],
      ['complete', 'Mark complete'],
    ]);
  });

  it('lists the tasks held behind it once, in its own entry, and its switch takes them along', () => {
    const list = listFor([refused(), alike('t2', 2), alike('t3', 3), task('t4', 4, { assignedRunner: 'claude-code', taskMode: 'auto' })], {
      attempts: { t1: 1 }, onHold: { t2: hold, t3: hold, t4: 'reverted; retry or force start to run it again' },
    });

    expect(list.map((e) => [e.kind, e.task?.id])).toEqual([['failed', 't1'], ['on-hold', 't4']]);
    expect(list[0].reason).toBe('Claude Code started in Ask before edits mode, not Auto. #2 and #3 use Auto on Claude Code too, and wait on hold.');
    expect(list[0].options[0]).toEqual({ id: 'switch-mode', label: 'Use Ask before edits for all 3 and retry' });
  });

  it('offers no switch when the runner started in no mode the task may take', () => {
    const noOffer = { runner: refusal.runner, runnerLabel: refusal.runnerLabel, asked: refusal.asked };
    const [entry] = listFor([refused({ verdict: { outcome: 'fail', reason: 'r', checks: [], decidedAt: '2026-11-21T00:00:00Z', modeRefusal: noOffer } })], { attempts: { t1: 1 } });

    expect(entry.options.map((o) => o.id)).not.toContain('switch-mode');
  });

  it('comes to switching the mode, a Session operation of the user\'s alone', () => {
    const [entry] = listFor([refused()], { attempts: { t1: 1 } });

    expect(escalationAct(entry, 'switch-mode')).toEqual({ kind: 'switch-mode', task: 't1' });
  });
});
