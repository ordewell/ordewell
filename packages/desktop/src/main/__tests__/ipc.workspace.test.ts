import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { RemoteConnectResult, RemoteDaemon } from '@ordewell/core/daemon-client';

const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  nativeTheme: { on: () => undefined, shouldUseDarkColors: false },
  BrowserWindow: { fromWebContents: () => null },
  dialog: {},
  shell: {},
}));

import { CHANNELS, type DaemonStatus } from '../../shared/bridge';
import { registerIpc, type IpcDeps } from '../ipc';
import { RemoteMachines } from '../remote/RemoteMachines';

/**
 * The daemon keeps one session per id and refuses one another project holds,
 * which it can only tell from a call that says whose it means: a window's
 * calls and sockets name the window's own workspace, never one the page picks.
 */
describe('a window\'s daemon calls name its workspace', () => {
  const calls: Array<{ path: string }> = [];
  const streams: string[] = [];
  const welcomed = vi.fn();
  const finishRead = vi.fn();
  const onDaemonRead = vi.fn(() => finishRead);
  let context: { kind: 'workspace'; path: string } | { kind: 'welcome' };

  beforeEach(() => {
    handlers.clear();
    calls.length = 0;
    streams.length = 0;
    context = { kind: 'workspace', path: '/b' };
    finishRead.mockClear();
    onDaemonRead.mockClear();
    const proxy = {
      call: (request: { path: string }) => { calls.push(request); return Promise.resolve({ ok: true, status: 200, body: {} }); },
      stream: (path: string) => { streams.push(path); return () => undefined; },
    };
    // What this test does not reach answers any call with nothing.
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: inert(), recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(),
      windows: { contextOf: () => context, openWelcome: welcomed, broadcast: () => undefined },
      proxy,
      holders: { route: () => undefined },
      remotes: inert(),
      sshHosts: () => [],
      onDaemonRead,
    } as unknown as IpcDeps);
  });

  const event = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 1, on: () => undefined, isDestroyed: () => false, send: () => undefined } } as unknown as IpcMainInvokeEvent;
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

  it('sends a call on a live session with the window\'s workspace', async () => {
    await invoke(CHANNELS.daemonCall, 'plans.stop', { sessionId: 's1' });
    await invoke(CHANNELS.daemonCall, 'runners.setEnabled', { id: 'claude-code' }, { enabled: true });

    expect(calls.map((c) => c.path)).toEqual(['/api/plans/s1/stop?workspace=%2Fb', '/api/runners/claude-code']);
  });

  it('opens a session\'s socket, and a child\'s, with the window\'s workspace', () => {
    invoke(CHANNELS.daemonSubscribe, { sessionId: 's1' });
    invoke(CHANNELS.daemonSubscribe, { rootId: 's1', childId: 'c1' });

    expect(streams).toEqual(['/ws/session/s1?workspace=%2Fb', '/ws/session/s1/child/c1?workspace=%2Fb']);
  });

  it('traces only the validated route id, without its project or payload', async () => {
    await invoke(CHANNELS.daemonCall, 'sessions.list', { workspace: '/private/project' });
    expect(onDaemonRead).toHaveBeenCalledWith('sessions.list');
    expect(finishRead).toHaveBeenCalledWith(true);
    onDaemonRead.mockClear();
    await invoke(CHANNELS.daemonCall, '/arbitrary/private/path');
    expect(onDaemonRead).not.toHaveBeenCalled();
  });

  it('opens the welcome window for the new-window request', async () => {
    await invoke(CHANNELS.appNewWindow);
    expect(welcomed).toHaveBeenCalledTimes(1);
  });

  it('names none from a window with no workspace', async () => {
    context = { kind: 'welcome' };
    await invoke(CHANNELS.daemonCall, 'plans.stop', { sessionId: 's1' });

    expect(calls.map((c) => c.path)).toEqual(['/api/plans/s1/stop']);
  });
});

