import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';
import { createEmptyPlan, type LegacyPlanState, type Task } from '../../models/Task';
import { FakeWorktreeIsolation, removeDir } from '../../testing';
import { daysSeenSince, deletionClockFile, keepDeletionClock } from '../../utils/deletionClock';
import { lastOpenedTimes, markSessionOpened } from '../../utils/sessionOpened';
import { listPins, pinSession, unpinSession } from '../../utils/sessionPins';
import { deleteSession, listSessions, saveChildSession, saveSession, sessionDataDir, sessionFileOf } from '../../utils/sessionStore';
import { LeftoverSweep, type LeftoverSweepDeps } from '../leftoverSweep';
import { RUN_SETTINGS_DEFAULTS } from '../runSettingsDefaults';
import { SettingsService } from '../SettingsService';

/*
 * Deleting unused sessions, off unless the user turns it on (ADR-0030). It
 * takes someone's work for good, so each rule that keeps a session has a test
 * of its own, beside a session every rule lets go ("old"): a sweep that
 * deletes nothing at all proves none of them.
 */

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY);

let dir: string;
let settingsFile: string;
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-delete-')));
  settingsFile = join(dir, 'settings.json');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await removeDir(dir);
});

function at<T>(when: Date, act: () => T): T {
  vi.useFakeTimers({ toFake: ['Date'], now: when });
  try {
    return act();
  } finally {
    vi.useRealTimers();
  }
}

function saved(id: string, days: number, plan: Partial<LegacyPlanState> = {}): void {
  at(daysAgo(days), () => saveSession({ ...createEmptyPlan(), generatedAt: new Date().toISOString(), ...plan }, `Goal ${id}`, dir, id));
}

/** The session every rule lets go, unused for 200 days. */
const old = (plan?: Partial<LegacyPlanState>): void => saved('old', 200, plan);

/** The setting as saved `chosen` days ago, in a daemon that has seen every day of the last 400 pass. */
function turnedOn(days: unknown = 90, chosen: unknown = daysAgo(100).toISOString()): void {
  writeFileSync(settingsFile, JSON.stringify({ sessionDeletionDays: days, sessionDeletionSince: chosen }));
  seen(400);
}

function seen(days: number): void {
  writeFileSync(deletionClockFile(settingsFile), JSON.stringify({ start: Date.now() - days * DAY, seen: Date.now(), unseen: [] }));
}

function sweep(deps: Partial<LeftoverSweepDeps> = {}) {
  return new LeftoverSweep({
    workspace: dir,
    isolation: new FakeWorktreeIsolation(),
    held: () => false,
    deletion: () => new SettingsService(settingsFile).sessionDeletion(),
    remove: async (id, assertUnused) => { assertUnused(); deleteSession(id, dir); },
    ...deps,
  }).run();
}

const left = (): string[] => listSessions(dir).map(({ id }) => id).sort();

/** `keeps` stays while `old`, judged in the same pass, goes. */
async function expectKept(keeps: string, deps?: Partial<LeftoverSweepDeps>): Promise<void> {
  const { deleted } = await sweep(deps);
  expect(left()).toEqual([keeps]);
  expect(deleted).toEqual({ sessions: 1, days: 90 });
}

async function expectNothingDeleted(deps?: Partial<LeftoverSweepDeps>): Promise<void> {
  const before = left();
  expect((await sweep(deps)).deleted).toBeUndefined();
  expect(left()).toEqual(before);
}

const task = (over: Partial<Task>): Task => ({
  id: 't1', order: 1, title: 'Task', prompt: '', type: 'ai', status: 'completed', dependencies: [], assignedRunner: 'codex',
  ...over,
} as Task);

