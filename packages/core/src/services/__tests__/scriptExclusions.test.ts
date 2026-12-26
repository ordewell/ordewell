import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flattenTasks, type Task } from '../../models/Task';
import type { McpToolReply } from '../mcp';
import { fakeFs, sealingFs } from './sessionTestKit';
import { ctx, NOW, prose, settled, supervised, task, until, wokenUp, type Env, type Options } from './supervisorTestKit';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { SCRIPT_ANSWER_WAIT_MS } from '../ExecutionCommands';
import type { TaskOp } from '../TaskOps';

/**
 * A `!` rule the user wrote holds for the main planner's own scripts (ADR-0035):
 * one that names a command it excludes never runs unasked. The user's turn asks
 * on the card, a wake-up turn refuses with the rule.
 */

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

const PUSH = [['git', 'push', 'origin', 'main']];
/** Full with autorun, the one setting a script of the user's turn runs unasked under. */
const FULL: Options = { config: { autonomousMode: true, approvalPreApproved: ['!git push'] }, settings: { supervisorLevel: 'off', autorun: true } };

/** A wake-up turn of a supervisor that may start anything unasked. */
const ACT: Options = { config: FULL.config, settings: { supervisorLevel: 'act', autorun: true } };

const scriptTask = (env: Env): Readonly<Task> | undefined => flattenTasks(env.session.planTasks).find((t) => t.type === 'script');
const cards = (env: Env) => env.messages.flatMap((m) => (m.type === 'approval_request' && m.kind === 'task_start' ? [m] : []));
const answer = (reply: McpToolReply) => JSON.parse(reply.text) as { ok: boolean; result?: string; reason?: string; outcome?: string };

/** The user's turn, open on `text`, as the planner's next call. */
async function userTurn(env: Env, text = 'push main'): Promise<void> {
  const calls = env.planner.calls.length;
  void env.session.continueConversation(text).catch(() => {});
  await until(() => env.planner.calls.length === calls + 1);
}

function runScript(env: Env, args: Parameters<NonNullable<ReturnType<Env['planner']['tools']>['runScript']>>[0] = { title: 'Push main', commands: PUSH }): Promise<McpToolReply> {
  return env.planner.tools().runScript!(args, ctx);
}

describe('run_script holding an excluded command, in the user\'s turn under Full with autorun', () => {
  it('asks on the card, naming the rule, and runs only once the user allows it', async () => {
    const env = await supervised([task('t1', 1)], FULL);
    await userTurn(env);

    void runScript(env);
    await until(() => cards(env).length === 1);

    expect(cards(env)[0].detail).toContain('"!git push"');
    expect(env.session.waitsForApproval(scriptTask(env)!.id)).toBe(true);
    expect(env.scripts.spawnedIds()).toEqual([]);

    env.session.resolveApproval(cards(env)[0].id, true);
    await until(() => env.scripts.spawnedIds().length === 1);
  });
});

/** Whether run_script asks on the card for `args`, or starts it with nobody asked. */
async function asked(args: Parameters<typeof runScript>[1], options: Options = FULL): Promise<{ env: Env; card: string | undefined }> {
  const env = await supervised([task('t1', 1)], options);
  await userTurn(env);
  void runScript(env, args);
  await until(() => cards(env).length === 1 || env.scripts.spawnedIds().length === 1);
  return { env, card: cards(env)[0]?.detail };
}