/**
 * A joined session's planner choice is its holder's (ADR-0085, ADR-0063 H8):
 * the picker's reads and writes for it go to the daemon that plans it, and a
 * call that names no session, or one the window did not join, stays here.
 */
describe('a joined session\'s planner calls go to its holder', () => {
  const local: string[] = [];
  const held: string[] = [];

  beforeEach(() => {
    handlers.clear();
    local.length = 0;
    held.length = 0;
    const proxyOf = (into: string[]) => ({
      call: (request: { path: string }) => { into.push(request.path); return Promise.resolve({ ok: true, status: 200, body: {} }); },
      stream: () => () => undefined,
    });
    const holder = proxyOf(held);
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: inert(), recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(),
      windows: { contextOf: () => ({ kind: 'workspace', path: '/b' }), openWelcome: () => undefined, broadcast: () => undefined },
      proxy: proxyOf(local),
      holders: { route: (_sender: number, sessionId: string | undefined) => (sessionId === 'joined' ? holder : undefined) },
      remotes: inert(),
      sshHosts: () => [],
    } as unknown as IpcDeps);
  });

  const event = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 1, on: () => undefined, isDestroyed: () => false, send: () => undefined } } as unknown as IpcMainInvokeEvent;
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

  it('reads and sets the planner of the joined session at the holder', async () => {
    await invoke(CHANNELS.daemonCall, 'settings.get', { workspace: '/b', sessionId: 'joined' });
    await invoke(CHANNELS.daemonCall, 'models.list', { workspace: '/b', cached: '1', sessionId: 'joined' });
    await invoke(CHANNELS.daemonCall, 'settings.update', undefined, { env: { AI_PROVIDER: 'codex' }, workspace: '/b', sessionId: 'joined' });

    expect(held).toEqual(['/api/settings?workspace=%2Fb&sessionId=joined', '/api/models?workspace=%2Fb&cached=1&sessionId=joined', '/api/settings']);
    expect(local).toEqual([]);
  });

  // Its runner list is the holder's too (ADR-0086), and nothing of it is the machine's to copy here.
  it('reads and switches the runners of the joined session at the holder', async () => {
    await invoke(CHANNELS.daemonCall, 'runners.list', { workspace: '/b', cached: '1', partial: '1', sessionId: 'joined' });
    await invoke(CHANNELS.daemonCall, 'runners.setEnabled', { id: 'codex', workspace: '/b' }, { enabled: false, sessionId: 'joined' });

    expect(held).toEqual(['/api/runners?workspace=%2Fb&cached=1&partial=1&sessionId=joined', '/api/runners/codex?workspace=%2Fb']);
    expect(local).toEqual([]);
  });

  it('keeps a call naming no session, or one the window holds here, on the app\'s own daemon', async () => {
    await invoke(CHANNELS.daemonCall, 'settings.get', { workspace: '/b' });
    await invoke(CHANNELS.daemonCall, 'settings.get', { workspace: '/b', sessionId: 'own' });
    await invoke(CHANNELS.daemonCall, 'settings.update', undefined, { env: { AI_PROVIDER: 'codex' }, workspace: '/b' });

    expect(held).toEqual([]);
    expect(local).toHaveLength(3);
  });
});

/**
 * A window on another machine (ADR-0084): every call and socket goes to that
 * machine's daemon, and nothing it asks for acts on this one (M10).
 */
