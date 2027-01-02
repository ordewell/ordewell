import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../models/Task';
import { openTaskLog } from '../../utils/taskLogStore';
import { makeSession, testWorkspace } from './sessionTestKit';
import { heldPlanner, NOW, recordingRunner, supervised, task, until } from './supervisorTestKit';

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const plain = (): Task[] => [
  task('review', 1, { loop: { body: ['fix'], maxRounds: 3 } }),
  task('fix', 2, { dependencies: ['review'] }),
];

describe('a reload while round 2 of a loop check runs (ADR-0045)', () => {
  it('hands the restarted check what round 1 found', async () => {
    const env = await supervised(plain(), { openTaskLog });
    const n = (id: string) => env.run.spawnedIds().filter((x) => x === id).length;
    await until(() => n('review') === 1);
    env.run.of('review').reportComplete({ status: 'failed', summary: 'ROUND-ONE-FINDING', reason: 'ROUND-ONE-FINDING' });
    await until(() => n('fix') === 1);
    env.run.of('fix').reportComplete({ status: 'done', summary: 'fixed' });
    await until(() => n('review') === 2);
    // Control: without a reload, round 2 is told.
    expect(env.run.runner.spawn.mock.calls.at(-1)![0].prompt).toContain('ROUND-ONE-FINDING');

    const saved = structuredClone(env.session.planState!);
    // A daemon reload keeps the session id, and with it the logs of its attempts.
    const sessionId = env.session.sessionId;
    env.session.destroy();
    const run = recordingRunner();
    const session = makeSession({ aiService: heldPlanner().aiService, runner: run.runner, openTaskLog });
    session.loadPlan(saved, 'build it', testWorkspace, { sessionId });
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    await until(() => run.spawnedIds().includes('review'));
    const prompt = run.runner.spawn.mock.calls.at(-1)![0].prompt!;
    expect(prompt).toContain('ROUND-ONE-FINDING');
    session.destroy();
  });
});

describe('a loop check that reported structured findings (ADR-0045)', () => {
  it('hands the restarted round 2 what round 1 found', async () => {
    const env = await supervised(plain(), { openTaskLog });
    const n = (id: string) => env.run.spawnedIds().filter((x) => x === id).length;
    await until(() => n('review') === 1);
    env.run.of('review').reportComplete({
      status: 'failed', summary: 'round 1 found a hole', reason: 'a hole', findings: [{ severity: 'major', title: 'Hole 1' }],
    });
    await until(() => n('fix') === 1);
    env.run.of('fix').reportComplete({ status: 'done', summary: 'fixed' });
    await until(() => n('review') === 2);
    // Control: the new attempt's log already exists but is empty, so the
    // findings come from attempt 1's log even without a reload.
    expect(env.run.runner.spawn.mock.calls.at(-1)![0].prompt).toContain('- F1 [major] Hole 1');

    const saved = structuredClone(env.session.planState!);
    const sessionId = env.session.sessionId;
    env.session.destroy();
    const run = recordingRunner();
    const session = makeSession({ aiService: heldPlanner().aiService, runner: run.runner, openTaskLog });
    session.loadPlan(saved, 'build it', testWorkspace, { sessionId });
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    await until(() => run.spawnedIds().includes('review'));
    const prompt = run.runner.spawn.mock.calls.at(-1)![0].prompt!;
    expect(prompt).toContain('- F1 [major] Hole 1');
    expect(prompt).not.toContain('(no previous report captured)');
    expect(prompt).not.toContain('Your previous findings are not structured.');
    session.destroy();
  });
});

describe('a reload while round 3 of a loop check runs (ADR-0045)', () => {
  it("hands the restarted check round 2's findings, not round 1's", async () => {
    const env = await supervised(plain(), { openTaskLog });
    const n = (id: string) => env.run.spawnedIds().filter((x) => x === id).length;
    await until(() => n('review') === 1);
    env.run.of('review').reportComplete({
      status: 'failed', summary: 'round 1 found a hole', reason: 'a hole', findings: [{ severity: 'major', title: 'Hole 1' }],
    });
    await until(() => n('fix') === 1);
    env.run.of('fix').reportComplete({ status: 'done', summary: 'fixed 1' });
    await until(() => n('review') === 2);
    env.run.of('review').reportComplete({
      status: 'failed', summary: 'round 2 found another', reason: 'another hole', findings: [{ severity: 'major', title: 'Hole 2' }],
    });
    await until(() => n('fix') === 2);
    env.run.of('fix').reportComplete({ status: 'done', summary: 'fixed 2' });
    await until(() => n('review') === 3);
    // Control: round 3 is told round 2's findings, not round 1's.
    const control = env.run.runner.spawn.mock.calls.at(-1)![0].prompt!;
    expect(control).toContain('- F1 [major] Hole 2');
    expect(control).not.toContain('Hole 1');

    const saved = structuredClone(env.session.planState!);
    const sessionId = env.session.sessionId;
    env.session.destroy();
    const run = recordingRunner();
    const session = makeSession({ aiService: heldPlanner().aiService, runner: run.runner, openTaskLog });
    session.loadPlan(saved, 'build it', testWorkspace, { sessionId });
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    await until(() => run.spawnedIds().includes('review'));
    const prompt = run.runner.spawn.mock.calls.at(-1)![0].prompt!;
    expect(prompt).toContain('- F1 [major] Hole 2');
    expect(prompt).not.toContain('Hole 1');
    expect(prompt).not.toContain('(no previous report captured)');
    session.destroy();
  });
});
