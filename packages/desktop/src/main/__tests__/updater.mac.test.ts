import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type ClientRequest, type IncomingMessage, type RequestOptions, type Server } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { UpdateController, type UpdaterPort } from '../updater';

/**
 * electron-updater's real MacUpdater, with Electron's native autoUpdater
 * (Squirrel.Mac) and its app stood in for. Everything between them is the
 * package as it ships: the feed read from app-update.yml, the download and
 * its checksum, the proxy server MacUpdater hands Squirrel the zip through,
 * and the flags that decide whether Squirrel is ever asked (MacUpdater.js
 * updateDownloaded and quitAndInstall).
 */
const fromUpdater = createRequire(createRequire(__filename).resolve('electron-updater'));

/**
 * Squirrel.Mac as MacUpdater drives it: `checkForUpdates` reads the feed it
 * was given, fetches the zip that feed names and stages it, emitting
 * `update-downloaded`; `quitAndInstall` is where Electron would close the
 * windows and quit into the installer. Either step can fail the way the real
 * one does, with `error`: a signature it rejects, an app outside
 * /Applications.
 */
class Squirrel extends EventEmitter {
  feed: { url: string; headers: Record<string, string> } | undefined;
  staged = false;
  installs = 0;
  failStaging: string | undefined;
  failInstall: string | undefined;

  setFeedURL(feed: { url: string; headers: Record<string, string> }): void {
    this.feed = feed;
  }

  checkForUpdates(): void {
    void this.stage();
  }

  quitAndInstall(): void {
    this.installs += 1;
    if (this.failInstall) this.emit('error', new Error(this.failInstall));
  }

  private async stage(): Promise<void> {
    const feed = this.feed;
    if (!feed) throw new Error('Squirrel was asked before it had a feed');
    const answer = (await (await fetch(feed.url, { headers: feed.headers })).json()) as { url: string };
    await (await fetch(answer.url)).arrayBuffer();
    // Unpacking the zip and checking its signature come after the fetch, which is all MacUpdater waits for.
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (this.failStaging) {
      this.emit('error', new Error(this.failStaging));
      return;
    }
    this.staged = true;
    this.emit('update-downloaded');
  }
}

const ZIP = Buffer.from('a release, zipped');
/**
 * The update.zip MacUpdater keeps from an earlier in-app update, as long as
 * ZIP but with other bytes: what it holds when the app was since installed
 * some other way, so the blockmap of the running version no longer
 * describes it (AppUpdater.js differentialDownloadInstaller's "out of sync").
 */
const STALE_ZIP = Buffer.from('an older download');
/** electron-builder's blockmap of a two-block zip, gzipped as it publishes it. */
const blockmap = (checksums: [string, string]): Buffer =>
  gzipSync(JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0, checksums, sizes: [8, ZIP.length - 8] }] }));
