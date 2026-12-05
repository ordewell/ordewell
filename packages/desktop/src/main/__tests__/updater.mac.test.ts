import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type ClientRequest, type IncomingMessage, type RequestOptions, type Server } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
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
    // The channel file's name follows the platform the test runs on: latest-mac.yml here, latest-linux.yml on Linux.
    if (/^\/latest[^/]*\.yml/.test(req.url ?? '')) {
      res.end(channel);
    } else if (req.url?.startsWith('/Ordewell-1.4.0-mac.zip')) {
      res.writeHead(200, { 'Content-Length': ZIP.length });
      res.end(ZIP);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  const address = feed.address();
  if (address === null || typeof address === 'string') throw new Error('feed has no port');
  feedUrl = `http://127.0.0.1:${address.port}/`;
  writeFileSync(path.join(dir, 'app-update.yml'), `provider: generic\nurl: ${feedUrl}\nupdaterCacheDirName: ordewell-updater\n`);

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
});

interface App {
  quit: ReturnType<typeof vi.fn>;
}

/** A fresh MacUpdater on a fresh Squirrel, as the packaged app constructs it. */
function macUpdater(): { updater: UpdaterPort; app: App } {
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
      return request(options, callback);
    }
  }
  const app = {
    version: '1.3.0',
    name: 'Ordewell',
    isPackaged: true,
    appUpdateConfigPath: path.join(dir, 'app-update.yml'),
    userDataPath: dir,
    baseCachePath: path.join(dir, `cache-${Math.random().toString(36).slice(2)}`),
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

describe('UpdateController on the real MacUpdater', () => {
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