describe('what of a script an exclusion holds', () => {
  it('holds an excluded command that comes second in the list', async () => {
    const { card } = await asked({ title: 'Push', commands: [['git', 'fetch', 'origin'], ['git', 'push', 'origin', 'main']] });

    expect(card).toContain('Your planner allowlist excludes a command in it ("!git push").');
  });

  it.each([
    ['a shell', ['sh', '-c', 'git push origin main']],
    ['a wrapper', ['env', 'git', 'push']],
    ['a path', ['/usr/bin/git', 'push']],
    ['a flag before the subcommand', ['git', '-C', '.', 'push']],
    ['another case', ['git', 'PUSH']],
  ])('holds it run through %s', async (_how, argv) => {
    const { env, card } = await asked({ title: 'Push', commands: [argv] });

    expect(card).toContain('"!git push"');
    expect(env.scripts.spawnedIds()).toEqual([]);
  });

  it('holds a script body, whose words cannot be read, naming the rules it cannot check', async () => {
    const { card } = await asked({ title: 'Say hello', script: 'echo hello' });

    expect(card).toContain('has exclusions that cannot be checked against what it runs ("!git push")');
  });

  it('names the rule where a script body spells the command', async () => {
    const { card } = await asked({ title: 'Push', script: 'cd . && git push origin main' });

    expect(card).toContain('excludes a command in it ("!git push")');
  });

  it('holds a command an effect rule covers when an exclusion names it', async () => {
    const { card } = await asked(undefined, { ...FULL, config: { ...FULL.config, effectAllowlist: ['git push origin *'] } });

    expect(card).toContain('"!git push"');
  });

  it('lets a command whose words say what it runs through, no exclusion naming it', async () => {
    const { card } = await asked({ title: 'Fetch', commands: [['git', 'fetch', 'origin']] });

    expect(card).toBeUndefined();
  });

  it('lets a command an effect rule covers through, no exclusion naming it', async () => {
    const { card } = await asked({ title: 'Deploy', commands: [['make', 'deploy']] }, { ...FULL, config: { ...FULL.config, effectAllowlist: ['make deploy'] } });

    expect(card).toBeUndefined();
  });

  it.each([['none is written', []], ['the only one is a tool\'s', ['!mcp:delete*']]])('changes nothing where %s', async (_when, approvalPreApproved) => {
    const { card } = await asked({ title: 'Say hello', script: 'git push' }, { ...FULL, config: { autonomousMode: true, approvalPreApproved } });

    expect(card).toBeUndefined();
  });

  it('asks under Guarded as it did, naming the rule', async () => {
    const { card } = await asked(undefined, { ...FULL, config: { ...FULL.config, autonomousMode: false } });

    expect(card).toContain('"!git push"');
  });
});

describe('an excluded command where nobody can be asked', () => {
  it('is refused to the supervisor at Act with the rule, and no task is added', async () => {
    const env = await wokenUp(ACT);

    const reply = answer(await runScript(env));

    expect(reply).toMatchObject({ ok: false, outcome: 'refused' });
    expect(reply.reason).toContain('excludes a command in it ("!git push")');
    expect(reply.reason).toContain('Tell the user');
    expect(scriptTask(env)).toBeUndefined();
    expect(cards(env)).toEqual([]);
  });

  it('is refused in the wake-up turn that reports on the user\'s own script', async () => {
    const env = await supervised([task('t1', 1)], FULL);
    await userTurn(env);
    const first = runScript(env, { title: 'Fetch', commands: [['git', 'fetch']] });
    await until(() => env.scripts.spawnedIds().length === 1);
    await vi.advanceTimersByTimeAsync(SCRIPT_ANSWER_WAIT_MS);
    await first;
    env.planner.calls[0].finish(prose('Fetching.'));
    await settled();
    const session = env.scripts.of(scriptTask(env)!.id);
    session.reportScriptExit({ outcome: 'passed' });
    session.emitExit(0);
    await until(() => scriptTask(env)!.status === 'completed');
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
    await until(() => env.planner.calls.length === 2);

    const reply = answer(await runScript(env));

    expect(reply).toMatchObject({ ok: false, outcome: 'refused' });
    expect(reply.reason).toContain('"!git push"');
    expect(cards(env)).toEqual([]);
  });
});

const ADD_PUSH: TaskOp = { op: 'add', task: { title: 'Push main', type: 'script', commands: PUSH } };
const ADD_FETCH: TaskOp = { op: 'add', task: { title: 'Fetch', type: 'script', commands: [['git', 'fetch']] } };
const byTitle = (env: Env, title: string) => flattenTasks(env.session.planTasks).find((t) => t.title === title)!;