describe('a remote window', () => {
  const local = { call: vi.fn(), stream: vi.fn() };
  const remoteCalls: Array<{ host: string; path: string }> = [];
  const remoteStreams: Array<{ host: string; path: string }> = [];
  const terminalOpen = vi.fn();
  const daemonRestart = vi.fn();
  const remotes = {
    proxy: (host: string) => ({
      call: (request: { path: string }) => { remoteCalls.push({ host, path: request.path }); return Promise.resolve({ ok: true, status: 200, data: {} }); },
      stream: (path: string) => { remoteStreams.push({ host, path }); return () => undefined; },
    }),
    status: (host: string) => ({ state: 'connected', port: 3742, owned: false, host, daemon: {} }),
    retry: vi.fn(async () => ({ ok: true })),
    restart: vi.fn(async () => ({ ok: true })),
    onStatus: () => () => undefined,
    connect: vi.fn(async (target: string) => ({ ok: true, target, home: '/home/me' })),
    listFolder: vi.fn(async (_target: string, path: string) => ({ ok: true, path: path === '~/app' ? '/home/me/app' : path, folders: [], repos: [] })),
    release: vi.fn(),
  };
  const openRemoteWorkspace = vi.fn();
  const touch = vi.fn();

  beforeEach(() => {
    handlers.clear();
    remoteCalls.length = 0;
    remoteStreams.length = 0;
    for (const fn of [terminalOpen, daemonRestart, openRemoteWorkspace, touch, local.call, local.stream, remotes.connect]) fn.mockClear();
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: { restart: daemonRestart, onStatus: () => undefined }, projects: inert(), prefs: inert(), updates: inert(), notifications: inert(),
      terminals: { channel: { open: terminalOpen }, host: inert() },
      recents: {
        list: () => [
          { path: '/srv/app', host: 'devbox', name: 'app', displayPath: '/srv/app', openedAt: '', missing: false },
          { path: '/here', name: 'here', displayPath: '/here', openedAt: '', missing: false },
        ],
        touch,
      },
      windows: { contextOf: () => ({ kind: 'workspace', path: '/srv/app', host: 'me@devbox' }), all: () => [], openRemoteWorkspace },
      proxy: local,
      holders: { route: () => undefined },
      remotes,
      sshHosts: () => ['devbox', 'laptop', '-oProxyCommand=x'],
    } as unknown as IpcDeps);
  });

  const event = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 2, on: () => undefined, isDestroyed: () => false, send: () => undefined } } as unknown as IpcMainInvokeEvent;
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

  it('lists, pairs and removes the phones of its machine, never this one\'s (ADR-0088)', async () => {
    await invoke(CHANNELS.daemonCall, 'phones.list');
    await invoke(CHANNELS.daemonCall, 'phones.pair');
    await invoke(CHANNELS.daemonCall, 'phones.typedCode', { id: 'EBESExQVFhcYGRobHB0eHw' });
    await invoke(CHANNELS.daemonCall, 'phones.remove', { id: 'ICEiIyQlJicoKSorLC0uLw' });
    // Settings draws no working switch there and that machine's daemon refuses the call (ADR-0088): sent anyway, it never turns this one's.
    await invoke(CHANNELS.daemonCall, 'phones.setRemote', undefined, { on: true });
    expect(remoteCalls.splice(-1)).toEqual([{ host: 'me@devbox', path: '/api/phones/remote' }]);
    expect(remoteCalls).toEqual(['/api/phones', '/api/phones/pair', '/api/phones/pair/EBESExQVFhcYGRobHB0eHw/code', '/api/phones/ICEiIyQlJicoKSorLC0uLw'].map((path) => ({ host: 'me@devbox', path })));
    expect(local.call).not.toHaveBeenCalled();
  });

  it('sends its calls and sockets to its machine\'s daemon, naming the folder there', async () => {
    await invoke(CHANNELS.daemonCall, 'plans.stop', { sessionId: 's1' });
    invoke(CHANNELS.daemonSubscribe, { sessionId: 's1' });
    expect(remoteCalls).toEqual([{ host: 'me@devbox', path: '/api/plans/s1/stop?workspace=%2Fsrv%2Fapp' }]);
    expect(remoteStreams).toEqual([{ host: 'me@devbox', path: '/ws/session/s1?workspace=%2Fsrv%2Fapp' }]);
    expect(local.call).not.toHaveBeenCalled();
    expect(local.stream).not.toHaveBeenCalled();
  });

  it('shows its machine\'s connection, and Retry connects to that machine again', async () => {
    expect(await invoke(CHANNELS.daemonStatus)).toMatchObject({ host: 'me@devbox' });
    await invoke(CHANNELS.daemonRetry);
    expect(remotes.retry).toHaveBeenCalledWith('me@devbox');
  });

  it('refuses Reveal and starting a daemon, each of which would act on this machine', async () => {
    expect(await invoke(CHANNELS.shellReveal, { repo: '.' })).toMatchObject({ ok: false });
    expect(await invoke(CHANNELS.daemonStart)).toMatchObject({ ok: false });
  });

  it('opens its terminal and restarts its daemon on its machine', async () => {
    await invoke(CHANNELS.terminalOpen, { repo: '.', scope: { kind: 'checkout' }, cols: 80, rows: 24 });
    await invoke(CHANNELS.daemonRestart);
    expect(terminalOpen).toHaveBeenCalledWith(expect.objectContaining({ workspace: '/srv/app', host: 'me@devbox' }), expect.anything());
    expect(remotes.restart).toHaveBeenCalledWith('me@devbox');
    expect(daemonRestart).not.toHaveBeenCalled();
  });
});

