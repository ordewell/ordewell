import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { augmentedPath, clearAugmentedPathCache, wellKnownBinDirs, windowsRegistryPath, withPath } from '../shellPath';

const posixOnly = process.platform === 'win32' ? describe.skip : describe;

posixOnly('augmentedPath', () => {
  beforeEach(() => clearAugmentedPathCache());
  afterEach(() => clearAugmentedPathCache());

  it('merges the login-shell PATH over the current PATH, deduplicated', async () => {
    const exec = async () => ({
      stdout: `motd noise\n__ORDEWELL_PATH__/login/bin:/usr/bin__ORDEWELL_PATH__\n`,
    });

    const result = await augmentedPath(exec);
    const segments = result.split(path.delimiter);

    for (const seg of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
      expect(segments).toContain(seg);
    }
    expect(segments).toContain('/login/bin');
    expect(segments.filter((s) => s === '/usr/bin')).toHaveLength(1);
  });

  it('extracts PATH between markers even with profile noise on the same line', async () => {
    const exec = async () => ({ stdout: `prefix __ORDEWELL_PATH__/only/bin__ORDEWELL_PATH__ suffix` });

    const segments = (await augmentedPath(exec)).split(path.delimiter);
    expect(segments).toContain('/only/bin');
  });

  it('expands PATH in a real shell without consuming the trailing marker as part of the variable name', async () => {
    const profilePath = path.join(tmpdir(), 'ordewell-login-bin');
    const result = await augmentedPath(async (command) => {
      const script = / -c '([^']*)'$/.exec(command)?.[1];
      expect(script).toBeDefined();
      return { stdout: execFileSync('/bin/sh', ['-c', script ?? 'exit 1'], { encoding: 'utf8', env: { PATH: profilePath } }) };
    });
    expect(result.split(path.delimiter)).toContain(profilePath);
  });

  it('falls back to well-known per-user bin dirs when the login shell fails', async () => {
    const exec = async () => { throw new Error('shell blew up'); };

    const segments = (await augmentedPath(exec)).split(path.delimiter);
    expect(segments.some((s) => s.endsWith('/.local/bin'))).toBe(true);
    expect(segments.some((s) => s.endsWith('/.opencode/bin'))).toBe(true);
  });

  it('finds Grok and Kimi Code where their installers put them, when the login shell fails', async () => {
    const exec = async () => { throw new Error('shell blew up'); };

    const segments = (await augmentedPath(exec)).split(path.delimiter);
    expect(segments).toContain(path.join(homedir(), '.grok', 'bin'));
    expect(segments).toContain(path.join(homedir(), '.kimi-code', 'bin'));
  });

  it('caches the resolution for the process lifetime', async () => {
    let calls = 0;
    const exec = async () => { calls++; return { stdout: '__ORDEWELL_PATH__/x__ORDEWELL_PATH__' }; };

    await augmentedPath(exec);
    await augmentedPath(exec);
    expect(calls).toBe(1);
  });
});

/**
 * On Windows there is no login shell to query, so this list is the entire
 * safety net: a directory missing from it is a runner the picker greys out
 * while the user is looking at the install that just succeeded.
 */
describe('wellKnownBinDirs on Windows', () => {
  const HOME = 'C:\\Users\\me';
  const ENV: NodeJS.ProcessEnv = {
    APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    ProgramData: 'C:\\ProgramData',
  };
  const dirs = (env: NodeJS.ProcessEnv = ENV) => wellKnownBinDirs({ platform: 'win32', env, home: HOME });

  // The regression this list exists for: `irm https://claude.ai/install.ps1 |
  // iex` is the documented Windows install of the flagship runner, and it
  // writes here. `.local\bin` was in the POSIX list and missing from this one.
  it('covers the PowerShell one-liner installers', () => {
    expect(dirs()).toContain('C:\\Users\\me\\.local\\bin');
    expect(dirs()).toContain('C:\\Users\\me\\.opencode\\bin');
  });

  // The installer the first screen gives for Codex writes here (its
  // `$defaultVisibleBinDir`), and amends only the registry PATH.
  it('covers the folder the Codex installer writes to', () => {
    expect(dirs()).toContain('C:\\Users\\me\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin');
  });

  it('covers the Node package managers, which do not share a prefix', () => {
    const d = dirs();
    expect(d).toContain('C:\\Users\\me\\AppData\\Roaming\\npm');
    expect(d).toContain('C:\\Users\\me\\AppData\\Local\\pnpm');
    expect(d).toContain('C:\\Users\\me\\AppData\\Local\\Yarn\\bin');
    expect(d).toContain('C:\\Users\\me\\.bun\\bin');
  });

  it('covers the Windows package managers', () => {
    const d = dirs();
    expect(d).toContain('C:\\Users\\me\\scoop\\shims');
    expect(d).toContain('C:\\ProgramData\\chocolatey\\bin');
    // WinGet portable packages land in Links; WindowsApps is MSIX only, so
    // neither substitutes for the other.
    expect(d).toContain('C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links');
    expect(d).toContain('C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps');
  });

  it('spells Volta the Windows way as well as the POSIX way', () => {
    expect(dirs()).toContain('C:\\Users\\me\\AppData\\Local\\Volta\\bin');
  });

  it('honours a relocated Scoop root', () => {
    expect(dirs({ ...ENV, SCOOP: 'D:\\scoop' })).toContain('D:\\scoop\\shims');
  });

  // A service account or a stripped container exports none of these; the
  // home-relative entries must still come through rather than the list
  // collapsing to nothing.
  it('degrades to the home-relative entries when the environment is bare', () => {
    const d = dirs({});
    expect(d).toContain('C:\\Users\\me\\.local\\bin');
    expect(d).toContain('C:\\Users\\me\\AppData\\Roaming\\npm');
    expect(d.every((p) => p.startsWith('C:\\Users\\me'))).toBe(true);
  });

  it('emits no duplicates, since APPDATA usually restates the literal npm path', () => {
    const d = dirs();
    expect(new Set(d).size).toBe(d.length);
  });

  it('covers Grok and Kimi Code, whose installers keep their own bin dirs', () => {
    expect(dirs()).toContain('C:\\Users\\me\\.grok\\bin');
    expect(dirs()).toContain('C:\\Users\\me\\.kimi-code\\bin');
  });

  it('leaves the POSIX list alone', () => {
    const d = wellKnownBinDirs({ platform: 'linux', env: ENV, home: HOME });
    expect(d).toContain('/opt/homebrew/bin');
    expect(d.some((p) => p.includes('scoop'))).toBe(false);
  });
});

