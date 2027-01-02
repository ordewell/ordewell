import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../models/Task';
import type { TaskLogEvent } from '../../models/TaskLog';
import { sessionDataDir } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { makeSession, testWorkspace } from './sessionTestKit';
import { heldPlanner, NOW, recordingRunner, supervised, task, until } from './supervisorTestKit';

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const plain = (): Task[] => [
  task('review', 1, { loop: { body: ['fix'], maxRounds: 3 } }),
  task('fix', 2, { dependencies: ['review'] }),
];

// A restart that cuts a running check fails it, and its rounds start over (L7).
// A check the user stopped first is still in its round after a restart.
const stop = async (env: Awaited<ReturnType<typeof supervised>>) => {
  const stopped = env.session.execute({ command: 'stop_run' }, { kind: 'user' });
  env.run.of('review').emitExit(143);
  await stopped;
};

describe('a loop check stopped in round 2 and run after a reload (ADR-0045)', () => {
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

    await stop(env);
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
    // Control: without a reload, round 2 is told.
    expect(env.run.runner.spawn.mock.calls.at(-1)![0].prompt).toContain('- F1 [major] Hole 1');

    await stop(env);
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

describe('a loop check stopped in round 3 and run after a reload (ADR-0045)', () => {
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

    await stop(env);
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

describe('what round 3 of a loop check is handed of round 2 (ADR-0045)', () => {
  /** Rounds 1 and 2 fail, then round 2's log is tampered with before the fix lands. */
  async function roundThree(tamper: (log: string) => void): Promise<string> {
    const env = await supervised(plain(), { openTaskLog });
    const n = (id: string) => env.run.spawnedIds().filter((x) => x === id).length;
    for (const round of [1, 2]) {
      await until(() => n('review') === round);
      env.run.of('review').reportComplete({
        status: 'failed', summary: 'a hole', reason: 'a hole', findings: [{ severity: 'major', title: 'Hole ' + round }],
      });
      await until(() => n('fix') === round);
      if (round === 2) tamper(join(sessionDataDir(env.session.sessionId, testWorkspace), 'tasks', 'review', '2.jsonl'));
      env.run.of('fix').reportComplete({ status: 'done', summary: 'fixed' });
    }
    await until(() => n('review') === 3);
    const prompt = env.run.runner.spawn.mock.calls.at(-1)![0].prompt!;
    env.session.destroy();
    return prompt;
  }

  it('reads the accepted report where the host died before writing the verdict (ADR-0081)', async () => {
    const prompt = await roundThree((log) => {
      const events = readFileSync(log, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as TaskLogEvent);
      const reached = events.find((e) => e.type === 'verdict')!;
      const handoff = events.find((e) => e.type === 'handoff')!.handoff;
      writeFileSync(log, JSON.stringify({ ...reached, type: 'reported', handoff }) + '\n');
    });
    expect(prompt).toContain('- F1 [major] Hole 2');
    expect(prompt).not.toContain('Hole 1');
  });

  it("says nothing was captured, not round 1's findings, when round 2's log is lost", async () => {
    const prompt = await roundThree((log) => rmSync(log));
    expect(prompt).toContain('(no previous report captured)');
    expect(prompt).not.toContain('Hole 1');
  });
});
