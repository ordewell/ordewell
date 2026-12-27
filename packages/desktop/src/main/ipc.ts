import { uiText } from '@ordewell/core/plan-utils';
import { hostname, userInfo } from 'node:os';
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent, type OpenDialogOptions, type WebContents } from 'electron';
import { parseSshTarget, REMOTE_DAEMON_PORT } from '@ordewell/core/daemon-client';
import { CHANNELS, EVENTS, type ActionResult, type AppInfo, type EditorsView, type DaemonStatus, type RemoteConnectView, type RemoteHost, type RemoteImageResult, type RemoteInstallOutput, type ConfirmSpec, type NotificationClick, type NotificationRequest, type StreamDelivery, type StreamEvent, type TerminalDelivery } from '../shared/bridge';
import { isAppPage } from '../shared/csp';
import { buildRequest, childStreamPath, liveSessionOf, machineSettingsOf, namingWorkspace, segmentError, sessionStreamPath, type BuildResult, type RouteId } from '../shared/routes';
import type { DaemonManager } from './daemon/DaemonManager';
import { HeldReads } from './daemon/heldReads';
import type { HolderConnections, HolderProxy, HolderSite } from './daemon/holders';
import type { DaemonProxy } from './daemon/proxy';
import type { AttentionNotifier } from './notifications';
import { validPref, type PrefsStore } from './prefs';
import { readClipboard, writeClipboard } from './clipboard';
import { droppedFolder } from './droppedFolder';
import { EditorChoices } from './editors/EditorChoices';
import { launchDetached } from './editors/start';
import { claimFirstRunFeedback, claimShareHintForWindow } from './firstRunFeedback';
import type { ProjectOpener } from './projectOpener';
import type { RecentsStore } from './recents';
import type { MachineSetup } from './remote/MachineSetup';
import type { RemoteMachines } from './remote/RemoteMachines';
import { createRemoteImageFetcher } from './remoteImage/fetch';
import { Shell } from './shell';
import { bringForward, windowsHidden } from './testWindows';
import { webLink } from './terminal/link';
import type { TerminalChannel } from './terminal/TerminalChannel';
import type { TerminalHost } from './terminal/TerminalHost';
import type { UpdateService } from './updates';
import type { WindowManager } from './windows';

export interface IpcDeps {
  appVersion: string;
  contract: number;
  devOrigin: string | undefined;
  windows: WindowManager;
  daemon: DaemonManager;
  proxy: DaemonProxy;
  /** The daemons that hold sessions a window joined (ADR-0063 H8). */
  holders: HolderConnections;
  /** Where another machine's held sessions are joined (ADR-0084 M6). */
  remoteHolders(host: string): HolderSite;
  recents: RecentsStore;
  /** Where a chosen folder opens: focus, switch this window, or a new one (projectSwitch.ts). */
  projects: ProjectOpener;
  prefs: PrefsStore;
  updates: UpdateService;
  /** What the first-run feedback notice and the share hint read: `feedbackNoticeEnv()` at launch. */
  feedbackEnv: Record<string, string | undefined>;
  /** [Restart to update]: asks about live work, then quits into the downloaded update (index.ts). */
  restartToUpdate: () => Promise<boolean>;
  notifications: AttentionNotifier;
  terminals: { channel: TerminalChannel; host: TerminalHost };
  /** The machines connected to over ssh, and the aliases `~/.ssh/config` offers (ADR-0084). */
  remotes: RemoteMachines;
  sshHosts(): string[];
  /** The setup helper's steps, per window on this computer (ADR-0084 M13). */
  setup: MachineSetup;
  onDaemonRead?: (route: RouteId) => ((ok: boolean) => void) | undefined;
  /** A Markdown preview's remote image (remoteImage/fetch.ts); a test gives its own. */
  remoteImage?: (url: unknown) => Promise<RemoteImageResult>;
}

