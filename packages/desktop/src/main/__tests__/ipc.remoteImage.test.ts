import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: { handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  nativeTheme: { on: () => undefined, shouldUseDarkColors: false },
  BrowserWindow: { fromWebContents: () => undefined },
  clipboard: {},
  dialog: {},
  shell: {},
}));

import { CHANNELS, type RemoteImageResult, type WindowContext } from '../../shared/bridge';
import { registerIpc, type IpcDeps } from '../ipc';
import { REMOTE_IMAGE_REASONS } from '../remoteImage/fetch';

/**
 * The remote image channel (remoteImage/fetch.ts): answered for the app's own
 * top frame only, in a window on this computer or on another machine alike,
 * since the fetch always runs here.
 */
describe('the remote image channel', () => {
  let context: WindowContext;
  let fetched: unknown[];

  beforeEach(() => {
    handlers.clear();
    fetched = [];
    context = { kind: 'workspace', path: '/b' };
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: inert(), recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(), proxy: inert(), holders: inert(), remotes: inert(), sshHosts: () => [],
      windows: { contextOf: () => context, openWelcome: () => undefined, broadcast: () => undefined },
      remoteImage: async (url: unknown): Promise<RemoteImageResult> => { fetched.push(url); return { ok: true, data: new Uint8Array([1]), type: 'image/png' }; },
    } as unknown as IpcDeps);
  });

  const from = (url: string, parent: unknown = null): IpcMainInvokeEvent =>
    ({ senderFrame: { parent, url }, sender: { id: 1 } }) as unknown as IpcMainInvokeEvent;
  const app = from('app://renderer/index.html');
  const invoke = (event: IpcMainInvokeEvent, ...args: unknown[]): unknown => handlers.get(CHANNELS.previewRemoteImage)?.(event, ...args);

  it('fetches for the app\'s page, and in a window on another machine too, here', async () => {
    await expect(invoke(app, 'https://img.shields.io/badge/a-b-blue.svg')).resolves.toEqual({ ok: true, data: new Uint8Array([1]), type: 'image/png' });
    context = { kind: 'workspace', path: '/srv/repo', host: 'build-box' };
    await expect(invoke(app, 'https://img.shields.io/npm/v/x')).resolves.toMatchObject({ ok: true });
    expect(fetched).toEqual(['https://img.shields.io/badge/a-b-blue.svg', 'https://img.shields.io/npm/v/x']);
  });

  it.each([
    ['another origin', from('https://example.com/')],
    ['a frame inside the page', from('app://renderer/index.html', {})],
    ['a file page', from('file:///tmp/index.html')],
  ])('refuses %s, and fetches nothing', (_who, event) => {
    expect(() => invoke(event, 'https://img.shields.io/x')).toThrow('Refused: not an Ordewell window.');
    expect(fetched).toEqual([]);
  });
});

describe('the remote image channel with the real fetch', () => {
  beforeEach(() => {
    handlers.clear();
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: inert(), recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(), proxy: inert(), holders: inert(), remotes: inert(), sshHosts: () => [],
      windows: { contextOf: () => ({ kind: 'workspace', path: '/b' }), openWelcome: () => undefined, broadcast: () => undefined },
    } as unknown as IpcDeps);
  });

  it.each([
    'http://img.shields.io/x.svg',
    'file:///etc/passwd',
    42,
    undefined,
  ])('answers %s with a reason, and no request', async (url) => {
    const event = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 1 } } as unknown as IpcMainInvokeEvent;
    await expect(handlers.get(CHANNELS.previewRemoteImage)?.(event, url)).resolves.toEqual({ ok: false, reason: REMOTE_IMAGE_REASONS.notHttps });
  });
});
