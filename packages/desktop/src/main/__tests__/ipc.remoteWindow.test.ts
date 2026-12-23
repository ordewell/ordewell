import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

// Every way this process can run something or hand something to the OS.
const local = vi.hoisted(() => ({
  openPath: vi.fn(async () => ''),
  showItemInFolder: vi.fn(),
  trashItem: vi.fn(),
  openExternal: vi.fn(async (_url: string) => undefined),
  childProcess: vi.fn(() => { throw new Error('a local process was started'); }),
  kill: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  nativeTheme: { on: () => undefined, shouldUseDarkColors: false },
  BrowserWindow: { fromWebContents: () => ({ isFocused: () => true }) },
  dialog: { showMessageBox: async () => ({ response: 1 }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openPath: local.openPath, showItemInFolder: local.showItemInFolder, trashItem: local.trashItem, openExternal: local.openExternal },
  app: { getApplicationNameForProtocol: (url: string) => (url === 'vscode://' ? 'Visual Studio Code' : '') },
}));
vi.mock('node:child_process', () => ({
  spawn: local.childProcess, exec: local.childProcess, execFile: local.childProcess, fork: local.childProcess,
}));

import { POSIX_SHELL } from '@ordewell/core/daemon-client';
import { CHANNELS } from '../../shared/bridge';
import { registerIpc, type IpcDeps } from '../ipc';
import { TerminalChannel } from '../terminal/TerminalChannel';
import { fileSystemPlacement } from '../terminal/placement';
import { TerminalHost } from '../terminal/TerminalHost';
import { fakeSpawn } from '../terminal/__tests__/fakePty';

/**
 * ADR-0084 M10: nothing a window on another machine asks for reaches this
 * machine's shell, processes or file-opening APIs. The one local program is
 * `ssh` to that machine, and the OS is handed only a link that names it.
 */
describe('a remote window acts on its machine, never on this one', () => {
  const HOST = 'me@devbox';
  const WORKSPACE = '/srv/app';
  const pty = fakeSpawn();
  const localDaemon = { start: vi.fn(), restart: vi.fn(), retry: vi.fn(), current: vi.fn(), onStatus: () => undefined };
  const localProxy = { call: vi.fn(), stream: vi.fn() };
  const remotes = {
    proxy: () => ({ call: async () => ({ ok: true, status: 200, data: {} }), stream: () => () => undefined }),
    status: () => ({ state: 'connected', port: 3742, owned: false, host: HOST, daemon: {} }),
    retry: vi.fn(async () => ({ ok: true })),
    restart: vi.fn(async () => ({ ok: true })),
    onStatus: () => () => undefined,
    connect: vi.fn(async () => ({ ok: true, target: HOST, home: '/home/me' })),
    listFolder: vi.fn(async () => ({ ok: true, path: WORKSPACE, folders: [], repos: [] })),
    install: vi.fn(async () => ({ ok: false, message: 'Ordewell has nothing to install.' })),
    release: vi.fn(),
  };
  const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
  const holderSite = { ownPort: () => 3742 };
  const holderProxy = { call: vi.fn(async () => ({ ok: true, status: 200, data: { from: 'holder' } })), stream: vi.fn(() => () => undefined) };
  const holders = {
    route: vi.fn((_owner: number, sessionId: string | undefined) => (sessionId === 'held' ? holderProxy : undefined)),
    join: vi.fn(async () => ({ ok: true })),
    leave: vi.fn(),
    leaveAll: vi.fn(),
  };
  const setup = { start: vi.fn(), status: vi.fn(), test: vi.fn(), cancel: vi.fn(), terminalStep: vi.fn() };
  const target = { repo: '.', path: 'src/my file#1.ts', line: 12 };
  const terminal = { repo: '.', scope: { kind: 'checkout' }, cols: 80, rows: 24 };

  /** What each call is asked with, one entry per channel so that a new one cannot be added unexamined. */
  const ASKED: Record<string, unknown[][]> = {
    appInfo: [[]], appContext: [[]], appOpenWorkspace: [[]], appNewWindow: [[]], appOpenDroppedFolder: [['/etc']],
    appReportLiveWork: [[[]]], appRecentWorkspaces: [[]], appForgetWorkspace: [['/srv/app', HOST]],
    appUnforgetWorkspace: [['/srv/app', HOST]], appRememberRecent: [['/srv/app', {}]],
    daemonStatus: [[]], daemonRetry: [[]], daemonStart: [[]], daemonRestart: [[]], daemonCall: [['sessions.list']],
    daemonSubscribe: [[{ sessionId: 's1' }]], daemonUnsubscribe: [[1]], daemonJoin: [['s1']], daemonLeave: [['s1']],
    dialogConfirm: [[{ message: 'm', confirmLabel: 'ok' }]], prefsGet: [[]], prefsSet: [['theme', 'dark']],
    updateState: [[]], updateCheck: [[]], updateDownload: [[]], updateRestart: [[]], updateDismissNotice: [[]],
    feedbackClaim: [[{}]], feedbackClaimShareHint: [['/srv/app']], notifyShow: [[{ id: 'n', title: 't', body: 'b' }]], notifySetBadge: [[1]],
    remoteHosts: [[]], remoteConnect: [[HOST]], remoteListFolder: [[HOST, '~']], remoteInstall: [[HOST]], remoteRelease: [[HOST]], remoteOpenFolder: [[HOST, '~']],
    // The setup helper writes this computer's ssh config, so a window on another machine never drives it.
    remoteSetupStart: [['me@box', 'box']], remoteSetupStatus: [[]], remoteSetupTest: [[]], remoteSetupCancel: [[]],
    // Choosing starts nothing, and a path in the place of an id is refused.
    editorsState: [[]], editorsChoose: [['default'], ['/bin/sh']], editorsPickOther: [[]],
    shellOpenInEditor: [[target], [{ repo: '.' }], [{ repo: '..', path: 'x' }]],
    shellReveal: [[target], [{ repo: '.' }]],
    // A web link the person clicked opens here, and nothing else does (M10).
    shellOpenExternal: [['file:///etc/passwd'], ['vscode://file/etc/passwd']],
    terminalOpen: [
      [{ ...terminal, id: 1 }],
      [{ ...terminal, id: 2, login: { runner: 'claude-code' } }],
      [{ ...terminal, id: 3, login: { runner: 'claude-code:work' } }],
      [{ ...terminal, id: 4, setup: true }],
    ],
    terminalWrite: [[1, 'ls\r']], terminalResize: [[1, 100, 30]], terminalWord: [[1, 'left']],
    terminalOpenLink: [['file:///etc/passwd']], terminalClose: [[1]],
    clipboardReadText: [[]], clipboardWriteText: [['x']],
    // A Markdown preview's remote image is fetched by this computer, and only over https (remoteImage/fetch.ts): this one is refused unsent.
    previewRemoteImage: [['http://127.0.0.1:7433/api/sessions']],
  };

  const event = {
    senderFrame: { parent: null, url: 'app://renderer/index.html' },
    sender: { id: 7, on: () => undefined, isDestroyed: () => false, send: () => undefined },
  } as unknown as IpcMainInvokeEvent;
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

  beforeEach(() => {
    handlers.clear();
    pty.calls.length = 0;
    for (const fn of [...Object.values(local), localDaemon.start, localDaemon.restart, localDaemon.retry, localProxy.call, localProxy.stream, remotes.restart]) fn.mockClear();
    vi.spyOn(process, 'kill').mockImplementation(local.kill);
    const host = new TerminalHost(pty.spawn);
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: localDaemon, proxy: localProxy, holders, remoteHolders: (host: string) => ({ ...holderSite, id: host }),
      projects: inert(), updates: inert(), notifications: inert(), recents: { list: () => [], touch: vi.fn(), forget: () => [], unforget: () => [], remember: vi.fn() },
      prefs: { get: () => ({ editorCommand: '' }), set: () => ({}) },
      terminals: {
        host,
        channel: new TerminalChannel({
          host,
          placement: { ...fileSystemPlacement, call: localProxy.call },
          platform: 'darwin',
          home: '/home/here',
          env: async () => ({ PATH: '/usr/bin' }),
          setupStep: setup.terminalStep,
          remote: {
            shellFor: () => POSIX_SHELL,
            call: async () => ({ ok: true, data: { accounts: [{ runnerId: 'claude-code:work', home: '/home/me/work', homeVariable: 'CLAUDE_CONFIG_DIR' }] } }),
          },
        }),
      },
      windows: { contextOf: () => ({ kind: 'workspace', path: WORKSPACE, host: HOST }), all: () => [], openWelcome: vi.fn(), openRemoteWorkspace: vi.fn(), broadcast: vi.fn() },
      remotes,
      sshHosts: () => [],
      setup,
    } as unknown as IpcDeps);
  });

  it('covers every call a page can make', () => {
    const named = Object.keys(ASKED).map((name) => (CHANNELS as Record<string, string>)[name]);
    expect([...handlers.keys()].sort()).toEqual(named.sort());
  });

  it('starts no local program but ssh to its machine, and hands the OS only a link naming it', async () => {
    for (const [name, calls] of Object.entries(ASKED)) {
      for (const args of calls) {
        // A call refused by throwing has done nothing either.
        await Promise.resolve().then(() => invoke((CHANNELS as Record<string, string>)[name], ...args)).catch(() => undefined);
      }
    }

    expect(local.childProcess).not.toHaveBeenCalled();
    expect(local.openPath).not.toHaveBeenCalled();
    expect(local.showItemInFolder).not.toHaveBeenCalled();
    expect(local.trashItem).not.toHaveBeenCalled();
    expect(local.kill).not.toHaveBeenCalled();
    expect(localDaemon.start).not.toHaveBeenCalled();
    expect(localDaemon.restart).not.toHaveBeenCalled();
    expect(localDaemon.retry).not.toHaveBeenCalled();
    expect(localProxy.call).not.toHaveBeenCalled();
    expect(localProxy.stream).not.toHaveBeenCalled();

    expect(pty.calls).toHaveLength(3);
    for (const call of pty.calls) {
      expect(call.file).toMatch(/(^|[\\/])ssh(\.exe)?$/);
      expect(call.args.slice(-3, -1)).toEqual(['--', HOST]);
    }
    expect(local.openExternal.mock.calls).toEqual([
      ['vscode://vscode-remote/ssh-remote+me@devbox/srv/app/src/my%20file%231.ts:12'],
      ['vscode://vscode-remote/ssh-remote+me@devbox/srv/app'],
    ]);
    expect(remotes.restart).toHaveBeenCalledWith(HOST);
    for (const fn of Object.values(setup)) expect(fn).not.toHaveBeenCalled();
  });

  it("joins a held session at its machine, never at this one's", async () => {
    await invoke(CHANNELS.daemonJoin, 's1');

    expect(holders.join).toHaveBeenCalledWith(7, WORKSPACE, 's1', expect.objectContaining({ id: HOST }));
  });

  it("sends a joined session's live calls and socket to its holder, and everything else to the machine's daemon", async () => {
    expect(await invoke(CHANNELS.daemonCall, 'sessions.get', { id: 'held' })).toMatchObject({ data: { from: 'holder' } });
    invoke(CHANNELS.daemonSubscribe, { sessionId: 'held' });
    expect(holderProxy.stream).toHaveBeenCalledWith(`/ws/session/held?workspace=${encodeURIComponent(WORKSPACE)}`, expect.any(Function));

    holderProxy.call.mockClear();
    expect(await invoke(CHANNELS.daemonCall, 'sessions.load', { id: 'held' })).toMatchObject({ data: {} });
    expect(await invoke(CHANNELS.daemonCall, 'sessions.get', { id: 's2' })).toMatchObject({ data: {} });
    expect(holderProxy.call).not.toHaveBeenCalled();
  });

  it("reads a file's bytes from the machine's daemon, never this one's disk or daemon", async () => {
    const remoteCall = vi.fn(async () => ({ ok: true, status: 200, data: { kind: 'bytes', base64: 'AP8=', contentType: 'image/png', size: 2 } }));
    const proxy = vi.spyOn(remotes, 'proxy').mockReturnValue({ call: remoteCall, stream: () => () => undefined });
    try {
      const params = { workspace: WORKSPACE, repo: '.', scope: 'checkout', path: 'img/logo.png', encoding: 'base64' };
      expect(await invoke(CHANNELS.daemonCall, 'files.content', params)).toMatchObject({ ok: true, data: { kind: 'bytes', base64: 'AP8=' } });
      expect(proxy).toHaveBeenCalledWith(HOST);
      expect(remoteCall).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', path: expect.stringMatching(/^\/api\/files\/content\?.*encoding=base64/) }));
      expect(localProxy.call).not.toHaveBeenCalled();
      expect(local.openPath).not.toHaveBeenCalled();
    } finally {
      proxy.mockRestore();
    }
  });

  it('tells the page which editor opens its folder', () => {
    expect(invoke(CHANNELS.appContext)).toEqual({ kind: 'workspace', path: WORKSPACE, host: HOST, editor: 'VS Code' });
  });
});
