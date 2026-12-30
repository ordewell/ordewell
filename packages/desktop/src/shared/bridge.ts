/**
 * `window.ordewell`: the one bridge between a renderer and main (ADR-0063 H4).
 * The types are shared so the preload, main's handlers and the renderer cannot
 * drift; every argument is still checked again in main, since a renderer can
 * call `ipcRenderer` channels with anything once it is compromised.
 */

import type { RouteId, RouteParams } from './routes';
import type { TerminalScope } from './terminalScope';

export interface AppInfo {
  version: string;
  /** The daemon contract this app speaks (ADR-0063 H3). */
  contract: number;
  platform: string;
  theme: 'light' | 'dark';
  /** This computer as another machine would reach it over ssh, and the port it would connect to (ADR-0084 M12). */
  computer: { user: string; hostname: string; sharedPort: number };
}

/**
 * Which window this renderer is: main knows, so a renderer never names its own
 * workspace. `host` is the machine a remote folder is on (ADR-0084 M5): its
 * sessions, files and git come from that machine's daemon. `editor`, for such
 * a window only, is the one that can open its folder, when one here can.
 * `checkUpdates`: opened by "Check for Updates…", which it then answers.
 */
export type WindowContext = { kind: 'welcome'; checkUpdates?: true } | { kind: 'workspace'; path: string; host?: string; editor?: RemoteEditorName };

/** An editor that can open a folder on another machine, over its own Remote-SSH (ADR-0084 M10). */
export type RemoteEditorName = 'VS Code' | 'Cursor';

/** A workspace's git, as the welcome window last saw it: one repository's branch, or a folder of them (ADR-0014). */
export type RecentGit =
  | { kind: 'branch'; name: string }
  | { kind: 'detached' }
  | { kind: 'repos'; count: number }
  | { kind: 'none' };

/** The newest session the daemon listed for a workspace, kept so its card draws before the daemon answers. */
export interface RecentSession {
  id: string;
  goal: string;
  /** The daemon's plan status: `draft`, `approved`, `rejected`, `running` or `completed`. */
  status: string;
  updatedAt: string;
}

/** What the welcome window may record about a recent workspace once the daemon tells it. */
export interface RecentFacts {
  git?: RecentGit;
  lastSession?: RecentSession;
}

export interface RecentWorkspace {
  path: string;
  name: string;
  /** The path with home as `~`; main says it since the page does not know home. */
  displayPath: string;
  openedAt: string;
  /** The folder is gone: the entry can only be forgotten. */
  missing: boolean;
  /** The machine the folder is on, as it was connected to; absent for this one (ADR-0084 M5). */
  host?: string;
  git?: RecentGit;
  lastSession?: RecentSession;
}

export interface DaemonIdentityView {
  version?: string;
  contract?: number;
}

/**
 * The connection as main sees it. Each state carries what the window needs to
 * draw its card (design W15) without asking again.
 */
export type DaemonStatus =
  /**
   * `starting`: the port was free, so this app forked its bundled daemon and
   * waits for it to answer; `logPath` is where that daemon writes, for a wait
   * that goes on.
   */
  | { state: 'connecting'; port: number; starting?: boolean; logPath?: string; host?: string }
  /**
   * `owned`: this app started it and stops it on quit (ADR-0063 H2). `host`,
   * on this and the other states that carry it: a remote window's daemon, on
   * that machine, reached over ssh (ADR-0084).
   * `preview`: that machine runs Windows, not yet verified (ADR-0084 M11).
   */
  | { state: 'connected'; port: number; owned: boolean; daemon: DaemonIdentityView; host?: string; preview?: boolean }
  /** An attached daemon went away: main probes again. `canStart` once the port is free. */
  | { state: 'reconnecting'; port: number; attempt: number; canStart: boolean }
  | { state: 'mismatch'; port: number; daemon: DaemonIdentityView; app: { version: string; contract: number } }
  /** A daemon answers but refuses this user's token, or there is none to read. */
  | { state: 'unauthorized'; port: number; tokenPresented: boolean }
  /** Something that is not a daemon holds the port. */
  | { state: 'port-taken'; port: number }
  /** `restartable`, a remote window's only: restarting that machine's daemon puts it right. */
  | { state: 'failed'; port: number; message: string; logPath: string; host?: string; restartable?: boolean };

