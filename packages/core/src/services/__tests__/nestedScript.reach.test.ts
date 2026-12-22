import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { createTask, type LegacyPlanState } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import { fakeConfig, FakeRunnerSession, FakeWorktreeIsolation } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import { loadSession, saveSession } from '../../utils/sessionStore';

/**
 * Every route that writes a plan refuses a script task under another task, but
 * a saved session is loaded as it stands. So a surface that asks for consent
 * has to show a script at any depth (ADR-0035).
 */
describe('a script task under another task, in a saved session', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-nested-script-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('loads, and runs once the plan is approved', async () => {
    const nested = createTask({ id: 'sub', order: 1, title: 'Nested', type: 'script', commands: [['echo', 'NESTED']] });
    const parent = createTask({ id: 'top', order: 1, title: 'Parent', prompt: 'do it', subtasks: [nested] });
    saveSession({ tasks: [parent], runners: ['claude-code'], status: 'planning', generatedAt: '', lastUpdated: '' } as unknown as LegacyPlanState, 'goal', dir, 'session-1');
    const plan = loadSession('session-1', dir)!.plan;

    const spawn = vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId, null));
    const runner = { spawn, stop: vi.fn(async () => {}), stopAll: vi.fn(), activeCount: 0 } satisfies IRunner;
    const orchestrator = TaskOrchestrator.compose({
      config: fakeConfig(),
      notifications: fakeNotification(),
      runner,
      scriptRunner: runner,
      output: new BufferedTaskOutputSource(),
      isolation: new FakeWorktreeIsolation(),
      workspaceRoot: () => dir,
    });
    orchestrator.loadPlan(plan.tasks, plan.runners);
    await orchestrator.approveReview();

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'sub', runner: 'script', script: expect.objectContaining({ commands: [['echo', 'NESTED']] }),
    })));
    orchestrator.stop();
  });
});