/** What a running app cannot see in its own environment: the PATH an installer has just written. */
describe('windowsRegistryPath', () => {
  const ENV: NodeJS.ProcessEnv = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\me' };
  const reg = (value: string, type = 'REG_EXPAND_SZ') => ({ stdout: `\r\nHKEY\r\n    Path    ${type}    ${value}\r\n\r\n` });

  it('reads the machine and the user PATH, with their variables expanded', async () => {
    const asked: string[] = [];
    const found = await windowsRegistryPath(async (command) => {
      asked.push(command);
      return command.includes('HKLM')
        ? reg('%SystemRoot%\\system32;C:\\Program Files\\nodejs\\')
        : reg('%userprofile%\\tools;%NOT_SET%\\bin', 'REG_SZ');
    }, ENV);

    expect(found).toBe('C:\\Windows\\system32;C:\\Program Files\\nodejs\\;C:\\Users\\me\\tools;%NOT_SET%\\bin');
    // By its full path: cmd looks in the current folder first, which may be a cloned repository.
    for (const command of asked) expect(command.startsWith('"C:\\Windows\\System32\\reg.exe" query ')).toBe(true);
  });

  it('keeps the one that answers when the other is not set', async () => {
    const found = await windowsRegistryPath(async (command) => {
      if (command.includes('HKCU')) throw new Error('unable to find the specified registry key or value');
      return reg('C:\\only');
    }, ENV);
    expect(found).toBe('C:\\only');
  });

  it.runIf(process.platform === 'win32')('is part of the PATH a runner is looked for on', async () => {
    clearAugmentedPathCache();
    const segments = (await augmentedPath(async (command) => {
      if (command.includes('HKCU')) return reg('C:\\just installed\\bin', 'REG_SZ');
      throw new Error('not set');
    })).split(path.delimiter);
    clearAugmentedPathCache();
    expect(segments).toContain('C:\\just installed\\bin');
  });

  it.runIf(process.platform === 'win32')('reads this machine\'s own', async () => {
    clearAugmentedPathCache();
    expect((await windowsRegistryPath())?.toLowerCase()).toContain('system32');
  });
});

describe('withPath', () => {
  // Windows reads a variable's name in any case, and Node hands a child only
  // the first of several spellings in sort order: a host's `FOO` would beat an
  // override's `foo`, and `docker -e foo` would read the host's value.
  it('lets an override replace the host variable it names in any case on Windows', () => {
    const env = withPath({ Mistral_Key: 'host', Path: 'C:\\old', KEPT: '1' }, 'C:\\new', { MISTRAL_KEY: 'handed' }, 'win32');

    expect(env).toEqual({ MISTRAL_KEY: 'handed', KEPT: '1', Path: 'C:\\new' });
  });

  it('lets a later override replace an earlier one it names in any case on Windows, as it would a host variable', () => {
    const env = withPath({ Mistral_Key: 'host', Path: 'C:\\old' }, 'C:\\new', { mistral_key: 'workspace', MISTRAL_KEY: 'launch' }, 'win32');

    expect(env).toEqual({ MISTRAL_KEY: 'launch', Path: 'C:\\new' });
  });

  it('keeps names that differ only in case apart on POSIX, where they are two variables', () => {
    const env = withPath({ Mistral_Key: 'host', PATH: '/old' }, '/new', { MISTRAL_KEY: 'handed' }, 'linux');

    expect(env).toEqual({ Mistral_Key: 'host', MISTRAL_KEY: 'handed', PATH: '/new' });
  });
});
