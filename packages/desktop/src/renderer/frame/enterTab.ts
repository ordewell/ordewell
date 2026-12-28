import { activeTab } from './layout';
import type { FrameStore } from './store';

/**
 * Puts the keyboard where one goes on working in the tab now in front: at its
 * kind's `entry` (TabKind), the planner's composer or a file's text. An
 * editor comes a moment after its tab, so until it does the tab itself holds
 * the keyboard, and someone who moves it elsewhere meanwhile keeps it there.
 */
export function enterTab(store: FrameStore): void {
  requestAnimationFrame(() => {
    const { layout, tabKinds } = store.getSnapshot();
    const tab = activeTab(layout.groups[layout.focusedGroup]);
    const panel = document.querySelectorAll('.frame-group')[layout.focusedGroup]?.querySelector<HTMLElement>('.frame-tabpanel:not([hidden])');
    if (!tab || !panel) return;
    const entry = tabKinds[tab.kind]?.entry;
    const take = (): boolean => {
      const target = entry === undefined ? null : panel.querySelector<HTMLElement>(entry);
      target?.focus({ preventScroll: true });
      return target !== null && target.contains(document.activeElement);
    };
    if (take()) return;
    panel.focus({ preventScroll: true });
    if (entry === undefined) return;
    const observer = new MutationObserver(() => {
      if (document.activeElement !== panel || take()) observer.disconnect();
    });
    observer.observe(panel, { childList: true, subtree: true });
  });
}
