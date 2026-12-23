import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { EditorChoice } from '../editors/EditorChoices';
import { editorInvocation, resolveTarget, Shell, type ShellActions, resolveRemoteTarget } from '../shell';

let root: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ow-shell-'));
  outside = mkdtempSync(join(tmpdir(), 'ow-outside-'));
  mkdirSync(join(root, 'api', 'src'), { recursive: true });
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, '.ordewell', 'skills'), { recursive: true });
  writeFileSync(join(root, 'README.md'), 'hi');
  writeFileSync(join(root, 'api', 'src', 'a.ts'), 'a');
  writeFileSync(join(root, '.git', 'config'), '');
  writeFileSync(join(root, '.ordewell', 'state.json'), '{}');
  writeFileSync(join(root, '.ordewell', 'skills', 's.md'), 's');
  writeFileSync(join(outside, 'secret'), 'x');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

type Fake = ReturnType<typeof vi.fn>;
type Quiet = Mock<(path: string) => void>;
function actions(handled: string[] = ['vscode']): ShellActions & { openPath: Fake; showItemInFolder: Quiet; launch: Fake; openExternal: Fake } {
  return {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
    launch: vi.fn(async () => undefined),
    openExternal: vi.fn(async () => undefined),
    handlesScheme: (scheme) => handled.includes(scheme),
  };
}

/** The choice a prefs.json with this `editorCommand` and nothing from Settings is. */
const by = (command: string) => (): EditorChoice => (command ? { kind: 'command', command } : { kind: 'default' });

describe('resolveTarget', () => {
  it('resolves a repo-relative path inside the workspace', () => {
    const resolved = resolveTarget(root, { repo: 'api', path: 'src/a.ts' });
    expect(resolved.ok && resolved.path.endsWith(join('api', 'src', 'a.ts'))).toBe(true);
    expect(resolveTarget(root, { repo: '.', path: 'README.md' }).ok).toBe(true);
    expect(resolveTarget(root, { repo: 'api' }).ok).toBe(true);
  });

  it('refuses a path that is absolute, climbs out, or is not a string', () => {
    for (const target of [
      { repo: '.', path: '/etc/passwd' },
      { repo: '.', path: '../x' },
      { repo: '..', path: 'x' },
      { repo: '.', path: 'a/../../x' },
      { repo: 'C:\\Windows', path: 'x' },
      { repo: '.', path: 'a\0b' },
      { repo: '', path: 'x' },
      { repo: 3, path: 'x' },
      { repo: '.', path: 4 },
      null,
      'README.md',
    ]) expect(resolveTarget(root, target).ok, JSON.stringify(target)).toBe(false);
  });

  it('refuses git and the daemon state but allows the skills (ADR-0024)', () => {
    expect(resolveTarget(root, { repo: '.', path: '.git/config' }).ok).toBe(false);
    expect(resolveTarget(root, { repo: '.', path: '.ordewell/state.json' }).ok).toBe(false);
    expect(resolveTarget(root, { repo: '.', path: '.ordewell/skills/s.md' }).ok).toBe(true);
  });

  it('refuses a link that leads to git\'s own folder, which no path may name', () => {
    symlinkSync(join(root, '.git'), join(root, 'gitdir'), 'junction');
    expect(resolveTarget(root, { repo: '.', path: 'gitdir' })).toEqual({ ok: false, message: 'That path is not one the Explorer shows.' });
  });

  it('refuses git and the daemon state in any case, by name or through a link', () => {
    for (const path of ['.GIT/config', '.ORDEWELL/state.json']) {
      expect(resolveTarget(root, { repo: '.', path }), path).toEqual({ ok: false, message: 'That path is not one the Explorer shows.' });
      expect(resolveRemoteTarget('/srv/app', { repo: '.', path }).ok, path).toBe(false);
    }
    // Only a disk that finds names in any case follows this link at all.
    if (!existsSync(join(root, '.GIT'))) return;
    symlinkSync(join(root, '.GIT'), join(root, 'gitdir'), 'junction');
    expect(resolveTarget(root, { repo: '.', path: 'gitdir' })).toEqual({ ok: false, message: 'That path is not one the Explorer shows.' });
  });

  it('refuses a link that leaves the workspace, and a file that is gone', () => {
    symlinkSync(outside, join(root, 'escape'));
    expect(resolveTarget(root, { repo: '.', path: 'escape/secret' }).ok).toBe(false);
    expect(resolveTarget(root, { repo: '.', path: 'nope.txt' })).toEqual({ ok: false, message: 'That file is gone from the checkout.' });
  });
});

