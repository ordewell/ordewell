import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claimForWindow, claimShareHintForWindow, feedbackNoticeEnv } from '../firstRunFeedback';

const PASSED = { total: 2, completed: 2, failed: 0, blocked: 0, skipped: 0 };

describe('main\'s side of the first-run feedback notice (ADR-0075)', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-desktop-feedback-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const claim = (raw: unknown, interactive = true): boolean => claimForWindow(raw, { interactive, env: {}, stateDir });

  it('lets one window show it, once, in the record every surface on the machine reads', () => {
    expect(claim(PASSED)).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'first-run-feedback.json'))).toBe(true);
    expect(claim(PASSED)).toBe(false);
  });

  it('shows it in no window of a hidden test run, and records nothing', () => {
    expect(claim(PASSED, false)).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['a failed run', { total: 2, completed: 1, failed: 1, blocked: 0, skipped: 0 }],
    ['nothing a run ends with', 'passed'],
    ['counts that are not numbers', { total: '2', completed: '2', failed: 0, blocked: 0, skipped: 0 }],
  ])('refuses %s from a page, recording nothing', (_, raw) => {
    expect(claim(raw)).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });
});

describe('main\'s side of the hint to `ordewell report` after a merge', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-desktop-share-hint-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const claim = (raw: unknown, interactive = true): boolean => claimShareHintForWindow(raw, { interactive, env: {}, stateDir });

  it('lets one window say it once per workspace', () => {
    expect(claim('/work/acme')).toBe(true);
    expect(claim('/work/acme')).toBe(false);
    expect(claim('/work/other')).toBe(true);
  });

  it('says it in no window of a hidden test run, and records nothing', () => {
    expect(claim('/work/acme', false)).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it.each([undefined, null, 7, '', {}, 'x'.repeat(5000)])('refuses what a page sends that is no workspace path: %s', (raw) => {
    expect(claim(raw)).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });
});

describe('feedbackNoticeEnv: the off switch saved in ~/.ordewell/.env (ADR-0087)', () => {
  let dir: string;
  let envFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-desktop-feedback-env-'));
    envFile = path.join(dir, '.env');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('turns the notice and the share hint off from the file, as the CLI reads it, and takes no API key from it', () => {
    fs.writeFileSync(envFile, 'export ORDEWELL_NO_FEEDBACK_NOTICE="1"\r\nOPENROUTER_API_KEY=sk-file\r\n');
    const env = feedbackNoticeEnv({ PATH: '/bin' }, envFile);
    expect(env).toEqual({ PATH: '/bin', ORDEWELL_NO_FEEDBACK_NOTICE: '1' });
    expect(claimForWindow(PASSED, { interactive: true, env, stateDir: dir })).toBe(false);
    expect(claimShareHintForWindow('/work/acme', { interactive: true, env, stateDir: dir })).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['.env']);
  });

  it('keeps the value the app was launched with over the file\'s', () => {
    fs.writeFileSync(envFile, 'ORDEWELL_NO_FEEDBACK_NOTICE=1\n');
    const env = feedbackNoticeEnv({ ORDEWELL_NO_FEEDBACK_NOTICE: '' }, envFile);
    expect(env).toEqual({ ORDEWELL_NO_FEEDBACK_NOTICE: '' });
    expect(claimForWindow(PASSED, { interactive: true, env, stateDir: dir })).toBe(true);
  });

  it('keeps CI and the switch Windows was launched with in another case', () => {
    fs.writeFileSync(envFile, 'ORDEWELL_NO_FEEDBACK_NOTICE=0\nCI=true\n');
    const ci = feedbackNoticeEnv(windowsEnv({ ci: 'true' }), envFile);
    expect(ci.CI).toBe('true');
    expect(claimForWindow(PASSED, { interactive: true, env: ci, stateDir: dir })).toBe(false);
    const off = feedbackNoticeEnv(windowsEnv({ ordewell_no_feedback_notice: '1' }), envFile);
    expect(off.ORDEWELL_NO_FEEDBACK_NOTICE).toBe('1');
    expect(off.CI).toBeUndefined();
    expect(claimForWindow(PASSED, { interactive: true, env: off, stateDir: dir })).toBe(false);
  });
});

/** An environment that finds a name in any case, as Windows' `process.env` does. */
function windowsEnv(vars: Record<string, string>): Record<string, string | undefined> {
  return new Proxy({ ...vars }, {
    get: (target, name) => {
      if (typeof name !== 'string') return undefined;
      const found = Object.keys(target).find((key) => key.toUpperCase() === name.toUpperCase());
      return found === undefined ? undefined : target[found];
    },
  });
}