/** What the feed was asked for, in order: the path, and the range when one was asked. */
const asked: string[] = [];
/** Whether the feed sends the whole zip slowly enough for electron-updater to report progress along the way. */
let slowZip = false;
let feed: Server;
let feedUrl: string;
let dir: string;
let electronId: string;
let squirrel: Squirrel;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'ordewell-mac-updater-'));
  const sha512 = createHash('sha512').update(ZIP).digest('base64');
  const channel = [
    'version: 1.4.0',
    'files:',
    '  - url: Ordewell-1.4.0-mac.zip',
    `    sha512: ${sha512}`,
    `    size: ${ZIP.length}`,
    'path: Ordewell-1.4.0-mac.zip',
    `sha512: ${sha512}`,
    "releaseDate: '2026-12-01T00:00:00.000Z'",
    '',
  ].join('\n');
  feed = createServer((req, res) => {
    const url = req.url ?? '';
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!/^\/latest/.test(url)) asked.push(range ? `${url} ${range[0]}` : url);
    // The channel file's name follows the platform the test runs on: latest-mac.yml here, latest-linux.yml on Linux.
    if (/^\/latest[^/]*\.yml/.test(url)) {
      res.end(channel);
    } else if (url.startsWith('/Ordewell-1.4.0-mac.zip.blockmap')) {
      res.end(blockmap(['first', 'second']));
    } else if (url.startsWith('/Ordewell-1.3.0-mac.zip.blockmap')) {
      // The first block's checksum matches the new zip's, so it is copied out of the cached update.zip.
      res.end(blockmap(['first', 'older']));
    } else if (url.startsWith('/Ordewell-1.4.0-mac.zip') && range) {
      const part = ZIP.subarray(Number(range[1]), Number(range[2]) + 1);
      res.writeHead(206, { 'Content-Length': part.length, 'Content-Range': `bytes ${range[1]}-${range[2]}/${ZIP.length}` });
      res.end(part);
    } else if (url.startsWith('/Ordewell-1.4.0-mac.zip')) {
      res.writeHead(200, { 'Content-Length': ZIP.length });
      if (!slowZip) {
        res.end(ZIP);
        return;
      }
      // electron-updater reports a download's progress at most once a second, and its 100% only at the end.
      res.write(ZIP.subarray(0, 5));
      setTimeout(() => {
        res.write(ZIP.subarray(5, 10));
        setTimeout(() => res.end(ZIP.subarray(10)), 100);
      }, 1100);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  const address = feed.address();
  if (address === null || typeof address === 'string') throw new Error('feed has no port');
  feedUrl = `http://127.0.0.1:${address.port}/`;
  // One range per request, so a differential download reports its progress as it goes (DifferentialDownloader.js doDownloadFile).
  writeFileSync(path.join(dir, 'app-update.yml'), `provider: generic\nurl: ${feedUrl}\nuseMultipleRangeRequest: false\nupdaterCacheDirName: ordewell-updater\n`);

  // MacUpdater takes its native updater from require('electron') when it is constructed.
  electronId = fromUpdater.resolve('electron');
  const stand = { get autoUpdater() { return squirrel; } };
  fromUpdater.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: stand } as unknown as NodeJS.Module;
});