/**
 * What a window on another machine refuses (ADR-0084 M10): what only makes
 * sense on this one.
 */
export const REMOTE_REFUSALS = {
  reveal: uiText('There is nothing to reveal on this computer: the folder is on another machine.'),
  daemon: uiText('The daemon of another machine is not started from here. Reconnect starts it.'),
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function confirmSpec(value: unknown): ConfirmSpec | undefined {
  if (!isRecord(value)) return undefined;
  const { message, detail, confirmLabel, cancelLabel } = value;
  if (typeof message !== 'string' || typeof confirmLabel !== 'string') return undefined;
  if (detail !== undefined && typeof detail !== 'string') return undefined;
  if (cancelLabel !== undefined && typeof cancelLabel !== 'string') return undefined;
  return { message, confirmLabel, ...(detail !== undefined ? { detail } : {}), ...(cancelLabel !== undefined ? { cancelLabel } : {}) };
}

function notificationRequest(value: unknown): NotificationRequest | undefined {
  if (!isRecord(value)) return undefined;
  const { id, title, body, sessionId, taskId, childId } = value;
  if (typeof id !== 'string' || !id || typeof title !== 'string' || typeof body !== 'string') return undefined;
  if (sessionId !== undefined && typeof sessionId !== 'string') return undefined;
  if (taskId !== undefined && typeof taskId !== 'string') return undefined;
  if (childId !== undefined && typeof childId !== 'string') return undefined;
  return {
    id,
    title,
    body,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(childId !== undefined ? { childId } : {}),
  };
}

/** Empty where the system cannot say, as for a user with no passwd entry. */
function userName(): string {
  try {
    return userInfo().username;
  } catch {
    return '';
  }
}

/** The system's file picker for "Other program…", opened where programs are kept. */
function pickerOptions(platform: NodeJS.Platform): OpenDialogOptions {
  const common: OpenDialogOptions = { title: uiText('Choose a program to open files with'), buttonLabel: uiText('Choose'), properties: ['openFile'] };
  if (platform === 'darwin') return { ...common, message: uiText('Choose a program to open files with'), defaultPath: '/Applications' };
  if (platform === 'win32') {
    return { ...common, ...(process.env.ProgramFiles ? { defaultPath: process.env.ProgramFiles } : {}), filters: [{ name: 'Programs', extensions: ['exe', 'com', 'cmd', 'bat'] }] };
  }
  return { ...common, defaultPath: '/usr/bin' };
}

export function currentTheme(): AppInfo['theme'] {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

/**
 * The main half of `window.ordewell` (ADR-0063 H4). Each handler first checks
 * that the call came from the top frame of a window this app opened on its
 * own page, then checks every argument again: the preload's types bind a
 * well-behaved page, not a compromised one.
 */
export function registerIpc(deps: IpcDeps): void {
  const { windows, daemon, proxy, holders, recents, prefs } = deps;
  const streams = new Map<number, { owner: number; close: () => void }>();
  const watched = new Set<number>();
  let nextSubscription = 1;

  function trusted(event: IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null) return false;
    return isAppPage(frame.url, deps.devOrigin) && windows.contextOf(event.sender) !== undefined;
  }

  function handle(channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!trusted(event)) throw new Error('Refused: not an Ordewell window.');
      return fn(event, ...args);
    });
  }

  function closeStreamsOf(contents: WebContents): void {
    for (const [id, stream] of streams) {
      if (stream.owner !== contents.id) continue;
      stream.close();
      streams.delete(id);
    }
    holders.leaveAll(contents.id);
  }

  /** The machine a window's folder is on, or undefined for this one. */
  function hostOf(event: IpcMainInvokeEvent): string | undefined {
    const context = windows.contextOf(event.sender);
    return context?.kind === 'workspace' ? context.host : undefined;
  }

  /**
   * The daemon a window's call or socket for `sessionId` goes to: the holder's
   * when the window joined it, else its own, which for a remote window is its
   * machine's.
   */
  function targetOf(event: IpcMainInvokeEvent, sessionId: string | undefined): HolderProxy {
    return holders.route(event.sender.id, sessionId) ?? ownDaemonOf(event);
  }

  function ownDaemonOf(event: IpcMainInvokeEvent): HolderProxy {
    const host = hostOf(event);
    return host !== undefined ? deps.remotes.proxy(host) : proxy;
  }

  const localReads = new HeldReads({ status: () => daemon.current(), onStatus: (listener) => daemon.onStatus(listener) });
  const remoteReads = new Map<string, HeldReads>();
  /** The held reads of the window's own daemon; a joined session's holder is up, or the join is over. */
  function readsOf(event: IpcMainInvokeEvent): HeldReads {
    const host = hostOf(event);
    if (host === undefined) return localReads;
    let reads = remoteReads.get(host);
    if (!reads) {
      reads = new HeldReads({
        status: () => deps.remotes.status(host),
        onStatus: (listener) => deps.remotes.onStatus((target, status) => { if (target === host) listener(status); }),
      });
      remoteReads.set(host, reads);
    }
    return reads;
  }

  function openStream(event: IpcMainInvokeEvent, built: BuildResult, sessionId: unknown): number {
    if (!built.ok) throw new Error(built.error);
    const contents = event.sender;
    const subscription = nextSubscription++;
    const deliver = (streamEvent: StreamEvent): void => {
      if (contents.isDestroyed()) return;
      const delivery: StreamDelivery = { subscription, event: streamEvent };
      contents.send(EVENTS.stream, delivery);
      if (streamEvent.kind === 'closed') streams.delete(subscription);
    };
    const target = targetOf(event, typeof sessionId === 'string' ? sessionId : undefined);
    streams.set(subscription, { owner: contents.id, close: target.stream(built.request.path, deliver) });
    watchStreams(contents);
    return subscription;
  }

  function watchStreams(contents: WebContents): void {
    if (watched.has(contents.id)) return;
    watched.add(contents.id);
    const id = contents.id;
    // A window that reloads or closes leaves no socket open behind it, and no
    // holder joined: a connection nothing uses is closed.
    contents.on('destroyed', () => { closeStreamsOf(contents); watched.delete(id); });
    contents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) closeStreamsOf(contents); });
  }

  handle(CHANNELS.appInfo, (): AppInfo => ({
    version: deps.appVersion,
    contract: deps.contract,
    platform: process.platform,
    theme: currentTheme(),
    computer: { user: userName(), hostname: hostname(), sharedPort: REMOTE_DAEMON_PORT },
  }));
  handle(CHANNELS.appContext, (event) => {
    const context = windows.contextOf(event.sender);
    if (context?.kind !== 'workspace' || context.host === undefined) return context;
    const editor = files.remoteEditor();
    return editor === undefined ? context : { ...context, editor };
  });

  handle(CHANNELS.appOpenWorkspace, async (event, path, options) => {
    const from = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const choice = { newWindow: isRecord(options) && options.newWindow === true };
    if (path === undefined) return deps.projects.pick(from, choice);
    // A page may reopen what the picker once chose, never name a new folder:
    // anything new comes through the native dialog the user answered.
    const recent = typeof path === 'string' ? recents.list().find((entry) => entry.path === path && entry.host === undefined) : undefined;
    if (!recent || recent.missing) return undefined;
    return deps.projects.open(from, recent.path, choice);
  });
  // Names no folder, so there is nothing for a page to choose: it only asks for the welcome window.
  handle(CHANNELS.appNewWindow, () => { windows.openWelcome(); });
  handle(CHANNELS.appOpenDroppedFolder, async (event, path) => {
    const dropped = droppedFolder(path);
    if (!dropped.ok) return { ok: false, message: dropped.message };
    await deps.projects.open(BrowserWindow.fromWebContents(event.sender) ?? undefined, dropped.path);
    return { ok: true };
  });
  handle(CHANNELS.appReportLiveWork, (event, kinds) => { deps.projects.report(event.sender, kinds); });
  handle(CHANNELS.appRecentWorkspaces, () => recents.list());
  const optionalHost = (host: unknown): string | undefined => {
    if (host === undefined || host === null) return undefined;
    if (typeof host !== 'string') throw new Error('host must be a string');
    return host;
  };
  handle(CHANNELS.appForgetWorkspace, (_event, path, host) => {
    if (typeof path !== 'string') throw new Error('path must be a string');
    return recents.forget(path, optionalHost(host));
  });
  handle(CHANNELS.appUnforgetWorkspace, (_event, path, host) => {
    if (typeof path !== 'string') throw new Error('path must be a string');
    return recents.unforget(path, optionalHost(host));
  });
  handle(CHANNELS.appRememberRecent, (_event, path, facts) => { recents.remember(path, facts); });

  handle(CHANNELS.daemonStatus, (event) => {
    const host = hostOf(event);
    return host !== undefined ? deps.remotes.status(host) : daemon.current();
  });
  handle(CHANNELS.daemonRetry, (event) => {
    const host = hostOf(event);
    return host !== undefined ? deps.remotes.retry(host) : daemon.retry();
  });
  handle(CHANNELS.daemonStart, (event) => (hostOf(event) !== undefined ? { ok: false, message: REMOTE_REFUSALS.daemon } : daemon.start()));
  // A remote window's Restart is its machine's, over ssh: nothing here is signalled.
  handle(CHANNELS.daemonRestart, (event) => {
    const host = hostOf(event);
    return host !== undefined ? deps.remotes.restart(host) : daemon.restart();
  });
  // A window's calls on a session say whose session they mean: the daemon
  // refuses an id another project holds rather than serve that one.
  const windowWorkspace = (event: IpcMainInvokeEvent): string | undefined => {
    const context = windows.contextOf(event.sender);
    return context?.kind === 'workspace' ? context.path : undefined;
  };
  handle(CHANNELS.daemonCall, async (event, routeId, params, body) => {
    const named = namingWorkspace(routeId, params, windowWorkspace(event));
    const built = buildRequest(routeId, named, body);
    if (!built.ok) return { ok: false, error: built.error };
    const joined = holders.route(event.sender.id, liveSessionOf(routeId, params, body));
    // A settings write in a joined session: its machine-wide part (keys,
    // Parallel tasks) is this daemon's too, first, so a refusal stops both.
    const machine = joined === undefined ? undefined : machineSettingsOf(routeId, body);
    const builtMachine = machine === undefined ? undefined : buildRequest(routeId, named, machine);
    if (builtMachine && !builtMachine.ok) return { ok: false, error: builtMachine.error };
    const finish = deps.onDaemonRead?.(routeId as RouteId);
    let ok = false;
    try {
      if (builtMachine) {
        const saved = await ownDaemonOf(event).call(builtMachine.request);
        if (!saved.ok) return saved;
      }
      // Asked for at each send: a remote window's daemon has no proxy until its machine is connected.
      const result = joined ? await joined.call(built.request) : await readsOf(event).call(built.request, () => ownDaemonOf(event).call(built.request));
      ok = result.ok;
      return result;
    } finally {
      finish?.(ok);
    }
  });
  handle(CHANNELS.daemonSubscribe, (event, target) => {
    if (!isRecord(target)) throw new Error('subscribe takes a target');
    const workspace = windowWorkspace(event);
    if ('sessionId' in target) return openStream(event, sessionStreamPath(target.sessionId, workspace), target.sessionId);
    return openStream(event, childStreamPath(target.rootId, target.childId, workspace), target.rootId);
  });
  handle(CHANNELS.daemonUnsubscribe, (event, subscription) => {
    if (typeof subscription !== 'number') return;
    const stream = streams.get(subscription);
    // One window cannot close another's socket by guessing its number.
    if (!stream || stream.owner !== event.sender.id) return;
    stream.close();
    streams.delete(subscription);
  });

  handle(CHANNELS.dialogConfirm, async (event, raw) => {
    const spec = confirmSpec(raw);
    if (!spec) throw new Error('confirm takes { message, confirmLabel, detail?, cancelLabel? }');
    const options = {
      type: 'question' as const,
      message: spec.message,
      ...(spec.detail !== undefined ? { detail: spec.detail } : {}),
      buttons: [spec.confirmLabel, spec.cancelLabel ?? 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const parent = BrowserWindow.fromWebContents(event.sender);
    const answer = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    return answer.response === 0;
  });

  handle(CHANNELS.prefsGet, () => prefs.get());
  handle(CHANNELS.prefsSet, (_event, key, value) => {
    const change = validPref(key, value);
    if (!change) throw new Error(`Refused preference ${String(key)}`);
    const next = prefs.set(change);
    if (change.theme) nativeTheme.themeSource = change.theme;
    if (change.versionCheck !== undefined) deps.updates.setVersionCheck(change.versionCheck);
    return next;
  });
  handle(CHANNELS.updateState, () => deps.updates.state());
  handle(CHANNELS.updateCheck, () => deps.updates.check());
  handle(CHANNELS.updateDownload, () => deps.updates.download());
  handle(CHANNELS.updateRestart, () => deps.restartToUpdate());
  handle(CHANNELS.updateDismissNotice, () => { deps.updates.dismissNotice(); });
  // A hidden test run has no one to show it to (ADR-0075).
  handle(CHANNELS.feedbackClaim, () => claimFirstRunFeedback({ interactive: !windowsHidden(), env: deps.feedbackEnv }));
  handle(CHANNELS.feedbackClaimShareHint, (_event, workspace) => claimShareHintForWindow(workspace, { interactive: !windowsHidden(), env: deps.feedbackEnv }));

  handle(CHANNELS.notifyShow, (event, raw) => {
    const request = notificationRequest(raw);
    if (!request) return { ok: false, message: uiText('A notification needs an id, a title and a body.') };
    return deps.notifications.show(request, () => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) {
        bringForward(win);
      } else {
        // The window that asked is gone: the user still asked for the item, so the app comes forward.
        windows.show();
      }
      if (event.sender.isDestroyed()) return;
      const click: NotificationClick = {
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
        ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
        ...(request.childId !== undefined ? { childId: request.childId } : {}),
      };
      event.sender.send(EVENTS.notifyClick, click);
    });
  });
  handle(CHANNELS.notifySetBadge, (_event, count) => {
    deps.notifications.setBadge(typeof count === 'number' ? count : 0);
  });

  const editors = new EditorChoices(prefs);
  const files = new Shell(
    {
      openPath: (path) => shell.openPath(path),
      showItemInFolder: (path) => { shell.showItemInFolder(path); },
      launch: launchDetached,
      openExternal: (url) => shell.openExternal(url),
      handlesScheme: (scheme) => app.getApplicationNameForProtocol(`${scheme}://`) !== '',
    },
    () => editors.choice(),
  );
  const editorsView = (): EditorsView => {
    const remoteEditor = files.remoteEditor();
    return { ...editors.view(), ...(remoteEditor !== undefined ? { remoteEditor } : {}) };
  };
  /** Every window's label and list follow a choice made in one. */
  const chosen = (result: ActionResult): ActionResult => {
    if (result.ok) windows.broadcast(EVENTS.editorsChange, editorsView());
    return result;
  };
  handle(CHANNELS.editorsState, () => editorsView());
  handle(CHANNELS.editorsChoose, (_event, id) => chosen(editors.choose(id)));
  // The page asks for the picker and hears only whether it worked: the path is the user's answer to main.
  handle(CHANNELS.editorsPickOther, async (event) => {
    const options = pickerOptions(process.platform);
    const parent = BrowserWindow.fromWebContents(event.sender);
    const picked = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options));
    const location = picked.canceled ? undefined : picked.filePaths[0];
    return location === undefined ? { ok: true } : chosen(editors.pick(location));
  });
  // The workspace is the window's own, never one the page names (ADR-0063 H6).
  // A remote window's folder is not on this machine: its path is only ever sent to that one.
  const workspaceOfCaller = (event: IpcMainInvokeEvent): string => {
    const context = windows.contextOf(event.sender);
    if (context?.kind !== 'workspace') throw new Error('Refused: this window has no workspace.');
    return context.path;
  };
  // The page names a session; which daemon holds it, and its token, main reads
  // itself from the window's own workspace (ADR-0063 H8).
  handle(CHANNELS.daemonJoin, async (event, sessionId) => {
    const problem = segmentError(sessionId);
    if (problem) throw new Error(`sessionId ${problem}`);
    const workspace = workspaceOfCaller(event);
    watchStreams(event.sender);
    const host = hostOf(event);
    return host !== undefined
      ? holders.join(event.sender.id, workspace, sessionId as string, deps.remoteHolders(host))
      : holders.join(event.sender.id, workspace, sessionId as string);
  });
  handle(CHANNELS.daemonLeave, (event, sessionId) => {
    if (typeof sessionId === 'string') holders.leave(event.sender.id, sessionId);
  });
  handle(CHANNELS.shellOpenInEditor, (event, target) => {
    const host = hostOf(event);
    return host !== undefined
      ? files.openInRemoteEditor(host, workspaceOfCaller(event), target)
      : files.openInEditor(workspaceOfCaller(event), target);
  });
  handle(CHANNELS.shellReveal, (event, target) => (hostOf(event) !== undefined
    ? { ok: false, message: REMOTE_REFUSALS.reveal }
    : files.reveal(workspaceOfCaller(event), target)));
  // A link the person clicked opens as a terminal link does: any web page, http or https.
  handle(CHANNELS.shellOpenExternal, async (_event, url) => {
    const link = webLink(url);
    if (!link) return { ok: false, message: uiText('Only web pages open from here.') };
    await shell.openExternal(link);
    return { ok: true };
  });

  // A window that reloads or closes leaves no shell running behind it (ADR-0062 G11).
  const terminalWatched = new Set<number>();
  const callerOf = (event: IpcMainInvokeEvent): Parameters<TerminalChannel['open']>[0] => {
    const contents = event.sender;
    if (!terminalWatched.has(contents.id)) {
      const id = contents.id;
      terminalWatched.add(id);
      contents.on('destroyed', () => { deps.terminals.host.closeOwner(id); terminalWatched.delete(id); });
      contents.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) deps.terminals.host.closeOwner(id);
      });
    }
    const context = windows.contextOf(contents);
    return {
      owner: contents.id,
      // The launcher has no checkout; a login opens in home there, and every
      // other terminal is refused by the channel without one.
      ...(context?.kind === 'workspace' ? { workspace: context.path } : {}),
      ...(context?.kind === 'workspace' && context.host !== undefined ? { host: context.host } : {}),
      send: (terminal, terminalEvent) => {
        if (!contents.isDestroyed()) contents.send(EVENTS.terminal, { id: terminal, event: terminalEvent } satisfies TerminalDelivery);
      },
    };
  };
  handle(CHANNELS.terminalOpen, (event, spec) => deps.terminals.channel.open(callerOf(event), spec));
  handle(CHANNELS.terminalWrite, (event, id, data) => { deps.terminals.channel.write(callerOf(event), id, data); });
  handle(CHANNELS.terminalResize, (event, id, cols, rows) => { deps.terminals.channel.resize(callerOf(event), id, cols, rows); });
  handle(CHANNELS.terminalWord, (event, id, direction) => { deps.terminals.channel.word(callerOf(event), id, direction); });
  handle(CHANNELS.terminalOpenLink, async (_event, url) => {
    const link = webLink(url);
    if (!link) return { ok: false, message: uiText('Only http and https links open from the terminal.') };
    await shell.openExternal(link);
    return { ok: true };
  });
  handle(CHANNELS.terminalClose, (event, id) => { deps.terminals.channel.close(callerOf(event), id); });

  // Always fetched here, by this computer, a remote window's too: the page asks only once the user clicked.
  const remoteImage = deps.remoteImage ?? createRemoteImageFetcher();
  handle(CHANNELS.previewRemoteImage, (_event, url) => remoteImage(url));

  // A test run's windows are never focused, so there the trusted frame is enough (testWindows.ts).
  const inUse = (event: IpcMainInvokeEvent): boolean =>
    windowsHidden() || BrowserWindow.fromWebContents(event.sender)?.isFocused() === true;
  handle(CHANNELS.clipboardReadText, (event) => readClipboard(clipboard, inUse(event)));
  handle(CHANNELS.clipboardWriteText, (event, text) => writeClipboard(clipboard, inUse(event), text));

  // A window hears of its own daemon only: this machine's, or its machine's.
  const sendStatus = (host: string | undefined, status: DaemonStatus): void => {
    for (const win of windows.all()) {
      const context = windows.contextOf(win.webContents);
      const windowHost = context?.kind === 'workspace' ? context.host : undefined;
      if (windowHost === host) win.webContents.send(EVENTS.daemonStatus, status);
    }
  };
  daemon.onStatus((status) => sendStatus(undefined, status));
  deps.remotes.onStatus((host, status) => sendStatus(host, status));

  registerRemote(deps, handle);
  registerSetup(deps, handle);
  deps.updates.onChange((state) => windows.broadcast(EVENTS.updateChange, state));
  nativeTheme.on('updated', () => windows.broadcast(EVENTS.theme, currentTheme()));
}