/** The daemon that holds a session this window joined (ADR-0063 H8), for the joined chip and status bar. */
export interface HolderView {
  port: number;
  /** The daemon's process. */
  pid: number;
  /** The TUI the daemon serves, when it is a TUI's private daemon. */
  ownerPid?: number;
  version?: string;
  /** Absent when the holder is known only from the lease, as after it exited. */
  contract?: number;
  /** When it took the session. */
  since: string;
}

/**
 * Why a held session was not joined: `free`, nothing holds it any longer;
 * `vscode`, its host runs it in-process with nothing to join; `own`, this
 * app's daemon is the holder; the rest are each a reason the join failed.
 */
export type JoinRefusal = 'free' | 'vscode' | 'own' | 'no-host' | 'token' | 'unreachable' | 'mismatch';

export type JoinResult =
  | { ok: true; holder: HolderView }
  /** `recheckMs`: how soon to ask again, where asking is a login to another machine (ADR-0084). */
  | { ok: false; reason: JoinRefusal; message: string; recheckMs?: number };

export type DaemonCallResult =
  | { ok: true; status: number; data: unknown }
  /** `status` is absent when no response came back at all; `lost` then says what is known of a call that changes something. */
  | { ok: false; status?: number; error: string; data?: unknown; lost?: 'not-made' | 'unanswered' };

export type StreamEvent =
  | { kind: 'frame'; frame: unknown }
  | { kind: 'closed'; code: number; reason: string };

export interface ActionResult {
  ok: boolean;
  /** Why it was refused, worded for the user. */
  message?: string;
  /** Another choice in Settings can put it right, so the message comes with a way there. */
  inSettings?: boolean;
}

/**
 * A remote image of a Markdown preview, fetched by main (main/remoteImage):
 * its bytes and type, or why not, in a few words for the image's tooltip.
 */
export type RemoteImageResult =
  | { ok: true; data: Uint8Array<ArrayBuffer>; type: string }
  | { ok: false; reason: string };

export type ClipboardReadResult =
  | { ok: true; text: string }
  | { ok: false; message: string };

export interface ConfirmSpec {
  message: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel?: string;
}

/**
 * How the user left one workspace's window (docs/desktop/design.md, Sizing).
 * A size is kept only once the user dragged it: until then the window's width
 * band decides it.
 */
export interface SavedLayout {
  sidebar?: number;
  plan?: number;
  terminal?: number;
  sidebarOpen?: boolean;
  planOpen?: boolean;
  terminalOpen?: boolean;
  /** The sessions last left on their Graph rather than their Planner, the latest last. */
  graphSessions?: string[];
}

export interface Prefs {
  theme: 'system' | 'light' | 'dark';
  /**
   * Each workspace's layout, by its path. Setting it merges: a window sends
   * only its own workspace's entry.
   */
  layouts: Record<string, SavedLayout>;
  /** Desktop notifications when something needs the user or a run ends. */
  notifications: boolean;
  /** Keep the app running in the tray when its last window closes and no run is live (H5). */
  keepRunningInTray: boolean;
  /** Reopen, on a launch with no folder named, the project windows open when the app last quit. */
  reopenProjects: boolean;
  /** The project windows open when the app last quit. Main writes it; a page cannot. */
  openProjects: string[];
  /** Whether Settings' Advanced section is open; it starts closed and stays as the user left it. */
  settingsAdvancedOpen: boolean;
  /**
   * A command for "Open in editor" the user wrote in the prefs file, such as
   * `code --goto {file}:{line}`; it is used until Settings' "Open files with"
   * is set. Main reads it from the file only: a page can never set it, since it
   * names a program to run.
   */
  editorCommand: string;
  /** The id chosen in "Open files with", empty until one is. Main writes it (`editors.choose`); a page cannot. */
  editor: string;
  /** Where the program picked as "Other program…" is. Main writes it; a page cannot. */
  otherEditor: string;
  /**
   * Settings' "Check for new versions": the daily version check (ADR-0048).
   * On unless the person turns it off; the environment's off switches win.
   */
  versionCheck: boolean;
  /**
   * The sessions pinned to the top of each workspace's Sessions list, by the
   * key its layout is kept under, the most recently pinned last. Kept on this
   * computer only. Setting it merges, as layouts do; an empty list unpins all.
   */
  sessionPins: Record<string, string[]>;
}

