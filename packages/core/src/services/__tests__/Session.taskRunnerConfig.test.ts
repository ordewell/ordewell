import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSession, testWorkspace } from './sessionTestKit';
import { heldPlanner, plan, recordingRunner, task } from './supervisorTestKit';
import { fakeSpawn } from './harnessTestKit';
import { RUN_SETTINGS_DEFAULTS, SettingsService } from '../SettingsService';
import { sessionRuntimeSettings, type SessionDeps } from '../createSession';
import { StructuredRunner } from '../StructuredRunner';

/** A session over `runner` and `settings` with its one task started. */
async function startedTask(runner: SessionDeps['runner'], settings: SessionDeps['settings']) {
  const session = makeSession({ runner, aiService: heldPlanner().aiService, settings });
  session.loadPlan(plan([task('parent', 1, { type: 'user', subtasks: [{ ...task('t1', 1), status: 'awaiting_user', awaitingReason: 'usage-limit', runnerSessionId: 'native-saved' }] })]), 'build it', testWorkspace);
  await session.execute({ command: 'retry_task', task: 't1', from: 'session' }, { kind: 'user' });
  return session;
}

/** Starts one task in a session over `settings` and returns what its runner was spawned with. */
async function spawnedWith(settings: ReturnType<SessionDeps['settings']>) {
  const run = recordingRunner();
  const session = await startedTask(run.runner, () => settings);
  session.destroy();
  return run.runner.spawn.mock.calls[0][0];
}

/** The environment a Claude task process gets from a session reading the settings file holding `file`. */
async function taskEnvWith(file: Record<string, unknown>): Promise<NodeJS.ProcessEnv> {
  const settingsFile = path.join(mkdtempSync(path.join(tmpdir(), 'task-runner-config-')), 'settings.json');
  writeFileSync(settingsFile, JSON.stringify(file));
  vi.stubEnv('ORDEWELL_SETTINGS_PATH', settingsFile);
  const spawned = fakeSpawn([]);
  const runner = new StructuredRunner({ process: { spawn: spawned.spawn, resolvePath: async () => '/usr/bin', platform: 'linux', isDirectory: () => true, exists: () => true } });
  const session = await startedTask(runner, () => sessionRuntimeSettings(new SettingsService().getAll()));
  await vi.waitFor(() => expect(spawned.lastLaunch()).toBeDefined());
  const env = spawned.lastEnv();
  runner.stopAll();
  session.destroy();
  return env;
}

describe('the taskRunnerConfig setting', () => {
  it('reaches the runner a task is spawned on', async () => {
    const opts = await spawnedWith({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' }, taskRunnerConfig: 'minimal' });
    expect(opts.runnerConfig).toBe('minimal');
  });

  it('is absent from the spawn when the file does not set it', async () => {
    const opts = await spawnedWith({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } });
    expect(opts).not.toHaveProperty('runnerConfig');
  });
});

describe('the claude.ai connectors of a task, in a session', () => {
  beforeEach(() => { vi.stubEnv('ENABLE_CLAUDEAI_MCP_SERVERS', undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    [undefined, undefined, 'false'],
    ['user', undefined, 'false'],
    ['minimal', undefined, 'false'],
    [undefined, true, undefined],
    ['user', true, undefined],
    ['minimal', true, 'false'],
  ] as const)('under taskRunnerConfig %s with the setting %s are ENABLE_CLAUDEAI_MCP_SERVERS=%s', async (taskRunnerConfig, connectors, expected) => {
    const env = await taskEnvWith({ ...(taskRunnerConfig ? { taskRunnerConfig } : {}), ...(connectors ? { tasksUseClaudeAiConnectors: true } : {}) });
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe(expected);
  });
});
