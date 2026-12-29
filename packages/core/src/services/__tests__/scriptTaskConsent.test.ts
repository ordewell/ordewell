import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../models/Task';
import { fakeFs, sealingFs, taskOf } from './sessionTestKit';
import { ctx, NOW, prose, settled, supervised, task, until, type Env } from './supervisorTestKit';
import type { TaskOp } from '../TaskOps';

/**
 * Consent is to a body (ADR-0035): a script task in a plan the user executed
 * is approved with it, and an edit that changes what it runs takes it out of
 * the approval record, so the scheduler holds it until the user approves the
 * new body.
 */

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

const push = [['git', 'push', 'origin', 'main']];

/** A run of a change task and the script that pushes it, the user's next turn open and answered with `ops`. */
async function editedDuringRun(ops: TaskOp[]): Promise<Env> {
  const env = await supervised(
    [task('t1', 1), task('s2', 2, { type: 'script', prompt: undefined, taskMode: undefined, commands: push, dependencies: ['t1'] })],
    { settings: { supervisorLevel: 'off', autorun: false } },
  );
  void env.session.continueConversation('push the tags too');
  await until(() => env.planner.calls.length === 1);
  const edit = await env.planner.tools().editPlan!({ ops }, ctx);
  expect(edit.isError).toBeFalsy();
  env.planner.calls[0].finish(prose('Changed the push.'));
  await settled();
  return env;
}

const approved = (env: Env) => env.session.planState!.approvedTasks ?? [];

describe('a script task\'s body and the approval record', () => {
  it('is approved with the plan the user executed, and runs once its dependency finishes', async () => {
    const env = await supervised([task('t1', 1), task('s2', 2, { type: 'script', prompt: undefined, taskMode: undefined, commands: push, dependencies: ['t1'] })]);

    expect(approved(env)).toEqual(['t1', 's2']);
    env.run.of('t1').reportComplete({ status: 'done', summary: '' });

    await until(() => env.scripts.spawnedIds().includes('s2'));
    expect(env.scripts.runner.spawn).toHaveBeenCalledWith(expect.objectContaining({ script: { commands: push, timeoutMs: 600_000 } }));
    expect(env.run.spawnedIds()).toEqual(['t1']);
  });

  it('leaves the approved set when an edit changes its body, and the scheduler does not start it', async () => {
    const env = await editedDuringRun([{ op: 'update', taskId: 's2', changes: { commands: [['git', 'push', 'origin', 'main', '--tags']] } }]);

    expect(approved(env)).toEqual(['t1']);
    expect(env.session.waitsForApproval('s2')).toBe(true);

    env.run.of('t1').reportComplete({ status: 'done', summary: '' });
    await until(() => taskOf(env.session, 't1')!.status === 'completed');
    await settled();

    expect(env.scripts.spawnedIds()).toEqual([]);
    expect(taskOf(env.session, 's2')!.status).not.toBe('in_progress');
  });

  it('leaves it too when an edit changes only its time limit', async () => {
    const env = await editedDuringRun([{ op: 'update', taskId: 's2', changes: { timeoutMs: 1_000 } }]);

    expect(approved(env)).toEqual(['t1']);
  });

  it('keeps it approved through an edit that leaves what it runs alone', async () => {
    const env = await editedDuringRun([{ op: 'update', taskId: 's2', changes: { title: 'Push main' } }]);

    expect(approved(env)).toEqual(['t1', 's2']);
  });

  it('runs the new body once the user approves it by executing the plan', async () => {
    const env = await editedDuringRun([{ op: 'update', taskId: 's2', changes: { commands: [['git', 'push', '--tags']] } }]);
    env.run.of('t1').reportComplete({ status: 'done', summary: '' });
    await until(() => taskOf(env.session, 't1')!.status === 'completed');

    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });

    await until(() => env.scripts.spawnedIds().includes('s2'));
    expect(env.scripts.runner.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ script: { commands: [['git', 'push', '--tags']], timeoutMs: 600_000 } }));
  });
});

describe('consent to a script task does not outlive its type', () => {
  it('leaves the approved set when an edit makes the approved script an AI task, which the scheduler then does not start', async () => {
    const env = await editedDuringRun([{ op: 'update', taskId: 's2', changes: { type: 'ai', prompt: 'do something else entirely' } }]);

    expect(approved(env)).toEqual(['t1']);
    env.run.of('t1').reportComplete({ status: 'done', summary: '' });
    await until(() => taskOf(env.session, 't1')!.status === 'completed');
    await settled();

    expect(env.run.spawnedIds()).toEqual(['t1']);
    expect(env.session.waitsForApproval('s2')).toBe(true);
  });
});