/** One OS notification. The id is how the same wait is shown once, however often a view re-reads it. */
export interface NotificationRequest {
  id: string;
  title: string;
  body: string;
  /** The session the item belongs to; the window that asked is focused on click. */
  sessionId?: string;
  /** The task tab to open when the notification is clicked; absent opens the plan. */
  taskId?: string;
  /** The child plan that holds the task, where it is not the session's own. */
  childId?: string;
}

/** What a clicked notification asks the renderer to open. */
export interface NotificationClick {
  sessionId?: string;
  taskId?: string;
  childId?: string;
}

/**
 * What "Open in editor" may start, for Settings' "Open files with" and the
 * action's label. Names and ids only: main finds the programs, and keeps where
 * they are to itself.
 */
export interface EditorsView {
  choices: Array<{ id: string; name: string }>;
  /** The id of the choice in use. */
  current: string;
  /** The chosen program's name; absent for the system default and for a command of the user's own. */
  opensIn?: string;
  /** What a window on another machine opens its files in (ADR-0084); absent when nothing here can. */
  remoteEditor?: RemoteEditorName;
}

/** A file in the user's checkout, named the way the read routes name it. */
export interface ShellTarget {
  /** The repository, `.` for the workspace root. */
  repo: string;
  /** From the repository root; absent reveals the repository itself. */
  path?: string;
  line?: number;
}

/** Where an in-app update stands. Every step past `idle` is one the person started. */
export type UpdaterStatus =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'up-to-date' }
  | { phase: 'available'; version: string }
  /**
   * `retrying` once the download has started over (electron-updater falling
   * back from a differential download to the whole file), so a percent that
   * drops says why; `preparing` once it is all here and the
   * platform is still taking it in (Squirrel.Mac staging the zip).
   */
  | { phase: 'downloading'; version: string; percent: number; step?: 'retrying' | 'preparing' }
  | { phase: 'ready'; version: string }
  | { phase: 'error'; message: string };

/**
 * What the app knows about a newer version (ADR-0048, ADR-0063 H9). `install`
 * is a signed build that updates itself when asked; `download` sends the
 * person to the download page, as an unsigned or Linux build must.
 */
export interface UpdateState {
  /** The running version. */
  current: string;
  method: 'install' | 'download';
  /** The newer version known, from the daily check or from an update check the person ran; absent while none is. */
  latest?: string;
  /** The in-app update's progress; `idle` on a `download` build. */
  updater: UpdaterStatus;
  /** The version check's one-time notice, until a window has shown it and the person has seen it. */
  notice?: string;
}

/** How "Check for updates…" ended. */
export type UpdateCheckOutcome =
  | { kind: 'available'; latest: string }
  | { kind: 'up-to-date' }
  /**
   * The version check is off, by the Settings toggle or an environment
   * variable, or this copy sends none: a run from a source checkout, or in CI.
   */
  | { kind: 'off'; reason: 'setting' | 'environment' | 'not-sent' }
  | { kind: 'failed'; message: string };

/** Where a terminal opens: a repo of the window's workspace, and the scope the view is in. */
export interface TerminalOpenSpec {
  repo: string;
  scope: TerminalScope;
  cols: number;
  rows: number;
  /**
   * Start this agent's own login instead of a shell. Only the runner id
   * crosses: main resolves the argv from core, so a page never names a
   * program to run (ADR-0052).
   */
  login?: { runner: string };
  /**
   * Run the setup helper's current step instead of a shell (ADR-0084 M13),
   * from a window on this computer. Main chose the program when the setup started.
   */
  setup?: true;
}

