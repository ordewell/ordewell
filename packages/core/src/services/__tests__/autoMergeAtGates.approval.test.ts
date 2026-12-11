import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flattenTasks, type Task } from '../../models/Task';
import { FakeWorktreeIsolation } from '../../testing';
import { ctx, NOW, prose, settled, supervised, task, until, type Env } from './supervisorTestKit';

/**
 * A task the planner adds mid-run waits for the user's Start (ADR-0035), and
 * one behind unmerged work waits at its gate too. Needs-you names the approval
 * it waits for, and Start approves it, then the gate is handled as for any
 * approved task (ADR-0029, "Merge at gates automatically").
 */

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const merged = (iso: FakeWorktreeIsolation) => iso.calls.filter((c) => c.op === 'mergeIntoCheckedOut');
const byTitle = (env: Env, title: string): Readonly<Task> | undefined => flattenTasks(env.session.planTasks).find((t) => t.title === title);

async function plannerAdds(env: Env): Promise<Readonly<Task>> {
  void env.session.continueConversation('also announce it').catch(() => {});
  await until(() => env.planner.calls.length === 1);
  const edit = await env.planner.tools().editPlan!({ ops: [{ op: 'add', task: { title: 'Announce', type: 'ai', prompt: 'announce', ops: true, dependencies: ['c1'], sliceType: 'AFK' } }] } as never, ctx);
  expect(edit.isError).toBeFalsy();
  env.planner.calls[0].finish(prose('Added an announce step.'));
  await settled();
  await until(() => byTitle(env, 'Announce') !== undefined);
  return byTitle(env, 'Announce')!;
}

/** c1 landed and its work not merged (x9 keeps the run going), then the planner adds Announce behind c1. */
async function addedAtGate(mergeAtGatesAutomatically: boolean) {
  const iso = new FakeWorktreeIsolation();
  const env = await supervised([task('c1', 1), task('x9', 2)], { isolation: iso, settings: { supervisorLevel: 'off', mergeAtGatesAutomatically } });
  env.run.of('c1').reportComplete({ status: 'done', summary: 'done' });
  await until(() => flattenTasks(env.session.planTasks).find((t) => t.id === 'c1')!.status === 'completed');
  const added = await plannerAdds(env);
  await settled();
  return { iso, env, added };
}

describe('an added task at a merge gate, with automatic merging on', () => {
  it('control: an added task behind work already merged is listed as waiting for approval', async () => {
    const iso = new FakeWorktreeIsolation();
    const env = await supervised([task('c1', 1), task('o2', 2, { ops: true, dependencies: ['c1'] }), task('x9', 3)], { isolation: iso, settings: { supervisorLevel: 'off', mergeAtGatesAutomatically: true } });
    env.run.of('c1').reportComplete({ status: 'done', summary: 'done' });
    await until(() => merged(iso).length === 1);
    const added = await plannerAdds(env);
    await settled();
    expect(env.session.escalations()).toContainEqual(expect.objectContaining({ kind: 'unapproved', task: expect.objectContaining({ id: added.id }) }));
  });

  it('is listed as waiting for approval, not hidden behind a merge that waits for it', async () => {
    const { iso, env, added } = await addedAtGate(true);
    expect(env.session.mergeGate(added.id)).toEqual(['c1']);
    expect(merged(iso)).toHaveLength(0);
    const listed = env.session.escalations().find((e) => e.task?.id === added.id);
    expect(listed).toMatchObject({ kind: 'unapproved', options: [{ id: 'run', label: 'Start' }] });
    expect(listed!.reason).toContain('Automatic merging then merges the work it waits on.');
  });

  it('says no wait for Merge all once the run waits on nothing but its Start', async () => {
    const { iso, env } = await addedAtGate(true);
    env.run.of('x9').reportComplete({ status: 'done', summary: 'done' });
    await until(() => flattenTasks(env.session.planTasks).find((t) => t.id === 'x9')!.status === 'completed');
    await settled();
    expect(merged(iso)).toHaveLength(0);
    expect(JSON.stringify([env.messages, env.notices, env.session.planState])).not.toContain('Waiting for Merge all');
  });

  it('Start approves it, and the gate merges by itself and starts it', async () => {
    const { iso, env, added } = await addedAtGate(true);
    const outcome = await env.session.execute({ command: 'run_task', task: added.id }, { kind: 'user' });
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.message).toContain('Automatic merging merges that work by itself');
    await until(() => merged(iso).length === 1);
    await until(() => env.run.spawnedIds().includes(added.id));
    expect(env.session.escalations().find((e) => e.task?.id === added.id)).toBeUndefined();
  });
});

describe('an added task at a merge gate, with automatic merging off', () => {
  it('is listed at its gate, and Start approves it and says to Merge all', async () => {
    const { iso, env, added } = await addedAtGate(false);
    expect(env.session.escalations().find((e) => e.task?.id === added.id)).toMatchObject({ kind: 'merge-gate' });
    const outcome = await env.session.execute({ command: 'run_task', task: added.id }, { kind: 'user' });
    expect(outcome).toMatchObject({ ok: false, outcome: 'refused' });
    expect(outcome.message).toContain('Merge all first');
    await settled();
    expect(merged(iso)).toHaveLength(0);
    // Approved now: the user's Merge all is all it waits for, and the run starts it then.
    await env.session.execute({ command: 'merge_all' }, { kind: 'user' });
    await until(() => env.run.spawnedIds().includes(added.id));
  });
});
