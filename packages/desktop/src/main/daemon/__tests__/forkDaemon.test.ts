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
    expect(fs.existsSync(path.join(root, '.ordewell', 'session-seal.since'))).toBe(false);
  });
});
