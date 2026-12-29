import type { Prefs, SavedLayout } from '../shared/bridge';
import { isAbsolute } from 'node:path';
import { readJsonFile, writeJsonFile } from './jsonFile';

export const DEFAULT_PREFS: Prefs = {
  /** Dark until the user chooses: VS Code opens dark, and "system" is a choice they make, not a default we assume. */
  theme: 'dark',
  layouts: {},
  notifications: true,
  keepRunningInTray: false,
  reopenProjects: true,
  openProjects: [],
  settingsAdvancedOpen: false,
  editorCommand: '',
  editor: '',
  otherEditor: '',
  /** On by default (ADR-0048): a desktop that never hears of a release keeps the person on an old one. */
  versionCheck: true,
  sessionPins: {},
};

const THEMES: ReadonlySet<string> = new Set(['system', 'light', 'dark']);

/** Past this a pane is not a size anyone dragged to: a corrupt or hostile file. */
const MAX_PANE = 4000;

/** Past this many workspaces the oldest layout is forgotten, so the file cannot grow without end. */
export const MAX_LAYOUTS = 50;

const MAX_PATH = 4096;

/** Past this many the rest of last session's windows are not reopened: a corrupt file, not a desk. */
export const MAX_OPEN_PROJECTS = 32;

/** Past this many workspaces the one pinned in longest ago is forgotten, as with layouts. */
export const MAX_PIN_WORKSPACES = MAX_LAYOUTS;

/** Past this many the session left on its Graph longest ago opens on its Planner. */
export const MAX_GRAPH_SESSIONS = 50;

/** Longer than any id a session store has written (`session-` and 32 hex): a corrupt or hostile file. */
const MAX_SESSION_ID = 256;

/** Last session's project windows, absolute paths only; refused whole if any entry is not one. */
function openProjects(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_OPEN_PROJECTS) return undefined;
  const valid = value.every((path) => typeof path === 'string' && path.length > 0 && path.length <= MAX_PATH && !path.includes('\0') && isAbsolute(path));
  return valid ? [...new Set(value as string[])] : undefined;
}

function savedLayout(value: unknown): SavedLayout | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const layout: SavedLayout = {};
  for (const key of ['sidebar', 'plan', 'terminal'] as const) {
    const size = record[key];
    if (size === undefined) continue;
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0 || size > MAX_PANE) return undefined;
    layout[key] = Math.round(size);
  }
  for (const key of ['sidebarOpen', 'planOpen', 'terminalOpen'] as const) {
    const open = record[key];
    if (open === undefined) continue;
    if (typeof open !== 'boolean') return undefined;
    layout[key] = open;
  }
  // Only which tab is in front hangs on it, so a list that is not one is dropped and the sizes are kept.
  const graphSessions = pinList(record.graphSessions);
  if (graphSessions && graphSessions.length > 0) layout.graphSessions = graphSessions.slice(-MAX_GRAPH_SESSIONS);
  // The renderer checks the name against the activities it knows; here only its shape.
  if (typeof record.activity === 'string' && /^[a-z-]{1,32}$/.test(record.activity)) layout.activity = record.activity;
  return layout;
}

/** Each workspace's layout, keeping only well-formed entries; refused if none is. */
function layouts(value: unknown): Record<string, SavedLayout> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  const kept: Record<string, SavedLayout> = {};
  for (const [workspace, raw] of entries) {
    // `__proto__` as a key would set the record's prototype, not an entry.
    const layout = workspace.length > 0 && workspace.length <= MAX_PATH && workspace !== '__proto__' ? savedLayout(raw) : undefined;
    if (layout) kept[workspace] = layout;
  }
  return Object.keys(kept).length > 0 || entries.length === 0 ? kept : undefined;
}

/** One workspace's pinned session ids, deduped, every one kept; refused if any is not an id. */
function pinList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const valid = value.every((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_SESSION_ID && !id.includes('\0'));
  return valid ? [...new Set(value as string[])] : undefined;
}

/**
 * Each workspace's pinned sessions, by the key its window's layout is kept
 * under (a local path, or `ssh://host/path` for a remote folder), keeping only
 * well-formed entries; refused if none is. Pins were kept here before the
 * workspace's daemon kept them: what is left waits for that window to hand it
 * to its daemon (the renderer's sessionPins), which then empties the entry.
 * Nothing writes a pin here any more.
 */