/** The user's turn adds `ops` to a run under way, and stays open. */
async function added(ops: TaskOp[], options: Options = FULL): Promise<Env> {
  const env = await supervised([task('t1', 1)], options);
  await userTurn(env);
  const edit = await env.planner.tools().editPlan!({ ops }, ctx);
  expect(edit.isError, edit.text).toBeFalsy();
  return env;
}

describe('a plan edit that writes a script holding an excluded command', () => {
  it('leaves it for the user to approve, and approves what is written beside it', async () => {
    const env = await added([ADD_PUSH, ADD_FETCH]);
    env.planner.calls[0].finish(prose('Added.'));
    await settled();

    expect(env.session.waitsForApproval(byTitle(env, 'Push main').id)).toBe(true);
    expect(env.session.isApproved(byTitle(env, 'Fetch').id)).toBe(true);
    expect(env.scripts.spawnedIds()).toEqual([byTitle(env, 'Fetch').id]);
  });

  it('leaves it too when the supervisor at Act adds it', async () => {
    const env = await wokenUp(ACT);

    await env.planner.tools().editPlan!({ ops: [ADD_PUSH] }, ctx);
    env.planner.calls.at(-1)!.finish(prose('Added.'));
    await settled();

    expect(env.session.waitsForApproval(byTitle(env, 'Push main').id)).toBe(true);
    expect(env.scripts.spawnedIds()).toEqual([]);
  });

  it('asks on the card when the planner starts it with run_task, and runs once allowed', async () => {
    const env = await added([ADD_PUSH]);

    void env.planner.tools().runTask!({ task: 'Push main' }, ctx);
    await until(() => cards(env).length === 1);
    expect(cards(env)[0].detail).toContain('Your planner allowlist excludes a command in it ("!git push").');
    expect(env.scripts.spawnedIds()).toEqual([]);

    env.session.resolveApproval(cards(env)[0].id, true);
    await until(() => env.scripts.spawnedIds().length === 1);
  });

  it('asks on the card when the planner runs the plan, and starts nothing on a no', async () => {
    const env = await added([ADD_PUSH]);

    const reply = env.planner.tools().runPlan!({}, ctx);
    await until(() => cards(env).length === 1);
    expect(cards(env)[0].detail).toContain('"!git push"');
    env.session.resolveApproval(cards(env)[0].id, false);
    await reply;

    expect(env.session.waitsForApproval(byTitle(env, 'Push main').id)).toBe(true);
    expect(env.scripts.spawnedIds()).toEqual([]);
  });

  it('refuses the supervisor\'s run_task with the rule, and its run_plan leaves it waiting', async () => {
    const env = await wokenUp(ACT);
    await env.planner.tools().editPlan!({ ops: [ADD_PUSH] }, ctx);

    const one = answer(await env.planner.tools().runTask!({ task: 'Push main' }, ctx));
    const all = answer(await env.planner.tools().runPlan!({}, ctx));

    expect(one).toMatchObject({ ok: false, outcome: 'refused' });
    expect(one.reason).toContain('"!git push"');
    expect(all.result).toContain('waits for the user: the planner allowlist excludes a command in it ("!git push")');
    expect(cards(env)).toEqual([]);
    expect(env.session.waitsForApproval(byTitle(env, 'Push main').id)).toBe(true);
    expect(env.scripts.spawnedIds()).toEqual([]);
  });

  it('is left out of the run autorun starts a submitted plan with', async () => {
    const env = await supervised([
      task('t1', 1),
      task('s2', 2, { type: 'script', prompt: undefined, taskMode: undefined, commands: PUSH }),
    ], { ...FULL, plan: { status: 'draft' }, execute: false });

    await env.session.execute({ command: 'run_plan' }, { kind: 'autorun', leavesFailed: new Set() });
    await until(() => env.run.spawnedIds().length === 1);
    await settled();

    expect(env.session.waitsForApproval('s2')).toBe(true);
    expect(env.scripts.spawnedIds()).toEqual([]);
  });

  it('still waits once the session is opened again, when autorun approved nothing else', async () => {
    const env = await supervised([task('s1', 1, { type: 'script', prompt: undefined, taskMode: undefined, commands: PUSH })], { ...FULL, plan: { status: 'draft' }, execute: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'autorun', leavesFailed: new Set() });
    await settled();
    expect(env.session.isApproved('s1')).toBe(false);

    const saved = JSON.parse(JSON.stringify(env.session.planState)) as NonNullable<typeof env.session.planState>;
    const again = await supervised(saved.tasks, { ...FULL, plan: saved, execute: false });

    expect(again.session.isApproved('s1')).toBe(false);
    expect(again.session.waitsForApproval('s1')).toBe(true);
  });

  it('runs once the user executes the plan', async () => {
    const env = await added([ADD_PUSH]);
    env.planner.calls[0].finish(prose('Added.'));
    await settled();

    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });

    await until(() => env.scripts.spawnedIds().length === 1);
  });
});

