import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readJsonFile, writeJsonFile } from '../jsonFile';
import { DEFAULT_PREFS, MAX_LAYOUTS, MAX_OPEN_PROJECTS, MAX_PIN_WORKSPACES, PrefsStore, validPref } from '../prefs';
import { droppedFolder } from '../droppedFolder';
import { MAX_RECENTS, RecentsStore, displayPath } from '../recents';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ow-desktop-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('jsonFile', () => {
  it('reads undefined for a missing or damaged file', () => {
    expect(readJsonFile(join(dir, 'absent.json'))).toBeUndefined();
    writeFileSync(join(dir, 'bad.json'), '{not json');
    expect(readJsonFile(join(dir, 'bad.json'))).toBeUndefined();
  });

  it('writes a file only its owner can read, creating its directory', () => {
    const file = join(dir, 'nested', 'x.json');
    writeJsonFile(file, { a: 1 });
    expect(readJsonFile(file)).toEqual({ a: 1 });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('RecentsStore', () => {
  const at = (iso: string) => () => new Date(iso);

  it('lists newest first and moves a reopened workspace to the top', () => {
    const file = join(dir, 'recents.json');
    let now = '2026-11-01T00:00:00.000Z';
    const store = new RecentsStore(file, () => true, () => new Date(now));
    store.touch('/a');
    now = '2026-11-02T00:00:00.000Z';
    store.touch('/b');
    now = '2026-11-03T00:00:00.000Z';
    expect(store.touch('/a').map((r) => [r.path, r.openedAt])).toEqual([
      ['/a', '2026-11-03T00:00:00.000Z'],
      ['/b', '2026-11-02T00:00:00.000Z'],
    ]);
  });

  it('names each entry by its folder and marks one that is gone', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), (path) => path !== '/gone', at('2026-11-03T00:00:00.000Z'), '/home/me');
    store.touch('/gone');
    store.touch('/Users/me/repo');
    expect(store.list()).toEqual([
      { path: '/Users/me/repo', name: 'repo', displayPath: '/Users/me/repo', openedAt: '2026-11-03T00:00:00.000Z', missing: false },
      { path: '/gone', name: 'gone', displayPath: '/gone', openedAt: '2026-11-03T00:00:00.000Z', missing: true },
    ]);
  });

  it('keeps at most MAX_RECENTS', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, at('2026-11-03T00:00:00.000Z'));
    for (let i = 0; i < MAX_RECENTS + 3; i += 1) store.touch(`/w${i}`);
    const list = store.list();
    expect(list).toHaveLength(MAX_RECENTS);
    expect(list[0]?.path).toBe(`/w${MAX_RECENTS + 2}`);
  });

  it('forgets one entry', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, at('2026-11-03T00:00:00.000Z'));
    store.touch('/a');
    store.touch('/b');
    expect(store.forget('/a').map((r) => r.path)).toEqual(['/b']);
  });

  it('remembers a branch and a last session for a listed workspace only, and keeps them when reopened', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, at('2026-11-03T00:00:00.000Z'));
    store.touch('/a');
    const lastSession = { id: 's1', goal: 'Add SSO login', status: 'running', updatedAt: '2026-11-03T00:00:00.000Z' };
    expect(store.remember('/a', { git: { kind: 'branch', name: 'main' }, lastSession })).toBe(true);
    expect(store.remember('/never-opened', { git: { kind: 'branch', name: 'main' } })).toBe(false);
    store.touch('/b');
    store.touch('/a');
    expect(store.list()[0]).toMatchObject({ path: '/a', git: { kind: 'branch', name: 'main' }, lastSession });
    expect(store.list().map((r) => r.path)).toEqual(['/a', '/b']);
  });

  it('refuses facts that are not well formed or are too long', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, at('2026-11-03T00:00:00.000Z'));
    store.touch('/a');
    expect(store.remember('/a', { git: { kind: 'branch', name: '' } })).toBe(false);
    expect(store.remember('/a', { git: { kind: 'repos', count: -1 } })).toBe(false);
    expect(store.remember('/a', { lastSession: { id: 's', goal: 'x'.repeat(501), status: 'running', updatedAt: '' } })).toBe(false);
    expect(store.remember('/a', 'nonsense')).toBe(false);
    expect(store.remember(42, { git: { kind: 'none' } })).toBe(false);
    expect(store.list()[0]).not.toHaveProperty('git');
  });

  it('puts a forgotten entry back in its place, and nothing it did not forget', () => {
    let now = '2026-11-01T00:00:00.000Z';
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, () => new Date(now));
    store.touch('/c');
    store.touch('/b');
    now = '2026-11-02T00:00:00.000Z';
    store.touch('/a');
    store.forget('/b');
    expect(store.unforget('/b').map((r) => [r.path, r.openedAt])).toEqual([
      ['/a', '2026-11-02T00:00:00.000Z'],
      ['/b', '2026-11-01T00:00:00.000Z'],
      ['/c', '2026-11-01T00:00:00.000Z'],
    ]);
    expect(store.unforget('/elsewhere').map((r) => r.path)).toEqual(['/a', '/b', '/c']);
  });

  it('clears every entry, and tells its listeners each time the list changes', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, at('2026-11-03T00:00:00.000Z'));
    const seen: string[][] = [];
    store.onChange((list) => seen.push(list.map((r) => r.path)));
    store.touch('/a');
    store.touch('/b');
    expect(store.clear()).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(seen).toEqual([['/a'], ['/b', '/a'], []]);
  });

  it('does not tell its listeners about a remembered fact, which reorders nothing', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, at('2026-11-03T00:00:00.000Z'));
    store.touch('/a');
    let calls = 0;
    store.onChange(() => { calls += 1; });
    expect(store.remember('/a', { git: { kind: 'branch', name: 'main' } })).toBe(true);
    expect(calls).toBe(0);
  });

  it('skips malformed entries and starts afresh from a damaged file', () => {
    const file = join(dir, 'recents.json');
    writeFileSync(file, JSON.stringify({ version: 1, entries: [{ path: '/ok', openedAt: 'x' }, { path: 3 }, null, { path: '', openedAt: 'x' }] }));
    expect(new RecentsStore(file, () => true).list().map((r) => r.path)).toEqual(['/ok']);
    writeFileSync(file, 'garbage');
    expect(new RecentsStore(file, () => true).list()).toEqual([]);
  });
});

