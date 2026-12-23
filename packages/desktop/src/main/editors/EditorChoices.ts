import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import type { ActionResult, EditorsView } from '../../shared/bridge';
import type { PrefsStore } from '../prefs';
import { editorAt, editorName, findEditors, type EditorHost, type EditorStart } from './catalog';
import { isFile } from './start';

/** What "Open in editor" starts now. */
export type EditorChoice =
  | { kind: 'default' }
  /** The user's own `editorCommand` in prefs.json. */
  | { kind: 'command'; command: string }
  /** `start` is absent when the program is not on this computer any more. */
  | { kind: 'program'; id?: string; name: string; start?: EditorStart };

/**
 * The program Settings' "Open files with" names. A page gets names and ids
 * and sends back an id of this list, or asks main to open the system's file
 * picker: it never names a program, since what is chosen here is started.
 */
export class EditorChoices {
  constructor(private readonly prefs: PrefsStore, private readonly host: EditorHost = thisComputer()) {}

  /** The chosen id as it now holds: a choice whose command or program was taken out of the file is none. */
  private current(): string {
    const { editor, editorCommand, otherEditor } = this.prefs.get();
    const custom = Boolean(editorCommand?.trim());
    if (editor === 'custom') return custom ? 'custom' : 'default';
    if (editor === 'other') return otherEditor ? 'other' : 'default';
    if (editor === 'default' || (editor && editorName(editor) !== undefined)) return editor;
    // Never chosen here: a command from before this setting goes on working.
    return custom ? 'custom' : 'default';
  }

  choice(): EditorChoice {
    const id = this.current();
    const { editorCommand, otherEditor } = this.prefs.get();
    if (id === 'default') return { kind: 'default' };
    if (id === 'custom') return { kind: 'command', command: editorCommand };
    const program = id === 'other' ? editorAt(this.host, otherEditor) : findEditors(this.host).find((editor) => editor.id === id);
    if (program) return { kind: 'program', ...(program.id !== undefined ? { id: program.id } : {}), name: program.name, start: program.start };
    return id === 'other' ? { kind: 'program', name: this.fileName(otherEditor) } : { kind: 'program', id, name: editorName(id) ?? id };
  }

  view(): EditorsView {
    const current = this.current();
    const { editorCommand, otherEditor } = this.prefs.get();
    const choices = [{ id: 'default', name: 'System default' }];
    for (const { id, name } of findEditors(this.host)) if (id !== undefined) choices.push({ id, name });
    if (!['other', 'custom'].includes(current) && !choices.some((choice) => choice.id === current)) {
      choices.push({ id: current, name: `${editorName(current)} (not found)` });
    }
    if (otherEditor) choices.push({ id: 'other', name: editorAt(this.host, otherEditor)?.name ?? `${this.fileName(otherEditor)} (not found)` });
    if (editorCommand?.trim()) choices.push({ id: 'custom', name: 'Custom command (prefs.json)' });
    const choice = this.choice();
    return { choices, current, ...(choice.kind === 'program' ? { opensIn: choice.name } : {}) };
  }

  /** An id from a page, taken only when it is one the list offers. */
  choose(id: unknown): ActionResult {
    const offered = this.view().choices.find((choice) => choice.id === id);
    if (!offered) return { ok: false, message: 'That program is not one of the choices.' };
    this.prefs.set({ editor: offered.id });
    return { ok: true };
  }

  /** A path the user picked in the system's own dialog; never one a page sent. */
  pick(location: string): ActionResult {
    const program = editorAt(this.host, location);
    if (!program) return { ok: false, message: `“${this.baseName(location)}” is not a program that can be started.` };
    const listed = findEditors(this.host).find((editor) => editor.location === location);
    this.prefs.set(listed?.id !== undefined ? { editor: listed.id } : { editor: 'other', otherEditor: location });
    return { ok: true };
  }

  private baseName(location: string): string {
    return (this.host.platform === 'win32' ? win32 : posix).basename(location);
  }

  private fileName(location: string): string {
    return this.baseName(location).replace(/\.(app|exe|com|cmd|bat)$/i, '');
  }
}

export function thisComputer(): EditorHost {
  const windows = process.platform === 'win32';
  return {
    platform: process.platform,
    home: homedir(),
    env: process.env,
    isProgram: (file) => {
      if (!isFile(file)) return false;
      if (windows) return true;
      try {
        accessSync(file, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    isFolder: (path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    list: (folder) => {
      try {
        return readdirSync(folder);
      } catch {
        return [];
      }
    },
  };
}
