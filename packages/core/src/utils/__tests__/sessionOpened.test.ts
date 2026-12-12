import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createEmptyPlan } from '../../models/Task';
import { listSessions, saveSession } from '../sessionStore';
import { lastOpenedTimes, markSessionOpened, opensRecordedSince } from '../sessionOpened';

let workspace: string;
beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-opened-')); });
afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

const listed = (id: string) => listSessions(workspace).find((meta) => meta.id === id);

describe('when a session was last opened', () => {
  it('is unset for a session nobody has opened, however often it is saved', () => {
    const { id } = saveSession(createEmptyPlan(), 'a goal', workspace);
    saveSession(createEmptyPlan(), 'a goal', workspace, id);
    expect(listed(id)).toBeDefined();
    expect(listed(id)!.lastOpenedAt).toBeUndefined();
  });

  it('is the time it was opened, which a later save leaves as it was', () => {
    const { id } = saveSession(createEmptyPlan(), 'a goal', workspace);
    markSessionOpened(workspace, id, new Date('2026-12-01T09:00:00.000Z'));
    expect(listed(id)!.lastOpenedAt).toBe('2026-12-01T09:00:00.000Z');

    const saved = saveSession(createEmptyPlan(), 'a goal', workspace, id);
    expect(saved.updatedAt).not.toBe('2026-12-01T09:00:00.000Z');
    expect(listed(id)!.lastOpenedAt).toBe('2026-12-01T09:00:00.000Z');
    expect(listed(id)!.updatedAt).toBe(saved.updatedAt);
  });

  it('moves on with each open, one session\'s open leaving another\'s alone', () => {
    const a = saveSession(createEmptyPlan(), 'a', workspace).id;
    const b = saveSession(createEmptyPlan(), 'b', workspace).id;
    markSessionOpened(workspace, a, new Date('2026-12-01T09:00:00.000Z'));
    markSessionOpened(workspace, b, new Date('2026-12-02T09:00:00.000Z'));
    markSessionOpened(workspace, a, new Date('2026-12-03T09:00:00.000Z'));
    expect(listed(a)!.lastOpenedAt).toBe('2026-12-03T09:00:00.000Z');
    expect(listed(b)!.lastOpenedAt).toBe('2026-12-02T09:00:00.000Z');
  });

  // Each TUI starts a daemon of its own: a real second process, holding the file's lock between its read and its rename.
  it('waits for another process recording an open at the same moment, and keeps that open', async () => {
    markSessionOpened(workspace, 'session-a', new Date('2026-12-01T09:00:00.000Z'));
    const file = path.join(workspace, '.ordewell', 'opened.json');
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, 'other');
    const other = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      const [file, lock] = process.argv.slice(1);
      setTimeout(() => {
        fs.writeFileSync(file + '.other.tmp', JSON.stringify({ 'session-a': '2026-12-01T09:00:00.000Z', 'session-other': '2026-12-02T09:00:00.000Z' }));
        fs.renameSync(file + '.other.tmp', file);
        fs.rmSync(lock);
      }, 300);
    `, file, lock]);
    const exited = new Promise((resolve) => other.on('exit', resolve));

    markSessionOpened(workspace, 'session-mine', new Date('2026-12-03T09:00:00.000Z'));
    await exited;

    expect(lastOpenedTimes(workspace)).toEqual({
      'session-a': '2026-12-01T09:00:00.000Z',
      'session-other': '2026-12-02T09:00:00.000Z',
      'session-mine': '2026-12-03T09:00:00.000Z',
    });
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe('a record of opens that cannot be read', () => {
  const file = () => path.join(workspace, '.ordewell', 'opened.json');
  const SINCE = new Date('2026-10-01T00:00:00.000Z');

  // A file mode is POSIX's, and root reads whatever the mode says.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('is never written over: the open is refused, and every other session keeps its time', () => {
    markSessionOpened(workspace, 'session-a', new Date('2026-12-01T09:00:00.000Z'));
    markSessionOpened(workspace, 'session-b', new Date('2026-12-02T09:00:00.000Z'));
    const before = fs.readFileSync(file(), 'utf8');
    fs.chmodSync(file(), 0o000);
    try {
      expect(() => markSessionOpened(workspace, 'session-c', new Date('2026-12-03T09:00:00.000Z'))).toThrow();
      expect(opensRecordedSince(workspace, SINCE)).toBe(false);
    } finally {
      fs.chmodSync(file(), 0o644);
    }
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect(Object.keys(lastOpenedTimes(workspace))).toEqual(['session-a', 'session-b']);
  });

  it('is moved aside, its bytes kept, when it will not parse, and says the opens before are lost for the trim\'s window', () => {
    markSessionOpened(workspace, 'session-a', new Date('2026-12-01T09:00:00.000Z'));
    fs.writeFileSync(file(), '{"session-a": "2026-12-01T09:00:00.000Z"');
    expect(opensRecordedSince(workspace, SINCE)).toBe(false);
    const warns: string[] = [];

    markSessionOpened(workspace, 'session-d', new Date('2026-12-04T09:00:00.000Z'), { warn: (_ctx: string, msg: string) => { warns.push(msg); } });

    const aside = fs.readdirSync(path.join(workspace, '.ordewell')).filter((name) => name.endsWith('.corrupt'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(workspace, '.ordewell', aside[0]!), 'utf8')).toBe('{"session-a": "2026-12-01T09:00:00.000Z"');
    expect(warns.join('\n')).toContain('moved aside');
    expect(lastOpenedTimes(workspace)).toEqual({ 'session-d': '2026-12-04T09:00:00.000Z' });
    // The opens it held may fall inside a trim's window until that window has passed the time it was moved.
    expect(opensRecordedSince(workspace, SINCE)).toBe(false);
    expect(opensRecordedSince(workspace, new Date('2026-12-05T00:00:00.000Z'))).toBe(true);
  });

  it('is none at all where nothing was ever opened, which loses no open', () => {
    expect(opensRecordedSince(workspace, SINCE)).toBe(true);
    expect(fs.readdirSync(workspace)).toEqual([]);
  });
});