describe('RecentsStore, remote folders', () => {
  const at = (iso: string) => () => new Date(iso);

  it('keeps the machine with the folder, never checks the path here, and tells it from the same path on this machine', () => {
    const exists = vi.fn(() => false);
    const store = new RecentsStore(join(dir, 'recents.json'), exists, at('2026-11-03T00:00:00.000Z'), '/elsewhere');
    store.touch('/home/me/app');
    store.touch('/home/me/app', 'me@devbox');
    expect(store.list()).toEqual([
      { path: '/home/me/app', name: 'app', displayPath: '/home/me/app', openedAt: '2026-11-03T00:00:00.000Z', missing: false, host: 'me@devbox' },
      { path: '/home/me/app', name: 'app', displayPath: '/home/me/app', openedAt: '2026-11-03T00:00:00.000Z', missing: true },
    ]);
    store.forget('/home/me/app');
    exists.mockClear();
    store.list();
    expect(exists).not.toHaveBeenCalled();
  });

  it('forgets and brings back the remote entry alone', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, at('2026-11-03T00:00:00.000Z'));
    store.touch('/srv/app');
    store.touch('/srv/app', 'devbox');
    expect(store.forget('/srv/app', 'devbox').map((r) => r.host)).toEqual([undefined]);
    expect(store.unforget('/srv/app', 'devbox').map((r) => r.host)).toEqual(['devbox', undefined]);
  });

  it('records facts a page learned only about this machine\'s folder', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true, at('2026-11-03T00:00:00.000Z'));
    store.touch('/srv/app', 'devbox');
    expect(store.remember('/srv/app', { git: { kind: 'none' } })).toBe(false);
  });

  it('drops a stored machine name that is not one', () => {
    const file = join(dir, 'recents.json');
    writeFileSync(file, JSON.stringify({ version: 1, entries: [
      { path: '/a', openedAt: 'x', host: '-oProxyCommand=x' },
      { path: '/b', openedAt: 'x', host: 'devbox' },
    ] }));
    expect(new RecentsStore(file, () => true).list().map((r) => [r.path, r.host])).toEqual([['/b', 'devbox']]);
  });
});

describe('displayPath', () => {
  const home = join(sep, 'Users', 'me');

  it('writes home as ~', () => {
    expect(displayPath(join(home, 'code', 'acme'), home)).toBe(`~${sep}code${sep}acme`);
    expect(displayPath(home, home)).toBe('~');
  });

  it('leaves a path outside home, or one that only starts with its name, alone', () => {
    expect(displayPath(join(sep, 'srv', 'x'), home)).toBe(join(sep, 'srv', 'x'));
    expect(displayPath(`${home}2${sep}x`, home)).toBe(`${home}2${sep}x`);
  });
});