describe('editorInvocation', () => {
  it('appends the file when the command has no placeholder', () => {
    expect(editorInvocation('code -r', '/w/a.ts', 3)).toEqual({ program: 'code', args: ['-r', '/w/a.ts'] });
  });

  it('fills {file} and {line}, and keeps a quoted run whole', () => {
    expect(editorInvocation('code --goto "{file}:{line}"', '/w/my dir/a.ts', 12)).toEqual({ program: 'code', args: ['--goto', '/w/my dir/a.ts:12'] });
    expect(editorInvocation('subl {file}:{line}', '/w/a.ts', undefined)).toEqual({ program: 'subl', args: ['/w/a.ts:1'] });
  });

  it('leaves a file whose own name holds a placeholder as it is', () => {
    expect(editorInvocation('ed {file}:{line}', '/w/a {line} {file}.ts', 3)).toEqual({ program: 'ed', args: ['/w/a {line} {file}.ts:3'] });
  });

  it('has nothing to run for an empty command', () => {
    expect(editorInvocation('   ', '/w/a.ts', 1)).toBeUndefined();
  });
});

describe('Shell', () => {
  it('opens with the OS default on Linux when no editor is configured', async () => {
    const a = actions();
    const result = await new Shell(a, by(''), 'linux').openInEditor(root, { repo: '.', path: 'README.md' });
    expect(result).toEqual({ ok: true });
    expect(a.openPath).toHaveBeenCalledOnce();
    expect(a.launch).not.toHaveBeenCalled();
  });

  it('never hands a file to the OS default action on Windows or macOS, which would run a script', async () => {
    writeFileSync(join(root, 'setup.bat'), 'calc');
    const win = actions();
    expect(await new Shell(win, by(''), 'win32').openInEditor(root, { repo: '.', path: 'setup.bat' })).toEqual({ ok: true });
    expect(win.openPath).not.toHaveBeenCalled();
    expect(win.launch).toHaveBeenCalledWith('notepad.exe', [expect.stringMatching(/setup\.bat$/)]);
    const mac = actions();
    await new Shell(mac, by(''), 'darwin').openInEditor(root, { repo: '.', path: 'setup.bat' });
    expect(mac.openPath).not.toHaveBeenCalled();
    expect(mac.launch).toHaveBeenCalledWith('open', ['-t', expect.stringMatching(/setup\.bat$/)]);
  });

  it('runs the configured editor without a shell', async () => {
    const a = actions();
    await new Shell(a, by('code --goto {file}:{line}')).openInEditor(root, { repo: 'api', path: 'src/a.ts', line: 7 });
    expect(a.launch).toHaveBeenCalledWith('code', ['--goto', expect.stringMatching(/a\.ts:7$/)], { watch: false });
  });

  it('says so when the editor cannot start or the OS refuses', async () => {
    const a = actions();
    a.launch.mockRejectedValue(new Error('ENOENT'));
    const failed = await new Shell(a, by('nosuch')).openInEditor(root, { repo: '.', path: 'README.md' });
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain('nosuch');
    const b = actions();
    b.openPath.mockResolvedValue('No application is associated');
    expect(await new Shell(b, by(''), 'linux').openInEditor(root, { repo: '.', path: 'README.md' })).toEqual({ ok: false, message: 'No application is associated', inSettings: true });
  });

  const zed: EditorChoice = { kind: 'program', id: 'zed', name: 'Zed', start: { program: '/apps/zed', before: [], lines: 'suffix' } };

  it('starts the program chosen in Settings at the line, on every system', async () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const a = actions();
      expect(await new Shell(a, () => zed, platform).openInEditor(root, { repo: 'api', path: 'src/a.ts', line: 7 })).toEqual({ ok: true });
      expect(a.launch.mock.calls).toEqual([['/apps/zed', [expect.stringMatching(/a\.ts:7$/)]]]);
      expect(a.openPath).not.toHaveBeenCalled();
    }
  });

  it('says a chosen program is gone or did not start, with a way to Settings, and starts nothing in its place', async () => {
    const gone = actions();
    expect(await new Shell(gone, () => ({ kind: 'program', id: 'zed', name: 'Zed' }), 'darwin').openInEditor(root, { repo: '.', path: 'README.md' }))
      .toEqual({ ok: false, message: 'Zed was not found on this computer.', inSettings: true });
    expect(gone.launch).not.toHaveBeenCalled();
    const broken = actions();
    broken.launch.mockRejectedValue(new Error('it stopped at once with exit code 1'));
    expect(await new Shell(broken, () => zed, 'linux').openInEditor(root, { repo: '.', path: 'README.md' }))
      .toEqual({ ok: false, message: 'Zed could not be started: it stopped at once with exit code 1.', inSettings: true });
    expect(broken.launch).toHaveBeenCalledOnce();
    expect(broken.openPath).not.toHaveBeenCalled();
  });

  it('reveals only what it resolves', () => {
    const a = actions();
    const shell = new Shell(a, by(''));
    expect(shell.reveal(root, { repo: '.', path: '../x' }).ok).toBe(false);
    expect(a.showItemInFolder).not.toHaveBeenCalled();
    expect(shell.reveal(root, { repo: 'api' })).toEqual({ ok: true });
    expect(a.showItemInFolder).toHaveBeenCalledOnce();
  });
});