describe('what an approved task may do, and the approval record', () => {
  const DELEGATING = { config: { autonomousMode: false }, settings: { supervisorLevel: 'off' as const, autorun: false, delegationTokens: 5_000_000 }, delegationOffered: true, fsAdapter: { ...fakeFs(), ...sealingFs() } };
  const T1 = { id: 't1', title: 'Task t1', prompt: 'do t1', sliceType: 'AFK' as const, autonomy: 'AFK' as const };
  const S2 = { id: 's2', title: 'Task s2', type: 'script' as const, commands: push, sliceType: 'AFK' as const, dependencies: ['t1'] };
  const script = (over: Partial<Task> = {}) => task('s2', 2, { type: 'script', prompt: undefined, taskMode: undefined, commands: push, dependencies: ['t1'], ...over });

  /** The user's turn over a stopped run of `second` behind task 1, all approved, in which the planner writes the whole plan again, and `checks` with it. */
  async function restated(second: Task, written: object, checks: { stood?: Task[]; written?: object[] } = {}): Promise<Env> {
    const env = await supervised([task('t1', 1), second, ...checks.stood ?? []], DELEGATING);
    expect(approved(env)).toEqual(['t1', second.id, ...(checks.stood ?? []).map(({ id }) => id)]);
    env.session.stopExecution();
    await settled();
    void env.session.continueConversation('tidy the plan').catch(() => {});
    await until(() => env.planner.calls.length === 1);
    const submit = await env.planner.tools().submitPlan!({ tasks: [T1, written, ...checks.written ?? []] as never }, ctx);
    expect(submit.isError, submit.text).toBeFalsy();
    env.planner.calls[0].finish(prose('Tidied it.'));
    await settled();
    return env;
  }

  it('waits for approval again when a whole plan writes an approved sealed script without its seal', async () => {
    const env = await restated(script({ readOnly: true }), S2);

    expect(taskOf(env.session, 's2')!.readOnly).not.toBe(true);
    expect(approved(env)).toEqual(['t1']);
    expect(env.session.waitsForApproval('s2')).toBe(true);
  });

  it('stays approved when a whole plan writes it sealed as it was, or seals it', async () => {
    expect(approved(await restated(script({ readOnly: true }), { ...S2, readOnly: true }))).toEqual(['t1', 's2']);
    expect(approved(await restated(script(), { ...S2, readOnly: true }))).toEqual(['t1', 's2']);
  });

  const review = (over: Partial<Task> = {}) => task('a2', 2, { taskMode: 'plan', dependencies: ['t1'], ...over });
  const A2 = { id: 'a2', title: 'Task a2', prompt: 'do a2', sliceType: 'AFK' as const, autonomy: 'AFK' as const, dependencies: ['t1'] };

  it('waits for approval again when a whole plan writes an approved read-only AI task as one that changes files', async () => {
    const env = await restated(review(), A2);

    expect(approved(env)).toEqual(['t1']);
    expect(env.session.waitsForApproval('a2')).toBe(true);
  });

  it('waits for approval again when an approved change task is written as an ops task', async () => {
    expect(approved(await restated(review({ taskMode: undefined }), { ...A2, ops: true }))).toEqual(['t1']);
  });

  it('stays approved when a whole plan writes an AI task as it was, or read-only', async () => {
    expect(approved(await restated(review(), { ...A2, readOnly: true }))).toEqual(['t1', 'a2']);
    expect(approved(await restated(review({ taskMode: undefined }), { ...A2, readOnly: true }))).toEqual(['t1', 'a2']);
  });

  // A delegated task needs a check that depends on it (ADR-0055 D7).
  const D2 = { id: 'a2', title: 'Task a2', type: 'delegated' as const, goal: 'do a2', grants: ['research'], protectedPaths: ['test'], sliceType: 'AFK' as const, dependencies: ['t1'] };
  const handed = task('a2', 2, { type: 'delegated', prompt: undefined, taskMode: undefined, goal: 'do a2', grants: ['research'], protectedPaths: ['test'], dependencies: ['t1'] });
  const CHECK = { id: 'c3', title: 'Task c3', prompt: 'do c3', sliceType: 'AFK' as const, autonomy: 'AFK' as const, readOnly: true, dependencies: ['a2'] };
  const checks = { stood: [task('c3', 3, { taskMode: 'plan', dependencies: ['a2'] })], written: [CHECK] };

  it('waits for approval again when a whole plan hands an approved AI task to a subplanner, or grants a subplanner more', async () => {
    expect(approved(await restated(review(), D2, checks))).toEqual(['t1', 'c3']);
    expect(approved(await restated(handed, { ...D2, grants: ['research', 'effect'] }, checks))).toEqual(['t1', 'c3']);
  });

  it('stays approved when a whole plan writes a delegated task as it was', async () => {
    expect(approved(await restated(handed, D2, checks))).toEqual(['t1', 'a2', 'c3']);
  });

  it('waits for approval again when an edit or a re-arm lifts read-only, and stays approved when either sets it', async () => {
    const edited = async (second: Task, op: TaskOp): Promise<string[]> => {
      const env = await supervised([task('t1', 1), second], DELEGATING);
      void env.session.continueConversation('change the review').catch(() => {});
      await until(() => env.planner.calls.length === 1);
      const edit = await env.planner.tools().editPlan!({ ops: [op] }, ctx);
      expect(edit.isError, edit.text).toBeFalsy();
      env.planner.calls[0].finish(prose('Changed it.'));
      await settled();
      return approved(env);
    };

    expect(await edited(review(), { op: 'update', taskId: 'a2', changes: { readOnly: false } })).toEqual(['t1']);
    expect(await edited(review({ taskMode: undefined }), { op: 'update', taskId: 'a2', changes: { readOnly: true } })).toEqual(['t1', 'a2']);
    expect(await edited(review({ status: 'failed' }), { op: 'rearm', taskId: 'a2', changes: { readOnly: false } })).toEqual(['t1']);
  });

  it('waits for approval of what a merge or a split makes of approved tasks', async () => {
    const made = async (op: TaskOp): Promise<string[]> => {
      const env = await supervised([task('t1', 1), review(), review({ id: 'a3', order: 3 })], DELEGATING);
      void env.session.continueConversation('reshape it').catch(() => {});
      await until(() => env.planner.calls.length === 1);
      const edit = await env.planner.tools().editPlan!({ ops: [op] }, ctx);
      expect(edit.isError, edit.text).toBeFalsy();
      env.planner.calls[0].finish(prose('Reshaped it.'));
      await settled();
      return env.session.planTasks.filter((t) => env.session.waitsForApproval(t.id)).map((t) => t.title);
    };

    expect(await made({ op: 'merge', taskIds: ['a2', 'a3'], merged: { title: 'Both', readOnly: false } })).toEqual(['Both']);
    expect(await made({ op: 'split', taskId: 'a2', parts: [{ title: 'One' }, { title: 'Two', readOnly: false }] })).toEqual(['One', 'Two']);
  });
});

