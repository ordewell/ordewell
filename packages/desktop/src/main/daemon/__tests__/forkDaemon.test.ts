import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }));
// The bundled daemon is built elsewhere; its entry only has to look present.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: (file: string) => file.endsWith('main.js') || actual.existsSync(file), createWriteStream: () => ({ end: () => {} }) };
});

import { utilityProcess } from 'electron';
import { forkBundledDaemon, unpackedFromAsar } from '../forkDaemon';

describe('unpackedFromAsar', () => {
  it('points a path inside the archive at its unpacked twin', () => {
    expect(unpackedFromAsar('/Applications/Ordewell.app/Contents/Resources/app.asar/node_modules/@ordewell/web/dist/server/main.js'))
      .toBe('/Applications/Ordewell.app/Contents/Resources/app.asar.unpacked/node_modules/@ordewell/web/dist/server/main.js');
  });

  it('handles Windows separators', () => {
    expect(unpackedFromAsar('C:\\Program Files\\Ordewell\\resources\\app.asar\\node_modules\\@ordewell\\web\\dist\\server\\main.js'))
      .toBe('C:\\Program Files\\Ordewell\\resources\\app.asar.unpacked\\node_modules\\@ordewell\\web\\dist\\server\\main.js');
  });

  it('leaves a source checkout path and an already unpacked path alone', () => {
    const checkout = '/work/ordewell/packages/web/dist/server/main.js';
    expect(unpackedFromAsar(checkout)).toBe(checkout);
    const unpacked = '/x/resources/app.asar.unpacked/node_modules/a.js';
    expect(unpackedFromAsar(unpacked)).toBe(unpacked);
  });
});

describe('forkBundledDaemon on a machine that never ran Ordewell', () => {
  let root: string;
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-fork-seal-'));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    vi.mocked(utilityProcess.fork).mockReturnValue({ on: vi.fn(), pid: 1, stdout: null, stderr: null } as never);
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('makes the seal key before it makes Ordewell\'s folder, so the folder is not read as an earlier release\'s', () => {
    forkBundledDaemon(0);

    expect(fs.existsSync(path.join(root, '.ordewell', 'session-seal.key'))).toBe(true);
    // A boundary nothing lies behind: no file predates a key made with the folder.
    expect(fs.readFileSync(path.join(root, '.ordewell', 'session-seal.since'), 'utf-8')).toBe('0');
  });
});

describe('forkBundledDaemon\'s environment', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-fork-env-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.mocked(utilityProcess.fork).mockReturnValue({ on: vi.fn(), pid: 1, stdout: null, stderr: null } as never);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('is the daemon\'s: an app launched from a Claude Code or VS Code shell leaves that session behind, and keeps the rest', () => {
    vi.stubEnv('CLAUDECODE', '1');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'parent-session');
    vi.stubEnv('VSCODE_IPC_HOOK_CLI', '/tmp/vscode-ipc.sock');
    vi.stubEnv('ORDEWELL_FORK_ENV_PROBE', 'kept');

    forkBundledDaemon(0);

    const env = (vi.mocked(utilityProcess.fork).mock.lastCall?.[2]?.env ?? {}) as Record<string, string | undefined>;
    expect(env).not.toHaveProperty('CLAUDECODE');
    expect(env).not.toHaveProperty('CLAUDE_CODE_SESSION_ID');
    expect(env).not.toHaveProperty('VSCODE_IPC_HOOK_CLI');
    expect(env.ORDEWELL_FORK_ENV_PROBE).toBe('kept');
    expect(env.PATH).toBe(process.env.PATH);
  });
});
