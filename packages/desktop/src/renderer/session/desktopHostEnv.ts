import type { Confirm, HostEnv, HostStorage, KeyEntryAnswer, KeyEntryRequest } from '@ordewell/ui/host';
import { askForKey } from './KeyEntryDialog';
import { openLoginTerminal, type OpenLoginTerminal } from './loginTerminal';

/** A window with no storage (a test's jsdom) still keeps a height for its own session. */
const remembered = new Map<string, string>();

/** The app's own window storage; a test's jsdom has none, and Node's global one is not the window's. */
function windowStorage(): Storage | undefined {
  if (typeof window === 'undefined' || !window.navigator?.userAgent.includes('Electron')) return undefined;
  return window.localStorage;
}

/** What every window of the app keeps in one place. */
export const windowStore: HostStorage = {
  get: (key) => windowStorage()?.getItem(key) ?? remembered.get(key) ?? null,
  set: (key, value) => {
    windowStorage()?.setItem(key, value);
    remembered.set(key, value);
  },
};

/** What the window draws itself, where a test puts its own. */
export interface DesktopDialogs {
  confirm: Confirm;
  /** The key entry dialog; absent draws the window's own. */
  askForKey?: (request: KeyEntryRequest) => Promise<KeyEntryAnswer | null>;
  /** The login terminal, from the view that can draw it; absent asks the registered opener. */
  openLogin?: OpenLoginTerminal;
}

/** The desktop window as the session host's {@link HostEnv}: its dialogs, main's shell and feedback channels, and its storage. */
export function desktopHostEnv(dialogs: DesktopDialogs): HostEnv {
  return {
    surface: 'desktop',
    appName: 'the desktop app',
    confirm: dialogs.confirm,
    askForKey: dialogs.askForKey ?? askForKey,
    openLogin: dialogs.openLogin ?? openLoginTerminal,
    // main opens https pages only, and answers with why it did not.
    openExternal: (url) => { void window.ordewell.shell.openExternal(url); },
    storage: windowStore,
    onFocus: (listener) => {
      window.addEventListener('focus', listener);
      return () => window.removeEventListener('focus', listener);
    },
    // Main holds the claim; a test's bridge, or an older preload, has no channel for it.
    claimShareHint: (workspace) => window.ordewell.feedback?.claimShareHint?.(workspace) ?? Promise.resolve(false),
  };
}