function sessionPins(value: unknown): Record<string, string[]> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  const kept: Record<string, string[]> = {};
  for (const [workspace, raw] of entries) {
    const ids = workspace.length > 0 && workspace.length <= MAX_PATH && workspace !== '__proto__' ? pinList(raw) : undefined;
    if (ids) kept[workspace] = ids;
  }
  const keys = Object.keys(kept);
  for (const workspace of keys.slice(0, Math.max(0, keys.length - MAX_PIN_WORKSPACES))) delete kept[workspace];
  return keys.length > 0 || entries.length === 0 ? kept : undefined;
}

/** The stored pins with `change` laid over them, the most recently set last; a workspace left with none is dropped, the oldest past the cap. */
function mergePins(stored: Record<string, string[]>, change: Record<string, string[]>): Record<string, string[]> {
  const merged: Record<string, string[]> = { ...stored };
  for (const [workspace, ids] of Object.entries(change)) {
    delete merged[workspace];
    if (ids.length > 0) merged[workspace] = ids;
  }
  const keys = Object.keys(merged);
  for (const workspace of keys.slice(0, Math.max(0, keys.length - MAX_PIN_WORKSPACES))) delete merged[workspace];
  return merged;
}

/** The stored layouts with `change` laid over them, the most recently set last, the oldest dropped past the cap. */
function mergeLayouts(stored: Record<string, SavedLayout>, change: Record<string, SavedLayout>): Record<string, SavedLayout> {
  const merged: Record<string, SavedLayout> = { ...stored };
  for (const [workspace, layout] of Object.entries(change)) {
    delete merged[workspace];
    merged[workspace] = layout;
  }
  const keys = Object.keys(merged);
  for (const workspace of keys.slice(0, Math.max(0, keys.length - MAX_LAYOUTS))) delete merged[workspace];
  return merged;
}

/**
 * What "Open in editor" starts is deliberately not in `validPref`: a page may
 * not name a program to run. `editorCommand` is set by the user's own file
 * alone; `editor` and `otherEditor` by main, from an id it offered or the
 * system's file picker (editors/EditorChoices.ts). `openProjects` is main's own
 * record of the windows it had open, which no page may rewrite.
 */
function mainOnly(key: string, value: unknown): Partial<Prefs> | undefined {
  if (key === 'openProjects') return { openProjects: openProjects(value) ?? [] };
  if (typeof value !== 'string') return undefined;
  if (key === 'editorCommand' && value.length <= 500) return { editorCommand: value };
  if (key === 'editor' && /^[a-z]{1,32}$/.test(value)) return { editor: value };
  if (key === 'otherEditor' && value.length <= MAX_PATH && !value.includes('\0') && isAbsolute(value)) return { otherEditor: value };
  return undefined;
}

/** A key and value as a renderer sent them, checked before anything is written. */
export function validPref(key: unknown, value: unknown): Partial<Prefs> | undefined {
  if (key === 'theme' && typeof value === 'string' && THEMES.has(value)) return { theme: value as Prefs['theme'] };
  if (key === 'notifications' && typeof value === 'boolean') return { notifications: value };
  if (key === 'keepRunningInTray' && typeof value === 'boolean') return { keepRunningInTray: value };
  if (key === 'reopenProjects' && typeof value === 'boolean') return { reopenProjects: value };
  if (key === 'settingsAdvancedOpen' && typeof value === 'boolean') return { settingsAdvancedOpen: value };
  if (key === 'versionCheck' && typeof value === 'boolean') return { versionCheck: value };
  if (key === 'layouts') {
    const valid = layouts(value);
    return valid ? { layouts: valid } : undefined;
  }
  if (key === 'sessionPins') {
    const valid = sessionPins(value);
    return valid ? { sessionPins: valid } : undefined;
  }
  return undefined;
}

/** The app's own preferences. Settings that change how a run behaves are the daemon's, never kept here. */
export class PrefsStore {
  constructor(private readonly file: string) {}

  get(): Prefs {
    const stored = readJsonFile(this.file);
    const prefs: Prefs = { ...DEFAULT_PREFS };
    if (typeof stored === 'object' && stored !== null) {
      for (const [key, value] of Object.entries(stored)) {
        Object.assign(prefs, validPref(key, value), mainOnly(key, value));
      }
    }
    return prefs;
  }

  set(change: Partial<Prefs>): Prefs {
    const current = this.get();
    const next = { ...current, ...change };
    if (change.layouts) next.layouts = mergeLayouts(current.layouts, change.layouts);
    if (change.sessionPins) next.sessionPins = mergePins(current.sessionPins, change.sessionPins);
    writeJsonFile(this.file, next);
    return next;
  }
}