function targetArg(value: unknown): string {
  const parsed = typeof value === 'string' ? parseSshTarget(value) : { ok: false as const, message: uiText('A machine is named by a string.') };
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.target;
}

function pathArg(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > 4096 || value.includes('\0')) throw new Error('A folder is named by a path.');
  return value;
}

/**
 * The connect picker's calls (ADR-0084). The page names a machine and a
 * folder; main checks the name is one ssh can only read as a host, runs ssh
 * itself, and opens a folder only once the remote says it is one.
 */
function registerRemote(deps: IpcDeps, handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => void): void {
  const { remotes, recents, windows } = deps;
  handle(CHANNELS.remoteHosts, (): RemoteHost[] => {
    const hosts: RemoteHost[] = [];
    const seen = new Set<string>();
    for (const entry of recents.list()) {
      if (entry.host === undefined || seen.has(entry.host)) continue;
      seen.add(entry.host);
      hosts.push({ target: entry.host, source: 'recent' });
    }
    for (const alias of deps.sshHosts()) {
      if (seen.has(alias) || !parseSshTarget(alias).ok) continue;
      seen.add(alias);
      hosts.push({ target: alias, source: 'ssh-config' });
    }
    return hosts;
  });
  /** The folders being opened: a picker that lets its machine go meanwhile calls its own off. */
  const opening = new Set<{ page: number; target: string; calledOff: boolean }>();
  const letGo = (page: number, target: string): void => {
    for (const asked of opening) if (asked.page === page && asked.target === target) asked.calledOff = true;
    remotes.release(target);
  };
  /** The machines each page's picker asked for. A page taken down runs no cleanup, so main lets them go for it. */
  const pickers = new Map<number, Set<string>>();
  const askedFor = (contents: WebContents, target: string): void => {
    const id = contents.id;
    let targets = pickers.get(id);
    if (!targets) {
      pickers.set(id, targets = new Set());
      const letGoAll = (): void => {
        for (const asked of pickers.get(id) ?? []) letGo(id, asked);
        pickers.get(id)?.clear();
      };
      contents.on('destroyed', () => { letGoAll(); pickers.delete(id); });
      contents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) letGoAll(); });
    }
    targets.add(target);
  };
  handle(CHANNELS.remoteConnect, (event, rawTarget) => {
    const target = targetArg(rawTarget);
    askedFor(event.sender, target);
    return remotes.connect(target);
  });
  // The page asked after confirming; its output goes back to that page only, as the folder listing does.
  handle(CHANNELS.remoteInstall, (event, rawTarget) => {
    const target = targetArg(rawTarget);
    askedFor(event.sender, target);
    return remotes.install(target, (line) => {
      if (!event.sender.isDestroyed()) event.sender.send(EVENTS.remoteInstallOutput, { target, line } satisfies RemoteInstallOutput);
    });
  });
  handle(CHANNELS.remoteListFolder, (_event, target, path) => remotes.listFolder(targetArg(target), pathArg(path)));
  handle(CHANNELS.remoteRelease, (event, rawTarget) => { letGo(event.sender.id, targetArg(rawTarget)); });
  handle(CHANNELS.remoteOpenFolder, async (event, rawTarget, rawPath): Promise<RemoteConnectView> => {
    const target = targetArg(rawTarget);
    const asked = { page: event.sender.id, target, calledOff: false };
    const cancelled = { ok: false as const, message: 'Cancelled.' };
    askedFor(event.sender, target);
    opening.add(asked);
    try {
      const connected = await remotes.connect(target);
      if (asked.calledOff) return cancelled;
      if (!connected.ok) return connected;
      const folder = await remotes.listFolder(target, pathArg(rawPath));
      if (asked.calledOff) return cancelled;
      if (!folder.ok) return { ok: false, message: folder.message };
      // Asked from a project window, it opens beside it, and a welcome window open there too stays.
      windows.openRemoteWorkspace(target, folder.path, { closeWelcome: windows.contextOf(event.sender)?.kind === 'welcome' });
      recents.touch(folder.path, target);
      return connected;
    } finally {
      opening.delete(asked);
    }
  });
}

