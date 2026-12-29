import { describe, it, expect, vi } from 'vitest';
import { createTask, type Task } from '../../models/Task';
import type { ExecutionActor } from '../../models/Execution';
import { ExecutionCommands, type ApprovalReads, type ExecutionCommand, type ExecutionHost, type RunReads } from '../ExecutionCommands';
import type { RunControls } from '../SessionSaves';
import { rootMandate, type NodeAuthority } from '../Mandate';
import { SURFACE_CONTROLS } from '../surfaceControls';

/**
 * Where the seam decides that nobody is asked: `startsUnattended` (the user's
 * autorun in Full, for a planner turn or a supervisor at Act, or a subplanner's
 * `approve` grant), `asksToApprove` (a Guarded planner start asks on a card),
 * and `supervisorConsent` (the level's grants alone, never autonomy). Each call
 * site of the three is pinned here as it answers today, so that a change to
 * how the combination is written cannot change what it decides. The flat-run
 * table (mandate.flatRun.test.ts) pins `consent` and `autorunApproves` for the
 * root; this adds the start paths and a node below the root.
 */

const PLANNER: ExecutionActor = { kind: 'planner-turn' };
const ACT: ExecutionActor = { kind: 'supervisor', level: 'act' };
const WATCH: ExecutionActor = { kind: 'supervisor', level: 'watch' };
const OFF: ExecutionActor = { kind: 'supervisor', level: 'off' };
const USER: ExecutionActor = { kind: 'user' };
const AUTORUN: ExecutionActor = { kind: 'autorun' };
const SUB: ExecutionActor = { kind: 'subplanner', depth: 1 };

const aiTask = (id: string, order: number) => createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', taskMode: 'acceptEdits' });
const scriptDraft = createTask({ id: 'sc', order: 2, title: 'Push main', type: 'script', commands: [['git', 'push', 'origin', 'main']], assignedRunner: 'claude-code' });

/** A node below the root: what it holds is the root's mandate at Act with `autorun` and `autonomous` as given, so `approve` is autorun's and `autonomy` is the setting's. */
const child = (settings: { autorun: boolean; autonomous: boolean }): NodeAuthority => ({
  depth: 1,
  mandate: () => rootMandate({ level: 'act', autorun: settings.autorun, autonomous: settings.autonomous, delegationTokens: 0, runners: [], models: {} }),
});

interface Over {
  autonomous?: boolean;
  autorun?: boolean;
  planApproved?: boolean;
  approved?: boolean;
  working?: boolean;
  waiting?: boolean;
  noPlan?: boolean;
  node?: NodeAuthority;
  answer?: boolean;
  /** Every slot is held, and the plan's task opens a child plan or does not. */
  full?: { opensPlan: boolean };
}

