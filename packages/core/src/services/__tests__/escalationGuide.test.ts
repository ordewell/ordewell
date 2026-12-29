import { describe, expect, it } from 'vitest';
import { escalations, type Escalation, type EscalationInput, type EscalationKind, type EscalationRun } from '../escalations';
import { planStartWaits } from '../readiness';
import { createTask, type Task } from '../../models/Task';
import type { PendingApproval } from '../PendingApprovals';
import type { RunMergeView } from '../SessionMessage';

// Spread over the result: createTask keeps only what a new task can have, and these are tasks mid-run.
const task = (id: string, order: number, over: Partial<Task> = {}): Task =>
  ({ ...createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, status: 'approved', ...over }), ...over });

const OPEN: EscalationRun = { open: true, advancing: false, merging: false, autoMerges: false, mergesAtClose: false, merge: null, mergeHold: [], opsInCheckout: [], id: null, blocked: null };
const CLOSED: Partial<EscalationRun> = { open: false };

const failedVerdict: Task['verdict'] = { outcome: 'fail', reason: 'it did not hold', checks: [], decidedAt: '2026-10-30T00:00:00Z', reported: 'failed' };
const continuable: Partial<Task> = { runnerSessionId: 'sess-1', runnerSessionOwner: 'claude-code', assignedRunner: 'claude-code' };

const merge: RunMergeView = {
  waitingAtGate: false,
  paused: false,
  repos: [{ path: '.', integrationBranch: 'ordewell/r1/integration', baseRef: 'abc', baseBranch: 'feature/login', landed: [] }],
  landed: [{ taskId: 't1', order: 1, title: 'Task t1' }],
};

interface Setup {
  run?: Partial<EscalationRun>;
  approvals?: PendingApproval[];
  live?: string[];
  checkpoints?: Record<string, string>;
  added?: string[];
  onHold?: Record<string, string>;
  unmerged?: string[];
  resolvers?: Record<string, string>;
  carried?: string[];
  /** Outside the approval record, though not added since the run: what a carried loop or a delegated task's check starts. */
  notApproved?: string[];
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
    approved: (id) => ![...setup.added ?? [], ...setup.notApproved ?? []].includes(id),
    runs: { openTaskState: () => undefined, awaitsMerge: (id) => unmerged.has(id) },
    merging: false,
    startsHeld: false,
    completing: new Set(),
    queued: new Set(),
    conflictResolver: (id) => setup.resolvers?.[id],
  });
  const input: EscalationInput = {
    tasks,
    waits,
    approvals: setup.approvals ?? [],
    attempt: (t) => (t.status === 'pending' || t.status === 'approved' ? 0 : 1),
    live: (id) => (setup.live ?? []).includes(id),
    checkpoint: (id) => setup.checkpoints?.[id],
    turnFailure: () => undefined,
    waitsForApproval: (id) => (setup.added ?? []).includes(id),
    startQueued: () => false,
    resolvable: () => true,
    holdReason: (id) => onHold.get(id),
    loopRunsOn: () => true,
    carried: (id) => (setup.carried ?? []).includes(id),
    run: { ...OPEN, ...setup.run },
  };
  return escalations(input);
}

const awaiting = (reason: Task['awaitingReason'], over: Partial<Task> = {}): Task => task('t1', 1, { status: 'awaiting_user', awaitingReason: reason, ...over });
const gated: Task[] = [task('t1', 1, { status: 'completed' }), task('t2', 2, { title: 'Publish', type: 'script', commands: [['npm', 'publish']], dependencies: ['t1'] })];

