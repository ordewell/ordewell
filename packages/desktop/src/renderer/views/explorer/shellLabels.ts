/**
 * What "Open in editor" is called in this window, or undefined where none can
 * be offered. A folder on another machine opens only in an editor with a
 * remote mode, which is named (ADR-0084 M10).
 */
export function editorLabel(window: { host?: string; remoteEditor?: string }): string | undefined {
  if (window.host === undefined) return 'Open in editor';
  return window.remoteEditor === undefined ? undefined : `Open in ${window.remoteEditor}`;
}

/** What the OS calls its file manager, for the Reveal action's label. */
export function revealLabel(platform: string): string {
  if (platform === 'darwin') return 'Reveal in Finder';
  if (platform === 'win32') return 'Show in File Explorer';
  return 'Show in file manager';
}