function seam(over: Over = {}) {
  const tasks: Task[] = over.noPlan ? [] : [aiTask('t1', 1)];
  const host = {
    tasks: () => (over.noPlan ? undefined : tasks), autonomous: () => over.autonomous ?? true, autorun: () => over.autorun ?? false, userControls: () => SURFACE_CONTROLS.tui, mergesByThemselves: () => false,
    submittedStartWaits: () => false, maxParallel: () => (over.full ? 0 : 3), runBlocked: () => false, heldRefusal: () => null, waitingRequests: () => [], waitAsked: () => undefined, unread: () => false,
    runPlan: vi.fn(), joinRun: vi.fn(async () => 'Joined.'), startTask: vi.fn(), stopTask: vi.fn(async () => {}), stopRun: vi.fn(), stopAsked: vi.fn(), startAsked: vi.fn(),
    answerRequest: vi.fn(), noteDenial: vi.fn(), mergeAll: vi.fn(), runMerged: () => false, record: vi.fn(), guardTripped: vi.fn(), turnHandle: () => undefined,
    draftScript: () => ({ ok: true, task: scriptDraft }), addScript: vi.fn((t: Task) => { tasks.push(t); }), awaitEnd: vi.fn(async () => {}), owe: vi.fn(), reportTail: () => undefined,
    escalations: () => [], resolveConflict: vi.fn(), continueRun: vi.fn(), switchMode: async () => null, moveOpsChange: async () => null, checksDelegatedTask: () => false, raiseChild: async () => null, raiseEndedChild: async () => null, mergeHold: () => [], opsInCheckout: () => [], unaskedLandedConfig: () => [],
  } as unknown as ExecutionHost;
  const orchestrator = {
    isScheduling: false, takeRunRefusal: () => null, startsHeld: false, hasLiveWork: over.working ?? false, runHeld: false, scheduledRun: false, startsPending: false, loopCarried: false, awaitsResume: false, advancesOnItsOwn: false,
    repairWait: () => null, loopRunsOn: () => false, startWaits: () => [], revertScope: () => ({ taskIds: [] }),
    admitStart: () => ({ current: () => true, release: vi.fn() }), readyFailed: vi.fn(), startAtGate: vi.fn(), parkedNow: () => false, freshStartOf: () => null, startsChildPlan: () => over.full?.opensPlan ?? false, gatesMergeByThemselves: false,
  } as unknown as RunReads;
  const approvals = {
    planApproved: over.planApproved ?? true, isApproved: () => over.approved ?? false, waitsForApproval: () => over.waiting ?? false, approve: vi.fn(), approvePlan: vi.fn(),
  } satisfies ApprovalReads;
  const request = vi.fn(async () => over.answer ?? true);
  const commands = new ExecutionCommands({ orchestrator, attempts: { liveAttempt: () => undefined }, controls: {} as RunControls, approvals, host, consent: { request }, ...(over.node ? { authority: over.node } : {}) });
  const run = (command: ExecutionCommand, actor: ExecutionActor) => commands.run(command, actor);
  /** The predicates themselves, which are private to the seam: only what answers for them is pinned, not how it is reached. */
  const predicates = commands as unknown as { startsUnattended(actor: ExecutionActor): boolean; asksToApprove(actor: ExecutionActor): boolean };
  return { commands, host, approvals, request, run, predicates };
}

const NOT_RUN_YET = 'The user has not run this plan yet, so task #1 "Task t1" does not start: they start it by running the plan themselves (/run), or by starting the task (/force-start <id>). Ask them to.';
const ADDED_AFTER = 'Task #1 "Task t1" was added after the user ran the plan, so it waits for them. Ask the user to start it, or to run the plan again.';
const PLAN_ADDED_AFTER = 'Task #1 "Task t1" was added after the user ran the plan, so it waits for them. Ask the user to run the plan again themselves.';

describe('startsUnattended: who starts anything with nobody asked', () => {
  type Row = [name: string, actor: ExecutionActor, autonomous: boolean, autorun: boolean, unattended: boolean];
  const rows: Row[] = [];
  for (const autonomous of [true, false]) {
    for (const autorun of [true, false]) {
      const both = autonomous && autorun;
      rows.push(['user', USER, autonomous, autorun, false], ['autorun', AUTORUN, autonomous, autorun, false]);
      rows.push(['planner turn', PLANNER, autonomous, autorun, both], ['supervisor at Act', ACT, autonomous, autorun, both]);
      rows.push(['supervisor at Watch', WATCH, autonomous, autorun, false], ['supervisor at Off', OFF, autonomous, autorun, false]);
    }
  }
  it.each(rows)('%s, autonomous %s, autorun %s -> %s', (_name, actor, autonomous, autorun, unattended) => {
    expect(seam({ autonomous, autorun }).predicates.startsUnattended(actor)).toBe(unattended);
  });

  it.each([
    ['holds approve, Guarded', { autorun: true, autonomous: false }, true],
    ['holds approve, Full', { autorun: true, autonomous: true }, true],
    ['holds no approve, Full', { autorun: false, autonomous: true }, false],
    ['holds no approve, Guarded', { autorun: false, autonomous: false }, false],
  ])('a subplanner that %s: its grant alone says, not its autonomy', (_name, settings, unattended) => {
    // The host's own settings say the opposite of the node's, and are not read below the root.
    const { predicates } = seam({ autonomous: !settings.autonomous, autorun: !settings.autorun, node: child(settings) });
    expect(predicates.startsUnattended(SUB)).toBe(unattended);
  });
});