describe('the setting that deletes unused sessions', () => {
  it('is off by default: with nothing set, a session unused for years stays', async () => {
    saved('ancient', 3000);
    writeFileSync(settingsFile, '{}');
    seen(4000);
    expect(new SettingsService(settingsFile).getRunSettings().sessionDeletionDays).toBe(0);
    expect(RUN_SETTINGS_DEFAULTS.sessionDeletionDays).toBe(0);
    await expectNothingDeleted();
  });

  it('deletes nothing for a caller that gives the sweep no way to', async () => {
    old();
    turnedOn();
    await expectNothingDeleted({ remove: undefined });
    await expectNothingDeleted({ deletion: undefined });
  });

  it.each([
    ['a number given as text', '90', undefined],
    ['a number too small', 29, undefined],
    ['a number too large', 3651, undefined],
    ['a fraction', 90.5, undefined],
    ['a negative number', -90, undefined],
    ['null', null, undefined],
    ['no time beside it', 90, null],
    ['a time that is no time', 90, 'yesterday'],
    ['a time that only looks like one', 90, '1'],
    ['a time given as a number', 90, 1],
  ])('reads %s as off, and deletes nothing', async (_what, days, chosen) => {
    old();
    turnedOn(days, chosen === undefined ? daysAgo(100).toISOString() : chosen);
    expect(new SettingsService(settingsFile).getRunSettings().sessionDeletionDays).toBe(0);
    expect(new SettingsService(settingsFile).sessionDeletion()).toBeNull();
    await expectNothingDeleted();
  });

  it('refuses a number under 30 when saved, and saves nothing', () => {
    const settings = new SettingsService(settingsFile);
    for (const days of [9, 29, 3651, 45.5]) expect(() => settings.updateRunSettings({ sessionDeletionDays: days })).toThrow('30 to 3650');
    expect(existsSync(settingsFile)).toBe(false);
    expect(settings.updateRunSettings({ sessionDeletionDays: 30 }).sessionDeletionDays).toBe(30);
    expect(settings.updateRunSettings({ sessionDeletionDays: 3650 }).sessionDeletionDays).toBe(3650);
  });

  it('means off for a settings file that is missing, damaged or cannot be read, never a number of days', async () => {
    old();
    turnedOn();
    await removeDir(settingsFile);
    await expectNothingDeleted();

    writeFileSync(settingsFile, '{"sessionDeletionDays": 90, "sessionDel');
    await expectNothingDeleted();

    mkdirSync(settingsFile, { recursive: true });
    await expectNothingDeleted();
    expect(new SettingsService(settingsFile).getRunSettings().sessionDeletionDays).toBe(0);
  });

  it('reads the file again each time, not the copy the service holds', async () => {
    turnedOn();
    const settings = new SettingsService(settingsFile);
    expect(settings.sessionDeletion()?.days).toBe(90);
    await removeDir(settingsFile);
    expect(settings.sessionDeletion()).toBeNull();
  });

  // A file's mode stops a read only on POSIX, and never root's.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('is off once the file it read before can no longer be read', () => {
    turnedOn();
    const settings = new SettingsService(settingsFile);
    expect(settings.getRunSettings().sessionDeletionDays).toBe(90);
    chmodSync(settingsFile, 0o000);
    expect(settings.sessionDeletion()).toBeNull();
  });

  it('saves when a number was chosen, again when it changes, and forgets it when turned off', () => {
    const settings = new SettingsService(settingsFile);
    const since = (): unknown => (JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>).sessionDeletionSince;
    const [first, second, third] = [daysAgo(50), daysAgo(40), daysAgo(30)];

    at(first, () => settings.updateRunSettings({ sessionDeletionDays: 90 }));
    expect(since()).toBe(first.toISOString());
    at(second, () => settings.updateRunSettings({ sessionDeletionDays: 90, autorun: true }));
    at(second, () => settings.updateRunSettings({ logCleanupDays: 30 }));
    expect(since()).toBe(first.toISOString());
    at(third, () => settings.updateRunSettings({ sessionDeletionDays: 60 }));
    expect(since()).toBe(third.toISOString());
    settings.updateRunSettings({ sessionDeletionDays: 0 });
    expect(since()).toBeUndefined();
  });

  it('starts the days of a number that read as off, for want of a time, when it is saved again', () => {
    turnedOn(90, 'yesterday');
    const now = daysAgo(1);
    at(now, () => new SettingsService(settingsFile).updateRunSettings({ sessionDeletionDays: 90 }));
    expect(new SettingsService(settingsFile).sessionDeletion()).toMatchObject({ days: 90, since: now });
  });

  it.each([
    ['turned on', undefined],
    ['changed', 365],
  ])('deletes nothing until that many days have passed since it was %s', async (_what, before) => {
    old();
    turnedOn(before ?? 0, before === undefined ? null : daysAgo(300).toISOString());
    at(daysAgo(89), () => new SettingsService(settingsFile).updateRunSettings({ sessionDeletionDays: 90 }));
    await expectNothingDeleted();
    seen(500);
    expect((await sweep({ now: () => new Date(Date.now() + 1.1 * DAY) })).deleted).toEqual({ sessions: 1, days: 90 });
    expect(left()).toEqual([]);
  });
});