describe('the connect picker', () => {
  const remotes = {
    onStatus: () => () => undefined,
    connect: vi.fn(async (target: string) => ({ ok: true, target, home: '/home/me' })),
    listFolder: vi.fn(async (_target: string, path: string) => (path === '/nope'
      ? { ok: false, message: 'There is no folder /nope on devbox.' }
      : { ok: true, path: path === '~/app' ? '/home/me/app' : path, folders: [], repos: [] })),
    release: vi.fn(),
  };
  const openRemoteWorkspace = vi.fn();
  const touch = vi.fn();
  let context: { kind: 'welcome' } | { kind: 'workspace'; path: string; host?: string };

  beforeEach(() => {
    handlers.clear();
    context = { kind: 'welcome' };
    for (const fn of [openRemoteWorkspace, touch, remotes.connect]) fn.mockClear();
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: { onStatus: () => undefined }, projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(),
      recents: {
        list: () => [
          { path: '/srv/app', host: 'devbox', name: 'app', displayPath: '/srv/app', openedAt: '', missing: false },
          { path: '/here', name: 'here', displayPath: '/here', openedAt: '', missing: false },
        ],
        touch,
      },
      windows: { contextOf: () => context, all: () => [], openRemoteWorkspace },
      proxy: inert(),
      holders: inert(),
      remotes,
      sshHosts: () => ['devbox', 'laptop', '-oProxyCommand=x', 'laptop'],
    } as unknown as IpcDeps);
  });

  const event = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 3, on: () => undefined, isDestroyed: () => false, send: () => undefined } } as unknown as IpcMainInvokeEvent;
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

  it('offers machines connected before, then ~/.ssh/config\'s aliases, once each, and never one ssh would read as an option', () => {
    expect(invoke(CHANNELS.remoteHosts)).toEqual([
      { target: 'devbox', source: 'recent' },
      { target: 'laptop', source: 'ssh-config' },
    ]);
  });

  it('refuses a machine name ssh could read as an option before running anything', () => {
    expect(() => invoke(CHANNELS.remoteConnect, '-oProxyCommand=touch /tmp/x')).toThrow('cannot start with -');
    expect(remotes.connect).not.toHaveBeenCalled();
  });

  it('opens the folder by the real path its machine gives, in a window of its own, and keeps it in recents', async () => {
    expect(await invoke(CHANNELS.remoteOpenFolder, 'devbox', '~/app')).toEqual({ ok: true, target: 'devbox', home: '/home/me' });
    expect(openRemoteWorkspace).toHaveBeenCalledWith('devbox', '/home/me/app', { closeWelcome: true });
    expect(touch).toHaveBeenCalledWith('/home/me/app', 'devbox');
  });

  it.each([
    ['a project window', { kind: 'workspace' as const, path: '/srv/here' }],
    ['a remote window', { kind: 'workspace' as const, path: '/srv/app', host: 'laptop' }],
  ])('opens the folder in a window of its own from %s, and leaves a welcome window beside it open', async (_name, from) => {
    context = from;
    expect(await invoke(CHANNELS.remoteOpenFolder, 'devbox', '~/app')).toEqual({ ok: true, target: 'devbox', home: '/home/me' });
    expect(openRemoteWorkspace).toHaveBeenCalledWith('devbox', '/home/me/app', { closeWelcome: false });
    expect(touch).toHaveBeenCalledWith('/home/me/app', 'devbox');
  });

  it.each(['connect', 'listFolder'] as const)('opens nothing when the picker is cancelled while %s is under way', async (step) => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const real = remotes[step].getMockImplementation() as (...args: string[]) => Promise<unknown>;
    remotes[step].mockImplementationOnce((async (...args: string[]) => { await held; return real(...args); }) as never);

    const opening = invoke(CHANNELS.remoteOpenFolder, 'devbox', '~/app');
    await invoke(CHANNELS.remoteRelease, 'devbox');
    answer();

    expect(await opening).toMatchObject({ ok: false });
    expect(openRemoteWorkspace).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
  });

  it('opens the folder when asked again after a cancel', async () => {
    await invoke(CHANNELS.remoteRelease, 'devbox');
    await invoke(CHANNELS.remoteOpenFolder, 'devbox', '~/app');
    expect(openRemoteWorkspace).toHaveBeenCalledWith('devbox', '/home/me/app', { closeWelcome: true });
  });

  it('opens nothing when the machine says there is no such folder', async () => {
    expect(await invoke(CHANNELS.remoteOpenFolder, 'devbox', '/nope')).toEqual({ ok: false, message: 'There is no folder /nope on devbox.' });
    expect(openRemoteWorkspace).not.toHaveBeenCalled();
  });
});

