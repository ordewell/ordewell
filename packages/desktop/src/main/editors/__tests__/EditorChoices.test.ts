import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PrefsStore, validPref } from '../../prefs';
import type { EditorHost } from '../catalog';
import { EditorChoices } from '../EditorChoices';

const CODE = '/usr/bin/code';
const CURSOR = '/usr/bin/cursor';
const GVIM = '/opt/gvim';

let dir: string;
let file: string;
let installed: string[];
const host: EditorHost = {
  platform: 'linux', home: '/home/me', env: { PATH: '/usr/bin' },
  isProgram: (path) => installed.includes(path), isFolder: () => false, list: () => [],
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ow-editors-'));
  file = join(dir, 'prefs.json');
  installed = [CODE, CURSOR, GVIM];
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const editors = (prefs: object = {}): EditorChoices => {
  writeFileSync(file, JSON.stringify(prefs));
  return new EditorChoices(new PrefsStore(file), host);
};
const DEFAULT = { id: 'default', name: 'System default' };
const FOUND = [{ id: 'vscode', name: 'VS Code' }, { id: 'cursor', name: 'Cursor' }];

describe('EditorChoices', () => {
  it('lists the system default and what this computer has, by name and id alone', () => {
    expect(editors().view()).toEqual({ choices: [DEFAULT, ...FOUND], current: 'default' });
    expect(editors().choice()).toEqual({ kind: 'default' });
  });

  it('keeps a choice across a restart, and names it', () => {
    const chosen = editors();
    expect(chosen.choose('cursor')).toEqual({ ok: true });
    expect(chosen.view()).toMatchObject({ current: 'cursor', opensIn: 'Cursor' });
    expect(new EditorChoices(new PrefsStore(file), host).choice()).toMatchObject({ kind: 'program', id: 'cursor', name: 'Cursor', start: { program: CURSOR } });
    chosen.choose('default');
    expect(chosen.view()).toEqual({ choices: [DEFAULT, ...FOUND], current: 'default' });
  });

  it.each([['/bin/sh'], ['rm -rf /'], ['zed'], ['other'], ['custom'], [''], [undefined], [{ id: 'cursor' }], [['cursor']]])('refuses %j, which it did not offer', (id) => {
    const refused = editors();
    expect(refused.choose(id)).toMatchObject({ ok: false });
    expect(refused.view().current).toBe('default');
  });

  it('takes no program, path or choice from the page\'s preferences', () => {
    for (const key of ['editor', 'otherEditor', 'editorCommand']) expect(validPref(key, 'cursor')).toBeUndefined();
  });

  it('keeps an editorCommand working, under a name of its own', () => {
    const custom = editors({ editorCommand: 'subl {file}:{line}' });
    expect(custom.view()).toEqual({ choices: [DEFAULT, ...FOUND, { id: 'custom', name: 'Custom command (prefs.json)' }], current: 'custom' });
    expect(custom.choice()).toEqual({ kind: 'command', command: 'subl {file}:{line}' });
  });

  it('lets a choice in Settings win over an editorCommand, which stays in the file to go back to', () => {
    const custom = editors({ editorCommand: 'subl {file}' });
    custom.choose('vscode');
    expect(custom.choice()).toMatchObject({ kind: 'program', id: 'vscode' });
    custom.choose('default');
    expect(custom.choice()).toEqual({ kind: 'default' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ editorCommand: 'subl {file}' });
    custom.choose('custom');
    expect(custom.choice()).toEqual({ kind: 'command', command: 'subl {file}' });
  });

  it('goes back to the default once a chosen editorCommand is taken out of the file', () => {
    expect(editors({ editor: 'custom', editorCommand: ' ' }).view()).toMatchObject({ current: 'default' });
  });

  it('remembers a program picked by hand, and offers it again', () => {
    const picked = editors();
    expect(picked.pick(GVIM)).toEqual({ ok: true });
    expect(picked.view()).toEqual({ choices: [DEFAULT, ...FOUND, { id: 'other', name: 'gvim' }], current: 'other', opensIn: 'gvim' });
    expect(picked.choice()).toMatchObject({ kind: 'program', name: 'gvim', start: { program: GVIM } });
    picked.choose('vscode');
    expect(picked.choose('other')).toEqual({ ok: true });
  });

  it('chooses the listed editor when that is what was picked', () => {
    const picked = editors();
    picked.pick(CURSOR);
    expect(picked.view()).toEqual({ choices: [DEFAULT, ...FOUND], current: 'cursor', opensIn: 'Cursor' });
  });

  it('refuses a pick that is not a program, and keeps the choice', () => {
    const picked = editors({ editor: 'cursor' });
    expect(picked.pick('/w/notes.txt')).toEqual({ ok: false, message: '“notes.txt” is not a program that can be started.' });
    expect(picked.view().current).toBe('cursor');
  });

  it('still shows a chosen program that is gone, marked, with nothing to start', () => {
    const gone = editors({ editor: 'cursor', otherEditor: GVIM });
    installed = [CODE];
    expect(gone.view()).toEqual({
      choices: [DEFAULT, FOUND[0], { id: 'cursor', name: 'Cursor (not found)' }, { id: 'other', name: 'gvim (not found)' }], current: 'cursor', opensIn: 'Cursor',
    });
    expect(gone.choice()).toEqual({ kind: 'program', id: 'cursor', name: 'Cursor' });
    gone.choose('other');
    expect(gone.choice()).toEqual({ kind: 'program', name: 'gvim' });
  });

  it('reads a corrupt choice as none', () => {
    for (const editor of [7, 'nosuch', null]) expect(editors({ editor }).view().current, String(editor)).toBe('default');
    expect(editors({ editor: 'other', otherEditor: 'relative/path' }).view()).toEqual({ choices: [DEFAULT, ...FOUND], current: 'default' });
  });
});