function typedArg(value: unknown): string {
  if (typeof value !== 'string' || value.length > 255) throw new Error('The setup takes a machine and a short name.');
  return value;
}

/**
 * The setup helper's calls. It starts ssh and adds to `~/.ssh/config` on this
 * computer, so a window on another machine may not drive it (M10); the welcome
 * window and a local project window, whose Connect dialogs offer it, may. Main
 * checks what it typed and keeps where it stands.
 */
function registerSetup(deps: IpcDeps, handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => void): void {
  const { setup, windows } = deps;
  const watched = new Set<number>();
  const local = (event: IpcMainInvokeEvent): number => {
    const contents = event.sender;
    const context = windows.contextOf(contents);
    if (context === undefined || (context.kind === 'workspace' && context.host !== undefined)) {
      throw new Error('The setup runs from a window on this computer.');
    }
    const id = contents.id;
    if (!watched.has(id)) {
      watched.add(id);
      contents.on('destroyed', () => { setup.cancel(id); watched.delete(id); });
      contents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) setup.cancel(id); });
    }
    return id;
  };
  handle(CHANNELS.remoteSetupStart, (event, userAtHost, name) => {
    const owner = local(event);
    return setup.start(owner, typedArg(userAtHost), typedArg(name));
  });
  handle(CHANNELS.remoteSetupStatus, (event) => setup.status(local(event)));
  handle(CHANNELS.remoteSetupTest, (event) => setup.test(local(event)));
  handle(CHANNELS.remoteSetupCancel, (event) => { setup.cancel(local(event)); });
}