/** One representative wait of every kind, each with the task or run it needs. */
const EVERY_KIND: Record<EscalationKind, [Task[], Setup]> = {
  approval: [[task('t1', 1, { status: 'in_progress' })], { live: ['t1'], approvals: [{ id: 'ap-1', createdAt: '2026-10-30T00:00:00Z', request: { kind: 'runner_tool', subject: 'rm -rf build', scope: 'rm', taskId: 't1' } }] }],
  checkpoint: [[awaiting('checkpoint')], { live: ['t1'], checkpoints: { t1: 'Ship it?' } }],
  input: [[awaiting('input')], { live: ['t1'] }],
  conflict: [[awaiting('conflict')], {}],
  'landing-failed': [[awaiting('landing-failed')], {}],
  'files-changed': [[awaiting('files-changed', { ops: true })], {}],
  'usage-limit': [[awaiting('usage-limit', continuable)], {}],
  failed: [[task('t1', 1, { status: 'failed', verdict: failedVerdict })], {}],
  'out-of-rounds': [[task('c', 1, { status: 'failed', verdict: failedVerdict, loop: { body: ['b'], maxRounds: 2 }, loopRound: 2 }), task('b', 2, { status: 'skipped', dependencies: ['c'] })], {}],
  'merge-gate': [gated, { unmerged: ['t1'], run: { merge: { ...merge, waitingAtGate: true }, id: 'r1' } }],
  unapproved: [[task('t1', 1)], { added: ['t1'] }],
  'on-hold': [[task('t1', 1)], { onHold: { t1: 'cancelled; retry or force start to run it again' } }],
  'no-prompt': [[task('t1', 1, { prompt: undefined })], {}],
  'by-hand': [[task('t1', 1, { type: 'user', title: 'Rotate the API key' }), task('t2', 2, { dependencies: ['t1'] })], {}],
  'merge-all': [[task('t1', 1, { status: 'completed' })], { run: { ...CLOSED, merge, id: 'r1' } }],
  'blocked-run': [[], { run: { blocked: { start: 1, repos: ['.'], fromLastCommit: true } } }],
  planner: [[], { run: { ...CLOSED, plannerWaits: '2026-10-30T00:00:00Z' } }],
};

const KINDS = Object.keys(EVERY_KIND) as EscalationKind[];

function entryOf(kind: EscalationKind, run: Partial<EscalationRun> = {}): Escalation {
  const [tasks, setup] = EVERY_KIND[kind];
  const found = listFor(tasks, { ...setup, run: { ...setup.run, ...run } }).find((e) => e.kind === kind);
  if (!found) throw new Error(`no ${kind} escalation`);
  return found;
}

describe('the guide on every escalation (#505)', () => {
  it.each(KINDS)('says in plain words why a %s wait stopped', (kind) => {
    expect(entryOf(kind).guide?.why).toMatch(/\w/);
  });

  it.each(KINDS)('says what each option of a %s wait does, and nothing it does not offer', (kind) => {
    const { options, guide } = entryOf(kind);
    expect(Object.keys(guide?.effects ?? {}).sort()).toEqual(options.map((o) => o.id).sort());
    for (const option of options) expect(guide?.effects[option.id]).toMatch(/\w/);
  });

  it.each(KINDS)('recommends one of the options a %s wait offers, or none and says why', (kind) => {
    const { options, guide } = entryOf(kind);
    expect(guide?.recommended.reason).toMatch(/\w/);
    if (guide?.recommended.option !== null) expect(options.map((o) => o.id)).toContain(guide?.recommended.option);
  });

  it.each<[EscalationKind, string | null]>([
    ['approval', null],
    ['checkpoint', null],
    ['input', 'reply'],
    ['landing-failed', 'land'],
    ['merge-gate', 'merge-all'],
    ['unapproved', 'run'],
    ['by-hand', null],
    ['merge-all', 'merge-all'],
    ['blocked-run', 'from-last-commit'],
    ['planner', null],
  ])('recommends for a %s wait: %s', (kind, option) => {
    expect(entryOf(kind).guide?.recommended.option).toBe(option);
  });

  it.each<[EscalationKind, string]>([
    ['conflict', 'Its work could not land: it conflicts with what landed before it.'],
    ['landing-failed', 'It passed, but git refused to land its work, which is kept. Fix what git said, then land it.'],
    ['files-changed', 'It changed files it was not asked to touch.'],
    ['usage-limit', 'Paused on its runner\'s usage limit, with no resume scheduled.'],
    ['failed', 'it did not hold'],
    ['out-of-rounds', 'Its loop ran out of rounds: it failed round 2 of 2.'],
    ['merge-gate', 'It needs the work of #1, not yet in your branch feature/login.'],
    ['unapproved', 'It was added after you ran the plan.'],
    ['on-hold', 'On hold: cancelled; retry or force start to run it again'],
    ['no-prompt', 'It has no prompt, so there is nothing to run.'],
    ['by-hand', 'This task is yours to do. 1 task waits on it.'],
    ['merge-all', 'The work of 1 task is not in your branch feature/login yet.'],
    ['blocked-run', 'You have uncommitted changes, so the run did not start.'],
    ['planner', 'Reply to the planner in the chat.'],
  ])('says a %s wait in one line: %s', (kind, line) => {
    expect(entryOf(kind).guide?.why).toBe(line);
  });

  it('says each effect, each reason and what happens next in one sentence', () => {
    for (const kind of KINDS) {
      const { recommended, effects, afterwards } = entryOf(kind).guide!;
      for (const text of [...Object.values(effects), recommended.reason, afterwards.text]) expect(text.match(/[.!?](\s|$)/g), `${kind}: ${text}`).toHaveLength(1);
    }
  });

  it('writes no em dash anywhere', () => {
    for (const kind of KINDS) expect(JSON.stringify(entryOf(kind).guide)).not.toMatch(/\u2014/);
  });
});

