/*
 * A subplanner answers only the question it was shown whole (ADR-0029), on
 * real repositories; the rule itself is held in `unreadQuestion.test.ts`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FakeRunnerSession } from '../../testing';
import { removeDir } from '../../testing';
import { closeSessions } from './sessionTestKit';
import { roots, SUBMIT, childTask, heldTasks, tree, WAIT } from './childNavigationKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

describe('a question its runner asked after a person turned the first one down', () => {
  it('is not approved by the turn that read the first, and is once it has been said', async () => {
    const quiet = () => ({ signal: new AbortController().signal });
    let goOn = () => undefined as void;
    const newer = new Promise<void>((resolve) => { goOn = resolve; });
    const replies: string[] = [];
    const runner = heldTasks(['a']);
    const spawned = vi.spyOn(runner.runner, 'spawn');
    const { parent, planners } = tree({
      d: [SUBMIT([childTask('a', 1)]), async (tools) => {
        await newer;
        const approve = async () => { replies.push((await tools.answerCheckpoint!({ task: 'a', answer: 'approve', reason: undefined, raiseTokens: undefined }, quiet())).text); };
        await approve();
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await approve();
      }],
    }, { runner: runner.runner });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(spawned).toHaveBeenCalled(), WAIT);
    const session = await (spawned.mock.results[0].value as Promise<FakeRunnerSession>);
    const [entry] = await parent.children.list();
    const child = (await parent.children.find(entry.sessionId))!;
    void session.callCheckpoint('May I rename the column?');
    await vi.waitFor(() => expect(planners.d.asked.join('\n')).toContain('May I rename the column?'), WAIT);
    expect(await child.control('a', { kind: 'checkpoint', answer: 'reject', question: 'May I rename the column?', reason: 'No.' })).toMatchObject({ ok: true });
    const second = session.callCheckpoint('May I drop the users table?');
    await vi.waitFor(() => expect(child.view().run.tasks.find((task) => task.id === 'a')?.checkpoint).toBe('May I drop the users table?'), WAIT);
    goOn();

    await vi.waitFor(() => expect(replies).toHaveLength(2), WAIT);
    expect(JSON.parse(replies[0])).toMatchObject({ ok: false, outcome: 'refused', reason: expect.stringContaining('May I drop the users table?') });
    expect(JSON.parse(replies[1])).toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ kind: 'continue' });
    parent.destroy();
  });
});