describe('asksToApprove: a start in the user\'s own turn asks on a card, in Guarded only', () => {
  it.each([
    ['planner turn', PLANNER, true, false],
    ['planner turn', PLANNER, false, true],
    ['supervisor at Act', ACT, false, false],
    ['supervisor at Act', ACT, true, false],
    ['supervisor at Watch', WATCH, false, false],
    ['user', USER, false, false],
    ['autorun', AUTORUN, false, false],
    ['subplanner', SUB, false, false],
  ])('%s, autonomous %s -> %s', (_name, actor, autonomous, asks) => {
    const { predicates } = seam({ autonomous, ...(actor.kind === 'subplanner' ? { node: child({ autorun: true, autonomous }) } : {}) });
    expect(predicates.asksToApprove(actor)).toBe(asks);
  });
});

describe('supervisorConsent: the level\'s grants alone, whatever autonomy and autorun say', () => {
  const commands: ExecutionCommand[] = [{ command: 'run_plan' }, { command: 'run_task', task: 't1' }, { command: 'run_script', title: 'x', commands: [['ls']] }, { command: 'answer_checkpoint', task: 't1', answer: 'approve' }];
  for (const autonomous of [true, false]) {
    for (const autorun of [true, false]) {
      it(`Act allows, Watch and Off refuse each of its commands, autonomous ${autonomous}, autorun ${autorun}`, () => {
        const { commands: seamed } = seam({ autonomous, autorun });
        for (const { command } of commands) {
          expect(seamed.consent(ACT, command)).toEqual({ kind: 'allow' });
          expect(seamed.consent(WATCH, command)).toMatchObject({ kind: 'refuse' });
          expect(seamed.consent(OFF, command)).toMatchObject({ kind: 'refuse' });
        }
      });
    }
  }
});

describe('run_task with every slot held (ADR-0055 D18)', () => {
  it('starts a task that opens its child plan, which takes no slot, and refuses any other', async () => {
    const opens = seam({ approved: true, full: { opensPlan: true } });
    expect(await opens.run({ command: 'run_task', task: 't1' }, ACT)).toMatchObject({ ok: true });
    expect(opens.host.startTask).toHaveBeenCalled();
    const works = seam({ approved: true, full: { opensPlan: false } });
    expect(await works.run({ command: 'run_task', task: 't1' }, ACT)).toMatchObject({ ok: false, message: expect.stringContaining('already running') });
  });
});