describe('what a failure says', () => {
  const failure = (reason: string, over: Partial<Task> = {}) => task('t1', 1, { status: 'failed', verdict: { ...failedVerdict, reason } as Task['verdict'], ...over });

  it('takes the first sentence of the reason, and leaves the output to the details', () => {
    const [entry] = listFor([failure('The script failed: it exited with code 1.\n\nThe end of its error output:\nrun 5 not green.\n\nAll of its output is in /logs/5.output.txt')]);
    expect(entry.guide?.why).toBe('The script failed: it exited with code 1.');
    expect(entry.reason).toContain('/logs/5.output.txt');
  });

  it('keeps a file name and a version whole, and cuts a reason with no sentence in it', () => {
    expect(listFor([failure('Node 20.1 cannot read src/app.ts here. More.')])[0].guide?.why).toBe('Node 20.1 cannot read src/app.ts here.');
    const [long] = listFor([failure('word '.repeat(80))]);
    expect(long.guide!.why.length).toBeLessThanOrEqual(141);
    expect(long.guide!.why).toMatch(/…$/);
  });

  it('says others wait only when some do, and counts every one behind it', () => {
    const chain = [failure('It broke.'), task('t2', 2, { dependencies: ['t1'] }), task('t3', 3, { dependencies: ['t2'] }), task('t4', 4)];
    expect(listFor(chain)[0].guide?.why).toBe('It broke. 2 tasks wait on it.');
    expect(listFor(chain.map((t) => (t.id === 't3' ? { ...t, status: 'skipped' as const } : t)))[0].guide?.why).toBe('It broke. 1 task waits on it.');
    expect(listFor([failure('It broke.'), task('t4', 4)])[0].guide?.why).toBe('It broke.');
  });

  it('counts none that went ahead without it, and closes a reason that has no full stop', () => {
    const chain = [failure('exit status 1'), task('t2', 2, { dependencies: ['t1'], status: 'in_progress' }), task('t3', 3, { dependencies: ['t1'], status: 'failed', verdict: failedVerdict })];
    expect(listFor(chain)[0].guide?.why).toBe('exit status 1');
    expect(listFor([failure('exit status 1'), task('t2', 2, { dependencies: ['t1'] })])[0].guide?.why).toBe('exit status 1. 1 task waits on it.');
  });

  it('advises no plain retry, which may fail the same way', () => {
    const [entry] = listFor([failure('It broke.')]);
    expect(entry.options.map((o) => o.id)).toContain('retry');
    expect(entry.guide?.recommended.option).toBeNull();
  });
});