describe('a read-only script, which runs sealed', () => {
  const DELEGATING: Options = { ...FULL, settings: { ...FULL.settings, delegationTokens: 5_000_000 }, delegationOffered: true, fsAdapter: { ...fakeFs(), ...sealingFs() } };
  const check = (script: string): TaskOp => ({ op: 'add', task: { title: 'Check', type: 'script', script, readOnly: true, dependencies: ['t1'] } });

  it('is held only to what an exclusion names in it', async () => {
    const env = await added([check('npm test'), { op: 'add', task: { title: 'Peek', type: 'script', script: 'git push', readOnly: true, dependencies: ['t1'] } }], DELEGATING);

    expect(env.session.isApproved(byTitle(env, 'Check').id)).toBe(true);
    expect(env.session.waitsForApproval(byTitle(env, 'Peek').id)).toBe(true);
  });

  it('loses the user\'s approval of a sealed run when a whole plan writes an excluded command unsealed', async () => {
    const env = await supervised([
      task('t1', 1),
      task('s2', 2, { type: 'script', prompt: undefined, taskMode: undefined, commands: PUSH, readOnly: true, dependencies: ['t1'] }),
    ], DELEGATING);
    expect(env.session.isApproved('s2')).toBe(true);
    env.session.stopExecution();
    await settled();
    await userTurn(env);

    const submit = await env.planner.tools().submitPlan!({ tasks: [
      { id: 't1', title: 'Task t1', prompt: 'do t1', sliceType: 'AFK', autonomy: 'AFK' },
      { id: 's2', title: 'Task s2', type: 'script', commands: PUSH, sliceType: 'AFK', dependencies: ['t1'] },
    ] }, ctx);
    expect(submit.isError, submit.text).toBeFalsy();

    expect(byTitle(env, 'Task s2').readOnly).not.toBe(true);
    expect(env.session.waitsForApproval(byTitle(env, 'Task s2').id)).toBe(true);
  });

  it('loses autorun\'s approval when an edit lifts it out of the seal', async () => {
    const env = await supervised([task('t1', 1)], { ...DELEGATING, plan: { status: 'draft' }, execute: false });
    await userTurn(env);
    await env.planner.tools().editPlan!({ ops: [check('npm test')] }, ctx);
    const { id } = byTitle(env, 'Check');
    expect(env.session.isApproved(id)).toBe(true);

    // An edit op cannot lift a script out of the seal; a whole plan that writes it without the mark does.
    const submit = await env.planner.tools().submitPlan!({ tasks: [
      { id: 't1', title: 'Task t1', prompt: 'do t1', sliceType: 'AFK', autonomy: 'AFK' },
      { id, title: 'Check', type: 'script', script: 'npm test', sliceType: 'AFK', dependencies: ['t1'] },
    ] }, ctx);
    expect(submit.isError, submit.text).toBeFalsy();
    env.planner.calls[0].finish(prose('Changed the check.'));
    await settled();

    expect(byTitle(env, 'Check').readOnly).not.toBe(true);
    expect(env.session.waitsForApproval(byTitle(env, 'Check').id)).toBe(true);
  });
});
