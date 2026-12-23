import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RUN_SETTINGS_DEFAULTS, SettingsService, saveSession, type LegacyPlanState } from '@ordewell/core';
import { OrchestratorPool } from '../orchestratorPool';

function savedPlan(): LegacyPlanState {
  return {
    status: 'approved',
    runners: ['claude-code'],
    generatedAt: '2026-10-27T10:00:00.000Z',
    tasks: [
      { id: 't1', order: 1, title: 'Add the limiter', type: 'ai', status: 'pending', description: 'd', dependencies: [], assignedRunner: 'claude-code', subtasks: [], prompt: 'do it' },
    ],
  } as unknown as LegacyPlanState;
}

/** Every open session shows its own run settings; the file is the default the next one opens with (ADR-0030). */
describe('OrchestratorPool run settings', () => {
  let workspace: string;
  let settingsDir: string;
  let savedSettingsPath: string | undefined;
  let pool: OrchestratorPool;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-run-settings-'));
    mkdirSync(join(workspace, '.git'));
    settingsDir = mkdtempSync(join(tmpdir(), 'ordewell-pool-run-settings-file-'));
    savedSettingsPath = process.env.ORDEWELL_SETTINGS_PATH;
    process.env.ORDEWELL_SETTINGS_PATH = join(settingsDir, 'settings.json');
    pool = new OrchestratorPool();
  });

  afterEach(() => {
    pool.destroyAll();
    if (savedSettingsPath === undefined) delete process.env.ORDEWELL_SETTINGS_PATH;
    else process.env.ORDEWELL_SETTINGS_PATH = savedSettingsPath;
    rmSync(workspace, { recursive: true, force: true });
    rmSync(settingsDir, { recursive: true, force: true });
  });

  const adopt = (id: string): void => {
    const meta = saveSession(savedPlan(), id, workspace, id);
    pool.adoptSavedSession(meta.id, workspace);
  };

  it('keeps each live session’s values, writes the file, and seeds a session opened later from it', () => {
    adopt('session-a');
    adopt('session-b');

    expect(pool.getSettings('session-a').run).toMatchObject({ supervisorLevel: 'watch', autorun: false });

    // B is given a value of its own first, so A's change has something to not overwrite.
    pool.updateRunSettings({ supervisorLevel: 'off' }, 'session-b');
    pool.updateRunSettings({ supervisorLevel: 'act', autorun: true }, 'session-a');

    expect(pool.getSettings('session-a').run).toMatchObject({ supervisorLevel: 'act', autorun: true });
    expect(pool.getSettings('session-b').run).toMatchObject({ supervisorLevel: 'off', autorun: false });
    expect(new SettingsService().getRunSettings()).toMatchObject({ supervisorLevel: 'act', autorun: true });

    adopt('session-c');

    expect(pool.getSettings('session-c').run).toMatchObject({ supervisorLevel: 'act', autorun: true });
  });

  it('shows a reopened run at the level its supervisor reads, and the user’s change reaches that run', () => {
    // A run left at Watch, reopened after a restart with the file at Act.
    new SettingsService().updateRunSettings({ supervisorLevel: 'act', supervisorRetryLimit: 4 });
    const meta = saveSession({ ...savedPlan(), runSettings: { supervisorLevel: 'watch', mergeAtGatesAutomatically: false, supervisorRetryLimit: 4, wakeUpReadBudget: 12 } }, 'session-r', workspace, 'session-r');
    pool.adoptSavedSession(meta.id, workspace);

    expect(pool.getSettings('session-r').run).toMatchObject({ supervisorLevel: 'watch', supervisorRetryLimit: 4 });

    pool.updateRunSettings({ supervisorLevel: 'act' }, 'session-r');

    expect(pool.getSettings('session-r').run.supervisorLevel).toBe('act');
    expect(pool.getPlan('session-r')?.runSettings?.supervisorLevel).toBe('act');
  });

  it('answers the file for a session it is not holding, and for no session at all', () => {
    new SettingsService().updateRunSettings({ supervisorLevel: 'off' });

    expect(pool.getSettings('closed').run).toEqual({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' });
    expect(pool.getSettings().run).toEqual({ ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' });
  });

  it('reports the globally saved log cleanup days for an open session', () => {
    const run = { ...RUN_SETTINGS_DEFAULTS, logCleanupDays: 30 };
    (pool as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', { runSettings: () => run, leaveAsItStands: vi.fn(), destroy: vi.fn(), plannerChoice: () => undefined });
    new SettingsService().updateRunSettings({ logCleanupDays: 90 });

    expect(pool.getSettings('s1').run.logCleanupDays).toBe(90);
    expect(pool.getSettings().run.logCleanupDays).toBe(90);
  });
});
