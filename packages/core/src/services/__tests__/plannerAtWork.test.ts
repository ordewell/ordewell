import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NOW, settled, supervised, task, until } from './supervisorTestKit';

/* What a phone's notices wait for (ADR-0088, "What is told"): a planner turn that runs, or one the run's news is about to open. */

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

it('is at work from the news that wakes it, before its turn has opened', async () => {
  const { session, run } = await supervised([task('broken', 1), task('beside', 2)], { settings: { supervisorLevel: 'act' } });
  await until(() => run.spawnedIds().includes('broken'));
  expect(session.plannerAtWork).toBe(false);
  run.of('broken').reportComplete({ status: 'failed', summary: 'no', reason: 'x' });
  run.of('broken').emitTurnEnd('completed');
  await settled();
  await until(() => session.planTasks.some(({ id, status }) => id === 'broken' && status === 'failed'));
  expect(session.plannerTurnId).toBeUndefined();
  expect(session.plannerAtWork).toBe(true);
  session.destroy();
});
