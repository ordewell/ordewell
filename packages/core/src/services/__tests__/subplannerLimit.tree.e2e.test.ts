/*
 * The person's token limit for one subplanner, further down and later (ADR-0056
 * M5): plans below it stop and go on with it, one question for them all, and a
 * restart of the daemon loses neither the question nor either answer. On real
 * repositories, with only the planners and the runners faked.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LeaseHost } from '../sessionLease';
import { removeDir } from '../../testing';
import { loadSession } from '../../utils/sessionStore';
import type { Session } from '../createSession';
import { closeSessions, type PlannerTurn as Turn } from './sessionTestKit';
import { check, roots, SIGNAL, SUBMIT, statusOf, tree, wait } from './childRunLifecycleKit';
import { LIMIT, limitQuestions, passes, reading, REPORT, shared, spendingRunner, spends } from './subplannerLimitKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const soon = { timeout: 20_000 };
const USER = { kind: 'user' } as const;
/** Reports done as soon as it can: any turn before that ends with nothing said. */
const DONE_WHEN_READY: Turn = async (tools) => { await tools.taskComplete!({ status: 'done', summary: 'It is done.', commit: { subject: 'Do it' } }, { signal: SIGNAL }); };
const times = (turn: Turn, n: number): Turn[] => Array.from({ length: n }, () => turn);
const atLimit = (session: Session) => vi.waitFor(() => expect(limitQuestions(session)).toHaveLength(1), soon);

/** `d` hands all of it to `n`, two levels down, whose `a` spends the limit and works on. */
const twoLevels = (fake: ReturnType<typeof spendingRunner>, turns: Turn[] = []) => tree([
  SUBMIT([
    { id: 'n', order: 1, title: 'Nested', description: 'n', type: 'delegated', goal: 'Look at a and b', readOnly: true, sliceType: 'AFK', assignedRunner: 'claude-code', dependencies: [] },
    { ...reading('nc', 2, ['n']), title: 'Check nested' },
    reading('s', 3),
  ]),
  SUBMIT([reading('a', 1), reading('b', 2, ['a'])]),
  ...turns,
], { runner: fake.runner, tokens: () => LIMIT, tasks: [shared('d', 1), check()] });
const WORKS_ON = { record: { inputTokens: 1_000 } };

describe('plans two levels down', () => {
  it('stop together with one question, and go on together in their own sessions', async () => {
    const fake = spendingRunner({ a: [{ ...spends(1_900_000), after: 400 }, passes(50_000)], b: [passes(50_000)], s: [WORKS_ON, passes(50_000)] });
    const { parent } = twoLevels(fake, times(DONE_WHEN_READY, 12));
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    await wait(200);
    // `a` is two levels down and `s` one: both are cut, whichever met the limit, and the person is asked once.
    expect(limitQuestions(parent).map(({ task }) => task?.id)).toEqual(['d']);
    expect(parent.escalations()).toHaveLength(1);
    expect(new Set(fake.stopped)).toEqual(new Set(['a', 's']));
    const before = fake.spawned.length;
    await wait(300);
    expect(fake.spawned).toHaveLength(before);

    await parent.answerEscalation(limitQuestions(parent)[0].id, 'approve');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    for (const id of ['a', 's']) expect(fake.starts.filter(({ taskId }) => taskId === id).map(({ resumed }) => resumed)).toEqual([false, true]);
    parent.destroy();
  });

  it('all end on Stop here, with one closing turn, for the main subplanner alone', async () => {
    const fake = spendingRunner({ a: [{ ...spends(1_900_000), after: 400 }], s: [WORKS_ON] });
    const { parent, planner } = twoLevels(fake, [REPORT]);
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    await wait(200);
    const asked = planner.asked.length;
    const started = fake.spawned.length;
    await parent.answerEscalation(limitQuestions(parent)[0].id, 'reject');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);
    expect(planner.asked.slice(asked)).toEqual([expect.stringContaining('last turn')]);
    expect(fake.spawned).toHaveLength(started);
    parent.destroy();
  });
});

