import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { VERSION_CHECK_URL } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { activate, deactivate } from '../extension';

vi.mock('../ExtensionHost', () => ({
  createExtension: vi.fn(() => ({ start: vi.fn(), dispose: vi.fn() })),
}));

/** Only an installed extension is counted (ADR-0048). */

let root: string;
let restoreEnv: () => void;
let urls: string[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-version-check-'));
  restoreEnv = setEnv(homeEnv(path.join(root, 'home')));
  vi.stubEnv('ORDEWELL_NO_VERSION_CHECK', '');
  vi.stubEnv('DO_NOT_TRACK', '');
  vi.stubEnv('CI', '');
  urls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(String(url));
    return new Response(null, { status: 204 });
  }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const at = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  fs.mkdirSync(path.join(os.homedir(), '.ordewell'), { recursive: true });
  fs.writeFileSync(path.join(os.homedir(), '.ordewell', 'version-check.json'), JSON.stringify({
    installId: '3f0c1d9e-0000-4000-8000-000000000000', installIdAt: at, noticeShownAt: at,
  }));
});

afterEach(() => {
  deactivate();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function pings(extensionMode: vscode.ExtensionMode): Promise<number> {
  const context = {
    secrets: { get: async () => undefined },
    extensionUri: vscode.Uri.file('/extension'),
    extensionMode,
    globalState: { get: () => undefined, update: async () => {} },
  } as unknown as vscode.ExtensionContext;
  await activate(context);
  return urls.filter((url) => url.startsWith(VERSION_CHECK_URL)).length;
}

describe('extension activation and the version check', () => {
  it('pings from an installed extension', async () => {
    expect(await pings(vscode.ExtensionMode.Production)).toBe(1);
  });

  it.each([
    ['development', vscode.ExtensionMode.Development],
    ['test', vscode.ExtensionMode.Test],
  ])('sends no ping in %s mode', async (_, mode) => {
    expect(await pings(mode)).toBe(0);
  });
});
