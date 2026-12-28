import type { Command, Unregister } from './api';
import { enterTab } from './enterTab';
import { isMac, sidebarKeys, TAB_NUMBERS, tabKeys } from './keys';
import { ACTIVITIES, activeTab, numberedTab, PLAN_GRAPH_TAB, PLANNER_TAB, shown, splitTo, tabKey, type ActivityId } from './layout';
import type { FrameStore } from './store';
import { THEME_CHOICES, setThemePref } from './themePref';

const ACTIVITY_TITLES: Readonly<Record<ActivityId, string>> = {
  sessions: 'Sessions',
  explorer: 'Explorer',
  changes: 'Changes',
  git: 'Git',
};

export function activityTitle(activity: ActivityId): string {
  return ACTIVITY_TITLES[activity];
}

export const SETTINGS_TAB = { kind: 'settings', id: 'settings', title: 'Settings' } as const;

const FOCUSABLE = '[data-autofocus], textarea, input, select, button, [tabindex="0"]';

/**
 * Focus the first control in a region once React has drawn it: a shortcut that
 * opens a panel lands the keyboard in it. `[data-autofocus]` lets the view say
 * which control that is.
 */
export function focusRegion(region: string, within?: string): void {
  requestAnimationFrame(() => {
    const root = document.querySelector<HTMLElement>(`[data-region="${region}"]${within ? ` ${within}` : ''}`);
    const target = root?.querySelector<HTMLElement>(FOCUSABLE);
    target?.focus();
  });
}

/** F6's order (docs/desktop/design.md, Keyboard): a region not drawn now is passed over. */
const REGIONS = ['title', 'sidebar', 'main', 'plan', 'terminal', 'status'] as const;

function focusNextRegion(delta: 1 | -1): void {
  const here = document.activeElement?.closest<HTMLElement>('[data-region]')?.dataset.region;
  const drawn = REGIONS.filter((region) => document.querySelector(`[data-region="${region}"]`));
  if (drawn.length === 0) return;
  const at = drawn.indexOf(here as (typeof REGIONS)[number]);
  const next = drawn[at < 0 ? (delta > 0 ? 0 : drawn.length - 1) : (at + delta + drawn.length) % drawn.length];
  const root = document.querySelector<HTMLElement>(`[data-region="${next}"]`);
  const target = root?.querySelector<HTMLElement>(FOCUSABLE) ?? root;
  if (target && target === root && !root.hasAttribute('tabindex')) root.tabIndex = -1;
  target?.focus();
}

/**
 * Whether the keyboard is in a control that takes Mod+Shift+V itself: the
 * terminal pastes with it, and a text field pastes plain text with Chromium's
 * Ctrl+Shift+V. Monaco's text area is one too: it binds the chord in its own
 * keymap (monaco/index.ts), which runs before the frame hears the key.
 */
export function typingAt(element: Element | null): boolean {
  if (!element) return false;
  if (element.closest('[data-region="terminal"], .xterm, [contenteditable]:not([contenteditable="false"])')) return true;
  return element.matches('input, textarea, select');
}

/** The focused group's active tab's preview toggle, when its kind says it has one (TabKind.previewToggle). */
function previewToggleOf(store: FrameStore): (() => void) | undefined {
  const { layout, overlay, tabKinds } = store.getSnapshot();
  // From the palette the keyboard is in its search field, but the toggle is still the tab's.
  if (overlay !== 'palette' && typeof document !== 'undefined' && typingAt(document.activeElement)) return undefined;
  const tab = activeTab(layout.groups[layout.focusedGroup]);
  return tab ? tabKinds[tab.kind]?.previewToggle?.(tab) : undefined;
}

/**
 * The frame's own commands, with the keys docs/desktop/design.md gives them.
 * A view slice adds its own through FrameApi.registerCommand.
 */
