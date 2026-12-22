import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createEmptyPlan, createTask, type LegacyPlanState } from '../../models/Task';
import { FakeWorktreeIsolation, removeDir } from '../../testing';
import { listSessions, loadSession, saveSession, sessionDataDir } from '../../utils/sessionStore';
import { markSessionOpened } from '../../utils/sessionOpened';
import { pinSession } from '../../utils/sessionPins';
import { LeftoverSweep } from '../leftoverSweep';

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

function workspace(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-trim-')));
  roots.push(dir);
  return dir;
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-12T12:00:00.000Z');
const daysBefore = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString();
const CONVERSATION = [
  { role: 'user' as const, content: 'Make the thing', timestamp: '2026-01-01T00:00:00Z' },
  { role: 'assistant' as const, content: 'Here is a plan.', timestamp: '2026-01-01T00:00:01Z' },
];

/** Save as the clock read `daysAgo` days before NOW: a save stamps `updatedAt` from the clock. */
function saveDaysAgo(daysAgo: number, plan: LegacyPlanState, goal: string, dir: string, id: string): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(daysBefore(daysAgo)));
    saveSession(plan, goal, dir, id);
  } finally {
    vi.useRealTimers();
  }
}

/** A saved session created `createdDaysAgo` days before NOW and last saved `savedDaysAgo` days before it, with a log of every kind its data dir keeps. */
function savedSession(dir: string, id: string, createdDaysAgo: number, savedDaysAgo = createdDaysAgo): string {
  const plan: LegacyPlanState = {
    ...createEmptyPlan(),
    runners: ['claude-code'],
    generatedAt: daysBefore(createdDaysAgo),
    conversationHistory: CONVERSATION,
  };
  saveDaysAgo(savedDaysAgo, plan, `Goal of ${id}`, dir, id);
  const data = sessionDataDir(id, dir);
  const task = join(data, 'tasks', 'task-1');
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, '1.jsonl'), '{"type":"text","text":"raw"}\n'.repeat(200));
  writeFileSync(join(task, '1.output.txt'), 'script output\n'.repeat(200));
  writeFileSync(join(data, 'research-log.json'), JSON.stringify([{ kind: 'read', path: 'a.ts' }]));
  mkdirSync(join(data, 'attachments', 'nested'), { recursive: true });
  writeFileSync(join(data, 'attachments', 'nested', 'shot.png'), Buffer.alloc(4096));
  return data;
}

const sweep = (dir: string) => new LeftoverSweep({ workspace: dir, isolation: new FakeWorktreeIsolation(), held: () => false, now: () => NOW });

