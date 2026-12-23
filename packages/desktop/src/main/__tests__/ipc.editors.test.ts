import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
const system = vi.hoisted(() => ({
  launch: vi.fn(async () => undefined),
  showOpenDialog: vi.fn(async (): Promise<{ canceled: boolean; filePaths: string[] }> => ({ canceled: true, filePaths: [] })),
}));

vi.mock('electron', () => ({
  app: { getApplicationNameForProtocol: () => '' },
  ipcMain: { handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  nativeTheme: { on: () => undefined, shouldUseDarkColors: false },
  BrowserWindow: { fromWebContents: () => null },
  clipboard: {},
  dialog: { showOpenDialog: system.showOpenDialog },
  shell: {},
}));
vi.mock('../editors/start', async (original) => ({ ...(await original<typeof import('../editors/start')>()), launchDetached: system.launch }));

import { CHANNELS, EVENTS } from '../../shared/bridge';
import { registerIpc, type IpcDeps } from '../ipc';
import { PrefsStore } from '../prefs';

/** The choice of an editor, over the channels a page has: what it can send, and what it can never start. */
describe('the editor channels', () => {
  let dir: string;
  let program: string;
  const broadcast = vi.fn();

  beforeEach(() => {
    handlers.clear();
    for (const fn of [broadcast, system.launch, system.showOpenDialog]) fn.mockClear();
    dir = mkdtempSync(join(tmpdir(), 'ow-ipc-editors-'));
    program = join(dir, process.platform === 'win32' ? 'my editor.exe' : 'my editor');
    writeFileSync(program, '', { mode: 0o755 });
    mkdirSync(join(dir, 'work'));
    writeFileSync(join(dir, 'work', 'a.ts'), '');
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: inert(), recents: inert(), projects: inert(), updates: inert(), notifications: inert(), terminals: inert(), proxy: inert(), holders: inert(), remotes: inert(), sshHosts: () => [],
      prefs: new PrefsStore(join(dir, 'prefs.json')),
      windows: { contextOf: () => ({ kind: 'workspace', path: join(dir, 'work') }), openWelcome: () => undefined, broadcast },
    } as unknown as IpcDeps);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const event = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 1 } } as unknown as IpcMainInvokeEvent;
  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(handlers.get(channel)!(event, ...args));

  it('refuses a program a page names, on every channel, and keeps nothing of it', async () => {
    expect(await invoke(CHANNELS.editorsChoose, program)).toMatchObject({ ok: false });
    for (const key of ['editor', 'otherEditor', 'editorCommand']) await expect((async () => invoke(CHANNELS.prefsSet, key, program))()).rejects.toThrow(/Refused preference/);
    expect(existsSync(join(dir, 'prefs.json'))).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('ignores a path a page sends with the request for the picker', async () => {
    expect(await invoke(CHANNELS.editorsPickOther, program)).toEqual({ ok: true });
    expect(await invoke(CHANNELS.editorsState)).toMatchObject({ current: 'default' });
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('uses what the user picks in the system\'s dialog at once, and tells every window its name', async () => {
    system.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [program] });
    expect(await invoke(CHANNELS.editorsPickOther)).toEqual({ ok: true });
    expect(broadcast).toHaveBeenCalledWith(EVENTS.editorsChange, expect.objectContaining({ current: 'other', opensIn: 'my editor' }));
    expect(JSON.stringify(broadcast.mock.calls)).not.toContain(dir);
    expect(await invoke(CHANNELS.shellOpenInEditor, { repo: '.', path: 'a.ts', line: 3 })).toEqual({ ok: true });
    expect(system.launch).toHaveBeenCalledWith(program, [expect.stringMatching(/a\.ts$/)]);
  });
});
