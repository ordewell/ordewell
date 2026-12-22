import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { listPins, migratePins, pinnedFirst, pinSession, pinsRecordedSince, unpinSession } from '../sessionPins';

let workspace: string;
beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pins-')); });
afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

describe('a workspace\'s pinned sessions', () => {
  it('lists none before anything is pinned', () => {
    expect(listPins(workspace)).toEqual([]);
  });

  it('lists a pinned session, the most recently pinned last, kept in .ordewell/pins.json', () => {
    pinSession(workspace, 'session-a');
    pinSession(workspace, 'session-b');
    expect(listPins(workspace)).toEqual(['session-a', 'session-b']);
    expect(JSON.parse(fs.readFileSync(path.join(workspace, '.ordewell', 'pins.json'), 'utf8')).pins).toEqual(['session-a', 'session-b']);
  });

  it('unpins only the session named, and keeps the others in their order', () => {
    for (const id of ['session-a', 'session-b', 'session-c']) pinSession(workspace, id);
    expect(unpinSession(workspace, 'session-b')).toEqual(['session-a', 'session-c']);
    expect(listPins(workspace)).toEqual(['session-a', 'session-c']);
  });

  it('keeps a pinned session where it was when it is pinned again', () => {
    pinSession(workspace, 'session-a');
    pinSession(workspace, 'session-b');
    expect(pinSession(workspace, 'session-a')).toEqual(['session-a', 'session-b']);
  });

  // The desktop used to let the earliest go past fifty: only an unpin removes one now.
  it('keeps every pin, however many', () => {
    const ids = Array.from({ length: 60 }, (_, i) => `session-${i}`);
    for (const id of ids) pinSession(workspace, id);
    expect(listPins(workspace)).toEqual(ids);
  });

  it('refuses an id no session could have, and leaves the list as it was', () => {
    pinSession(workspace, 'session-a');
    for (const id of ['', 'x'.repeat(257), 'a\0b']) expect(() => pinSession(workspace, id)).toThrow();
    expect(listPins(workspace)).toEqual(['session-a']);
  });

  it('moves an unreadable file aside rather than writing over it', () => {
    fs.mkdirSync(path.join(workspace, '.ordewell'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.ordewell', 'pins.json'), '{"pins": ["session-a"');
    const warns: string[] = [];
    expect(pinSession(workspace, 'session-b', { warn: (_ctx: string, msg: string) => { warns.push(msg); } })).toEqual(['session-b']);
    expect(fs.readdirSync(path.join(workspace, '.ordewell')).filter((f) => f.endsWith('.corrupt'))).toHaveLength(1);
    expect(warns.join('\n')).toContain('moved aside');
  });
});

describe('whether the pins can be vouched for', () => {
  const file = () => path.join(workspace, '.ordewell', 'pins.json');
  const aside = () => fs.readdirSync(path.join(workspace, '.ordewell')).filter((name) => name.endsWith('.corrupt'));
  const quiet = { warn: () => undefined };
  const longAgo = new Date('2026-10-01T00:00:00.000Z');

  it('they can where nothing was ever pinned, which makes no folder, and after an ordinary pin and unpin', () => {
    expect(pinsRecordedSince(workspace, longAgo)).toBe(true);
    expect(fs.readdirSync(workspace)).toEqual([]);
    pinSession(workspace, 'session-a');
    unpinSession(workspace, 'session-a');
    expect(pinsRecordedSince(workspace, longAgo)).toBe(true);
  });

  // JSON that is no pin list lost its pins as surely as JSON cut short, and the next pin used to write over it.
  it.each(['', '{"pins": ["s', 'null', '[]', '{}', '{"pins": "session-a"}'])('they cannot while the file holds %j, nor once it is moved aside, until the time asked about is past that', (bytes) => {
    pinSession(workspace, 'session-a');
    fs.writeFileSync(file(), bytes);
    expect(pinsRecordedSince(workspace, longAgo)).toBe(false);

    expect(listPins(workspace, quiet)).toEqual([]);
    expect(aside()).toHaveLength(1);
    expect(fs.readFileSync(path.join(workspace, '.ordewell', aside()[0]!), 'utf8')).toBe(bytes);
    expect(pinsRecordedSince(workspace, longAgo)).toBe(false);

    expect(pinsRecordedSince(workspace, new Date(Date.now() + 1))).toBe(true);
  });

  it('they cannot while the file cannot be read at all', () => {
    fs.mkdirSync(file(), { recursive: true });
    expect(pinsRecordedSince(workspace, longAgo)).toBe(false);
  });
});

/*
 * Each TUI starts a daemon of its own, the desktop another, and VS Code
 * writes from its own process: several processes change one list. A real
 * second process, since a change is synchronous: it holds the list's lock as
 * it would between its read and its rename, then saves its own change.
 */
describe('a change another process is making at the same moment', () => {
  const others: Array<[string, (ws: string) => unknown, string[]]> = [
    ['a pin', (ws) => pinSession(ws, 'session-mine'), ['session-a', 'session-other', 'session-mine']],
    ['an unpin', (ws) => unpinSession(ws, 'session-a'), ['session-other']],
    ['pins taken in', (ws) => migratePins(ws, 'desktop:/repo', ['session-mine']), ['session-a', 'session-other', 'session-mine']],
  ];

  it.each(others)('waits for it, and keeps what it saved, before %s of its own', async (_what, change, after) => {
    pinSession(workspace, 'session-a');
    const file = path.join(workspace, '.ordewell', 'pins.json');
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, 'other');
    const other = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      const [file, lock] = process.argv.slice(1);
      setTimeout(() => {
        fs.writeFileSync(file + '.other.tmp', JSON.stringify({ pins: ['session-a', 'session-other'], migrated: [] }));
        fs.renameSync(file + '.other.tmp', file);
        fs.rmSync(lock);
      }, 300);
    `, file, lock]);
    const exited = new Promise((resolve) => other.on('exit', resolve));

    change(workspace);
    await exited;

    expect(listPins(workspace)).toEqual(after);
    expect(fs.existsSync(lock)).toBe(false);
  });

  // A list reads with no lock: what it found damaged may have been replaced by the time it moves the file.
  it('is not moved aside by a list that read the damaged file it replaced', async () => {
    fs.mkdirSync(path.join(workspace, '.ordewell'), { recursive: true });
    const file = path.join(workspace, '.ordewell', 'pins.json');
    const lock = `${file}.lock`;
    fs.writeFileSync(file, '{"pins": ["s');
    fs.writeFileSync(lock, 'other');
    const other = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      const [file, lock] = process.argv.slice(1);
      setTimeout(() => {
        fs.renameSync(file, file + '.' + Date.now() + '.corrupt');
        fs.writeFileSync(file, JSON.stringify({ pins: ['session-other'], migrated: [] }));
        fs.rmSync(lock);
      }, 300);
    `, file, lock]);
    const exited = new Promise((resolve) => other.on('exit', resolve));

    const listed = listPins(workspace);
    await exited;

    expect(listed).toEqual(['session-other']);
    expect(listPins(workspace)).toEqual(['session-other']);
  });

  it('makes no state folder for an unpin where nothing was ever pinned', () => {
    expect(unpinSession(workspace, 'session-a')).toEqual([]);
    expect(fs.readdirSync(workspace)).toEqual([]);
  });
});

describe('a session list with its pins laid over it', () => {
  const rows = [{ id: 'new' }, { id: 'middle' }, { id: 'old' }];

  it('keeps the list\'s own order when nothing is pinned', () => {
    expect(pinnedFirst(rows, []).map((r) => r.id)).toEqual(['new', 'middle', 'old']);
  });

  it('puts the pinned rows first, each part in the list\'s own order, and ignores a pin the list lacks', () => {
    expect(pinnedFirst(rows, ['gone', 'old', 'middle']).map((r) => r.id)).toEqual(['middle', 'old', 'new']);
  });
});

describe('pins taken in from a surface that kept its own', () => {
  it('adds them after the pins already here, losing none of either', () => {
    pinSession(workspace, 'session-here');
    expect(migratePins(workspace, 'desktop:/repo', ['session-a', 'session-here', 'session-b'])).toEqual({ migrated: true, pins: ['session-here', 'session-a', 'session-b'] });
    expect(listPins(workspace)).toEqual(['session-here', 'session-a', 'session-b']);
  });

  it('takes a source in once: offered again, after an unpin, it brings back nothing', () => {
    migratePins(workspace, 'desktop:/repo', ['session-a', 'session-b']);
    unpinSession(workspace, 'session-a');
    expect(migratePins(workspace, 'desktop:/repo', ['session-a', 'session-b'])).toEqual({ migrated: false, pins: ['session-b'] });
    expect(listPins(workspace)).toEqual(['session-b']);
  });

  it('records a source with no pins too, and another source still comes in', () => {
    expect(migratePins(workspace, 'desktop:/repo', []).migrated).toBe(true);
    expect(migratePins(workspace, 'desktop:/repo', ['session-a']).migrated).toBe(false);
    expect(migratePins(workspace, 'desktop:ssh://box/repo', ['session-c'])).toEqual({ migrated: true, pins: ['session-c'] });
  });

  it('refuses the whole offer if any id is not one, recording nothing', () => {
    expect(() => migratePins(workspace, 'desktop:/repo', ['session-a', ''])).toThrow();
    expect(migratePins(workspace, 'desktop:/repo', ['session-a'])).toEqual({ migrated: true, pins: ['session-a'] });
  });
});