describe('what each option does, in its own facts', () => {
  it('says Merge all lands on your branch by name, not on the run\'s integration branch', () => {
    const { guide } = entryOf('merge-all');
    expect(guide?.effects['merge-all']).toBe("Merges the run's work into your branch feature/login: all of it, or none.");
    expect(guide?.why).toContain('feature/login');
  });

  it('names a merge gate\'s task, the work it waits for and the branch that work must reach', () => {
    expect(entryOf('merge-gate').guide?.why).toBe('It needs the work of #1, not yet in your branch feature/login.');
  });

  it('says Mark complete on a manual task starts the tasks waiting on it', () => {
    const { guide } = entryOf('by-hand');
    expect(guide?.effects.complete).toBe('Records it as done, which starts #2.');
  });

  it('says Skip lets the tasks waiting on it go ahead without its work', () => {
    const [entry] = listFor([task('t1', 1, { status: 'failed', verdict: failedVerdict }), task('t2', 2, { dependencies: ['t1'] }), task('t3', 3, { dependencies: ['t1'] })]);
    expect(entry.guide?.effects.skip).toBe('Sets it aside: nothing it did lands, and #2 and #3 go ahead without it.');
  });

  it('never says Mark complete or Skip starts a task that still waits on another unfinished one', () => {
    const byHand = listFor([task('t1', 1, { type: 'user' }), task('t2', 2), task('t3', 3, { dependencies: ['t1', 't2'] })]).find((e) => e.task?.id === 't1');
    expect(byHand?.guide?.effects.complete).toBe('Records it as done.');

    const [failed] = listFor([
      task('t1', 1, { status: 'failed', verdict: failedVerdict }), task('t2', 2), task('t3', 3, { dependencies: ['t1', 't2'] }), task('t4', 4, { dependencies: ['t1'] }),
    ]);
    expect(failed.guide?.effects.skip).toBe('Sets it aside: nothing it did lands, and #4 goes ahead without it.');
    expect(failed.guide?.effects.complete).toBe('Records it as done, though its runner did not finish it, which starts #4.');
  });

  it('recommends Land on a refused landing only with what has to be fixed first', () => {
    const passed = { outcome: 'pass' as const, reason: 'done', checks: [], decidedAt: '' };
    const recommended = (verdict: Task['verdict']) => listFor([awaiting('landing-failed', { verdict })])[0].guide?.recommended;
    expect(recommended(passed)).toEqual({ option: 'land', reason: 'Its work is kept, so nothing has to run again.' });
    expect(recommended({ ...passed, undeclaredWrites: ['web'] })).toEqual({ option: 'land', reason: 'Its work is kept, so nothing has to run again.' });
    expect(recommended({ ...passed, landingCutShort: true })).toEqual({ option: 'land', reason: 'Its work is kept, so nothing has to run again.' });
  });

  it('names the resolver task a conflict waits on', () => {
    const [entry] = listFor(
      [task('t1', 1, { status: 'awaiting_user', awaitingReason: 'conflict' }), task('r', 2, { status: 'approved', title: 'Resolve the clash' })],
      { resolvers: { t1: 'r' }, run: CLOSED },
    );
    expect(entry.kind).toBe('conflict');
    expect(entry.guide?.recommended.option).toBe('start-resolver');
    expect(entry.guide?.effects['start-resolver']).toBe('Starts #2, which settles the clash.');
  });

  it('says Start on an added task at a gate that merges by itself approves it, and it starts once that work merges', () => {
    const entry = listFor(gated, { added: ['t2'], unmerged: ['t1'], run: { autoMerges: true, id: 'r1' } }).find((e) => e.task?.id === 't2');
    expect(entry?.kind).toBe('unapproved');
    expect(entry?.guide?.effects.run).toBe('Starts it once the work of #1 is merged into the branch you have checked out.');
    expect(entry?.guide?.recommended).toEqual({ option: 'run', reason: 'It waits only for your say.' });
  });

  it('says why a task a carried loop or an ended delegated task holds for your Start waits, without saying it came after the run', () => {
    const loop = listFor([task('b', 1)], { run: CLOSED, carried: ['b'], notApproved: ['b'] })[0];
    expect(loop.reason).toBe('Its loop is carried on, and waits for you to start it.');
    expect(loop.guide?.why).toBe('It is ready, and waits for you to start it.');
    expect(loop.guide?.recommended).toEqual({ option: 'run', reason: 'It waits only for your say.' });

    const delegated = listFor([task('d', 1, { type: 'delegated', status: 'completed' }), task('c', 2, { dependencies: ['d'] })], { run: CLOSED, carried: ['c'], notApproved: ['c'] }).find((e) => e.task?.id === 'c');
    expect(delegated?.reason).toBe('Its delegated task has ended, and it waits for you to start it.');
    expect(delegated?.guide?.why).toBe('It is ready, and waits for you to start it.');
  });

  it('names what holds a failed task, and recommends nothing it cannot do', () => {
    const [entry] = listFor([task('t1', 1), task('t2', 2, { status: 'failed', verdict: failedVerdict, dependencies: ['t1'] })]);
    expect(entry.options.map((o) => o.id)).not.toContain('retry');
    expect(entry.guide?.recommended).toEqual({ option: null, reason: 'Nothing can start it again before #1 has finished.' });
  });
});

