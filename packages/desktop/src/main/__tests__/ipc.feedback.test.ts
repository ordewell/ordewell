import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
const claims = vi.hoisted(() => ({
  claimForWindow: vi.fn((_raw: unknown, _options: unknown) => false),
  claimShareHintForWindow: vi.fn((_raw: unknown, _options: unknown) => false),
}));

vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: { handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  nativeTheme: { on: () => undefined, shouldUseDarkColors: false },
  BrowserWindow: { fromWebContents: () => ({ isFocused: () => true }) },
  clipboard: {},
  dialog: {},
  shell: {},
}));

vi.mock('../firstRunFeedback', () => claims);

import { CHANNELS } from '../../shared/bridge';
import { registerIpc, type IpcDeps } from '../ipc';
import { TEST_WINDOWS_ENV } from '../testWindows';

/**
 * The notice and the share hint are claimed here, in main, whose own
 * environment never loads `~/.ordewell/.env`: each claim reads the environment
 * index.ts filled with the file's off switch at launch (ADR-0075, ADR-0087).
 */
describe('the first-run feedback channels', () => {
  const feedbackEnv = { ORDEWELL_NO_FEEDBACK_NOTICE: '1' };

  beforeEach(() => {
    handlers.clear();
    claims.claimForWindow.mockClear();
    claims.claimShareHintForWindow.mockClear();
    vi.stubEnv(TEST_WINDOWS_ENV, '');
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined, feedbackEnv,
      daemon: inert(), recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(), proxy: inert(), holders: inert(), remotes: inert(), sshHosts: () => [],
      windows: { contextOf: () => ({ kind: 'workspace', path: '/b' }), openWelcome: () => undefined, broadcast: () => undefined },
    } as unknown as IpcDeps);
  });

  const app = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 1 } } as unknown as IpcMainInvokeEvent;
  const invoke = (channel: string, ...args: unknown[]): unknown => handlers.get(channel)?.(app, ...args);

  it('claims the notice with the environment that holds the file\'s off switch', () => {
    const summary = { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 };
    invoke(CHANNELS.feedbackClaim, summary);
    expect(claims.claimForWindow).toHaveBeenCalledWith(summary, { interactive: true, env: feedbackEnv });
  });

  it('claims the share hint with the same environment', () => {
    invoke(CHANNELS.feedbackClaimShareHint, '/work/acme');
    expect(claims.claimShareHintForWindow).toHaveBeenCalledWith('/work/acme', { interactive: true, env: feedbackEnv });
  });
});
