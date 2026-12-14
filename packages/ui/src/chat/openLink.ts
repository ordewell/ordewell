import { createContext } from 'react';

/**
 * Opens a URL through the host's bridge (#444): Desktop supplies one via
 * `shell.openExternal`. VS Code's webview shell already opens a clicked
 * `<a href>` itself (`handleInnerClick` in its own preload, unconditionally,
 * without checking `defaultPrevented`), so it deliberately supplies none here
 * — a second open from this context would be a double-open. `null` (not a
 * no-op function) so a consumer can tell "no host wants this routed" apart
 * from "the host's function happens to do nothing".
 */
export const OpenLinkContext = createContext<((url: string) => void) | null>(null);
