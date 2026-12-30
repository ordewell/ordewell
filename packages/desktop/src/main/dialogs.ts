import { dialog, type BrowserWindow, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron';

/**
 * Every message box of the app, titled: Windows otherwise writes the package's
 * name, "@ordewell/desktop". Renaming the app would fix that too, and move its
 * data folder, losing the settings and sessions an update must find.
 */
export function showMessageBox(parent: BrowserWindow | undefined, options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  const titled = { title: 'Ordewell', ...options };
  return parent ? dialog.showMessageBox(parent, titled) : dialog.showMessageBox(titled);
}
