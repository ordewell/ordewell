import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
const shell = vi.hoisted(() => ({ openExternal: vi.fn(async (_url: string) => undefined) }));

vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: { handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  nativeTheme: { on: () => undefined, shouldUseDarkColors: false },
  BrowserWindow: { fromWebContents: () => ({ isFocused: () => true }) },
  clipboard: {},
  dialog: {},
  shell,
}));

import { CHANNELS } from '../../shared/bridge';
import { registerIpc, type IpcDeps } from '../ipc';
import { TEST_WINDOWS_ENV } from '../testWindows';

/**
 * A link the person clicked in a chat or a preview opens in the browser: a web
 * page over http or https, as a terminal link does (webLink), and nothing else.
 */
describe('the open-in-browser channel', () => {
  beforeEach(() => {
    handlers.clear();
    shell.openExternal.mockClear();
    vi.stubEnv(TEST_WINDOWS_ENV, '');
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: inert(), recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(), proxy: inert(), holders: inert(), remotes: inert(), sshHosts: () => [],
      windows: { contextOf: () => ({ kind: 'workspace', path: '/b' }), openWelcome: () => undefined, broadcast: () => undefined },
    } as unknown as IpcDeps);
  });

  const app = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 1 } } as unknown as IpcMainInvokeEvent;
  const open = (url: unknown): unknown => handlers.get(CHANNELS.shellOpenExternal)?.(app, url);

  it.each(['http://example.com/docs', 'https://example.com/docs'])('opens %s', async (url) => {
    await expect(open(url)).resolves.toEqual({ ok: true });
    expect(shell.openExternal.mock.calls).toEqual([[url]]);
  });

  it.each(['javascript:alert(1)', 'file:///etc/passwd', 'mailto:someone@example.com', '/relative/path', 'http://user:secret@example.com/'])('refuses %s', async (url) => {
    await expect(open(url)).resolves.toEqual({ ok: false, message: 'Only web pages open from here.' });
    expect(shell.openExternal).not.toHaveBeenCalled();
  });
});
