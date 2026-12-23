import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createEmptyPlan } from '../../models/Task';
import { FakeWorktreeIsolation, removeDir } from '../../testing';
import { markSessionOpened } from '../../utils/sessionOpened';
import { pinSession, unpinSession } from '../../utils/sessionPins';
import { saveSession, sessionDataDir } from '../../utils/sessionStore';
import { LeftoverSweep } from '../leftoverSweep';
import { SettingsService } from '../SettingsService';

const DAY = 24 * 60 * 60 * 1000;
const roots: string[] = [];
afterEach(async () => { while (roots.length) await removeDir(roots.pop()!); });

function oldSession(dir: string, id: string, days: number): string {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - days * DAY });
  try {
    saveSession({ ...createEmptyPlan(), generatedAt: new Date().toISOString() }, `Old goal ${id}`, dir, id);
  } finally {
    vi.useRealTimers();
  }
  const log = join(sessionDataDir(id, dir), 'tasks', 'task-1', '1.jsonl');
  mkdirSync(join(log, '..'), { recursive: true });
  writeFileSync(log, 'raw\n');
  return log;
}

function unusedFor(days: number): { dir: string; log: string } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-cleanup-')));
  roots.push(dir);
  return { dir, log: oldSession(dir, 's1', days) };
}

describe('the log cleanup setting', () => {
  it('is 60 days until changed, can be turned off, and refuses a number out of range', () => {
    const { dir } = unusedFor(1);
    const settings = new SettingsService(join(dir, 'settings.json'));
    expect(settings.getRunSettings().logCleanupDays).toBe(60);
    settings.updateRunSettings({ logCleanupDays: 0 });
    expect(settings.getRunSettings().logCleanupDays).toBe(0);
    expect(() => settings.updateRunSettings({ logCleanupDays: 6 })).toThrow('7 to 3650');
  });

  it('counts the days from the moment a session is unpinned', async () => {
    const { dir, log } = unusedFor(365);
    pinSession(dir, 's1');
    unpinSession(dir, 's1');
    await new LeftoverSweep({ workspace: dir, isolation: new FakeWorktreeIsolation(), held: () => false }).run();
    expect(existsSync(log)).toBe(true);
  });

  it('uses the configured days, reads them once per sweep, and turns off at 0', async () => {
    const { dir } = unusedFor(1);
    const kept = oldSession(dir, 's80', 80);
    const removed = oldSession(dir, 's100', 100);
    let days = 90;
    const sweep = () => new LeftoverSweep({ workspace: dir, isolation: new FakeWorktreeIsolation(), held: () => false, trimAfterDays: () => days }).run();

    const first = await sweep();
    expect(first.trimmed).toMatchObject({ sessions: 1, days: 90 });
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(removed)).toBe(false);

    days = 0;
    const next = oldSession(dir, 's365', 365);
    expect((await sweep()).trimmed).toEqual({ bytes: 0, sessions: 0 });
    expect(existsSync(next)).toBe(true);
  });

  it.each([
    ['pinned', (dir: string) => { pinSession(dir, 'victim'); }],
    ['opened and closed', (dir: string) => { markSessionOpened(dir, 'victim'); }],
  ])('keeps the logs of a session %s while the sweep was still at another one', async (_what, act) => {
    const { dir } = unusedFor(1);
    const log = oldSession(dir, 'victim', 365);
    // `held` is asked of the victim last just before its logs would go: by then the pass has read the list and the pins.
    const held = (id: string): boolean => {
      if (id === 'victim') act(dir);
      return false;
    };
    const { trimmed } = await new LeftoverSweep({ workspace: dir, isolation: new FakeWorktreeIsolation(), held }).run();
    expect(trimmed.sessions).toBe(0);
    expect(existsSync(log)).toBe(true);
  });

  it('reads a bad hand-edited value as 60', () => {
    const { dir } = unusedFor(1);
    for (const bad of ['"90"', '3', '-1', '6', '3651', '7.5', 'null']) {
      const file = join(dir, `bad-${bad.replace(/\W/g, '_')}.json`);
      writeFileSync(file, `{"logCleanupDays":${bad}}`);
      expect(new SettingsService(file).getRunSettings().logCleanupDays).toBe(60);
    }
  });
});