/**
 * A page taken down runs none of its own cleanup, so main ends the forward its
 * picker asked for: the app may go on with no window at all.
 */
describe('a connect picker whose page is taken down', () => {
  const openRemoteWorkspace = vi.fn();
  let closed: string[];
  let answer: () => void;
  let held: Promise<void> | undefined;
  let page: EventEmitter & { id: number };
  let machines: RemoteMachines;

  beforeEach(() => {
    handlers.clear();
    openRemoteWorkspace.mockReset();
    closed = [];
    held = undefined;
    page = Object.assign(new EventEmitter(), { id: 7 });
    machines = new RemoteMachines({
      connect: async (target): Promise<RemoteConnectResult> => {
        await held;
        const connection = {
          home: '/home/me', os: 'linux', remotePort: 3742, identity: {},
          closed: new Promise<string | undefined>(() => {}),
          close: () => { closed.push(target); },
        } as unknown as RemoteDaemon;
        return { ok: true, connection };
      },
      listFolder: async (_target, path) => ({ ok: true, path, folders: [], repos: [] }),
      restart: async () => { throw new Error('not asked'); },
      install: async () => { throw new Error('not asked'); },
      proxyOf: () => ({ call: async () => ({ ok: false, error: '' }), stream: () => () => {} }),
    });
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: { onStatus: () => undefined }, recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(),
      windows: { contextOf: () => ({ kind: 'welcome' }), all: () => [], openRemoteWorkspace },
      proxy: inert(),
      holders: inert(),
      remotes: machines,
      sshHosts: () => [],
    } as unknown as IpcDeps);
  });

  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(
    { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: page } as unknown as IpcMainInvokeEvent,
    ...args,
  );
  const holdConnect = () => { held = new Promise<void>((resolve) => { answer = resolve; }); };

  it('ends the forward of a machine it had connected to', async () => {
    await invoke(CHANNELS.remoteConnect, 'devbox');

    page.emit('destroyed');

    expect(closed).toEqual(['devbox']);
  });

  it('ends a forward still connecting once it answers', async () => {
    holdConnect();
    const connecting = invoke(CHANNELS.remoteConnect, 'devbox');

    page.emit('destroyed');
    answer();

    expect(await connecting).toMatchObject({ ok: false });
    expect(closed).toEqual(['devbox']);
  });

  it('opens no window for a folder it was still opening', async () => {
    holdConnect();
    const opening = invoke(CHANNELS.remoteOpenFolder, 'devbox', '/srv/app');

    page.emit('destroyed');
    answer();

    expect(await opening).toMatchObject({ ok: false });
    expect(openRemoteWorkspace).not.toHaveBeenCalled();
    expect(closed).toEqual(['devbox']);
  });

  it('is taken down by a reload too', async () => {
    await invoke(CHANNELS.remoteConnect, 'devbox');

    page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });

    expect(closed).toEqual(['devbox']);
  });

  it('leaves the forward a window has taken over, as the welcome window closes behind it', async () => {
    openRemoteWorkspace.mockImplementation((host: string) => { machines.inUse([host]); });
    await invoke(CHANNELS.remoteConnect, 'devbox');
    await invoke(CHANNELS.remoteOpenFolder, 'devbox', '/srv/app');

    page.emit('destroyed');

    expect(closed).toEqual([]);
  });
});

