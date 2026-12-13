import { createContext } from 'react';

/**
 * Opens a URL through the host's bridge (#444): Desktop uses `shell.openExternal`,
 * VS Code `env.openExternal`. The default is a no-op so a chat rendered without
 * a provider (a test, a story) never navigates the test runner itself.
 */
export const OpenLinkContext = createContext<(url: string) => void>(() => {});
