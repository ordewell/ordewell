import { uiText } from '@ordewell/core/plan-utils';
import type { EditorsView } from '../../../shared/bridge';

/**
 * What "Open in editor" is called in this window, or undefined where none can
 * be offered: by the program's name once one is chosen in Settings. A folder on
 * another machine opens only in an editor with a remote mode, which is named
 * (ADR-0084 M10). `editors` is what main last said, `window` what it said when
 * the window opened.
 */
export function editorLabel(window: { host?: string; remoteEditor?: string }, editors: EditorsView | undefined): string | undefined {
  if (window.host === undefined) return editors?.opensIn === undefined ? uiText('Open in editor') : `Open in ${editors.opensIn}`;
  const remote = editors ? editors.remoteEditor : window.remoteEditor;
  return remote === undefined ? undefined : `Open in ${remote}`;
}

/** What the OS calls its file manager, for the Reveal action's label. */
export function revealLabel(platform: string): string {
  if (platform === 'darwin') return uiText('Reveal in Finder');
  if (platform === 'win32') return uiText('Show in File Explorer');
  return uiText('Show in file manager');
}
