import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RUN_SETTINGS_DEFAULTS, SettingsService, type SettingsResponse } from '@ordewell/core';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { settingsRoute } from '../settings';
import { plansRoute } from '../plans';

/** Run settings are the user's, saved machine-wide and changed through this route (ADR-0030). */
describe('run settings over /api/settings', () => {
  let dir: string;
  let pool: OrchestratorPool;
  let app: Hono;
  const savedPath = process.env.ORDEWELL_SETTINGS_PATH;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-run-settings-'));
    process.env.ORDEWELL_SETTINGS_PATH = path.join(dir, 'settings.json');
    pool = new OrchestratorPool();
    app = new Hono().route('/api/settings', settingsRoute(pool)).route('/api/plans', plansRoute(pool));
  });

  afterEach(() => {
    pool.destroyAll();
    if (savedPath === undefined) delete process.env.ORDEWELL_SETTINGS_PATH;
    else process.env.ORDEWELL_SETTINGS_PATH = savedPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const patch = (body: unknown) => app.request('/api/settings', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('answers the run settings, each at its default until the user sets it', async () => {
    const body = await (await app.request('/api/settings')).json() as SettingsResponse;

    expect(body.run).toEqual({ supervisorLevel: 'watch', mergeAtGatesAutomatically: false, plannedWithTrailer: true, tasksUseClaudeAiConnectors: false, logCleanupDays: 60, sessionDeletionDays: 0, autorun: false, supervisorRetryLimit: 2, wakeUpReadBudget: 12, delegationTokens: 200_000_000, delegationBudget: 200_000_000, delegationUnlimited: false, delegationDepth: 2 });
  });

  it('says whether this daemon offers delegation: in any build, unless ORDEWELL_DELEGATION=0 (ADR-0055 D21)', async () => {
    expect(process.env.ORDEWELL_DELEGATION).toBeUndefined();
    expect(((await (await app.request('/api/settings')).json()) as SettingsResponse).delegationOffered).toBe(true);
    expect(((await (await patch({ run: { autorun: true } })).json()) as SettingsResponse).delegationOffered).toBe(true);

    vi.stubEnv('ORDEWELL_DELEGATION', '0');
    try {
      expect(((await (await app.request('/api/settings')).json()) as SettingsResponse).delegationOffered).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps subplanners off for who switched them off, and on for who never did (ADR-0055 D21)', async () => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ delegationTokens: 0, delegationBudget: 5_000_000 }));
    expect(((await (await app.request('/api/settings')).json()) as SettingsResponse).run).toMatchObject({ delegationTokens: 0, delegationBudget: 5_000_000 });

    const on = await patch({ run: { delegationTokens: 5_000_000 } });
    expect(((await on.json()) as SettingsResponse).run.delegationTokens).toBe(5_000_000);
    expect(new SettingsService().getRunSettings().delegationTokens).toBe(5_000_000);
  });

  it('lets one surface show the note on subplanners, once for each runner it is about (ADR-0055 D22)', async () => {
    const claim = async (body: unknown) => {
      const res = await app.request('/api/settings/subplanner-note', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return [res.status, (await res.json() as { show?: boolean }).show];
    };
    expect(await claim({ runners: ['openrouter'] })).toEqual([200, true]);
    expect(await claim({ runners: ['openrouter'] })).toEqual([200, false]);
    expect(await claim({ runners: ['openrouter', 'openai'] })).toEqual([200, true]);
    expect(await claim({ runners: ['no-such-runner'] })).toEqual([200, false]);
    expect(await claim({ runners: 'openrouter' })).toEqual([400, undefined]);
  });

  it('names the line Ordewell ends its commits with to the first surface that asks to show it, and not while it is off (ADR-0030)', async () => {
    const line = async () => (await (await app.request('/api/settings/trailer-note', { method: 'POST' })).json() as { line?: string }).line;
    await patch({ run: { plannedWithTrailer: false } });
    expect(await line()).toBeUndefined();
    await patch({ run: { plannedWithTrailer: true } });
    expect(await line()).toBe('This commit will end with Planned-with: Ordewell. `ordewell trailer off` removes it.');
    expect(await line()).toBeUndefined();
  });

  it('saves a change for every session and answers the settings as they now stand', async () => {
    const res = await patch({ run: { supervisorLevel: 'act', autorun: true } });

    expect(res.status).toBe(200);
    expect((await res.json() as SettingsResponse).run).toMatchObject({ supervisorLevel: 'act', autorun: true });
    expect(new SettingsService().getRunSettings()).toMatchObject({ supervisorLevel: 'act', autorun: true });
  });

  it('saves log cleanup days, reads a bad hand-edited value as 60, and refuses a bad write', async () => {
    expect((await patch({ run: { logCleanupDays: 90 } })).status).toBe(200);
    expect(new SettingsService().getRunSettings().logCleanupDays).toBe(90);
    expect((await patch({ run: { logCleanupDays: 0 } })).status).toBe(200);
    expect(new SettingsService().getRunSettings().logCleanupDays).toBe(0);

    for (const logCleanupDays of [6, 3651, 7.5, '90']) {
      const refused = await patch({ run: { logCleanupDays } });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toMatch(/7 to 3650/);
    }
    expect(new SettingsService().getRunSettings().logCleanupDays).toBe(0);

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ logCleanupDays: 3 }));
    expect(new SettingsService().getRunSettings().logCleanupDays).toBe(60);
  });

  it('saves the days before an unused session is deleted, and refuses a number under 30', async () => {
    expect((await patch({ run: { sessionDeletionDays: 90 } })).status).toBe(200);
    expect(new SettingsService().getRunSettings().sessionDeletionDays).toBe(90);

    for (const sessionDeletionDays of [9, 29, 3651, 45.5, '90']) {
      const refused = await patch({ run: { sessionDeletionDays } });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toMatch(/30 to 3650/);
    }
    expect(new SettingsService().getRunSettings().sessionDeletionDays).toBe(90);

    expect((await patch({ run: { sessionDeletionDays: 0 } })).status).toBe(200);
    expect(new SettingsService().getRunSettings().sessionDeletionDays).toBe(0);
  });

  it('lets tasks use the claude.ai connectors once the user says so, and refuses anything but on or off', async () => {
    expect((await patch({ run: { tasksUseClaudeAiConnectors: true } })).status).toBe(200);
    expect(new SettingsService().getRunSettings().tasksUseClaudeAiConnectors).toBe(true);
    expect((await patch({ run: { tasksUseClaudeAiConnectors: 'yes' } })).status).toBe(400);
    expect(new SettingsService().getRunSettings().tasksUseClaudeAiConnectors).toBe(true);
    expect((await patch({ run: { tasksUseClaudeAiConnectors: false } })).status).toBe(200);
    expect(new SettingsService().getRunSettings().tasksUseClaudeAiConnectors).toBe(false);
  });

  it('turns the Planned-with line off for every later commit, and refuses anything but on or off', async () => {
    expect((await patch({ run: { plannedWithTrailer: false } })).status).toBe(200);
    expect(new SettingsService().getRunSettings().plannedWithTrailer).toBe(false);

    const refused = await patch({ run: { plannedWithTrailer: 'off' } });
    expect(refused.status).toBe(400);
    expect(new SettingsService().getRunSettings().plannedWithTrailer).toBe(false);
  });

  it('applies the change to the named session\'s run at once', async () => {
    let run = { ...RUN_SETTINGS_DEFAULTS };
    const applyRunSettings = vi.fn((changes: Partial<typeof RUN_SETTINGS_DEFAULTS>) => { run = { ...run, ...changes }; });
    (pool as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', { runSettings: () => run, plannerChoice: () => undefined, applyRunSettings, leaveAsItStands: vi.fn(), destroy: vi.fn() });

    const res = await patch({ run: { mergeAtGatesAutomatically: true }, sessionId: 's1' });

    expect(applyRunSettings).toHaveBeenCalledWith({ mergeAtGatesAutomatically: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as SettingsResponse).run).toMatchObject({ mergeAtGatesAutomatically: true });
  });

  it('answers a live session with its own values, and an unknown or missing id with the file’s', async () => {
    const run = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' as const, autorun: true };
    (pool as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', { runSettings: () => run, plannerChoice: () => undefined, leaveAsItStands: vi.fn(), destroy: vi.fn() });
    new SettingsService().updateRunSettings({ supervisorLevel: 'off' });

    const live = await (await app.request('/api/settings?sessionId=s1')).json() as SettingsResponse;
    const unknown = await (await app.request('/api/settings?sessionId=closed')).json() as SettingsResponse;
    const none = await (await app.request('/api/settings')).json() as SettingsResponse;

    expect(live.run).toMatchObject({ supervisorLevel: 'act', autorun: true });
    expect(unknown.run).toMatchObject({ supervisorLevel: 'off', autorun: false });
    expect(none.run).toMatchObject({ supervisorLevel: 'off', autorun: false });
  });

  it('answers the session\'s values even when the same write changes a global setting', async () => {
    const run = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' as const };
    (pool as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', { runSettings: () => run, plannerChoice: () => undefined, leaveAsItStands: vi.fn(), destroy: vi.fn() });

    const res = await patch({ modelAllowlist: { opencode: ['a/b'] }, sessionId: 's1' });

    expect(res.status).toBe(200);
    expect(((await res.json()) as SettingsResponse).run).toMatchObject({ supervisorLevel: 'act' });
  });

  it('refuses a value outside its range, saving nothing and applying nothing', async () => {
    const applyRunSettings = vi.fn();
    (pool as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', { applyRunSettings, leaveAsItStands: vi.fn(), destroy: vi.fn() });

    const res = await patch({ run: { supervisorLevel: 'act', supervisorRetryLimit: -1 }, sessionId: 's1' });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/retry limit/i);
    expect(new SettingsService().getRunSettings().supervisorLevel).toBe('watch');
    expect(applyRunSettings).not.toHaveBeenCalled();
  });

  it('saves the depth within ADR-0055 D19\'s cap, and refuses one past it', async () => {
    const saved = await patch({ run: { delegationDepth: 4 } });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as SettingsResponse).run).toMatchObject({ delegationDepth: 4 });

    const deep = await patch({ run: { delegationDepth: 5 } });
    expect(deep.status).toBe(400);
    expect(((await deep.json()) as { error: string }).error).toBe("The subplanner depth must be a whole number of levels, 1 to 4.");
    expect(new SettingsService().getRunSettings()).toMatchObject({ delegationDepth: 4 });
  });

  it('takes a removed limit an older client still sends, alone or beside another setting, and keeps none of it', async () => {
    expect((await patch({ run: { tasksPerChildPlan: 50 } })).status).toBe(200);
    const both = await patch({ run: { delegationDepth: 3, delegatedTasksPerPlan: 99 } });
    expect(both.status).toBe(200);
    const { run } = (await both.json()) as SettingsResponse;
    expect(run.delegationDepth).toBe(3);
    expect(run).not.toHaveProperty('delegatedTasksPerPlan');
    expect(run).not.toHaveProperty('tasksPerChildPlan');
  });

  it('has no per-plan settings route any more', async () => {
    (pool as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', { leaveAsItStands: vi.fn(), destroy: vi.fn() });
    const settings = await app.request('/api/plans/s1/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"supervisorLevel":"act"}' });
    const lower = await app.request('/api/plans/s1/supervisor/lower', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"level":"off"}' });

    expect([settings.status, lower.status]).toEqual([404, 404]);
  });
});
