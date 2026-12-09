import { describe, expect, it, vi } from 'vitest';
import type { DaemonProbe } from '@ordewell/core/daemon-client';
import { DaemonManager, type OwnedProcess } from '../daemon/DaemonManager';
import { restartIntoUpdate } from '../lifecycle';
import { UpdateController, type UpdaterPort } from '../updater';

const PORT = 3742;
const CONTRACT = 1;

/** The app's own daemon: a port that answers as whichever child was forked last, until it is stopped. */
function ownedDaemon(): { daemon: DaemonManager; forks: () => number; running: () => boolean } {
  let holder: DaemonProbe = { kind: 'unreachable' };
  let pid = 500;
  const fork = vi.fn((): OwnedProcess => {
    const child = pid++;
    holder = { kind: 'daemon', identity: { pid: child, version: '1.3.0', contract: CONTRACT } };
    return {
      pid: child,
      onExit: () => undefined,
      stop: async () => { holder = { kind: 'unreachable' }; },
    };
  });
  const daemon = new DaemonManager({
    port: PORT,
    app: { version: '1.3.0', contract: CONTRACT },
    probe: async () => holder,
    fork,
    stopExternal: async () => ({ kind: 'no-pid-file' }),
    liveRuns: async () => [],
    logPath: '/tmp/server.log',
    pollMs: 1,
    readyTimeoutMs: 500,
    heartbeatMs: 60_000,
    reconnectMs: 60_000,
  });
  return { daemon, forks: () => fork.mock.calls.length, running: () => holder.kind === 'daemon' };
}

/**
 * electron-updater's autoUpdater with a newer release downloaded. Its
 * quitAndInstall does what an install that fails does: report an error, as
 * MacUpdater passes on Squirrel.Mac's (MacUpdater.js:17-20), or nothing at all,
 * as its quitAndInstall does while it waits on a Squirrel that never stages
 * (MacUpdater.js:244-254).
 */
function updater(install: 'error' | 'stall'): UpdaterPort {
  const errors: Array<(error: Error) => void> = [];
  return {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowDowngrade: false,
    allowPrerelease: false,
    disableDifferentialDownload: false,
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.4.0' } }),
    downloadUpdate: async () => [],
    quitAndInstall: () => {
      if (install === 'error') setTimeout(() => { for (const listener of errors) listener(new Error('Code signature at URL did not pass validation')); }, 5);
    },
    on: (event: string, listener: (value: never) => void) => {
      if (event === 'error') errors.push(listener as (error: Error) => void);
    },
  };
}

describe('restartIntoUpdate (ADR-0063 H9)', () => {
  for (const install of ['error', 'stall'] as const) {
    it(`leaves the app with a daemon and the update at error when the install ${install === 'error' ? 'fails' : 'never quits the app'}`, async () => {
      const { daemon, forks, running } = ownedDaemon();
      await daemon.connect();
      const updates = new UpdateController({ enabled: true, packaged: true, load: () => updater(install), log: vi.fn(), installTimeoutMs: 50 });
      await updates.download();
      const order: string[] = [];

      await restartIntoUpdate({
        shutDown: async () => {
          await daemon.shutdown();
          order.push(`stopped, running=${running()}`);
        },
        install: async () => {
          order.push('install');
          await updates.install();
        },
        resume: () => daemon.resume(),
      });

      // Down before the hand-over, so an installer that ends the app's processes finds none of the daemon's.
      expect(order).toEqual(['stopped, running=false', 'install']);
      expect(updates.status()).toMatchObject({ phase: 'error' });
      expect(running()).toBe(true);
      expect(forks()).toBe(2);
      expect(daemon.current()).toMatchObject({ state: 'connected', owned: true });
      await daemon.shutdown();
    });
  }
});