describe('in a child plan, whose run merges into its delegated task\'s branch (ADR-0055 D12)', () => {
  const CHILD: Partial<EscalationRun> = { inChildPlan: true };
  const USERS = /your (branch|checkout)|branch you have checked out/;

  // A child's run starts over a dirty tree from its committed HEAD, so none is ever turned away.
  it.each(KINDS.filter((kind) => kind !== 'blocked-run'))('never calls a branch or a tree the user\'s on a %s wait', (kind) => {
    for (const merging of [{}, { autoMerges: true }, { mergesAtClose: true }]) {
      const found = listFor(EVERY_KIND[kind][0], { ...EVERY_KIND[kind][1], run: { ...EVERY_KIND[kind][1].run, ...CHILD, ...merging } }).find((e) => e.kind === kind);
      if (!found) continue;
      expect(JSON.stringify(found.guide)).not.toMatch(USERS);
    }
  });

  it('names only the repositories of a group that hold landed work', () => {
    const repo = (path: string, baseBranch: string, landed: RunMergeView['landed']) => ({ ...merge.repos[0]!, path, baseBranch, landed });
    const group = { ...merge, repos: [repo('api', 'main', merge.landed), repo('web', 'trunk', [])] };
    expect(entryOf('merge-all', { merge: group }).guide?.why).toBe('The work of 1 task is not in your branch main yet.');
  });

  it('says Merge all lands the work in the delegated task\'s branch', () => {
    const { guide } = entryOf('merge-all', CHILD);
    expect(guide?.why).toBe('The work of 1 task is not in its delegated task\'s branch yet.');
    expect(guide?.effects['merge-all']).toBe('Merges the run\'s work into its delegated task\'s branch: all of it, or none.');
    expect(guide?.recommended.reason).toBe('Look over the changes first.');
    expect(guide?.afterwards.text).toBe('Merging starts nothing new.');
  });

  it('names that branch at a merge gate', () => {
    const entry = entryOf('merge-gate', CHILD);
    expect(entry.reason).toBe('Waits for Merge all: the work of #1 is not merged into its delegated task\'s branch yet.');
    expect(entry.guide?.why).toBe('It needs the work of #1, not yet in its delegated task\'s branch.');
    expect(entry.guide?.effects['force-start']).toBe('Starts it now, without the work of #1 in its delegated task\'s branch.');
  });

  it('says automatic merging goes into that branch', () => {
    expect(entryOf('failed', { ...CHILD, autoMerges: true }).guide?.afterwards.text).toBe('The run then carries on, and merges into its delegated task\'s branch, by itself.');
    expect(entryOf('failed', { ...CHILD, mergesAtClose: true }).guide?.afterwards.text).toBe('The run then carries on by itself, and merges into its delegated task\'s branch when it ends.');
  });

  it('says a script running in the delegated task\'s worktree holds automatic merging', () => {
    expect(entryOf('merge-gate', { ...CHILD, autoMerges: true, opsInCheckout: ['#3'] }).reason).toBe('Waits for Merge all: the work of #1 is not merged into its delegated task\'s branch yet. Automatic merging waits for #3, which runs in its delegated task\'s worktree.');
  });
});

describe('whether the run carries on by itself', () => {
  it.each<[string, EscalationKind, Partial<EscalationRun>, boolean]>([
    ['a scheduling run, after a failed task', 'failed', { open: true }, true],
    ['a run that ended, after a failed task', 'failed', { open: false }, false],
    ['a scheduling run, after a checkpoint', 'checkpoint', { open: true }, true],
    ['a single task run, after a checkpoint', 'checkpoint', { open: false }, false],
    ['a scheduling run, at a merge gate', 'merge-gate', { open: true }, true],
    ['an ended run, after Merge all', 'merge-all', { open: false }, false],
    ['a run a dirty checkout turned away', 'blocked-run', { open: false }, true],
    ['an ended run, after the planner\'s question', 'planner', { open: false }, false],
  ])('%s', (_name, kind, run, byItself) => {
    const { afterwards } = entryOf(kind, run).guide!;
    expect(afterwards.byItself).toBe(byItself);
    expect(afterwards.text).toMatch(/\w/);
  });

  it('says a task a carried loop starts goes on by itself, though no run is open', () => {
    expect(listFor([task('t1', 1)], { added: ['t1'], carried: ['t1'], run: CLOSED })[0].guide?.afterwards.byItself).toBe(true);
  });

  it('says what goes on, and what waits for Run plan', () => {
    expect(entryOf('failed', { open: true }).guide?.afterwards.text).toBe('The run then carries on by itself.');
    expect(entryOf('failed', { open: false }).guide?.afterwards.text).toBe('Nothing else starts until you run the plan.');
  });

  it('says Ordewell merges by itself when the run merges as it goes or at its close', () => {
    expect(entryOf('failed', { autoMerges: true }).guide?.afterwards.text).toBe('The run then carries on, and merges into your branch, by itself.');
    expect(entryOf('failed', { mergesAtClose: true }).guide?.afterwards.text).toBe('The run then carries on by itself, and merges into your branch when it ends.');
  });
});