describe('run_task on a task the user has not approved (the start approves, the plan too when nobody is asked)', () => {
  const task = { command: 'run_task', task: 't1' } as const;

  it.each([
    ['planner turn', PLANNER, { autonomous: true, autorun: true }],
    ['supervisor at Act', ACT, { autonomous: true, autorun: true }],
    ['subplanner holding approve in Guarded', SUB, { autonomous: false, autorun: true, node: true }],
  ])('on a first plan, a %s starts it, approving it and the plan', async (_name, actor, set) => {
    const { autonomous, autorun, ...rest } = set as { autonomous: boolean; autorun: boolean; node?: boolean };
    const { run, host, approvals, request } = seam({ autonomous, autorun, planApproved: false, ...(rest.node ? { node: child({ autorun, autonomous }) } : {}) });

    expect(await run(task, actor)).toMatchObject({ ok: true });
    expect(host.startTask).toHaveBeenCalledWith('t1', actor);
    expect(approvals.approve).toHaveBeenCalledWith(['t1']);
    expect(approvals.approvePlan).toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ['a planner turn in Guarded with autorun', PLANNER, { autonomous: false, autorun: true }],
    ['a planner turn in Full without autorun', PLANNER, { autonomous: true, autorun: false }],
    ['the supervisor at Act in Guarded with autorun', ACT, { autonomous: false, autorun: true }],
    ['the supervisor at Act in Full without autorun', ACT, { autonomous: true, autorun: false }],
  ])('on a first plan, %s does not: the user has not run the plan', async (_name, actor, set) => {
    const { run, host, approvals, request } = seam({ ...set, planApproved: false });

    expect(await run(task, actor)).toEqual({ ok: false, outcome: 'refused', message: NOT_RUN_YET });
    expect(host.startTask).not.toHaveBeenCalled();
    expect(approvals.approve).not.toHaveBeenCalled();
    expect(approvals.approvePlan).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('on a first plan, a subplanner without approve is refused as the user not having run it', async () => {
    const { run, approvals } = seam({ planApproved: false, node: child({ autorun: false, autonomous: true }) });

    expect(await run(task, SUB)).toEqual({ ok: false, outcome: 'refused', message: NOT_RUN_YET });
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it('on an approved plan, a planner turn in Guarded asks on the card, and a yes approves the task alone', async () => {
    const { run, host, approvals, request } = seam({ autonomous: false, autorun: false });

    expect(await run(task, PLANNER)).toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(host.startTask).toHaveBeenCalledWith('t1', PLANNER);
    expect(approvals.approve).toHaveBeenCalledWith(['t1']);
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it('on an approved plan, a planner turn in Guarded with autorun asks too: autorun does not unask a Guarded start', async () => {
    const { run, request, approvals } = seam({ autonomous: false, autorun: true });

    expect(await run(task, PLANNER)).toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it('on an approved plan, a planner turn in Full without autorun is refused without asking: nobody is asked in Full, and nobody approved it', async () => {
    const { run, host, request } = seam({ autonomous: true, autorun: false });

    expect(await run(task, PLANNER)).toEqual({ ok: false, outcome: 'refused', message: ADDED_AFTER });
    expect(request).not.toHaveBeenCalled();
    expect(host.startTask).not.toHaveBeenCalled();
  });

  it.each([
    ['the supervisor at Act in Guarded', ACT, { autonomous: false, autorun: true }],
    ['the supervisor at Act in Full without autorun', ACT, { autonomous: true, autorun: false }],
  ])('on an approved plan, %s is refused without asking anyone', async (_name, actor, set) => {
    const { run, request } = seam(set);

    expect(await run(task, actor)).toEqual({ ok: false, outcome: 'refused', message: ADDED_AFTER });
    expect(request).not.toHaveBeenCalled();
  });

  it('on an approved plan, a subplanner without approve is refused without asking anyone', async () => {
    const { run, request } = seam({ node: child({ autorun: false, autonomous: false }) });

    expect(await run(task, SUB)).toEqual({ ok: false, outcome: 'refused', message: ADDED_AFTER });
    expect(request).not.toHaveBeenCalled();
  });

  it('never starts it for the supervisor below Act, whatever autorun and autonomy say', async () => {
    for (const actor of [WATCH, OFF]) {
      const { run, host, approvals } = seam({ autonomous: true, autorun: true, planApproved: false });
      expect(await run(task, actor)).toMatchObject({ ok: false, outcome: 'refused' });
      expect(host.startTask).not.toHaveBeenCalled();
      expect(approvals.approvePlan).not.toHaveBeenCalled();
    }
  });

  it('starts one the user approved for a planner turn, a supervisor at Act and a subplanner alike, approving nothing; only the planner in Guarded asks', async () => {
    for (const [actor, over, asks] of [[PLANNER, { autonomous: false }, 1], [ACT, { autonomous: false }, 0], [SUB, { node: child({ autorun: false, autonomous: false }) }, 0]] as const) {
      const { run, host, approvals, request } = seam({ approved: true, ...over });
      expect(await run(task, actor)).toMatchObject({ ok: true });
      expect(host.startTask).toHaveBeenCalledWith('t1', actor);
      expect(approvals.approve).toHaveBeenCalledWith([]);
      expect(approvals.approvePlan).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(asks);
    }
  });
});

describe('run_plan with work live: the join approves what waits only when nobody is asked', () => {
  const plan = { command: 'run_plan' } as const;

  it.each([
    ['a planner turn', PLANNER],
    ['the supervisor at Act', ACT],
  ])('%s in Full with autorun joins on a first plan, approving what waits and the plan', async (_name, actor) => {
    const { run, host, approvals } = seam({ autonomous: true, autorun: true, working: true, waiting: true, planApproved: false });

    expect(await run(plan, actor)).toMatchObject({ ok: true });
    expect(host.joinRun).toHaveBeenCalledWith(1, 0, actor);
    expect(approvals.approvePlan).toHaveBeenCalled();
  });

  it.each([
    ['a planner turn in Guarded', PLANNER, { autonomous: false, autorun: true }],
    ['a planner turn without autorun', PLANNER, { autonomous: true, autorun: false }],
    ['the supervisor at Act in Guarded', ACT, { autonomous: false, autorun: true }],
    ['the supervisor at Act without autorun', ACT, { autonomous: true, autorun: false }],
  ])('%s is refused on a first plan: the user has not run it', async (_name, actor, set) => {
    const { run, host, approvals } = seam({ ...set, working: true, waiting: true, planApproved: false });

    expect(await run(plan, actor)).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringContaining('has not run this plan yet') });
    expect(host.joinRun).not.toHaveBeenCalled();
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it.each([
    ['a planner turn in Guarded', PLANNER, { autonomous: false, autorun: true }],
    ['the supervisor at Act in Guarded', ACT, { autonomous: false, autorun: true }],
    ['the supervisor at Act without autorun', ACT, { autonomous: true, autorun: false }],
  ])('%s on an approved plan joins approving nothing, and says what waits for the user', async (_name, actor, set) => {
    const { run, host, approvals } = seam({ ...set, working: true, waiting: true });

    const outcome = await run(plan, actor);
    expect(outcome).toMatchObject({ ok: true, message: expect.stringContaining('was added after the user ran the plan, so it waits until they start it or run the plan again.') });
    expect(host.joinRun).toHaveBeenCalledWith(0, 1, actor);
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it('a subplanner holding approve joins as the planner does, and one without it joins approving nothing', async () => {
    const held = seam({ working: true, waiting: true, planApproved: false, node: child({ autorun: true, autonomous: false }) });
    expect(await held.run(plan, SUB)).toMatchObject({ ok: true });
    expect(held.host.joinRun).toHaveBeenCalledWith(1, 0, SUB);
    expect(held.approvals.approvePlan).toHaveBeenCalled();

    const without = seam({ working: true, waiting: true, node: child({ autorun: false, autonomous: true }) });
    expect(await without.run(plan, SUB)).toMatchObject({ ok: true });
    expect(without.host.joinRun).toHaveBeenCalledWith(0, 1, SUB);
    expect(without.approvals.approvePlan).not.toHaveBeenCalled();
  });
});

describe('run_plan with nothing live: a new run approves what it starts only when nobody is asked', () => {
  const plan = { command: 'run_plan' } as const;

  it.each([
    ['a planner turn', PLANNER, undefined],
    ['the supervisor at Act', ACT, undefined],
    ['a subplanner holding approve', SUB, child({ autorun: true, autonomous: false })],
  ])('%s in Full with autorun runs an unapproved plan, approving it and its tasks', async (_name, actor, node) => {
    const { run, host, approvals, request } = seam({ autonomous: true, autorun: true, planApproved: false, ...(node ? { node } : {}) });

    expect(await run(plan, actor)).toMatchObject({ ok: true });
    expect(host.runPlan).toHaveBeenCalledWith(actor);
    expect(approvals.approve).toHaveBeenCalledWith(['t1']);
    expect(approvals.approvePlan).toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('a planner turn in Guarded asks on the card for a task the user has not approved, and a yes runs the plan approving it', async () => {
    const { run, host, approvals, request } = seam({ autonomous: false, autorun: true });

    expect(await run(plan, PLANNER)).toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(host.runPlan).toHaveBeenCalledWith(PLANNER);
    expect(approvals.approve).toHaveBeenCalledWith(['t1']);
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it('a planner turn in Full without autorun is refused for a task the user has not approved, without asking', async () => {
    const { run, host, request } = seam({ autonomous: true, autorun: false });

    expect(await run(plan, PLANNER)).toEqual({ ok: false, outcome: 'refused', message: PLAN_ADDED_AFTER });
    expect(request).not.toHaveBeenCalled();
    expect(host.runPlan).not.toHaveBeenCalled();
  });

  it.each([
    ['the supervisor at Act in Guarded', ACT, { autonomous: false, autorun: true }],
    ['the supervisor at Act without autorun', ACT, { autonomous: true, autorun: false }],
  ])('%s is refused for a task the user has not approved, without asking', async (_name, actor, set) => {
    const { run, request } = seam(set);

    expect(await run(plan, actor)).toEqual({ ok: false, outcome: 'refused', message: PLAN_ADDED_AFTER });
    expect(request).not.toHaveBeenCalled();
  });

  it('a subplanner without approve is refused for a task the user has not approved, without asking', async () => {
    const { run, request } = seam({ node: child({ autorun: false, autonomous: true }) });

    expect(await run(plan, SUB)).toEqual({ ok: false, outcome: 'refused', message: PLAN_ADDED_AFTER });
    expect(request).not.toHaveBeenCalled();
  });

  it('the supervisor at Act runs an approved plan without asking in Guarded, and a planner turn asks once, as the command itself is a start', async () => {
    for (const [actor, asks] of [[PLANNER, 1], [ACT, 0]] as const) {
      const { run, host, request } = seam({ autonomous: false, approved: true });
      expect(await run(plan, actor)).toMatchObject({ ok: true });
      expect(host.runPlan).toHaveBeenCalledWith(actor);
      expect(request).toHaveBeenCalledTimes(asks);
    }
  });

  it('the user and autorun need no approval: their own call is it', async () => {
    for (const actor of [USER, AUTORUN]) {
      const { run, host, request } = seam({ autonomous: true, autorun: true, planApproved: false });
      expect(await run(plan, actor)).toMatchObject({ ok: true });
      expect(host.runPlan).toHaveBeenCalledWith(actor);
      expect(request).not.toHaveBeenCalled();
    }
  });
});

describe('run_script: what a planner is told with no plan, and what the start approves', () => {
  const script: ExecutionCommand = { command: 'run_script', title: 'Push main', commands: [['git', 'push', 'origin', 'main']] };
  const STARTS_ON_REPLY = 'It starts when your reply ends.';
  const STARTS_ON_RUN = 'It starts when the user runs the plan.';

  it.each([
    ['a planner turn in Full with autorun', PLANNER, { autonomous: true, autorun: true }, STARTS_ON_REPLY],
    ['a planner turn in Guarded with autorun', PLANNER, { autonomous: false, autorun: true }, STARTS_ON_RUN],
    ['a planner turn in Full without autorun', PLANNER, { autonomous: true, autorun: false }, STARTS_ON_RUN],
    ['the supervisor at Act in Full with autorun', ACT, { autonomous: true, autorun: true }, STARTS_ON_REPLY],
    ['the supervisor at Act in Guarded with autorun', ACT, { autonomous: false, autorun: true }, STARTS_ON_RUN],
    ['the supervisor at Act in Full without autorun', ACT, { autonomous: true, autorun: false }, STARTS_ON_RUN],
  ])('with no plan, %s is told: %s', async (_name, actor, set, line) => {
    const { run } = seam({ ...set, noPlan: true });

    const outcome = await run(script, actor);
    expect(outcome).toMatchObject({ ok: false, outcome: 'refused' });
    expect((outcome as { message: string }).message.endsWith(` ${line}`)).toBe(true);
  });

  it('with no plan, a subplanner is told by its approve grant alone', async () => {
    const held = await seam({ noPlan: true, node: child({ autorun: true, autonomous: false }) }).run(script, SUB);
    expect((held as { message: string }).message.endsWith(` ${STARTS_ON_REPLY}`)).toBe(true);
    const without = await seam({ noPlan: true, node: child({ autorun: false, autonomous: true }) }).run(script, SUB);
    expect((without as { message: string }).message.endsWith(` ${STARTS_ON_RUN}`)).toBe(true);
  });

  it.each([
    ['a planner turn', PLANNER, { autonomous: true, autorun: true }],
    ['the supervisor at Act', ACT, { autonomous: true, autorun: true }],
  ])('%s in Full with autorun runs it unasked, approving the script task and the plan', async (_name, actor, set) => {
    const { run, host, approvals, request } = seam({ ...set, planApproved: false });

    expect(await run(script, actor)).toMatchObject({ ok: true });
    expect(request).not.toHaveBeenCalled();
    expect(approvals.approve).toHaveBeenCalledWith(['sc']);
    expect(approvals.approvePlan).toHaveBeenCalled();
    expect(host.startTask).toHaveBeenCalledWith('sc', actor);
  });

  it('the supervisor at Act runs it unasked in Guarded too, approving the task but not the plan', async () => {
    const { run, approvals, request } = seam({ autonomous: false, autorun: true, planApproved: false });

    expect(await run(script, ACT)).toMatchObject({ ok: true });
    expect(request).not.toHaveBeenCalled();
    expect(approvals.approve).toHaveBeenCalledWith(['sc']);
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it.each([
    ['in Guarded with autorun', { autonomous: false, autorun: true }],
    ['in Full without autorun', { autonomous: true, autorun: false }],
  ])('a planner turn %s asks on the card, and a yes approves the task but not the plan', async (_name, set) => {
    const { run, approvals, request } = seam({ ...set, planApproved: false });

    expect(await run(script, PLANNER)).toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(approvals.approve).toHaveBeenCalledWith(['sc']);
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it('refuses the supervisor at Watch and Off a script, whatever autorun and autonomy say', async () => {
    for (const actor of [WATCH, OFF]) {
      const { run, host, approvals } = seam({ autonomous: true, autorun: true });
      expect(await run(script, actor)).toMatchObject({ ok: false, outcome: 'refused' });
      expect(host.addScript).not.toHaveBeenCalled();
      expect(approvals.approvePlan).not.toHaveBeenCalled();
    }
  });

  it('refuses the user and autorun a script: it is the planner\'s alone', async () => {
    for (const actor of [USER, AUTORUN]) {
      const { run, host } = seam({ autonomous: true, autorun: true });
      expect(await run(script, actor)).toMatchObject({ ok: false, outcome: 'refused' });
      expect(host.addScript).not.toHaveBeenCalled();
    }
  });
});

describe('autorunApproves: what a planner edit lands approved', () => {
  const written = [aiTask('a', 1), aiTask('b', 2)];

  it.each([
    ['holding approve, Guarded', { autorun: true, autonomous: false }, ['a', 'b']],
    ['holding approve, Full', { autorun: true, autonomous: true }, ['a', 'b']],
    ['holding no approve, Full', { autorun: false, autonomous: true }, []],
  ])('a subplanner %s: its grant alone says', (_name, settings, approves) => {
    expect(seam({ node: child(settings) }).commands.autorunApproves(SUB, written)).toEqual(approves);
  });

  it('a planner turn without Full approves each task the user\'s turn may start asked: none that is not a script, but under Guarded only with autorun on', () => {
    expect(seam({ autonomous: false, autorun: true }).commands.autorunApproves(PLANNER, written)).toEqual(['a', 'b']);
    expect(seam({ autonomous: false, autorun: false }).commands.autorunApproves(PLANNER, written)).toEqual([]);
    expect(seam({ autonomous: true, autorun: true }).commands.autorunApproves(PLANNER, written)).toEqual(['a', 'b']);
  });

  it('the supervisor at Act approves nothing in Guarded, as it asks no one and the user\'s turn does not speak for it', () => {
    expect(seam({ autonomous: false, autorun: true }).commands.autorunApproves(ACT, written)).toEqual([]);
    expect(seam({ autonomous: true, autorun: true }).commands.autorunApproves(ACT, written)).toEqual(['a', 'b']);
  });
});
