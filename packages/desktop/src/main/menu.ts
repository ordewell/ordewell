import type { MenuItemConstructorOptions } from 'electron';
import type { MenuCommand, RecentWorkspace } from '../shared/bridge';

/** What the menu's own items do; each runs for the focused window, or with none. */
export interface MenuActions {
  /** A frame command, run in the focused window as the palette would. */
  command(id: MenuCommand): void;
  openFolder(): void;
  openRecent(path: string): void;
  clearRecents(): void;
  /** The welcome window, beside whatever is open. */
  newWindow(): void;
}

/** The windows a menu's command can reach. */
export interface MenuWindows<W> {
  focused: W | undefined;
  send(window: W, command: MenuCommand): void;
  /** Show a window that answers "Check for Updates…". */
  openForUpdates(): void;
}

/**
 * A frame command goes to the focused window. "Check for Updates…" is about the
 * app, not a window, so where none has the focus (macOS with every window
 * closed or minimised) one is shown to answer it.
 */
export function runMenuCommand<W>(command: MenuCommand, windows: MenuWindows<W>): void {
  if (windows.focused !== undefined) windows.send(windows.focused, command);
  else if (command === 'update.check') windows.openForUpdates();
}

export interface MenuOptions {
  platform: NodeJS.Platform;
  dev: boolean;
  appName: string;
  /** Newest first, as the store keeps them. */
  recents: readonly RecentWorkspace[];
  actions: MenuActions;
}

/**
 * The application menu. Electron's default one closes the window on Cmd/Ctrl+W
 * and reloads it on Cmd/Ctrl+R, and a menu accelerator fires before the page
 * sees the key: the frame's Close tab would close the window instead. So every
 * submenu is spelled out here, and Close Window moves to Shift+W, as editors do.
 * An item of the frame's own, such as Reset Layout, goes to the focused window
 * through `command`, which runs it there as the palette would. The File menu is
 * the same on every platform, so a folder opens the same way from any window.
 */
export function menuTemplate({ platform, dev, appName, recents, actions }: MenuOptions): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  const command = actions.command;
  const separator: MenuItemConstructorOptions = { type: 'separator' };
  // Where each platform keeps it: the app menu on macOS, Help elsewhere. The
  // window that runs it shows the outcome (ADR-0063 H9).
  const checkForUpdates: MenuItemConstructorOptions = { label: 'Check for Updates…', click: () => command('update.check') };
  const app: MenuItemConstructorOptions[] = mac
    ? [{
        label: appName,
        submenu: [
          { role: 'about' }, checkForUpdates, separator,
          { role: 'services' }, separator,
          { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, separator,
          { role: 'quit' },
        ],
      }]
    : [];
  return [
    ...app,
    {
      label: 'File',
      submenu: [
        { label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', click: () => actions.openFolder() },
        { label: 'Open Recent', submenu: openRecent(platform, recents, actions) },
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => actions.newWindow() },
        separator,
        { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', role: 'close' },
        ...(mac ? [] : [separator, { role: 'quit' } as const]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, separator,
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        // Bound here and in the page: whichever hears the key first, the tab it names is shown. The sidebar's
        // keys are not here, since those toggle, and heard twice would do nothing.
        { label: 'Planner', accelerator: 'CmdOrCtrl+1', click: () => command('tab.1') },
        // By its key it is the second tab, whatever that is before there is a plan.
        { label: 'Graph', accelerator: 'CmdOrCtrl+2', click: (_item, _window, event) => command(event.triggeredByAccelerator ? 'tab.2' : 'planGraph.open') },
        separator,
        ...(dev ? [{ role: 'reload' } as const, { role: 'toggleDevTools' } as const, separator] : []),
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, separator,
        { role: 'togglefullscreen' }, separator,
        // No accelerator: the menu would take Ctrl+` before the page's own handler sees it, and Windows ignores registerAccelerator: false.
        { label: 'Toggle Terminal', click: () => command('terminal.toggle') },
        { label: 'Reset Layout', click: () => command('layout.reset') },
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, ...(mac ? [separator, { role: 'front' } as const] : [])],
    },
    ...(mac ? [] : [{ label: 'Help', submenu: [checkForUpdates] }]),
  ];
}

/**
 * Open Recent: each folder by its name, with its path only where two share a
 * name. A folder that is gone is left out; the welcome window still shows it,
 * with Forget.
 */
function openRecent(platform: NodeJS.Platform, recents: readonly RecentWorkspace[], actions: MenuActions): MenuItemConstructorOptions[] {
  const present = recents.filter((recent) => !recent.missing);
  const names = new Map<string, number>();
  for (const recent of present) names.set(recent.name, (names.get(recent.name) ?? 0) + 1);
  // Elsewhere a single & marks the item's access key, and would swallow the character after it.
  const literal = (label: string): string => (platform === 'darwin' ? label : label.replaceAll('&', '&&'));
  const entries: MenuItemConstructorOptions[] = present.length === 0
    ? [{ label: 'No Recent Folders', enabled: false }]
    : present.map((recent) => ({
        label: literal((names.get(recent.name) ?? 0) > 1 ? `${recent.name} — ${recent.displayPath}` : recent.name),
        click: () => actions.openRecent(recent.path),
      }));
  return [
    ...entries,
    { type: 'separator' },
    { label: 'Clear Recently Opened', enabled: recents.length > 0, click: () => actions.clearRecents() },
  ];
}