describe('what a sweep deletes', () => {
  it('deletes a session that passes every rule, with its data folder, and does not count its logs as cleaned up too', async () => {
    old({ tasks: [task({})] });
    const data = sessionDataDir('old', dir);
    mkdirSync(join(data, 'tasks', 't1'), { recursive: true });
    writeFileSync(join(data, 'tasks', 't1', '1.jsonl'), 'raw\n');
    turnedOn();
    const result = await sweep();
    expect(result.deleted).toEqual({ sessions: 1, days: 90 });
    expect(result.trimmed).toEqual({ bytes: 0, sessions: 0 });
    expect(left()).toEqual([]);
    expect(existsSync(data)).toBe(false);
  });

  it('keeps a pinned session', async () => {
    old();
    saved('pinned', 200);
    pinSession(dir, 'pinned');
    turnedOn();
    await expectKept('pinned');
  });

  it('keeps a session unpinned today for the full number of days', async () => {
    old();
    saved('unpinned', 200);
    pinSession(dir, 'unpinned');
    unpinSession(dir, 'unpinned');
    turnedOn();
    await expectKept('unpinned');
  });

  it('keeps a session opened within the days', async () => {
    old();
    saved('opened', 200);
    markSessionOpened(dir, 'opened', daysAgo(89));
    turnedOn();
    await expectKept('opened');
  });

  it('keeps a session saved within the days', async () => {
    old();
    saved('recent', 89);
    turnedOn();
    await expectKept('recent');
  });

  it('keeps a session created within the days, or whose times cannot be read', async () => {
    old();
    turnedOn();
    for (const [id, times] of Object.entries({ created: { createdAt: daysAgo(10).toISOString() }, unread: { updatedAt: 'some day' }, untimed: { updatedAt: undefined } })) {
      saved(id, 200);
      const file = sessionFileOf(id, dir)!;
      const session = JSON.parse(readFileSync(file, 'utf8')) as { meta: object };
      writeFileSync(file, JSON.stringify({ ...session, meta: { ...session.meta, ...times } }));
    }
    expect((await sweep()).deleted).toEqual({ sessions: 1, days: 90 });
    expect(left()).toEqual(['created', 'unread', 'untimed']);
  });

  // Two files of one session, as an older version could leave: a delete takes both.
  it.each<[string, (copy: string, session: { meta: object }) => void]>([
    // The list moves it aside as it reads it, so the sweep finds only the other.
    ['is damaged', (copy) => writeFileSync(copy, '{ damaged')],
    ['cannot be read', (copy) => mkdirSync(copy)],
    ['was opened within the days', (copy, session) => writeFileSync(copy, JSON.stringify({ ...session, meta: { ...session.meta, lastOpenedAt: daysAgo(5).toISOString() } }))],
  ])('keeps a session with a second saved copy that %s', async (_what, write) => {
    old();
    saved('copied', 200);
    turnedOn();
    const file = sessionFileOf('copied', dir)!;
    write(join(dirname(file), `older-${basename(file)}`), JSON.parse(readFileSync(file, 'utf8')) as { meta: object });
    await expectKept('copied');
  });

  it('keeps a session somebody holds', async () => {
    old();
    saved('open', 200);
    turnedOn();
    await expectKept('open', { held: (id) => id === 'open' });
  });

  it.each([
    ['held', () => undefined],
    ['opened', () => { markSessionOpened(dir, 'victim'); }],
    ['pinned', () => { pinSession(dir, 'victim'); }],
    ['saved', () => { saveSession(createEmptyPlan(), 'Goal victim', dir, 'victim'); }],
    ['given a child plan', () => { child('victim'); }],
  ])('keeps a session %s while it was being deleted, asked again at the last moment', async (what, act) => {
    old();
    saved('victim', 200);
    turnedOn();
    let taken = false;
    await expectKept('victim', {
      held: (id) => taken && what === 'held' && id === 'victim',
      remove: async (id, assertUnused) => {
        assertUnused();
        if (id === 'victim') {
          taken = true;
          act();
        }
        assertUnused();
        deleteSession(id, dir);
      },
    });
  });

  it.each([
    ['turned off', () => { new SettingsService(settingsFile).updateRunSettings({ sessionDeletionDays: 0 }); }],
    ['changed', () => { new SettingsService(settingsFile).updateRunSettings({ sessionDeletionDays: 60 }); }],
    ['raised by hand, its time left as it was', () => { turnedOn(365); }],
  ])('stops once the setting is %s during the sweep', async (_what, change) => {
    old();
    turnedOn();
    await expectNothingDeleted({
      remove: async (id, assertUnused) => {
        change();
        assertUnused();
        deleteSession(id, dir);
      },
    });
  });

  it('keeps a session whose run holds unmerged work, or a folder git cannot read, its worktrees and branches untouched', async () => {
    old();
    turnedOn();
    const runOf = (id: string): Partial<LegacyPlanState> => {
      const run: IsolationRun = { id: `run-${id}`, session: id, workspaceRoot: dir, repos: [], shared: [], sharedRepos: [], tasks: {} };
      return { isolation: { run, resolvers: {} } };
    };
    saved('unmerged', 200, runOf('unmerged'));
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = true;
    await expectKept('unmerged', { isolation });

    saved('unreadable', 200, runOf('unreadable'));
    const folder = join(dir, '.ordewell', 'worktrees', 'run-unreadable', 't1');
    // Outside the other session's run folder, so it is that run's no more than any other path is.
    vi.spyOn(isolation, 'unreadableWorktrees').mockResolvedValue([folder]);
    const { deleted, unreadable } = await sweep({ isolation });
    expect(deleted).toBeUndefined();
    expect(unreadable).toMatchObject([{ sessionId: 'unreadable', path: folder }]);
    expect(left()).toEqual(['unmerged', 'unreadable']);
    expect(isolation.calls.filter(({ op }) => op === 'discard')).toEqual([]);
  });

  it('keeps a session whose plan names a run that is another session\'s', async () => {
    old();
    const run: IsolationRun = { id: 'run-x', session: 'other', workspaceRoot: dir, repos: [], shared: [], sharedRepos: [], tasks: {} };
    saved('copy', 200, { isolation: { run, resolvers: {} } });
    turnedOn();
    await expectKept('copy');
  });

  it('deletes a session once its finished run was cleared in the same pass', async () => {
    const run: IsolationRun = { id: 'run-old', session: 'old', workspaceRoot: dir, repos: [], shared: [], sharedRepos: [], tasks: {} };
    old({ isolation: { run, resolvers: {} } });
    turnedOn();
    const isolation = new FakeWorktreeIsolation();
    isolation.runUnmerged = false;
    expect(await sweep({ isolation })).toMatchObject({ freed: { runs: 1 }, deleted: { sessions: 1, days: 90 } });
  });

  it.each<[string, Partial<LegacyPlanState>]>([
    ['a task at work', { tasks: [task({ status: 'in_progress' })] }],
    ['a task waiting for the user', { tasks: [task({ status: 'awaiting_user' })] }],
    ['a subtask waiting for the user', { tasks: [task({ subtasks: [task({ id: 't1.1', status: 'awaiting_user' })] })] }],
    ['a task waiting for approval', { approved: true, approvedTasks: [], tasks: [task({ status: 'pending' })] }],
    ['a message nobody answered', { pendingTurns: [{ id: 'q1', source: 'user', text: 'And now?', timestamp: '2026-01-01T00:00:00Z' }] }],
    ['a message an older version left unanswered', { queuedMessages: [{ id: 'q1', text: 'And now?', timestamp: '2026-01-01T00:00:00Z' }] } as Partial<LegacyPlanState>],
  ])('keeps a session with %s', async (_what, plan) => {
    old();
    saved('waiting', 200);
    // Written as a host that died would leave it: a save settles some of these first.
    const file = sessionFileOf('waiting', dir)!;
    const session = JSON.parse(readFileSync(file, 'utf8')) as { plan: object };
    writeFileSync(file, JSON.stringify({ ...session, plan: { ...session.plan, ...plan } }));
    turnedOn();
    await expectKept('waiting');
  });

  function child(root: string): void {
    saveChildSession(createEmptyPlan(), 'Child goal', { baseDir: dir, rootSessionId: root, sessionId: 'child-1' });
  }

  it('keeps a session with child plans, readable or not', async () => {
    old();
    saved('parent', 200);
    child('parent');
    turnedOn();
    await expectKept('parent');

    old();
    const children = join(sessionDataDir('parent', dir), 'children');
    for (const name of readdirSync(children)) writeFileSync(join(children, name, 'session.json'), '{ damaged');
    await expectKept('parent');
  });

  it('keeps a session whose child plans cannot be listed', async () => {
    old();
    saved('parent', 200);
    mkdirSync(sessionDataDir('parent', dir), { recursive: true });
    writeFileSync(join(sessionDataDir('parent', dir), 'children'), 'not a folder');
    turnedOn();
    await expectKept('parent');
  });

  it.each(['opened.json', 'pins.json'])('deletes nothing while %s was lost within the days, or cannot be read', async (record) => {
    old();
    turnedOn();
    const file = join(dir, '.ordewell', record);

    // Damaged and still in place, then moved aside as it was read.
    writeFileSync(file, '{ damaged');
    await expectNothingDeleted();
    await removeDir(file);
    writeFileSync(`${file}.${daysAgo(89).getTime()}.corrupt`, '{ damaged');
    await expectNothingDeleted();

    mkdirSync(file);
    await expectNothingDeleted();
  });

  it.each(['opened.json', 'pins.json'])('deletes again once the days have passed since %s was lost', async (record) => {
    old();
    turnedOn();
    writeFileSync(join(dir, '.ordewell', `${record}.${daysAgo(91).getTime()}.corrupt`), '{ damaged');
    expect((await sweep()).deleted).toEqual({ sessions: 1, days: 90 });
  });

  it.each<[string, object, () => void]>([
    ['opened.json', { opened: daysAgo(100).toISOString(), old: 'some day' }, () => { markSessionOpened(dir, 'other'); }],
    ['pins.json', { pins: ['pinned', { id: 'old' }], migrated: [] }, () => { pinSession(dir, 'other'); }],
  ])('deletes nothing while an entry of %s cannot be read, nor once the next change has dropped it', async (record, held, change) => {
    old();
    turnedOn();
    const file = join(dir, '.ordewell', record);
    const bytes = JSON.stringify(held);
    writeFileSync(file, bytes);
    await expectNothingDeleted();
    expect(readFileSync(file, 'utf8')).toBe(bytes);

    change();
    await expectNothingDeleted();
    // The entries that could be read stay, and the file with the one that could not is kept.
    expect(record === 'pins.json' ? listPins(dir) : Object.keys(lastOpenedTimes(dir))).toEqual([record === 'pins.json' ? 'pinned' : 'opened', 'other']);
    const aside = readdirSync(join(dir, '.ordewell')).filter((name) => name.startsWith(record) && name.endsWith('.corrupt'));
    expect(aside.map((name) => readFileSync(join(dir, '.ordewell', name), 'utf8'))).toEqual([bytes]);
  });

  it('keeps a session the delete refuses, and goes on to the next one', async () => {
    saved('refused', 150);
    old();
    turnedOn();
    await expectKept('refused', {
      remove: async (id) => {
        if (id === 'refused') throw new Error('The session was kept: its run holds work your branch does not have.');
        deleteSession(id, dir);
      },
    });
  });
});