/**
 * A joined session's planner is its holder's to save (ADR-0085), but keys,
 * endpoints and Parallel tasks are the machine's: the app's own daemon, which
 * reads ~/.ordewell/.env only when it starts, must hear them too.
 */
describe('a joined session\'s machine-wide settings writes', () => {
  const local: string[] = [];
  const held: string[] = [];
  beforeEach(() => {
    handlers.clear();
    local.length = 0;
    held.length = 0;
    const proxyOf = (into: string[]) => ({
      call: (request: { path: string; body?: unknown }) => {
        into.push(`${request.path} ${typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? null)}`);
        return Promise.resolve({ ok: true, status: 200, body: {} });
      },
      stream: () => () => undefined,
    });
    const holder = proxyOf(held);
    const inert = (): unknown => new Proxy(() => inert(), { get: (_t, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined, daemon: inert(), recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(),
      windows: { contextOf: () => ({ kind: 'workspace', path: '/b' }), openWelcome: () => undefined, broadcast: () => undefined },
      proxy: proxyOf(local),
      holders: { route: (_s: number, sessionId: string | undefined) => (sessionId === 'joined' ? holder : undefined) },
      remotes: inert(), sshHosts: () => [],
    } as unknown as IpcDeps);
  });
  const event = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 1, on: () => undefined, isDestroyed: () => false, send: () => undefined } } as unknown as IpcMainInvokeEvent;
  const invoke = (c: string, ...a: unknown[]) => handlers.get(c)!(event, ...a);

  it('a key saved in a joined session reaches the app\'s own daemon', async () => {
    await invoke(CHANNELS.daemonCall, 'settings.update', undefined, { env: { OPENAI_API_KEY: 'sk-test' }, workspace: '/b', sessionId: 'joined' });
    expect(local.join('\n')).toMatch(/OPENAI_API_KEY/);
    // The holder plans for the session, so it is given the key as well.
    expect(held.join('\n')).toMatch(/OPENAI_API_KEY/);
  });

  it('Parallel tasks set in a joined session reaches the app\'s own daemon', async () => {
    await invoke(CHANNELS.daemonCall, 'settings.update', undefined, { env: { ORDEWELL_MAX_PARALLEL: '8' }, workspace: '/b', sessionId: 'joined' });
    expect(local.join('\n')).toMatch(/ORDEWELL_MAX_PARALLEL/);
  });

  it('keeps the planner pick and the run settings on the holder, for that session alone', async () => {
    await invoke(CHANNELS.daemonCall, 'settings.update', undefined, {
      env: { AI_PROVIDER: 'codex', ORDEWELL_MAX_PARALLEL: '8' }, orchestratorModel: 'o3', plannerThinkingEffort: 'high', run: { maxAttempts: 2 }, workspace: '/b', sessionId: 'joined',
    });
    expect(local).toHaveLength(1);
    expect(JSON.parse(local[0]!.slice(local[0]!.indexOf(' ') + 1))).toEqual({ env: { ORDEWELL_MAX_PARALLEL: '8' }, workspace: '/b' });
    expect(held.join('\n')).toMatch(/AI_PROVIDER.*codex/);
  });

  it('sends a planner-only pick in a joined session to the holder alone', async () => {
    await invoke(CHANNELS.daemonCall, 'settings.update', undefined, { orchestratorModel: 'o3', plannerThinkingEffort: 'high', workspace: '/b', sessionId: 'joined' });
    expect(local).toEqual([]);
    expect(held).toHaveLength(1);
  });

  it('leaves a write in the app\'s own session as one call to its own daemon', async () => {
    await invoke(CHANNELS.daemonCall, 'settings.update', undefined, { env: { OPENAI_API_KEY: 'sk-test' }, workspace: '/b', sessionId: 'mine' });
    expect(local).toHaveLength(1);
    expect(held).toEqual([]);
  });
});