export type TerminalOpenResult =
  /** `id` names the terminal in every later call; `cwd` is the directory the shell started in. */
  | { ok: true; id: number; cwd: string; shell: string }
  | { ok: false; message: string };

export type TerminalEvent =
  | { kind: 'data'; data: string }
  | { kind: 'exit'; exitCode: number; signal?: number }
  /** The shell's line editor joined the word link: Option+Left/Right moves by words in it (ADR-0069). */
  | { kind: 'words' };

export interface TerminalDelivery {
  id: number;
  event: TerminalEvent;
}

export type Unsubscribe = () => void;

/** The frame commands (renderer/frame/commands.ts) the application menu offers; the menu names no other. */
export type MenuCommand = 'tab.1' | 'tab.2' | 'planGraph.open' | 'layout.reset' | 'terminal.toggle' | 'update.check';

/**
 * What a project window has going that switching it to another folder would
 * leave behind: a run, something in Needs you, an open checkpoint, a planner
 * turn. The page says which; main words them, so a page cannot write the
 * question it is asked.
 */
export const LIVE_WORK_KINDS = ['run', 'needsYou', 'checkpoint', 'planner'] as const;
export type LiveWorkKind = (typeof LIVE_WORK_KINDS)[number];

export interface OpenWorkspaceOptions {
  /** Open it in a window of its own rather than switching this one. */
  newWindow?: boolean;
}

/** A machine the connect picker offers: an alias of `~/.ssh/config`, or one connected to before. */
export interface RemoteHost {
  target: string;
  source: 'ssh-config' | 'recent';
}

/** How connecting to a machine ended (ADR-0084 M2 to M4). */
export type RemoteConnectView =
  | { ok: true; target: string; home: string }
  /** `command` is the one thing to run to put it right: in a terminal here, or on that machine, as `message` says. */
  /**
   * `install` is set when running that command there, after the person confirms, would put it right: the
   * page shows Install or Update beside `command`, and `remote.install` runs it (#374).
   */
  | { ok: false; message: string; command?: string; install?: RemoteInstallView };

/** What a failed connect offers to run on the machine: the page words the button and the confirm from it. */
export interface RemoteInstallView {
  action: 'install' | 'update';
  os: 'posix' | 'windows';
}

/** One line of an install's output, for the machine it runs on. */
export interface RemoteInstallOutput {
  target: string;
  line: string;
}

export type RemoteFolderView =
  /** `repos` are the folders among `folders` that are git repositories. */
  | { ok: true; path: string; folders: string[]; repos: string[] }
  | { ok: false; message: string };

/**
 * Where the setup helper stands (ADR-0084 M13). `key` and `copy` are run by the
 * person in a terminal, `test` logs in by the saved name, `done` once it did.
 */
export interface MachineSetupView {
  /** `user@host`, as typed. */
  target: string;
  /** The name saved in `~/.ssh/config`. */
  alias: string;
  step: 'key' | 'copy' | 'test' | 'done';
  /** Why the step has not passed, and the one command that puts it right, when there is one. */
  problem?: { message: string; command?: string };
}

export type MachineSetupResult =
  | { ok: true; setup: MachineSetupView }
  | { ok: false; message: string; command?: string };

