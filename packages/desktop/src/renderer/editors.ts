import { useEffect, useState } from 'react';
import type { EditorsView } from '../shared/bridge';

/** What each bridge last said, so a tab opened later names the program from its first frame. */
const lastSaid = new WeakMap<object, EditorsView>();

/**
 * The program "Open in editor" starts, as main tells every window (EditorsView);
 * undefined until it has. Read again when the window is focused, for an editor
 * just installed or a prefs.json just edited.
 */
export function useEditors(): EditorsView | undefined {
  const [view, setView] = useState(() => lastSaid.get(window.ordewell));
  useEffect(() => {
    const bridge = window.ordewell;
    if (!bridge.editors) return;
    let live = true;
    const show = (next: EditorsView): void => {
      lastSaid.set(bridge, next);
      if (live) setView(next);
    };
    // Unanswered, the action keeps the name it has: it still opens the file.
    const read = (): void => { bridge.editors.state().then(show, () => undefined); };
    const off = bridge.editors.onChange(show);
    read();
    window.addEventListener('focus', read);
    return () => { live = false; off(); window.removeEventListener('focus', read); };
  }, []);
  return view;
}