describe('the clock the days are counted by', () => {
  const clock = (): string => deletionClockFile(settingsFile);
  const START = new Date('2026-01-01T00:00:00Z');
  const day = (n: number): Date => new Date(START.getTime() + n * DAY);
  const watch = (from: number, to: number): void => { for (let n = from; n <= to; n += 5) keepDeletionClock(clock(), day(n)); };

  it('does not delete a session used recently when the clock jumps far ahead', async () => {
    saved('recent', 1);
    turnedOn();
    const later = (days: number) => ({ now: () => new Date(Date.now() + days * DAY) });
    await expectNothingDeleted(later(365));
    // Nor in the days after, the clock still wrong and by now the one everything is saved by.
    await expectNothingDeleted(later(366));
    await expectNothingDeleted(later(370));
  });

  it('counts the days it sees after a jump, and those before it', () => {
    watch(0, 60);
    watch(400, 420);
    // 20 days since the jump, and the 70 before it reach further back than the 60 on record.
    expect(daysSeenSince(clock(), day(420), 90)).toBeNull();
    expect(daysSeenSince(clock(), day(420), 80)).toEqual(day(0));
    expect(daysSeenSince(clock(), day(420), 30)).toEqual(day(50));
    expect(daysSeenSince(clock(), day(420), 20)).toEqual(day(400));
  });

  it('counts every day of a workspace opened once a week', () => {
    for (let n = 0; n <= 98; n += 7) keepDeletionClock(clock(), day(n));
    expect(daysSeenSince(clock(), day(98), 90)).toEqual(day(8));
  });

  it('starts again when the clock is set back, but not when it is set right by a little', () => {
    watch(0, 100);
    expect(daysSeenSince(clock(), new Date(day(100).getTime() - 60_000), 90)).not.toBeNull();
    expect(daysSeenSince(clock(), day(50), 30)).toBeNull();
    // The jump forward again brings none of the old days back.
    expect(daysSeenSince(clock(), day(100), 30)).toBeNull();
  });

  it.each(['{ damaged', 'null', '{}', '{"start":"0","seen":1,"unseen":[]}', '{"start":0,"seen":1,"unseen":[5]}', '{"start":9,"seen":1,"unseen":[]}'])('starts again from a record that is damaged: %s', (text) => {
    writeFileSync(clock(), text);
    expect(daysSeenSince(clock(), day(500), 30)).toBeNull();
    watch(505, 530);
    expect(daysSeenSince(clock(), day(530), 30)).toEqual(day(500));
  });

  it.each<[string, () => void]>([
    ['saved', () => { saveSession(createEmptyPlan(), 'Goal used', dir, 'used'); }],
    ['opened', () => { markSessionOpened(dir, 'used'); }],
  ])('does not delete a session %s today by a clock that was behind, which no daemon saw', async (_what, use) => {
    vi.stubEnv('ORDEWELL_SETTINGS_PATH', settingsFile);
    saved('used', 500);
    turnedOn();
    // This process looked while the clock was right, a moment before it went back.
    saveSession(createEmptyPlan(), 'Goal other', dir, 'other');
    at(daysAgo(365), use);
    await expectNothingDeleted();
  });

  // Moved aside under a date from before the days counted, the file would no longer say that what it held is lost.
  it.each<[string, string, string, () => void]>([
    ['pins.json', 'cut short, by a list', '{"pins":["old"', () => { listPins(dir); }],
    ['pins.json', 'cut short, by a pin', '{"pins":["old"', () => { pinSession(dir, 'other'); }],
    ['pins.json', 'with an entry that is no id, by a pin', '{"pins":[{"id":"old"}]}', () => { pinSession(dir, 'other'); }],
    ['opened.json', 'cut short, by an open', '{"old":"20', () => { markSessionOpened(dir, 'other'); }],
    ['opened.json', 'with an entry that is no time, by an open', '{"old":"some day"}', () => { markSessionOpened(dir, 'other'); }],
  ])('deletes nothing once a damaged %s (%s) was moved aside by a clock that was behind, which no daemon saw', async (record, _how, bytes, act) => {
    vi.stubEnv('ORDEWELL_SETTINGS_PATH', settingsFile);
    saved('old', 500);
    turnedOn();
    writeFileSync(join(dir, '.ordewell', record), bytes);
    at(daysAgo(365), act);
    expect(readdirSync(join(dir, '.ordewell')).filter((name) => name.startsWith(record) && name.endsWith('.corrupt'))).toHaveLength(1);
    await expectNothingDeleted();
  });

  it('is looked at by a save at most once an hour, unless it went back', () => {
    vi.stubEnv('ORDEWELL_SETTINGS_PATH', settingsFile);
    const lookAt = (when: number): number => {
      at(new Date(when), () => saveSession(createEmptyPlan(), 'Goal', dir, 's1'));
      return (JSON.parse(readFileSync(clock(), 'utf8')) as { seen: number }).seen;
    };
    const [t, minute] = [START.getTime(), 60_000];
    keepDeletionClock(clock(), new Date(t - minute));
    expect(lookAt(t)).toBe(t);
    expect(lookAt(t + 59 * minute)).toBe(t);
    expect(lookAt(t + 60 * minute)).toBe(t + 60 * minute);
    expect(lookAt(t - 2 * DAY)).toBe(t - 2 * DAY);
  });

  it('is not kept by a save where deleting was never turned on, and stops no save when it cannot be', () => {
    vi.stubEnv('ORDEWELL_SETTINGS_PATH', settingsFile);
    saveSession(createEmptyPlan(), 'Goal', dir, 's1');
    expect(existsSync(clock())).toBe(false);
    mkdirSync(clock());
    saveSession(createEmptyPlan(), 'Goal', dir, 's2');
    expect(left()).toEqual(['s1', 's2']);
  });

  it('deletes nothing while the record cannot be read', async () => {
    old();
    turnedOn();
    await removeDir(clock());
    mkdirSync(clock());
    await expectNothingDeleted();
  });
});
