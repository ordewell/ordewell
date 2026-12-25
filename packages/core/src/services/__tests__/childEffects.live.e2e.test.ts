/*
 * What changes for a child plan already running as the user changes a setting
 * (ADR-0056 M1, M9), and what its tasks load (M11), on a real repository.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeConfig } from '../../testing';
import { listChildSessions, loadChildSession } from '../../utils/sessionStore';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { CALL, SCRIPT, SUBMIT, check, childTask, delegated, removeRepos, scriptSpy, tree, writingRunner } from './delegationTestKit';
import type { PlannerTurn } from './sessionTestKit';

afterEach(removeRepos);

const PUSH = [['git', 'push', 'origin', 'HEAD:refs/heads/from-child']];
const readOnlyCheck = () => check({ taskMode: 'plan', readOnly: true });
const STOP = CALL({ status: 'blocked', summary: 'Seen enough.' });

describe('what a child\'s task loads', () => {
  it.each([[false, 'minimal'], [true, undefined]] as const)('with "Let tasks use my claude.ai connectors" at %s is %s', async (connectors, expected) => {
    const runner = writingRunner({ a: ['a.txt'] });
    const { parent } = tree([SUBMIT([childTask('a', 1)]), STOP], { runner, settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', delegationTokens: 5_000_000, tasksUseClaudeAiConnectors: connectors } } });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(runner.spawned).toContain('a'), { timeout: 20_000 });
    expect(vi.mocked(runner.spawn).mock.calls.find(([opts]) => opts.taskId === 'a')![0].runnerConfig).toBe(expected);
    parent.destroy();
  });
});

/** A child whose planner lands `first`, then has the user's autonomy changed under it, then goes on with `after`. */
async function switched(from: { autonomousMode: boolean }, to: { autonomousMode: boolean }, after: PlannerTurn[], first: unknown[] = [childTask('a', 1)]) {
  const config = fakeConfig(from);
  const scripts = scriptSpy();
  const land: PlannerTurn = async (tools, text) => {
    await SUBMIT(first)(tools, text);
    config.autonomousMode = to.autonomousMode;
  };
  const { parent, root } = tree([land, ...after], {
    config, scriptRunner: scripts.runner, seals: true, tasks: [delegated(), readOnlyCheck()],
    settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', autorun: true, delegationTokens: 5_000_000 } },
  });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  const plan = () => {
    const [sessionId] = listChildSessions('session-root', root);
    return sessionId ? loadChildSession({ baseDir: root, rootSessionId: 'session-root', sessionId })?.plan : undefined;
  };
  return { parent, scripts, plan };
}

describe('a setting changed under a running child', () => {
  it('seals its next script once the user goes back to Guarded', async () => {
    const { parent, scripts } = await switched({ autonomousMode: true }, { autonomousMode: false }, [SCRIPT({ commands: PUSH }), STOP]);
    await vi.waitFor(() => expect(scripts.spawned).toHaveLength(1), { timeout: 20_000 });
    expect(scripts.spawned[0].sealed).toBeTruthy();
    parent.destroy();
  });

  it('refuses at its start a push that landed under Full with autorun and starts under Guarded', async () => {
    const push = { id: 'push', order: 2, title: 'Push', description: 'push', type: 'script', sliceType: 'AFK', commands: PUSH };
    const { parent, scripts, plan } = await switched({ autonomousMode: true }, { autonomousMode: false }, [STOP], [childTask('a', 1), push]);
    await vi.waitFor(() => expect(plan()?.tasks.find((task) => task.title === 'Push')?.status).toBe('failed'), { timeout: 20_000 });
    expect(scripts.spawned).toEqual([]);
    parent.destroy();
  });

  it('frees its next script once the user goes to Full, and its timeline says whose act it was', async () => {
    const { parent, scripts, plan } = await switched({ autonomousMode: false }, { autonomousMode: true }, [SCRIPT({ commands: PUSH }), STOP]);
    await vi.waitFor(() => expect(scripts.spawned).toHaveLength(1), { timeout: 20_000 });
    expect(scripts.spawned[0].sealed).toBeUndefined();
    await vi.waitFor(() => {
      const said = plan()?.conversationHistory?.find((entry) => entry.execution?.command === 'run_script');
      expect(said?.execution).toMatchObject({ actor: 'subplanner', depth: 1, consent: { by: 'autorun' } });
      expect(said?.content).toBe('The subplanner ran script task #2 "Push", 1 below the main plan, under your autorun in Full: it passed.');
    }, { timeout: 20_000 });
    parent.destroy();
  });
});