describe('Open in editor for a folder on another machine (ADR-0084 M10)', () => {
  it.each([
    ['', ['vscode'], 'VS Code'],
    ['', ['cursor'], 'Cursor'],
    ['', ['vscode', 'cursor'], 'VS Code'],
    ['cursor --goto {file}:{line}', ['vscode'], 'Cursor'],
    ['"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" -r', [], 'VS Code'],
    ['C:\\Tools\\Cursor\\cursor.cmd', [], 'Cursor'],
    ['code-insiders', [], 'VS Code'],
  ])('offers, for the editor command %j with %j installed, %s', (command, installed, name) => {
    expect(new Shell(actions(installed), by(command)).remoteEditor()).toBe(name);
  });

  it.each([
    ['cursor', ['vscode', 'cursor'], 'Cursor'],
    // Gone from this computer: what is installed is used, as for a program with no remote mode.
    ['vscode', ['cursor'], 'Cursor'],
    ['vscode', [], undefined],
    // Zed has no remote mode: what is installed that has one is used there, and named.
    ['zed', ['cursor'], 'Cursor'],
    ['zed', [], undefined],
  ])('offers, with %s chosen in Settings and %j installed, %s', (id, installed, name) => {
    expect(new Shell(actions(installed), () => ({ kind: 'program', id, name: id })).remoteEditor()).toBe(name);
  });

  it('keeps the chosen editor that was found, though no app is registered for its links', () => {
    const found: EditorChoice = { kind: 'program', id: 'vscode', name: 'VS Code', start: { program: '/apps/code', before: [], lines: 'suffix' } };
    expect(new Shell(actions(['cursor']), () => found).remoteEditor()).toBe('VS Code');
  });

  it.each([['subl', ['vscode']], ['zed {file}', ['cursor']], ['', []]])('offers none for %j with %j installed: nothing else has a remote mode', async (command, installed) => {
    const a = actions(installed);
    const shell = new Shell(a, by(command));
    expect(shell.remoteEditor()).toBeUndefined();
    expect(await shell.openInRemoteEditor('devbox', '/srv/app', { repo: '.', path: 'a.ts' })).toMatchObject({ ok: false });
    expect(a.openExternal).not.toHaveBeenCalled();
    expect(a.launch).not.toHaveBeenCalled();
  });

  it.each([
    [{ repo: '.', path: 'src/a.ts', line: 7 }, 'vscode://vscode-remote/ssh-remote+me@devbox/srv/my%20app/src/a.ts:7'],
    // Without a line VS Code would read the path as a folder.
    [{ repo: 'api', path: 'a b?#%.ts' }, 'vscode://vscode-remote/ssh-remote+me@devbox/srv/my%20app/api/a%20b%3F%23%25.ts:1'],
    [{ repo: '.' }, 'vscode://vscode-remote/ssh-remote+me@devbox/srv/my%20app'],
  ])('hands the OS the link for %j', async (target, url) => {
    const a = actions();
    expect(await new Shell(a, by('')).openInRemoteEditor('me@devbox', '/srv/my app', target)).toEqual({ ok: true });
    expect(a.openExternal.mock.calls).toEqual([[url]]);
    expect(a.openPath).not.toHaveBeenCalled();
    expect(a.launch).not.toHaveBeenCalled();
  });

  it('links Cursor with its own scheme, and escapes a zone id in the machine', async () => {
    const a = actions(['cursor']);
    await new Shell(a, by('')).openInRemoteEditor('fe80::1%en0', '/srv', { repo: '.', path: 'x' });
    expect(a.openExternal.mock.calls).toEqual([['cursor://vscode-remote/ssh-remote+fe80::1%25en0/srv/x:1']]);
  });

  it('refuses what leaves the folder, and git and the daemon state', async () => {
    const a = actions();
    const shell = new Shell(a, by(''));
    for (const target of [{ repo: '..', path: 'x' }, { repo: '.', path: '/etc/passwd' }, { repo: '.', path: 'a/../../x' }, { repo: '.', path: '.git/config' }, null]) {
      expect((await shell.openInRemoteEditor('devbox', '/srv', target)).ok, JSON.stringify(target)).toBe(false);
    }
    expect(a.openExternal).not.toHaveBeenCalled();
  });

  it('says when the editor\'s link cannot be opened', async () => {
    const a = actions();
    a.openExternal.mockRejectedValue(new Error('no handler'));
    expect(await new Shell(a, by('code')).openInRemoteEditor('devbox', '/srv', { repo: '.' })).toEqual({ ok: false, message: 'Could not open VS Code: no handler' });
  });
});

describe('a folder on a Windows machine', () => {
  it.each([
    [{ repo: '.', path: 'src/a.ts', line: 7 }, 'vscode://vscode-remote/ssh-remote+winbox/C:/code/my%20app/src/a.ts:7'],
    [{ repo: 'api' }, 'vscode://vscode-remote/ssh-remote+winbox/C:/code/my%20app/api'],
  ])('is linked with its drive letter and forward slashes: %j', async (target, url) => {
    const a = actions();
    expect(await new Shell(a, by('')).openInRemoteEditor('winbox', 'C:\\code\\my app', target)).toEqual({ ok: true });
    expect(a.openExternal.mock.calls).toEqual([[url]]);
  });

  it('names a file in it as that machine writes paths, and refuses what leaves it', () => {
    expect(resolveRemoteTarget('C:\\code\\app', { repo: 'api', path: 'src/a.ts' })).toEqual({ ok: true, path: 'C:\\code\\app\\api\\src\\a.ts' });
    for (const path of ['..\\x', 'D:\\x', '.git\\config']) {
      expect(resolveRemoteTarget('C:\\code\\app', { repo: '.', path }).ok, path).toBe(false);
    }
  });
});