export interface OrdewellBridge {
  app: {
    info(): Promise<AppInfo>;
    context(): Promise<WindowContext>;
    onThemeChange(cb: (theme: AppInfo['theme']) => void): Unsubscribe;
    /** An application-menu item that runs one of the frame's commands in the focused window. */
    onMenuCommand(cb: (command: MenuCommand) => void): Unsubscribe;
    /**
     * With no path, the native folder picker; with one, a recent entry.
     * Focuses an open window (H6); from a project window with nothing live it
     * switches that window, and with live work it asks to open a new one.
     * Undefined when nothing was opened.
     */
    openWorkspace(path?: string, options?: OpenWorkspaceOptions): Promise<string | undefined>;
    /** The welcome window beside whatever is open, as File → New Window does. */
    newWindow(): Promise<void>;
    recentWorkspaces(): Promise<RecentWorkspace[]>;
    /** The recents changed in another window or from the menu, so a list drawn from them is stale. */
    onRecentsChange(cb: () => void): Unsubscribe;
    /** What this window has live now; asked about before the window switches folder. */
    reportLiveWork(kinds: readonly LiveWorkKind[]): Promise<void>;
    /** `host` names a remote entry's machine; absent, this machine's. */
    forgetWorkspace(path: string, host?: string): Promise<RecentWorkspace[]>;
    /** Forget's Undo: only an entry this app forgot comes back. */
    unforgetWorkspace(path: string, host?: string): Promise<RecentWorkspace[]>;
    /** Records a recent workspace's branch and last session; a path not in the list is ignored. */
    rememberRecent(path: string, facts: RecentFacts): Promise<void>;
    /**
     * Opens a folder dropped on the window. The preload turns the dropped file
     * into its path; main opens it only when it is a directory, and refuses
     * anything else in words the page shows.
     */
    openDroppedFolder(file: File): Promise<ActionResult>;
  };
  daemon: {
    status(): Promise<DaemonStatus>;
    onStatus(cb: (status: DaemonStatus) => void): Unsubscribe;
    retry(): Promise<ActionResult>;
    start(): Promise<ActionResult>;
    restart(): Promise<ActionResult>;
    call(routeId: RouteId, params?: RouteParams, body?: unknown): Promise<DaemonCallResult>;
    subscribe(sessionId: string, cb: (event: StreamEvent) => void): Unsubscribe;
    /**
     * Join the daemon that holds `sessionId` (ADR-0063 H8): main reads which
     * one from the lease, so the page names only the session. Until `leave`,
     * this window's calls and socket for that session go to the holder.
     */
    join(sessionId: string): Promise<JoinResult>;
    leave(sessionId: string): Promise<void>;
    subscribeChild(rootId: string, childId: string, cb: (event: StreamEvent) => void): Unsubscribe;
  };
  /**
   * Another machine over the system's ssh (ADR-0084). Main runs ssh, holds the
   * remote daemon's token and opens the forward; a page names only the machine
   * and the folder, and main checks both before it uses them.
   */
  remote: {
    hosts(): Promise<RemoteHost[]>;
    connect(target: string): Promise<RemoteConnectView>;
    listFolder(target: string, path: string): Promise<RemoteFolderView>;
    /**
     * Runs the install or update the last `connect` or `openFolder` to `target` offered, then connects.
     * Call it only after the person confirmed: it names no command, and main refuses a machine that offered none.
     */
    install(target: string): Promise<RemoteConnectView>;
    /** Each line the install prints there, as it prints it. */
    onInstallOutput(cb: (delivery: RemoteInstallOutput) => void): Unsubscribe;
    /** Opens the folder in a window of its own; connects first when need be, as reopening a recent does. */
    openFolder(target: string, path: string): Promise<RemoteConnectView>;
    /** The picker closed without opening a folder there. */
    release(target: string): Promise<void>;
    /**
     * The setup helper (ADR-0084 M13), from a window on this computer. `setupStart`
     * names the machine and the name; its terminal steps run through
     * `terminal.open` with `setup`.
     */
    setupStart(userAtHost: string, name: string): Promise<MachineSetupResult>;
    setupStatus(): Promise<MachineSetupResult>;
    /** Log in by the saved name without a prompt. */
    setupTest(): Promise<MachineSetupResult>;
    setupCancel(): Promise<void>;
  };
  dialog: {
    confirm(spec: ConfirmSpec): Promise<boolean>;
  };
  prefs: {
    get(): Promise<Prefs>;
    set<K extends keyof Prefs>(key: K, value: Prefs[K]): Promise<Prefs>;
  };
  update: {
    state(): Promise<UpdateState>;
    onChange(cb: (state: UpdateState) => void): Unsubscribe;
    /** "Check for updates…": the updater on a signed build, one version check otherwise. */
    check(): Promise<UpdateCheckOutcome>;
    /** [Update] on a signed build: checks if need be, then downloads, with progress on `onChange`. */
    download(): Promise<void>;
    /**
     * [Restart to update]: asks first while a run or a shell is live, naming
     * what stops. False when the person kept working or nothing is downloaded.
     */
    restart(): Promise<boolean>;
    /** The one-time notice has been seen. */
    dismissNotice(): Promise<void>;
  };
  /**
   * The first-run feedback notice (ADR-0075). Main holds the machine's record,
   * shared with the TUI and VS Code; the window only asks, when a Session says it is due.
   */
  feedback: {
    /** Whether this window shows the notice now; true once per machine, ever. */
    claim(): Promise<boolean>;
    /** Whether this window says the one-time hint to `ordewell report` for `workspace` now, after a merge there; true once per workspace, ever. */
    claimShareHint(workspace: string): Promise<boolean>;
  };
  /**
   * What the OS shows attention with: a desktop notification for a new wait or
   * a run's end, and the count on the Dock, the taskbar or the launcher badge.
   * Main decides whether the user has muted notifications; the renderer never
   * does (the setting is app-local, like the theme).
   */
  notify: {
    show(request: NotificationRequest): Promise<ActionResult>;
    setBadge(count: number): Promise<void>;
    /** A click on a notification this app showed: focus comes first, then this. */
    onClick(cb: (click: NotificationClick) => void): Unsubscribe;
  };
  /** Which program "Open in editor" starts. A page sends back only an id of the list (EditorsView). */
  editors: {
    state(): Promise<EditorsView>;
    choose(id: string): Promise<ActionResult>;
    /** "Other program…": main opens the system's file picker. `ok` also when the user cancelled it. */
    pickOther(): Promise<ActionResult>;
    /** The choice changed, in this window or another. */
    onChange(cb: (view: EditorsView) => void): Unsubscribe;
  };
  /**
   * What the OS does with a file of the user's checkout. Main knows the window's
   * workspace and resolves the path inside it, so a page names a repo and a
   * path and never an absolute one. Only the checkout has files on disk (W8).
   */
  shell: {
    openInEditor(target: ShellTarget): Promise<ActionResult>;
    reveal(target: ShellTarget): Promise<ActionResult>;
    /** Opens an https page in the OS browser, such as a runner's install docs; anything else is refused. */
    openExternal(url: string): Promise<ActionResult>;
  };
  /**
   * The built-in terminal (ADR-0062 G11). The shells are main's: a page asks
   * for one by repo and scope and main picks the directory, so it cannot start a
   * shell anywhere else. Output and the exit come back on one event channel to
   * the callback given to `open`; the listener exists before the shell does, so
   * its first bytes are not lost.
   */
  terminal: {
    open(spec: TerminalOpenSpec, onEvent: (event: TerminalEvent) => void): Promise<TerminalOpenResult>;
    write(id: number, data: string): Promise<void>;
    resize(id: number, cols: number, rows: number): Promise<void>;
    close(id: number): Promise<void>;
    /** Option+Left/Right: a word move the shell makes only at its own prompt, never bytes typed (ADR-0069). */
    word(id: number, direction: 'left' | 'right'): Promise<void>;
    /** Opens an http(s) address in the OS browser; anything else is refused. The page has no other way out (security.ts). */
    openLink(url: string): Promise<ActionResult>;
  };
  /**
   * The system clipboard's plain text, through main: the session grants the
   * page no web clipboard permission (security.ts). Each call is honoured only
   * while the user is pressing a key or clicking in this window; any other
   * time, and on any failure, the result says why, worded for the user.
   */
  /**
   * A Markdown preview's remote image, once the user asked for the document's
   * remote images: main fetches an https URL from a public address and hands
   * back the bytes, which the page shows from a blob: URL (csp.ts). The page
   * itself never reaches the network.
   */
  preview: {
    remoteImage(url: string): Promise<RemoteImageResult>;
  };
  clipboard: {
    readText(): Promise<ClipboardReadResult>;
    writeText(text: string): Promise<ActionResult>;
  };
}

