import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claimShareHint, type ShareHintOptions } from '../ShareHint';

const T0 = Date.parse('2026-12-12T09:00:00Z');

describe('the one-time hint to `ordewell report` after a merge', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-share-hint-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const claim = (overrides: Partial<ShareHintOptions> = {}): boolean =>
    claimShareHint({ workspace: '/work/app', interactive: true, env: {}, stateDir, now: () => T0, ...overrides });

  it('is shown after the first merge in a workspace, and never again there', () => {
    expect(claim()).toBe(true);
    expect(claim({ now: () => T0 + 1000 })).toBe(false);
    expect(claim()).toBe(false);
  });

  it('is owed once to each workspace', () => {
    expect(claim({ workspace: '/work/app' })).toBe(true);
    expect(claim({ workspace: '/work/other' })).toBe(true);
    expect(claim({ workspace: '/work/other' })).toBe(false);
  });

  it('is recorded in the machine\'s state directory, never in the workspace', () => {
    expect(claim()).toBe(true);
    const [file, ...rest] = fs.readdirSync(stateDir);
    expect(rest).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, file), 'utf8'))).toEqual({ shownAt: '2026-12-12T09:00:00.000Z' });
  });

  it.each<[string, Partial<ShareHintOptions>]>([
    ['the surface has no person at it (no TTY, a headless command)', { interactive: false }],
    ['CI says so', { env: { CI: 'true' } }],
    ['the notices are turned off with ORDEWELL_NO_FEEDBACK_NOTICE', { env: { ORDEWELL_NO_FEEDBACK_NOTICE: '1' } }],
  ])('is not shown, and nothing is recorded, when %s', (_, overrides) => {
    expect(claim(overrides)).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([]);
    // Still owed once the person is there.
    expect(claim()).toBe(true);
  });

  it('counts any file at the record as shown', () => {
    expect(claim()).toBe(true);
    const [file] = fs.readdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, file), 'not json');
    expect(claim()).toBe(false);
  });
});