/** A window restored at launch asks before its daemon is up: the read waits for it rather than failing the view. */
describe('a window\'s reads while its daemon is on its way', () => {
  const read = [CHANNELS.daemonCall, 'files.tree', { workspace: '/b', repo: '.', scope: 'checkout', dir: '' }] as const;
  const register = (host: string | undefined, status: () => DaemonStatus, listen: (listener: (status: DaemonStatus) => void) => void, call: () => Promise<unknown>): void => {
    handlers.clear();
    const inert = (): unknown => new Proxy(() => inert(), { get: (_target, key) => (key === 'then' ? undefined : inert()) });
    registerIpc({
      appVersion: '0', contract: 1, devOrigin: undefined,
      daemon: host === undefined ? { current: status, onStatus: (listener: (status: DaemonStatus) => void) => { listen(listener); return () => undefined; } } : inert(),
      recents: inert(), projects: inert(), prefs: inert(), updates: inert(), notifications: inert(), terminals: inert(),
      windows: { contextOf: () => ({ kind: 'workspace', path: '/b', ...(host !== undefined ? { host } : {}) }), all: () => [], broadcast: () => undefined },
      proxy: { call },
      holders: { route: () => undefined },
      remotes: host === undefined ? inert() : {
        status, proxy: () => ({ call }),
        onStatus: (listener: (host: string, status: DaemonStatus) => void) => { listen((next) => listener(host, next)); return () => undefined; },
      },
      sshHosts: () => [],
    } as unknown as IpcDeps);
  };
  const event = { senderFrame: { parent: null, url: 'app://renderer/index.html' }, sender: { id: 3, on: () => undefined, isDestroyed: () => false, send: () => undefined } } as unknown as IpcMainInvokeEvent;
  const invoke = (...[channel, ...args]: readonly [string, ...unknown[]]) => handlers.get(channel)!(event, ...args) as Promise<unknown>;

  it.each([undefined, 'devbox'])('answers with the files once the daemon is connected (host %s)', async (host) => {
    let status: DaemonStatus = { state: 'connecting', port: 3700 };
    const listeners: Array<(status: DaemonStatus) => void> = [];
    register(host, () => status, (listener) => { listeners.push(listener); }, async () => (status.state === 'connected'
      ? { ok: true, status: 200, data: { entries: [] } }
      : { ok: false, error: 'The daemon is not running.' }));
    const answer = invoke(...read);
    status = { state: 'connected', port: 3700, owned: true, daemon: { contract: 1 } };
    for (const listener of listeners) listener(status);
    expect(await answer).toEqual({ ok: true, status: 200, data: { entries: [] } });
  });

  it('answers at once that a machine is offline, and asks it nothing more', async () => {
    const call = vi.fn(async () => ({ ok: false, error: 'Not connected to devbox.' }));
    register('devbox', () => ({ state: 'failed', port: 0, message: 'No route to host', logPath: '', host: 'devbox' }), () => undefined, call);
    expect(await invoke(...read)).toEqual({ ok: false, error: 'Not connected to devbox.' });
    expect(call).toHaveBeenCalledTimes(1);
  });
});