/** Invoke channels, one per bridge call; `event` channels flow main → renderer. */
export const CHANNELS = {
  appInfo: 'ordewell:app.info',
  appContext: 'ordewell:app.context',
  appOpenWorkspace: 'ordewell:app.openWorkspace',
  appNewWindow: 'ordewell:app.newWindow',
  appRecentWorkspaces: 'ordewell:app.recentWorkspaces',
  appForgetWorkspace: 'ordewell:app.forgetWorkspace',
  appUnforgetWorkspace: 'ordewell:app.unforgetWorkspace',
  appRememberRecent: 'ordewell:app.rememberRecent',
  appOpenDroppedFolder: 'ordewell:app.openDroppedFolder',
  appReportLiveWork: 'ordewell:app.reportLiveWork',
  daemonStatus: 'ordewell:daemon.status',
  daemonRetry: 'ordewell:daemon.retry',
  daemonStart: 'ordewell:daemon.start',
  daemonRestart: 'ordewell:daemon.restart',
  daemonCall: 'ordewell:daemon.call',
  daemonSubscribe: 'ordewell:daemon.subscribe',
  daemonUnsubscribe: 'ordewell:daemon.unsubscribe',
  daemonJoin: 'ordewell:daemon.join',
  daemonLeave: 'ordewell:daemon.leave',
  remoteHosts: 'ordewell:remote.hosts',
  remoteConnect: 'ordewell:remote.connect',
  remoteListFolder: 'ordewell:remote.listFolder',
  remoteInstall: 'ordewell:remote.install',
  remoteOpenFolder: 'ordewell:remote.openFolder',
  remoteRelease: 'ordewell:remote.release',
  remoteSetupStart: 'ordewell:remote.setupStart',
  remoteSetupStatus: 'ordewell:remote.setupStatus',
  remoteSetupTest: 'ordewell:remote.setupTest',
  remoteSetupCancel: 'ordewell:remote.setupCancel',
  dialogConfirm: 'ordewell:dialog.confirm',
  prefsGet: 'ordewell:prefs.get',
  prefsSet: 'ordewell:prefs.set',
  updateState: 'ordewell:update.state',
  updateCheck: 'ordewell:update.check',
  updateDownload: 'ordewell:update.download',
  updateRestart: 'ordewell:update.restart',
  updateDismissNotice: 'ordewell:update.dismissNotice',
  feedbackClaim: 'ordewell:feedback.claim',
  feedbackClaimShareHint: 'ordewell:feedback.claimShareHint',
  notifyShow: 'ordewell:notify.show',
  notifySetBadge: 'ordewell:notify.setBadge',
  editorsState: 'ordewell:editors.state',
  editorsChoose: 'ordewell:editors.choose',
  editorsPickOther: 'ordewell:editors.pickOther',
  shellOpenInEditor: 'ordewell:shell.openInEditor',
  shellReveal: 'ordewell:shell.reveal',
  shellOpenExternal: 'ordewell:shell.openExternal',
  terminalOpen: 'ordewell:terminal.open',
  terminalWrite: 'ordewell:terminal.write',
  terminalResize: 'ordewell:terminal.resize',
  terminalClose: 'ordewell:terminal.close',
  terminalOpenLink: 'ordewell:terminal.openLink',
  terminalWord: 'ordewell:terminal.word',
  previewRemoteImage: 'ordewell:preview.remoteImage',
  clipboardReadText: 'ordewell:clipboard.readText',
  clipboardWriteText: 'ordewell:clipboard.writeText',
} as const;

export const EVENTS = {
  theme: 'ordewell:event.theme',
  daemonStatus: 'ordewell:event.daemonStatus',
  remoteInstallOutput: 'ordewell:event.remoteInstallOutput',
  stream: 'ordewell:event.stream',
  terminal: 'ordewell:event.terminal',
  notifyClick: 'ordewell:event.notifyClick',
  menuCommand: 'ordewell:event.menuCommand',
  recentsChanged: 'ordewell:event.recentsChanged',
  updateChange: 'ordewell:event.updateChange',
  editorsChange: 'ordewell:event.editorsChange',
} as const;

/** What `daemonSubscribe` takes: a session's socket, or one of its child plans'. */
export type SubscribeTarget = { sessionId: string } | { rootId: string; childId: string };

export interface StreamDelivery {
  subscription: number;
  event: StreamEvent;
}