afterAll(async () => {
  delete fromUpdater.cache[electronId];
  await new Promise<void>((resolve) => feed.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

const servers: Array<{ closeServerIfExists(): void }> = [];
afterEach(() => {
  for (const updater of servers.splice(0)) updater.closeServerIfExists();
  asked.length = 0;
  slowZip = false;
});

interface App {
  quit: ReturnType<typeof vi.fn>;
}

/**
 * A fresh MacUpdater on a fresh Squirrel, as the packaged app constructs it,
 * with `cachedZip` as the update.zip an earlier in-app update left behind.
 */
function macUpdater(cachedZip?: Buffer): { updater: UpdaterPort; app: App } {
  squirrel = new Squirrel();
  const { MacUpdater } = fromUpdater('electron-updater/out/MacUpdater') as {
    MacUpdater: new (options: null, app: unknown) => UpdaterPort & { httpExecutor: unknown; logger: unknown; closeServerIfExists(): void };
  };
  const { ElectronHttpExecutor } = fromUpdater('electron-updater/out/electronHttpExecutor') as {
    ElectronHttpExecutor: new () => { createRequest(options: RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest };
  };
  // The app's executor, asking through Node's http where it would ask through Electron's net module.
  class NodeHttp extends ElectronHttpExecutor {
    override createRequest(options: RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
      // A socket of its own each: electron-updater adds a timeout listener per request, which a reused one collects.
      return request({ ...options, agent: false }, callback);
    }
  }
  const baseCachePath = path.join(dir, `cache-${Math.random().toString(36).slice(2)}`);
  if (cachedZip) {
    mkdirSync(path.join(baseCachePath, 'ordewell-updater'), { recursive: true });
    writeFileSync(path.join(baseCachePath, 'ordewell-updater', 'update.zip'), cachedZip);
  }
  const app = {
    version: '1.3.0',
    name: 'Ordewell',
    isPackaged: true,
    appUpdateConfigPath: path.join(dir, 'app-update.yml'),
    userDataPath: dir,
    baseCachePath,
    whenReady: () => Promise.resolve(),
    quit: vi.fn(),
    relaunch: vi.fn(),
    onQuit: vi.fn(),
  };
  const updater = new MacUpdater(null, app);
  updater.httpExecutor = new NodeHttp();
  updater.logger = null;
  servers.push(updater);
  return { updater, app };
}

describe('MacUpdater as it ships', () => {
  it('downloads twice, 0 to 100% and again, when a cached update.zip is out of step with the old blockmap', async () => {
    // The Dec 9 report: a 0.16.0 download that reached 100%, started again from 0 and then asked for a restart.
    const { updater } = macUpdater(STALE_ZIP);
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    const percents: number[] = [];
    updater.on('download-progress', (progress) => percents.push(Math.floor(progress.percent)));
    slowZip = true;
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    // The differential pass builds the file from the cached zip and the one changed range, and its 100% is
    // reported before the sha512 is checked; that fails, so the whole zip is fetched from the start.
    expect(asked).toEqual([
      '/Ordewell-1.4.0-mac.zip.blockmap',
      '/Ordewell-1.3.0-mac.zip.blockmap',
      '/Ordewell-1.4.0-mac.zip bytes=8-16',
      '/Ordewell-1.4.0-mac.zip',
    ]);
    expect(percents).toEqual([100, 58, 100]);
  });
});

describe('UpdateController on the real MacUpdater', () => {
  it('downloads once on macOS, even beside an out-of-step update.zip, its progress only going up, then prepares', async () => {
    const { updater } = macUpdater(STALE_ZIP);
    const controller = new UpdateController({ enabled: true, packaged: true, platform: 'darwin', load: () => updater, log: vi.fn() });
    const seen: string[] = [];
    controller.onChange((status) => {
      if (status.phase === 'downloading') seen.push(`${status.step ?? 'downloading'} ${status.percent}`);
    });
    slowZip = true;
    await controller.download();
    expect(controller.status()).toEqual({ phase: 'ready', version: '1.4.0' });
    expect(updater).toMatchObject({ disableDifferentialDownload: true });
    expect(asked).toEqual(['/Ordewell-1.4.0-mac.zip']);
    // Preparing from update-downloaded until Squirrel.Mac has the zip, which is what downloadUpdate waits for.
    expect(seen).toEqual(['downloading 0', 'downloading 58', 'downloading 100', 'preparing 100']);
    await vi.waitFor(() => expect(squirrel.staged).toBe(true));
  });
  it('has Squirrel stage the download, so Restart to update quits into the installer', async () => {
    const { updater } = macUpdater();
    const controller = new UpdateController({ enabled: true, packaged: true, load: () => updater, log: vi.fn() });
    await controller.download();
    expect(controller.status()).toEqual({ phase: 'ready', version: '1.4.0' });
    void controller.install();
    await vi.waitFor(() => expect(squirrel.installs).toBe(1));
    expect(squirrel.staged).toBe(true);
  });

  it('reports an install Squirrel refuses as an error, and is still here to say so', async () => {
    const { updater } = macUpdater();
    const log = vi.fn();
    const controller = new UpdateController({ enabled: true, packaged: true, load: () => updater, log });
    await controller.download();
    squirrel.failInstall = 'Could not locate update bundle';
    await controller.install();
    expect(squirrel.installs).toBe(1);
    expect(controller.status()).toEqual({ phase: 'error', message: 'Could not locate update bundle' });
    expect(log).toHaveBeenCalledWith('Update install failed: Could not locate update bundle');
  });

  it('reports a download Squirrel will not stage as an error, even once it reads as ready', async () => {
    const { updater } = macUpdater();
    const controller = new UpdateController({ enabled: true, packaged: true, load: () => updater, log: vi.fn() });
    squirrel.failStaging = 'Code signature at URL did not pass validation';
    await controller.download();
    expect(controller.status()).toEqual({ phase: 'ready', version: '1.4.0' });
    await vi.waitFor(() => expect(controller.status()).toEqual({ phase: 'error', message: 'Code signature at URL did not pass validation' }));
  });
});
