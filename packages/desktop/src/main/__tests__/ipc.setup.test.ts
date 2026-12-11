import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  nativeTheme: { on: () => undefined, shouldUseDarkColors: false },
  BrowserWindow: { fromWebContents: () => null },
  dialog: {},
  shell: {},
}));

import { CHANNELS } from '../../shared/bridge';
import { registerIpc, type IpcDeps } from '../ipc';

/**
 * The setup helper writes `~/.ssh/config` and starts ssh here, so only a
 * window on this computer may drive it (ADR-0084 M10, M13), and only with a
 * name and a machine.
 */
describe('the setup helper\'s calls', () => {
  const setup = {
    start: vi.fn(() => ({ ok: true })),
    status: vi.fn(() => ({ ok: true })),
    test: vi.fn(async () => ({ ok: true })),
    cancel: vi.fn(),
  };
  let context: { kind: 'welcome' } | { kind: 'workspace'; path: string; host?: string };
  const listeners = new Map<string, (details?: unknown) => void>();

  beforeEach(() => {
    handlers.clear();
    listeners.clear();
    for (const fn of Object.values(setup)) fn.mockClear();
    context = { kind: 'welcome' };
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: inert(), recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(),
      windows: { contextOf: () => context, all: () => [] },
      proxy: inert(), holders: inert(), remotes: inert(), setup,
      sshHosts: () => [],
    } as unknown as IpcDeps);
  });

  const event = {
    senderFrame: { parent: null, url: 'app://renderer/index.html' },
    sender: { id: 4, on: (name: string, fn: (details?: unknown) => void) => { listeners.set(name, fn); }, isDestroyed: () => false, send: () => undefined },
  } as unknown as IpcMainInvokeEvent;
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

  it('passes the machine and the name on, for the window that asked', async () => {
    await invoke(CHANNELS.remoteSetupStart, 'me@box', 'box');
    await invoke(CHANNELS.remoteSetupStatus);
    await invoke(CHANNELS.remoteSetupTest);
    await invoke(CHANNELS.remoteSetupCancel);
    expect(setup.start).toHaveBeenCalledWith(4, 'me@box', 'box');
    expect(setup.status).toHaveBeenCalledWith(4);
    expect(setup.test).toHaveBeenCalledWith(4);
    expect(setup.cancel).toHaveBeenCalledWith(4);
  });

  it('forgets a window\'s setup when the window closes or reloads', () => {
    invoke(CHANNELS.remoteSetupStart, 'me@box', 'box');
    listeners.get('did-start-navigation')?.({ isMainFrame: true, isSameDocument: false });
    listeners.get('destroyed')?.();
    expect(setup.cancel.mock.calls).toEqual([[4], [4]]);
  });

  it('runs for a project window on this computer, whose project menu offers it too', async () => {
    context = { kind: 'workspace', path: '/home/me/app' };
    await invoke(CHANNELS.remoteSetupStart, 'me@box', 'box');
    expect(setup.start).toHaveBeenCalledWith(4, 'me@box', 'box');
  });

  it('refuses a window on another machine, and a machine or name that is not a short string', () => {
    expect(() => invoke(CHANNELS.remoteSetupStart, 7, 'box')).toThrow();
    expect(() => invoke(CHANNELS.remoteSetupStart, 'me@box', 'x'.repeat(300))).toThrow();
    context = { kind: 'workspace', path: '/srv/app', host: 'devbox' };
    for (const channel of [CHANNELS.remoteSetupStart, CHANNELS.remoteSetupStatus, CHANNELS.remoteSetupTest, CHANNELS.remoteSetupCancel]) {
      expect(() => invoke(channel, 'me@box', 'box')).toThrow('The setup runs from a window on this computer.');
    }
    expect(setup.start).not.toHaveBeenCalled();
    expect(setup.cancel).not.toHaveBeenCalled();
  });
});
