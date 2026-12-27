import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { privateTempDir, scratchDir, shortScratchDir } from '../privateTempDir';
import { ownerOnlyConfigFile } from '../../services/mcp';

/**
 * The directories a runner is handed its files in (ADR-0022 A5, ADR-0010 §1),
 * each kind sweeping its own leftovers; `acpPrivateDir.test.ts` covers a
 * removal Windows refuses.
 */

let temp = '';
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'private-temp-test-'));
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, temp);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(temp, { recursive: true, force: true });
});

describe('privateTempDir', () => {
  it('names its directory by kind and maker, holds what it is given, and removes all of it', () => {
    const dir = privateTempDir('claude');
    const file = dir.write('system-prompt.md', 'say "hi"\r\nat %PATH%');

    expect(basename(dir.path)).toMatch(new RegExp(`^ordewell-claude-${process.pid}-[A-Za-z0-9]{6}$`));
    expect(dirname(dir.path)).toBe(temp);
    expect(readFileSync(file, 'utf8')).toBe('say "hi"\r\nat %PATH%');
    dir.remove();
    dir.remove();
    expect(existsSync(dir.path)).toBe(false);
  });

  it('refuses to write outside itself, or over itself, and writes nothing then', () => {
    const dir = privateTempDir('acp');
    for (const name of [join('..', 'escaped.toml'), join('home', '..', '..', 'escaped.toml'), join(temp, 'escaped.toml'), '.', '']) {
      expect(() => dir.write(name, 'x')).toThrow('is not a file name inside the private directory.');
    }
    expect(readdirSync(temp).filter((name) => name.startsWith('escaped'))).toEqual([]);
    expect(readdirSync(dir.path)).toEqual([]);
    dir.remove();
  });

  it('sweeps what a dead Ordewell left of its own kind, and nothing of another kind', () => {
    // A process that has exited, so its id is one no running Ordewell holds.
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const leftover = join(temp, `ordewell-mcp-${dead}-AbC123`);
    const other = join(temp, `ordewell-claude-${dead}-AbC123`);
    for (const dir of [leftover, other]) {
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, 'mcp.json'), 'Bearer an-old-token', { mode: 0o600 });
    }

    const config = ownerOnlyConfigFile('mcp.json', '{}');

    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(readdirSync(temp).sort()).toEqual([basename(dirname(config.path)), basename(other)].sort());
    config.remove();
    expect(existsSync(dirname(config.path))).toBe(false);
  });
});

describe('scratchDir', () => {
  it('makes a folder named by kind and maker where it is told, sweeping first what a dead Ordewell left of that kind there', () => {
    const elsewhere = join(temp, 'elsewhere');
    const kept = join(temp, 'kept');
    for (const dir of [elsewhere, kept]) mkdirSync(dir);
    writeFileSync(join(kept, 'mine'), 'mine');
    // A process that has exited, so its id is one no running Ordewell holds.
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const leftover = join(elsewhere, `ordewell-paste-${dead}-AbC123`);
    const running = join(elsewhere, `ordewell-paste-${process.pid}-AbC123`);
    const otherKind = join(elsewhere, `ordewell-login-${dead}-AbC123`);
    const unnamed = join(elsewhere, `ordewell-paste-${dead}-notes-of-mine`);
    for (const dir of [leftover, running, otherKind, unnamed]) mkdirSync(dir);
    // A link with a leftover's name is not one: what it points to is someone else's.
    const link = join(elsewhere, `ordewell-paste-${dead}-LiNk12`);
    symlinkSync(kept, link, 'junction');

    const made = scratchDir('paste', elsewhere);

    expect(dirname(made)).toBe(elsewhere);
    expect(basename(made)).toMatch(new RegExp(`^ordewell-paste-${process.pid}-[A-Za-z0-9]{6}$`));
    expect(existsSync(leftover)).toBe(false);
    expect(readdirSync(elsewhere).sort()).toEqual([made, running, otherKind, unnamed, link].map((path) => basename(path)).sort());
    expect(readdirSync(kept)).toEqual(['mine']);
  });
});

// `/tmp` is a POSIX path, and its one caller is never offered on Windows.
describe.skipIf(process.platform === 'win32')('shortScratchDir', () => {
  it('makes a folder named by its maker under /tmp, short enough for a harness that warns past thirty bytes', () => {
    const made = shortScratchDir();
    try {
      expect(made).toMatch(new RegExp(`^/tmp/ow-s${process.pid}-[A-Za-z0-9]{6}$`));
      // As macOS resolves it, with its longest process id.
      expect(`/private${made}`.replace(String(process.pid), '99999').length).toBeLessThan(30);
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });
});
