import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { ModelDetailsStore, SettingsService, globalEnvFile } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { loadDaemonEnv } from '../daemon';
import { WebConfig } from '../adapters/WebConfig';

/*
 * A daemon the desktop app forks inherits the app's environment, which never
 * loaded `~/.ordewell/.env`. It loads the whole file itself at startup, as the
 * CLI does for a daemon it starts, and a value it was launched with wins.
 */

const KEYS = [
  'ORDEWELL_NO_MODELS_DEV', 'ORDEWELL_APPROVAL_DEFAULTS', 'ORDEWELL_APPROVAL_ALLOW', 'ORDEWELL_WEB_READ_BUDGET',
  'ORDEWELL_AUTONOMOUS_MODE', 'OPENROUTER_API_KEY', 'AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT', 'ORDEWELL_MAX_PARALLEL',
] as const;

let dir: string;
let restoreEnv: () => void;

/** The daemon's startup, launched with `launch` over a home whose `.env` holds `lines`. */
function startWith(lines: string[], launch: Partial<Record<(typeof KEYS)[number], string>> = {}): void {
  mkdirSync(dirname(globalEnvFile()), { recursive: true });
  writeFileSync(globalEnvFile(), `${lines.join('\n')}\n`);
  Object.assign(process.env, launch);
  loadDaemonEnv();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-daemon-saved-env-'));
  restoreEnv = setEnv({
    ...homeEnv(join(dir, 'home')),
    ORDEWELL_SETTINGS_PATH: join(dir, 'settings.json'),
    ...Object.fromEntries(KEYS.map((key) => [key, undefined])),
  });
});

afterEach(() => {
  restoreEnv();
  rmSync(dir, { recursive: true, force: true });
});

describe('the daemon loading ~/.ordewell/.env at startup', () => {
  it('turns the models.dev fetch off when the file says so', async () => {
    startWith(['ORDEWELL_NO_MODELS_DEV=1']);
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
    await new ModelDetailsStore({ fetchImpl, cacheDir: () => join(dir, 'cache') }).refresh();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('applies a restricting approval setting the file holds', () => {
    startWith(['ORDEWELL_APPROVAL_DEFAULTS=false', 'export ORDEWELL_APPROVAL_ALLOW="npm test,!git push"']);
    const config = new WebConfig();
    expect(config.approvalDefaults).toBe(false);
    expect(config.approvalPreApproved).toEqual(['npm test', '!git push']);
  });

  it('keeps a value the daemon was launched with over the file\'s, the saved keys and choices too, and loads the rest', () => {
    startWith(
      ['ORDEWELL_WEB_READ_BUDGET=3', 'OPENROUTER_API_KEY=sk-file', 'AI_PROVIDER=gemini', 'ORDEWELL_APPROVAL_DEFAULTS=false', 'ORDEWELL_APPROVAL_ALLOW=npm test'],
      { ORDEWELL_WEB_READ_BUDGET: '7', OPENROUTER_API_KEY: 'sk-launch', AI_PROVIDER: 'openrouter', ORDEWELL_APPROVAL_DEFAULTS: '' },
    );
    expect(new WebConfig().webReadBudget).toBe(7);
    expect(process.env.OPENROUTER_API_KEY).toBe('sk-launch');
    expect(process.env.AI_PROVIDER).toBe('openrouter');
    expect(process.env.ORDEWELL_APPROVAL_DEFAULTS).toBe('');
    expect(new WebConfig().approvalPreApproved).toEqual(['npm test']);
  });

  it('moves an autonomy level the file holds into the settings, as the CLI does, writing nothing else to the file', () => {
    startWith(['OPENROUTER_API_KEY=sk-file', 'ORDEWELL_AUTONOMOUS_MODE=true', 'ORDEWELL_WEB_READ_BUDGET=3']);
    const settings = new SettingsService();
    expect(settings.getAll().autonomousMode).toBe(true);
    expect(settings.autonomousModeOverridden()).toBe(false);
    expect(process.env.ORDEWELL_AUTONOMOUS_MODE).toBeUndefined();
    expect(readFileSync(globalEnvFile(), 'utf8')).toBe('OPENROUTER_API_KEY=sk-file\nORDEWELL_WEB_READ_BUDGET=3\n');
  });
});