describe('a restart while the question waits', () => {
  /** The process dies with the question asked: what the disk held then is what the next one finds. */
  const crashed = async (steps: Parameters<typeof spendingRunner>[0], nested = false) => {
    const { parent, root } = nested ? twoLevels(spendingRunner(steps)) : tree([SUBMIT([reading('a', 1), reading('b', 2, ['a'])])], { runner: spendingRunner(steps).runner, tokens: () => LIMIT, tasks: [shared('d', 1), check()] });
    await parent.execute({ command: 'run_plan' }, USER);
    await atLimit(parent);
    const [asked] = limitQuestions(parent);
    await wait(100);
    const image = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-limit-image-')));
    roots.push(image);
    const sessions = join(root, '.ordewell', 'sessions');
    cpSync(sessions, image, { recursive: true });
    parent.destroy();
    await parent.gone;
    const again = (turns: Turn[], fake: ReturnType<typeof spendingRunner>) => {
      rmSync(sessions, { recursive: true, force: true });
      cpSync(image, sessions, { recursive: true, filter: (from) => !from.endsWith('lease.json') });
      return tree(turns, { root, plan: loadSession('session-root', root)!.plan, runner: fake.runner, leaseHost: new LeaseHost(), tokens: () => LIMIT });
    };
    return { asked, again };
  };

  it('asks the same question still, and Continue goes on in the session that was cut', async () => {
    const { asked, again } = await crashed({ a: [spends(1_900_000)] });
    const fake = spendingRunner({ a: [passes(100_000)], b: [passes(100_000)] });
    const { parent } = again(times(DONE_WHEN_READY, 6), fake);
    expect(limitQuestions(parent)).toMatchObject([{ id: asked.id, reason: asked.reason, options: asked.options }]);
    expect(parent.awaitsCheckpoint('d')).toBe(true);
    expect(fake.spawned).toEqual([]);

    expect(await parent.answerEscalation(asked.id, 'approve')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    expect(fake.starts.map(({ taskId, resumed }) => [taskId, resumed])).toEqual(expect.arrayContaining([['a', true], ['b', false]]));
    parent.destroy();
  });

  it('goes on two levels down in the session that was cut', async () => {
    const { asked, again } = await crashed({ a: [{ ...spends(1_900_000), after: 400 }], s: [WORKS_ON] }, true);
    const fake = spendingRunner({ a: [passes(50_000)], b: [passes(50_000)], s: [passes(50_000)] });
    const { parent } = again(times(DONE_WHEN_READY, 12), fake);
    await parent.answerEscalation(asked.id, 'approve');
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), soon);
    for (const id of ['a', 's']) expect(fake.starts.filter(({ taskId }) => taskId === id)).toMatchObject([{ resumed: true }]);
    parent.destroy();
  });

  it('takes Stop here too: its planner reports, and nothing else starts', async () => {
    const { asked, again } = await crashed({ a: [spends(1_900_000)] });
    const fake = spendingRunner({});
    const { parent, planner } = again([REPORT], fake);
    expect(await parent.answerEscalation(asked.id, 'reject')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), soon);
    expect(planner.asked).toHaveLength(1);
    expect(planner.asked[0]).toContain('last turn');
    expect(parent.planTasks.find(({ id }) => id === 'd')?.verdict?.reason).toContain('a found the leak');
    expect(fake.spawned).toEqual([]);
    parent.destroy();
  });

  it('is left alone by a planner that runs the plan', async () => {
    const { asked, again } = await crashed({ a: [spends(1_900_000)] });
    const { parent } = again([], spendingRunner({}));
    await parent.execute({ command: 'run_plan' }, { kind: 'supervisor', level: 'act' });
    expect(limitQuestions(parent).map(({ id }) => id)).toEqual([asked.id]);
    parent.destroy();
  });
});