describe('with autorun on, a script task the planner writes in the user\'s turn', () => {
  /** A run under way, the user's turn adding a script task with `ops`, landed. */
  async function scriptAdded(options: Parameters<typeof supervised>[1], ops?: TaskOp[]): Promise<Env> {
    const env = await supervised([task('t1', 1)], options);
    void env.session.continueConversation('push main');
    await until(() => env.planner.calls.length === 1);
    const edit = await env.planner.tools().editPlan!({ ops: ops ?? [{ op: 'add', task: { title: 'Push main', type: 'script', commands: push } }] }, ctx);
    expect(edit.isError).toBeFalsy();
    env.planner.calls[0].finish(prose('Added the push.'));
    await settled();
    return env;
  }
  const script = (env: Env) => env.session.planTasks.find((t) => t.type === 'script')!;

  it('waits for the user\'s approval under Guarded, and the scheduler does not start it', async () => {
    const env = await scriptAdded({ config: { autonomousMode: false }, settings: { supervisorLevel: 'off', autorun: true } });

    expect(approved(env)).toEqual(['t1']);
    expect(env.session.waitsForApproval(script(env).id)).toBe(true);
    await settled();
    expect(env.scripts.spawnedIds()).toEqual([]);
  });

  it('is approved as it lands under Guarded when the effect allowlist covers it', async () => {
    const env = await scriptAdded({ config: { autonomousMode: false, effectAllowlist: ['git push origin *'] }, settings: { supervisorLevel: 'off', autorun: true } });

    expect(approved(env)).toContain(script(env).id);
  });

  it('is approved as it lands under Full, as run_script would run it', async () => {
    const env = await scriptAdded({ config: { autonomousMode: true }, settings: { supervisorLevel: 'off', autorun: true } });

    expect(approved(env)).toContain(script(env).id);
  });

  it('keeps autorun\'s approval of the AI task written beside it under Guarded', async () => {
    const env = await scriptAdded({ config: { autonomousMode: false }, settings: { supervisorLevel: 'off', autorun: true } }, [
      { op: 'add', task: { title: 'Add a cache', prompt: 'add a cache' } },
      { op: 'add', task: { title: 'Push main', type: 'script', commands: push } },
    ]);
    const cache = env.session.planTasks.find((t) => t.title === 'Add a cache')!;

    expect(approved(env)).toEqual(['t1', cache.id]);
  });

  it('stays unapproved under Guarded when the turn rewrites a script whose card the user denied', async () => {
    const env = await supervised([task('t1', 1)], { config: { autonomousMode: false }, settings: { supervisorLevel: 'off', autorun: true } });
    void env.session.continueConversation('push main');
    await until(() => env.planner.calls.length === 1);
    const reply = env.planner.tools().runScript!({ title: 'Push main', commands: push }, ctx);
    await until(() => env.messages.some((m) => m.type === 'approval_request'));
    const card = env.messages.find((m) => m.type === 'approval_request')!;
    if (card.type !== 'approval_request') throw new Error('no card');
    env.session.resolveApproval(card.id, false);
    await reply;
    const edit = await env.planner.tools().editPlan!({ ops: [{ op: 'update', taskId: '#2', changes: { commands: [['git', 'push', 'origin', 'main', '--force']] } }] }, ctx);
    expect(edit.isError).toBeFalsy();
    env.planner.calls[0].finish(prose('Changed the push.'));
    await settled();

    expect(approved(env)).toEqual(['t1']);
    expect(env.scripts.spawnedIds()).toEqual([]);
  });
});
