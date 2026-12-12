import type { PreviewEntry, PreviewView } from './types';

/**
 * Which view each file tab shows, source or preview, and the requests to flip
 * it: from the toggle, from Mod+Shift+V in the frame (frame/commands.ts) and
 * from the same chord inside Monaco. Kept by tab key, so a tab looked away
 * from and back to opens on the view it was left on.
 */

/** The frame's chord for `preview.toggle`, as VS Code binds Markdown's preview. */
export const PREVIEW_TOGGLE_KEYS = 'Mod+Shift+V';

const views = new Map<string, PreviewView>();
const listeners = new Set<(tabKey: string) => void>();

export function viewOf(tabKey: string, entry: PreviewEntry): PreviewView {
  return entry.toggle ? views.get(tabKey) ?? entry.defaultView : 'preview';
}

export function setViewOf(tabKey: string, view: PreviewView): void {
  views.set(tabKey, view);
}

/** Asks the tab with this key to flip its view, if it is drawn. */
export function requestPreviewToggle(tabKey: string): void {
  for (const listener of listeners) listener(tabKey);
}

export function onPreviewToggle(listener: (tabKey: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
