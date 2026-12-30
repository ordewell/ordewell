import { existsSync } from 'node:fs';
import type { UpdaterStatus } from '../shared/bridge';

/**
 * Set by tsup from the signing plan scripts/package.mjs made (tsup.config.ts).
 * Undeclared in a build that did not set it, such as the tests.
 */
declare const __ORDEWELL_AUTO_UPDATE__: boolean | undefined;

/**
 * Whether the app may update itself. Decided when the app is built and baked
 * into it, not a setting or an environment variable: an installer that is not
 * signed must not be able to be told to fetch and run another one, so nothing a
 * user or a page can set reaches this. It is true only in a build that is
 * signed, and notarized on macOS, where the platform holds an update to the
 * installed app's signer (ADR-0063 H9). Anything else, including a build that
 * never decided, is false.
 */
export const AUTO_UPDATE_ENABLED: boolean =
  typeof __ORDEWELL_AUTO_UPDATE__ === 'boolean' ? __ORDEWELL_AUTO_UPDATE__ : false;

/** The part of electron-updater's `autoUpdater` this app drives. */
export interface UpdaterPort {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  allowPrerelease: boolean;
  disableDifferentialDownload: boolean;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string } } | null>;
  /** Answers the files it downloaded. */
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: 'download-progress', listener: (progress: { percent: number }) => void): unknown;
  /** The file is here and checked; MacUpdater emits it before Squirrel.Mac stages the zip, which downloadUpdate still waits for. */
  on(event: 'update-downloaded', listener: () => void): unknown;
  /** Also how an install that fails after quitAndInstall returned is told: Squirrel.Mac's, which MacUpdater passes on. */
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface UpdaterDeps {
  enabled: boolean;
  /** An unpackaged app has no app-update.yml, so there is no feed to ask. */
  packaged: boolean;
  /** Loaded only once the gate is open, so a disabled build never evaluates electron-updater. */
  load: () => UpdaterPort | Promise<UpdaterPort>;
  log: (message: string) => void;
  /** The platform the app runs on; `process.platform` by default. */
  platform?: NodeJS.Platform;
  /** How long the app may still be running after asking the updater to quit into the installer; a minute by default. */
  installTimeoutMs?: number;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Drives electron-updater against the GitHub provider that electron-builder.yml
 * records in app-update.yml, and only when the person asks: it never checks on
 * its own, so the version check stays the one request the app makes unasked
 * (ADR-0048, ADR-0063 H9). While the gate is closed it does nothing at all: no
 * module load, no network request.
 */
export class UpdateController {
  private current: UpdaterStatus = { phase: 'idle' };
  private updater: Promise<UpdaterPort> | undefined;
  private handingOver: Promise<void> | undefined;
  private abandonHandOver: ((message: string) => void) | undefined;
  private downloaded: readonly string[] = [];
  private readonly listeners = new Set<(status: UpdaterStatus) => void>();

  constructor(private readonly deps: UpdaterDeps) {}

  /** Whether this build updates itself; without it, updating is a download the person makes. */
  get enabled(): boolean {
    return this.deps.enabled && this.deps.packaged;
  }

  status(): UpdaterStatus {
    return this.current;
  }

  onChange(listener: (status: UpdaterStatus) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Ask the release feed once. Nothing is downloaded until {@link download}. */
  async check(): Promise<UpdaterStatus> {
    if (!this.enabled || this.busy()) return this.current;
    this.set({ phase: 'checking' });
    try {
      const result = await (await this.port()).checkForUpdates();
      this.set(result?.isUpdateAvailable ? { phase: 'available', version: result.updateInfo.version } : { phase: 'up-to-date' });
    } catch (error) {
      this.deps.log(`Update check failed: ${messageOf(error)}`);
      this.set({ phase: 'error', message: messageOf(error) });
    }
    return this.current;
  }

  /** Fetch the newer release, checking first when no check has found one, reporting progress as it goes. */
  async download(): Promise<void> {
    if (!this.enabled || this.busy()) return;
    const found = this.current.phase === 'available' ? this.current : await this.check();
    if (found.phase !== 'available') return;
    const { version } = found;
    this.set({ phase: 'downloading', version, percent: 0 });
    let updater: UpdaterPort | undefined;
    try {
      updater = await this.port();
      // Downloaded at the person's word, so quitting installs it even without
      // the restart. Set before the download, as electron-updater reads it
      // there: MacUpdater hands the zip to Squirrel.Mac to stage only while it
      // is on, and its quitAndInstall then waits for that staging rather than
      // asking again; NsisUpdater adds its install-on-quit handler only then.
      updater.autoInstallOnAppQuit = true;
      const files = await updater.downloadUpdate();
      this.downloaded = Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string') : [];
      this.set({ phase: 'ready', version });
    } catch (error) {
      if (updater) updater.autoInstallOnAppQuit = false;
      this.deps.log(`Update download failed: ${messageOf(error)}`);
      this.set({ phase: 'error', message: messageOf(error) });
    }
  }

  /**
   * Quit, install the downloaded release and start it. When that works the
   * app ends and this never settles. It resolves only when the app is still
   * here after all: nothing was downloaded, or the updater reported an error,
   * or it had not quit the app within `installTimeoutMs`, and in those two
   * the status is `error`, so the banner offers the download instead.
   */
  install(): Promise<void> {
    if (this.current.phase !== 'ready') return Promise.resolve();
    this.handingOver ??= this.handOver().finally(() => { this.handingOver = undefined; });
    return this.handingOver;
  }

  private async handOver(): Promise<void> {
    const updater = await this.port();
    const message = this.installerGone() ? 'The downloaded installer is gone. Something on this computer, such as a virus scanner, may have removed it.' : await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('Ordewell did not restart into the update.'), this.deps.installTimeoutMs ?? 60_000);
      this.abandonHandOver = (reason) => {
        clearTimeout(timer);
        resolve(reason);
      };
      try {
        // Started again after, and asking nothing: the person asked to restart, not to walk through an installer.
        // Windows shows its progress (build/installer.nsh): it takes a minute or two there, and with nothing on screen it looks like a crash.
        updater.quitAndInstall((this.deps.platform ?? process.platform) !== 'win32', true);
      } catch (error) {
        this.abandonHandOver(messageOf(error));
      }
    });
    this.abandonHandOver = undefined;
    this.deps.log(`Update install failed: ${message}`);
    this.set({ phase: 'error', message });
  }

  /**
   * On Windows the updater starts the installer and quits in one go, so it
   * hears that there was nothing to start only once the app is on its way
   * out, and nothing would open it again.
   */
  private installerGone(): boolean {
    return (this.deps.platform ?? process.platform) === 'win32' && this.downloaded.some((file) => !existsSync(file));
  }

  /**
   * The updater's `error` event. A check or a download that fails also
   * rejects, and is reported there; what only this event tells is a failure
   * past the download: Squirrel.Mac refusing what it staged, or the install.
   */
  private failed(error: Error): void {
    if (this.abandonHandOver) {
      this.abandonHandOver(messageOf(error));
      return;
    }
    if (this.current.phase !== 'ready') return;
    this.deps.log(`Update failed: ${messageOf(error)}`);
    this.set({ phase: 'error', message: messageOf(error) });
  }

  private busy(): boolean {
    return this.current.phase === 'checking' || this.current.phase === 'downloading' || this.current.phase === 'ready';
  }

  private port(): Promise<UpdaterPort> {
    if (!this.updater) {
      const loading = Promise.resolve(this.deps.load()).then((updater) => {
        updater.autoDownload = false;
        updater.autoInstallOnAppQuit = false;
        updater.allowDowngrade = false;
        updater.allowPrerelease = false;
        // MacUpdater tries a differential download whenever an earlier
        // in-app update left its update.zip in the cache, and checks the
        // result only after the last byte: when that zip no longer matches
        // the running version's blockmap (the app was installed another way
        // since), the person watches 0 to 100% and then the whole zip again.
        // Windows keeps it: its installer has no report of the same.
        updater.disableDifferentialDownload = (this.deps.platform ?? process.platform) === 'darwin';
        updater.on('download-progress', (progress) => {
          if (this.current.phase !== 'downloading') return;
          const { step, ...current } = this.current;
          const percent = Math.max(0, Math.min(100, Math.floor(progress.percent)));
          // A download that started over says so, rather than going back under the same words.
          const next = percent < current.percent ? 'retrying' : step;
          this.set({ ...current, percent, ...(next ? { step: next } : {}) });
        });
        updater.on('update-downloaded', () => {
          if (this.current.phase !== 'downloading') return;
          this.set({ ...this.current, percent: 100, step: 'preparing' });
        });
        updater.on('error', (error) => this.failed(error));
        return updater;
      });
      // A load that failed is tried again on the next ask.
      loading.catch(() => { if (this.updater === loading) this.updater = undefined; });
      this.updater = loading;
    }
    return this.updater;
  }

  private set(status: UpdaterStatus): void {
    this.current = status;
    for (const listener of this.listeners) listener(status);
  }
}

/**
 * The autoUpdater out of `await import('electron-updater')`. Main is a CommonJS
 * bundle that keeps a real import(), so Node loads the CommonJS package through
 * its ESM loader and names only the exports cjs-module-lexer can see; the
 * getter electron-updater defines autoUpdater with is not one of them, so it is
 * found only on `default`, the package's exports object.
 */
export function autoUpdaterOf(mod: unknown): UpdaterPort {
  const ns = mod as { autoUpdater?: UpdaterPort; default?: { autoUpdater?: UpdaterPort } } | null | undefined;
  const updater = ns?.autoUpdater ?? ns?.default?.autoUpdater;
  if (!updater) throw new Error('electron-updater did not provide autoUpdater');
  return updater;
}