describe('droppedFolder', () => {
  it('opens an absolute directory', () => {
    expect(droppedFolder(dir)).toEqual({ ok: true, path: dir });
  });

  it('refuses a file, a missing path, a relative path and an empty one', () => {
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'x');
    for (const raw of [file, join(dir, 'gone'), 'relative/dir', '', undefined, 3]) {
      expect(droppedFolder(raw)).toEqual({ ok: false, message: 'Drop one folder.' });
    }
  });
});

describe('prefs', () => {
  it('accepts only a known theme', () => {
    expect(validPref('theme', 'dark')).toEqual({ theme: 'dark' });
    expect(validPref('theme', 'neon')).toBeUndefined();
    expect(validPref('workspace', '/etc')).toBeUndefined();
    expect(validPref('__proto__', 'dark')).toBeUndefined();
  });

  it('starts dark, and keeps a theme the user already saved', () => {
    expect(DEFAULT_PREFS.theme).toBe('dark');
    const file = join(dir, 'prefs.json');
    expect(new PrefsStore(file).get().theme).toBe('dark');
    writeFileSync(file, JSON.stringify({ notifications: false }));
    expect(new PrefsStore(file).get().theme).toBe('dark');
    for (const saved of ['system', 'light', 'dark'] as const) {
      writeFileSync(file, JSON.stringify({ theme: saved }));
      expect(new PrefsStore(file).get().theme).toBe(saved);
    }
    // A later write of something else (a dragged pane) leaves the saved theme alone.
    writeFileSync(file, JSON.stringify({ theme: 'system' }));
    expect(new PrefsStore(file).set({ layouts: { '/repo': { sidebar: 300 } } }).theme).toBe('system');
  });

  it('accepts all three themes and refuses a non-string one', () => {
    for (const theme of ['system', 'light', 'dark'] as const) expect(validPref('theme', theme)).toEqual({ theme });
    expect(validPref('theme', 1)).toBeUndefined();
    expect(validPref('theme', undefined)).toBeUndefined();
  });

  it('accepts the two desktop attention preferences only as booleans', () => {
    expect(validPref('notifications', false)).toEqual({ notifications: false });
    expect(validPref('keepRunningInTray', true)).toEqual({ keepRunningInTray: true });
    expect(validPref('notifications', 'no')).toBeUndefined();
    expect(validPref('keepRunningInTray', 1)).toBeUndefined();
  });

  it('remembers whether Settings\' Advanced section is open, as a boolean, closed by default', () => {
    expect(validPref('settingsAdvancedOpen', true)).toEqual({ settingsAdvancedOpen: true });
    expect(validPref('settingsAdvancedOpen', 'open')).toBeUndefined();
    expect(DEFAULT_PREFS.settingsAdvancedOpen).toBe(false);
  });

  it('accepts a workspace layout only with sane sizes and booleans', () => {
    expect(validPref('layouts', { '/repo': { sidebar: 300.4, plan: 320, terminalOpen: true, activity: 'git' } }))
      .toEqual({ layouts: { '/repo': { sidebar: 300, plan: 320, terminalOpen: true, activity: 'git' } } });
    expect(validPref('layouts', { '/repo': { sidebar: -1 } })).toBeUndefined();
    expect(validPref('layouts', { '/repo': { plan: Infinity } })).toBeUndefined();
    expect(validPref('layouts', { '/repo': { terminal: 1e9 } })).toBeUndefined();
    expect(validPref('layouts', { '/repo': { planOpen: 'yes' } })).toBeUndefined();
    expect(validPref('layouts', { '/repo': { activity: '../../etc' } })).toEqual({ layouts: { '/repo': {} } });
    // A window kept by an older version, or a list that is none, keeps its sizes.
    expect(validPref('layouts', { '/repo': { plan: 320, graphSessions: ['s1', 's2'] } })).toEqual({ layouts: { '/repo': { plan: 320, graphSessions: ['s1', 's2'] } } });
    expect(validPref('layouts', { '/repo': { plan: 320, graphSessions: 's1', tabs: ['plan-graph'] } })).toEqual({ layouts: { '/repo': { plan: 320 } } });
    expect(validPref('layouts', '300')).toBeUndefined();
    expect(validPref('layouts', [])).toBeUndefined();
    const hostile = JSON.parse('{"__proto__": {"sidebar": 300}}') as unknown;
    expect(validPref('layouts', hostile)).toBeUndefined();
  });

  it('merges one workspace layout into the others, forgetting the oldest past the cap', () => {
    const file = join(dir, 'prefs.json');
    const store = new PrefsStore(file);
    store.set({ layouts: { '/a': { sidebar: 300 } } });
    expect(store.set({ layouts: { '/b': { plan: 400 } } }).layouts).toEqual({ '/a': { sidebar: 300 }, '/b': { plan: 400 } });
    expect(store.set({ layouts: { '/a': { sidebar: 320 } } }).layouts).toEqual({ '/b': { plan: 400 }, '/a': { sidebar: 320 } });
    for (let i = 0; i < MAX_LAYOUTS; i += 1) store.set({ layouts: { [`/w${i}`]: {} } });
    const kept = Object.keys(store.get().layouts);
    expect(kept).toHaveLength(MAX_LAYOUTS);
    expect(kept).not.toContain('/b');
    expect(kept.at(-1)).toBe(`/w${MAX_LAYOUTS - 1}`);
  });

  it('never takes the editor command from a page, only from the file', () => {
    expect(validPref('editorCommand', 'rm -rf /')).toBeUndefined();
    const file = join(dir, 'prefs.json');
    writeFileSync(file, JSON.stringify({ editorCommand: 'code -r' }));
    const store = new PrefsStore(file);
    expect(store.get().editorCommand).toBe('code -r');
    expect(store.set({ theme: 'dark' }).editorCommand).toBe('code -r');
    writeFileSync(file, JSON.stringify({ editorCommand: 7 }));
    expect(new PrefsStore(file).get().editorCommand).toBe('');
  });

  it('reopens projects on launch by default, and takes the toggle only as a boolean', () => {
    expect(DEFAULT_PREFS.reopenProjects).toBe(true);
    expect(validPref('reopenProjects', false)).toEqual({ reopenProjects: false });
    expect(validPref('reopenProjects', 'no')).toBeUndefined();
  });

  it('checks for new versions unless the person turned it off, in a file with no such key or a fresh one', () => {
    const file = join(dir, 'prefs.json');
    expect(new PrefsStore(file).get().versionCheck).toBe(true);
    writeFileSync(file, JSON.stringify({ theme: 'light' }));
    expect(new PrefsStore(file).get().versionCheck).toBe(true);
    writeFileSync(file, JSON.stringify({ versionCheck: 'off' }));
    expect(new PrefsStore(file).get().versionCheck).toBe(true);
    expect(validPref('versionCheck', false)).toEqual({ versionCheck: false });
    new PrefsStore(file).set({ versionCheck: false });
    expect(new PrefsStore(file).get().versionCheck).toBe(false);
  });

  it('keeps last session\'s project windows across a write of anything else, and never takes them from a page', () => {
    const one = join(dir, 'one');
    const two = join(dir, 'two');
    expect(validPref('openProjects', [one])).toBeUndefined();
    const file = join(dir, 'prefs.json');
    const store = new PrefsStore(file);
    expect(store.get().openProjects).toEqual([]);
    store.set({ openProjects: [one, two] });
    expect(store.set({ reopenProjects: false })).toMatchObject({ reopenProjects: false, openProjects: [one, two] });
    expect(new PrefsStore(file).get()).toMatchObject({ reopenProjects: false, openProjects: [one, two] });
  });

  it('starts with no projects to reopen from a list that is not all absolute paths', () => {
    const file = join(dir, 'prefs.json');
    for (const openProjects of [['relative'], [join(dir, 'a'), 7], 'not a list', Array.from({ length: MAX_OPEN_PROJECTS + 1 }, (_, i) => join(dir, String(i)))]) {
      writeFileSync(file, JSON.stringify({ openProjects }));
      expect(new PrefsStore(file).get().openProjects).toEqual([]);
    }
    writeFileSync(file, JSON.stringify({ openProjects: [join(dir, 'a'), join(dir, 'a')] }));
    expect(new PrefsStore(file).get().openProjects).toEqual([join(dir, 'a')]);
  });

  it('accepts pinned sessions only as lists of ids under a workspace key, local or remote', () => {
    expect(DEFAULT_PREFS.sessionPins).toEqual({});
    expect(validPref('sessionPins', { '/repo': ['session-a', 'session-b'], 'ssh://box/repo': ['session-c'] }))
      .toEqual({ sessionPins: { '/repo': ['session-a', 'session-b'], 'ssh://box/repo': ['session-c'] } });
    // Unpinning the last one sends an empty list, which the merge reads as "forget this workspace".
    expect(validPref('sessionPins', { '/repo': [] })).toEqual({ sessionPins: { '/repo': [] } });
    expect(validPref('sessionPins', { '/repo': ['session-a', 'session-a'] })).toEqual({ sessionPins: { '/repo': ['session-a'] } });
    expect(validPref('sessionPins', { '/repo': 'session-a' })).toBeUndefined();
    expect(validPref('sessionPins', { '/repo': ['session-a', 7] })).toBeUndefined();
    expect(validPref('sessionPins', { '/repo': [''] })).toBeUndefined();
    expect(validPref('sessionPins', { '/repo': ['x'.repeat(257)] })).toBeUndefined();
    expect(validPref('sessionPins', { '': ['session-a'] })).toBeUndefined();
    expect(validPref('sessionPins', { '/ok': ['session-a'], '/bad': 3 })).toEqual({ sessionPins: { '/ok': ['session-a'] } });
    expect(validPref('sessionPins', ['session-a'])).toBeUndefined();
    expect(validPref('sessionPins', null)).toBeUndefined();
    const hostile = JSON.parse('{"__proto__": ["session-a"]}') as unknown;
    expect(validPref('sessionPins', hostile)).toBeUndefined();
  });

  // What prefs still hold is only waiting to go to the daemon's list, which has no cap: none is let go on the way.
  it('keeps every pinned id it holds, however many', () => {
    const ids = Array.from({ length: 80 }, (_, i) => `session-${i}`);
    expect(validPref('sessionPins', { '/repo': ids })).toEqual({ sessionPins: { '/repo': ids } });
  });

  it('merges one workspace\'s pins into the others, drops a workspace left with none, and forgets the oldest past the cap', () => {
    const file = join(dir, 'prefs.json');
    const store = new PrefsStore(file);
    store.set({ sessionPins: { '/a': ['s1'] } });
    expect(store.set({ sessionPins: { 'ssh://box/a': ['s2'] } }).sessionPins).toEqual({ '/a': ['s1'], 'ssh://box/a': ['s2'] });
    expect(store.set({ sessionPins: { '/a': ['s1', 's3'] } }).sessionPins).toEqual({ 'ssh://box/a': ['s2'], '/a': ['s1', 's3'] });
    expect(store.set({ sessionPins: { 'ssh://box/a': [] } }).sessionPins).toEqual({ '/a': ['s1', 's3'] });
    // A restart reads them back from the file.
    expect(new PrefsStore(file).get().sessionPins).toEqual({ '/a': ['s1', 's3'] });
    // Layouts and pins are kept apart: writing one leaves the other.
    expect(store.set({ layouts: { '/a': { sidebar: 300 } } }).sessionPins).toEqual({ '/a': ['s1', 's3'] });
    for (let i = 0; i < MAX_PIN_WORKSPACES; i += 1) store.set({ sessionPins: { [`/w${i}`]: ['s'] } });
    const kept = Object.keys(store.get().sessionPins);
    expect(kept).toHaveLength(MAX_PIN_WORKSPACES);
    expect(kept).not.toContain('/a');
    expect(kept.at(-1)).toBe(`/w${MAX_PIN_WORKSPACES - 1}`);
  });

  it('reads no pins from a file whose pins are not well formed', () => {
    const file = join(dir, 'prefs.json');
    for (const sessionPins of ['s1', ['s1'], { '/a': 's1' }, { '/a': [1] }]) {
      writeFileSync(file, JSON.stringify({ sessionPins }));
      expect(new PrefsStore(file).get().sessionPins).toEqual({});
    }
  });

  it('reads defaults, keeps a set value and drops unknown keys from the file', () => {
    const file = join(dir, 'prefs.json');
    const store = new PrefsStore(file);
    expect(store.get()).toEqual(DEFAULT_PREFS);
    expect(store.set({ theme: 'light' })).toEqual({ ...DEFAULT_PREFS, theme: 'light' });
    writeFileSync(file, JSON.stringify({ theme: 'light', injected: true }));
    expect(new PrefsStore(file).get()).toEqual({ ...DEFAULT_PREFS, theme: 'light' });
    writeFileSync(file, JSON.stringify({ theme: 'neon' }));
    expect(new PrefsStore(file).get()).toEqual(DEFAULT_PREFS);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ theme: 'neon' });
  });
});

describe('RecentsStore, a Windows machine', () => {
  it('names a folder by its last part, drive letter and backslashes and all', () => {
    const store = new RecentsStore(join(dir, 'recents.json'), () => true);
    store.touch('C:\\code\\my app', 'winbox');
    expect(store.list()[0]).toMatchObject({ name: 'my app', displayPath: 'C:\\code\\my app', host: 'winbox', missing: false });
  });
});