export function registerFrameCommands(store: FrameStore): Unregister {
  const { api } = store;
  const layout = () => store.getSnapshot().layout;
  const commands: Command[] = [
    { id: 'palette.open', title: 'Show all commands', keys: 'Mod+K', run: () => store.setOverlay('palette') },
    ...ACTIVITIES.map((activity, index): Command => ({
      id: `view.${activity}`,
      title: `Show ${activityTitle(activity)}`,
      keys: sidebarKeys(index + 1, isMac(store.platform)),
      // Again on the activity shown hides the sidebar, as a click on its item does.
      run: () => store.dispatch({ type: 'activity', activity, toggle: true }),
    })),
    { id: 'settings.open', title: 'Open Settings', keys: 'Mod+,', run: () => api.openTab(SETTINGS_TAB) },
    // No keys: Mod+O is the File menu's accelerator, which main sees before the page does.
    { id: 'project.openFolder', title: 'Open Folder…', run: () => store.projects.open(undefined, { newWindow: false }) },
    // Hint only: File → New Window's accelerator is main's, so a keydown binding here would fire twice.
    { id: 'window.new', title: 'New window', hint: 'Mod+Shift+N', more: true, run: () => store.projects.newWindow() },
    { id: 'project.switch', title: 'Switch Project…', run: () => store.setOverlay('project') },
    ...THEME_CHOICES.map(({ value, label }): Command => ({
      id: `theme.${value}`,
      title: `Theme: ${label}`,
      // Main refuses only a value outside the three, which these never are.
      run: () => { void setThemePref(value).catch(() => undefined); },
    })),
    { id: 'sidebar.toggle', title: 'Toggle sidebar', keys: 'Mod+B', run: () => store.dispatch({ type: 'toggleSidebar' }) },
    {
      id: 'plan.toggle',
      title: 'Toggle plan panel',
      keys: 'Mod+Alt+B',
      run: () => {
        store.dispatch({ type: 'togglePlan' });
        const now = layout();
        if (shown(now).plan || now.drawer === 'plan') focusRegion('plan');
      },
    },
    {
      id: 'planner.focus',
      title: 'Go to the planner',
      keys: 'Mod+L',
      run: () => {
        api.openTab(PLANNER_TAB);
        focusRegion('main', '[data-tab-kind="planner"]');
      },
    },
    {
      id: 'planGraph.open',
      title: 'Go to the graph',
      keys: 'Mod+Shift+G',
      enabled: () => layout().groups.some((group) => group.tabs.some((tab) => tab.key === tabKey(PLAN_GRAPH_TAB))),
      run: () => {
        api.openTab(PLAN_GRAPH_TAB);
        enterTab(store);
      },
    },
    // Bound whether or not there is such a tab: a key that did nothing here would still type in a terminal.
    ...TAB_NUMBERS.map((number): Command => ({
      id: `tab.${number}`,
      title: number === 9 ? 'Go to the last tab' : `Go to tab ${number}`,
      keys: tabKeys(number),
      unlisted: true,
      run: () => {
        if (!numberedTab(layout(), number)) return;
        store.dispatch({ type: 'goTo', number });
        enterTab(store);
      },
    })),
    {
      id: 'terminal.toggle',
      title: 'Toggle terminal',
      more: true,
      keys: 'Ctrl+`',
      run: () => {
        store.dispatch({ type: 'toggleTerminal' });
        if (layout().terminalOpen) focusRegion('terminal');
      },
    },
    { id: 'needsYou.open', title: 'Show what needs you', keys: 'Mod+Shift+A', run: () => store.setOverlay('needsYou') },
    {
      id: 'primary.run',
      title: 'Run the primary action',
      keys: 'Mod+Shift+Enter',
      enabled: () => { const { primary, readOnly } = store.getSnapshot(); return !!primary && !primary.disabled && !readOnly; },
      run: () => store.getSnapshot().primary?.run(),
    },
    {
      id: 'tab.close',
      title: 'Close tab',
      keys: 'Mod+W',
      // Planner and Graph never close, so the shortcut does nothing on them rather than something surprising.
      enabled: () => { const group = layout().groups[layout().focusedGroup]; return !!group?.tabs.some((tab) => tab.key === group.active && !tab.fixed); },
      run: () => store.dispatch({ type: 'closeActive' }),
    },
    { id: 'tab.next', title: 'Next tab', keys: 'Ctrl+Tab', run: () => store.dispatch({ type: 'cycle', delta: 1 }) },
    { id: 'tab.previous', title: 'Previous tab', keys: 'Ctrl+Shift+Tab', run: () => store.dispatch({ type: 'cycle', delta: -1 }) },
    {
      id: 'editor.split',
      title: 'Split editor',
      keys: 'Mod+\\',
      enabled: () => splitTo(layout(), layout().focusedGroup) !== undefined,
      run: () => store.dispatch({ type: 'split' }),
    },
    {
      id: 'preview.toggle',
      title: 'Toggle preview',
      keys: 'Mod+Shift+V',
      // Off anywhere else, so the terminal's paste and a text field's plain-text paste keep the chord.
      enabled: () => previewToggleOf(store) !== undefined,
      run: () => previewToggleOf(store)?.(),
    },
    { id: 'focus.nextRegion', title: 'Focus the next region', keys: 'F6', run: () => focusNextRegion(1) },
    { id: 'focus.previousRegion', title: 'Focus the previous region', keys: 'Shift+F6', run: () => focusNextRegion(-1) },
    {
      id: 'layout.reset',
      title: 'Reset layout',
      more: true,
      run: () => {
        store.dispatch({ type: 'reset' });
        api.announce('Layout reset');
      },
    },
  ];
  const undo = commands.map((command) => api.registerCommand(command));
  return () => { for (const off of undo) off(); };
}