describe('the sweep trims sessions unopened for 60 days', () => {
  it('removes the raw logs of a session not opened for 60 days, and leaves one opened since', async () => {
    const dir = workspace();
    const old = savedSession(dir, 'session-aaaaaaaaaaaaaaaa', 90);
    const reopened = savedSession(dir, 'session-bbbbbbbbbbbbbbbb', 90);
    markSessionOpened(dir, 'session-bbbbbbbbbbbbbbbb', new Date(daysBefore(59)));
    const fresh = savedSession(dir, 'session-cccccccccccccccc', 59);
    // A child's logs sit under its root's data dir (ADR-0055 D11), its own file beside them.
    const child = join(old, 'children', 'session-dddddddddddddddd');
    mkdirSync(join(child, 'tasks', 'task-1'), { recursive: true });
    writeFileSync(join(child, 'tasks', 'task-1', '2.jsonl'), '{"type":"text"}\n');
    writeFileSync(join(child, 'session.json'), '{}');

    const result = await sweep(dir).run();

    expect(result.trimmed.sessions).toBe(1);
    expect(result.trimmed.bytes).toBeGreaterThan(4096);
    expect(existsSync(join(old, 'tasks', 'task-1', '1.jsonl'))).toBe(false);
    expect(existsSync(join(old, 'tasks', 'task-1', '1.output.txt'))).toBe(false);
    expect(existsSync(join(old, 'research-log.json'))).toBe(false);
    expect(existsSync(join(old, 'attachments'))).toBe(false);
    expect(existsSync(join(child, 'tasks', 'task-1', '2.jsonl'))).toBe(false);
    expect(existsSync(join(child, 'session.json'))).toBe(true);
    for (const kept of [reopened, fresh]) {
      expect(existsSync(join(kept, 'tasks', 'task-1', '1.jsonl'))).toBe(true);
      expect(existsSync(join(kept, 'attachments', 'nested', 'shot.png'))).toBe(true);
    }
  });

  it('leaves a session saved within 60 days, never recorded as opened or opened before then', async () => {
    const dir = workspace();
    // Made before opened.json existed, worked on yesterday through a path that records no open.
    const neverOpened = savedSession(dir, 'session-aaaaaaaaaaaaaaaa', 90, 1);
    const openedLongAgo = savedSession(dir, 'session-bbbbbbbbbbbbbbbb', 120, 59);
    markSessionOpened(dir, 'session-bbbbbbbbbbbbbbbb', new Date(daysBefore(90)));

    const result = await sweep(dir).run();

    expect(result.trimmed).toEqual({ bytes: 0, sessions: 0 });
    for (const kept of [neverOpened, openedLongAgo]) expect(existsSync(join(kept, 'tasks', 'task-1', '1.jsonl'))).toBe(true);
  });

  it('never trims a pinned session, however long unopened, nor one a host holds', async () => {
    const dir = workspace();
    const pinned = savedSession(dir, 'session-aaaaaaaaaaaaaaaa', 400);
    pinSession(dir, 'session-aaaaaaaaaaaaaaaa');
    const held = savedSession(dir, 'session-bbbbbbbbbbbbbbbb', 400);

    const result = await new LeftoverSweep({ workspace: dir, isolation: new FakeWorktreeIsolation(), held: (id) => id === 'session-bbbbbbbbbbbbbbbb', now: () => NOW }).run();

    expect(result.trimmed).toEqual({ bytes: 0, sessions: 0 });
    for (const kept of [pinned, held]) expect(existsSync(join(kept, 'tasks', 'task-1', '1.jsonl'))).toBe(true);
    expect(listSessions(dir).every((meta) => meta.trimmedAt === undefined)).toBe(true);
  });

  it('records trimmedAt, and the trimmed session still opens with its conversation, its file and its patches as they were', async () => {
    const dir = workspace();
    const id = 'session-aaaaaaaaaaaaaaaa';
    const data = savedSession(dir, id, 61);
    writeFileSync(join(data, 'tasks', 'task-1', '1.patch'), 'diff --git a/x b/x\n');
    const file = join(dir, '.ordewell', 'sessions', readdirSync(join(dir, '.ordewell', 'sessions')).find((f) => f.endsWith('.json'))!);
    const before = readFileSync(file, 'utf-8');

    await sweep(dir).run();

    expect(listSessions(dir).find((meta) => meta.id === id)?.trimmedAt).toBe(NOW.toISOString());
    const loaded = loadSession(id, dir)!;
    expect(loaded.meta.trimmedAt).toBe(NOW.toISOString());
    expect(loaded.plan.conversationHistory).toEqual(CONVERSATION);
    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(existsSync(join(data, 'tasks', 'task-1', '1.patch'))).toBe(true);
    // Nothing more to give until it is opened or saved again.
    expect((await sweep(dir).run()).trimmed.sessions).toBe(0);
  });

  it('leaves a session saved with a task at work, whose verdict its load reads from the log', async () => {
    const dir = workspace();
    const id = 'session-aaaaaaaaaaaaaaaa';
    const plan: LegacyPlanState = { ...createEmptyPlan(), runners: ['claude-code'], generatedAt: daysBefore(90), tasks: [createTask({ id: 'task-1', order: 1, title: 'Running', status: 'in_progress' })] };
    saveDaysAgo(90, plan, 'Interrupted', dir, id);
    const log = join(sessionDataDir(id, dir), 'tasks', 'task-1', '1.jsonl');
    mkdirSync(join(log, '..'), { recursive: true });
    writeFileSync(log, '{"type":"text","text":"raw"}\n');

    expect((await sweep(dir).run()).trimmed.sessions).toBe(0);
    expect(existsSync(log)).toBe(true);
  });

  it('trims nothing while the record of opens will not parse, nor for 60 days after it is moved aside', async () => {
    const dir = workspace();
    // Saved long ago, opened ten days ago: due only to a sweep that cannot see the open.
    const reopened = savedSession(dir, 'session-aaaaaaaaaaaaaaaa', 90);
    markSessionOpened(dir, 'session-aaaaaaaaaaaaaaaa', new Date(daysBefore(10)));
    writeFileSync(join(dir, '.ordewell', 'opened.json'), '{"session-aaaaaaaaaaaaaaaa": "');

    expect((await sweep(dir).run()).trimmed.sessions).toBe(0);

    // The next open moves the file aside and starts a fresh one, without the open it held.
    markSessionOpened(dir, 'session-bbbbbbbbbbbbbbbb', new Date(daysBefore(5)), { warn: () => undefined });
    expect((await sweep(dir).run()).trimmed.sessions).toBe(0);
    expect(existsSync(join(reopened, 'tasks', 'task-1', '1.jsonl'))).toBe(true);

    // Sixty days on, any open the lost file held is older than the window.
    const later = new Date(NOW.getTime() + 60 * DAY);
    expect((await new LeftoverSweep({ workspace: dir, isolation: new FakeWorktreeIsolation(), held: () => false, now: () => later }).run()).trimmed.sessions).toBe(1);
  });

  it('trims nothing once a damaged pins file has lost what was pinned, nor for 60 days after, and then trims again', async () => {
    const dir = workspace();
    const pinned = savedSession(dir, 'session-aaaaaaaaaaaaaaaa', 365);
    pinSession(dir, 'session-aaaaaaaaaaaaaaaa');
    writeFileSync(join(dir, '.ordewell', 'pins.json'), '{"pins": ["s');
    const at = (now: Date) => new LeftoverSweep({ workspace: dir, isolation: new FakeWorktreeIsolation(), held: () => false, now: () => now }).run();
    const damagedAt = Date.now();

    expect((await at(new Date(damagedAt))).trimmed.sessions).toBe(0);
    // The file has been moved aside by now, and a fresh list started: neither vouches for the pins it held.
    pinSession(dir, 'session-bbbbbbbbbbbbbbbb');
    expect((await at(new Date(damagedAt + 59 * DAY))).trimmed.sessions).toBe(0);
    expect(existsSync(join(pinned, 'tasks', 'task-1', '1.jsonl'))).toBe(true);

    expect((await at(new Date(damagedAt + 61 * DAY))).trimmed.sessions).toBe(1);
  });

  it('checks lost opens and pins over the configured days, not a fixed 60', async () => {
    const dir = workspace();
    const q = { warn: () => undefined };
    const old = savedSession(dir, 'session-aaaaaaaaaaaaaaaa', 100);
    writeFileSync(join(dir, '.ordewell', 'opened.json'), '{"session-aaaaaaaaaaaaaaaa": "');
    markSessionOpened(dir, 'session-bbbbbbbbbbbbbbbb', new Date(NOW.getTime() - 80 * DAY), q);
    const at = (days: number) => new LeftoverSweep({
      workspace: dir, isolation: new FakeWorktreeIsolation(), held: () => false, now: () => NOW, trimAfterDays: () => days,
    }).run();

    expect((await at(90)).trimmed.sessions).toBe(0);
    expect(existsSync(join(old, 'tasks', 'task-1', '1.jsonl'))).toBe(true);
    expect((await at(60)).trimmed).toMatchObject({ sessions: 1, days: 60 });

    const dirPins = workspace();
    const oldPinned = savedSession(dirPins, 'session-cccccccccccccccc', 100);
    pinSession(dirPins, 'session-cccccccccccccccc');
    writeFileSync(join(dirPins, '.ordewell', 'pins.json'), '{"pins": ["s');
    vi.useFakeTimers({ toFake: ['Date'], now: NOW.getTime() - 80 * DAY });
    try {
      pinSession(dirPins, 'session-dddddddddddddddd');
    } finally {
      vi.useRealTimers();
    }
    const atPins = (days: number) => new LeftoverSweep({
      workspace: dirPins, isolation: new FakeWorktreeIsolation(), held: () => false, now: () => NOW, trimAfterDays: () => days,
    }).run();

    expect((await atPins(90)).trimmed.sessions).toBe(0);
    expect(existsSync(join(oldPinned, 'tasks', 'task-1', '1.jsonl'))).toBe(true);
    expect((await atPins(60)).trimmed).toMatchObject({ sessions: 1, days: 60 });
  });

  it('trims nothing while the pins cannot be read at all, and still says what earlier runs left', async () => {
    const dir = workspace();
    const old = savedSession(dir, 'session-aaaaaaaaaaaaaaaa', 365);
    // A folder in its place: unreadable on every platform, whoever runs the test.
    mkdirSync(join(dir, '.ordewell', 'pins.json'));

    const result = await sweep(dir).run();

    expect(result).toEqual({ freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: [], unreadable: [] });
    expect(existsSync(join(old, 'tasks', 'task-1', '1.jsonl'))).toBe(true);
  });
});
