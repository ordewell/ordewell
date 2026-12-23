import { describe, expect, it } from 'vitest';
import { editorAt, editorArgs, findEditors, type EditorHost } from '../catalog';

/** A computer that is only its files; every folder above one exists. */
function computer(platform: NodeJS.Platform, files: string[], env: Record<string, string> = {}): EditorHost {
  const sep = platform === 'win32' ? '\\' : '/';
  return {
    platform,
    home: platform === 'win32' ? 'C:\\Users\\me' : '/home/me',
    env,
    isProgram: (file) => files.includes(file),
    isFolder: (folder) => files.some((file) => file.startsWith(folder + sep)),
    list: (folder) => [...new Set(files.filter((file) => file.startsWith(folder + sep)).map((file) => file.slice(folder.length + 1).split(sep)[0]!))],
  };
}

const WIN_ENV = { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ProgramFiles: 'C:\\Program Files' };

/** What each found editor is started with for line 7 of a file, by its name. */
function started(host: EditorHost, file: string, line: number | undefined = 7): Record<string, string[]> {
  return Object.fromEntries(findEditors(host).map((editor) => [editor.name, [editor.start.program, ...editorArgs(editor.start, file, line)]]));
}

describe('findEditors', () => {
  it('finds none on a computer that has none', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) expect(findEditors(computer(platform, []))).toEqual([]);
  });

  it('finds the apps in /Applications and the home folder\'s on macOS, and starts each at the line', () => {
    const mac = computer('darwin', [
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      '/home/me/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      '/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf',
      '/Applications/VSCodium.app/Contents/Resources/app/bin/codium',
      '/Applications/Zed.app/Contents/MacOS/cli',
      '/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl',
      '/Applications/IntelliJ IDEA CE.app/Contents/MacOS/idea',
      '/home/me/Applications/PyCharm.app/Contents/MacOS/pycharm',
    ]);
    expect(started(mac, '/w/a b.ts')).toEqual({
      'VS Code': ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', '--goto', '/w/a b.ts:7'],
      Cursor: ['/home/me/Applications/Cursor.app/Contents/Resources/app/bin/cursor', '--goto', '/w/a b.ts:7'],
      Windsurf: ['/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf', '--goto', '/w/a b.ts:7'],
      VSCodium: ['/Applications/VSCodium.app/Contents/Resources/app/bin/codium', '--goto', '/w/a b.ts:7'],
      Zed: ['/Applications/Zed.app/Contents/MacOS/cli', '/w/a b.ts:7'],
      'Sublime Text': ['/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl', '/w/a b.ts:7'],
      'IntelliJ IDEA': ['open', '-na', '/Applications/IntelliJ IDEA CE.app', '--args', '--line', '7', '/w/a b.ts'],
      PyCharm: ['open', '-na', '/home/me/Applications/PyCharm.app', '--args', '--line', '7', '/w/a b.ts'],
    });
  });

  it('hands the file to an app whose own command is not where it should be, without the line', () => {
    expect(started(computer('darwin', ['/Applications/Zed.app/Contents/MacOS/zed']), '/w/a.ts')).toEqual({ Zed: ['open', '-a', '/Applications/Zed.app', '/w/a.ts'] });
  });

  it('finds the .exe files on Windows, never a .cmd, and the newest JetBrains release', () => {
    const win = computer('win32', [
      'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe',
      'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd',
      'C:\\Program Files\\cursor\\Cursor.exe',
      'C:\\Users\\me\\AppData\\Local\\Programs\\Windsurf\\Windsurf.exe',
      'C:\\Program Files\\VSCodium\\VSCodium.exe',
      'C:\\Users\\me\\AppData\\Local\\Programs\\Zed\\Zed.exe',
      'C:\\Users\\me\\AppData\\Local\\Programs\\Zed\\bin\\zed.exe',
      'C:\\Program Files\\Sublime Text\\subl.exe',
      'C:\\Program Files\\JetBrains\\IntelliJ IDEA 2026.9\\bin\\idea64.exe',
      'C:\\Program Files\\JetBrains\\IntelliJ IDEA 2026.10\\bin\\idea64.exe',
      'C:\\Users\\me\\AppData\\Local\\Programs\\WebStorm\\bin\\webstorm64.exe',
    ], WIN_ENV);
    const file = 'C:\\w\\a & %b%.ts';
    expect(started(win, file)).toEqual({
      'VS Code': ['C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe', '--goto', `${file}:7`],
      Cursor: ['C:\\Program Files\\cursor\\Cursor.exe', '--goto', `${file}:7`],
      Windsurf: ['C:\\Users\\me\\AppData\\Local\\Programs\\Windsurf\\Windsurf.exe', '--goto', `${file}:7`],
      VSCodium: ['C:\\Program Files\\VSCodium\\VSCodium.exe', '--goto', `${file}:7`],
      Zed: ['C:\\Users\\me\\AppData\\Local\\Programs\\Zed\\bin\\zed.exe', `${file}:7`],
      'Sublime Text': ['C:\\Program Files\\Sublime Text\\subl.exe', `${file}:7`],
      'IntelliJ IDEA': ['C:\\Program Files\\JetBrains\\IntelliJ IDEA 2026.10\\bin\\idea64.exe', '--line', '7', file],
      WebStorm: ['C:\\Users\\me\\AppData\\Local\\Programs\\WebStorm\\bin\\webstorm64.exe', '--line', '7', file],
    });
  });

  it('finds the commands on Linux, on PATH and where a desktop launch\'s PATH may not reach', () => {
    const linux = computer('linux', [
      '/usr/bin/code', '/snap/bin/codium', '/opt/tools/cursor', '/usr/bin/windsurf', '/home/me/.local/bin/zed',
      '/opt/sublime_text/sublime_text', '/home/me/.local/share/JetBrains/Toolbox/scripts/goland', '/snap/bin/pycharm-community',
    ], { PATH: '/usr/bin:relative::/opt/tools' });
    expect(started(linux, '/w/a.ts')).toEqual({
      'VS Code': ['/usr/bin/code', '--goto', '/w/a.ts:7'],
      Cursor: ['/opt/tools/cursor', '--goto', '/w/a.ts:7'],
      Windsurf: ['/usr/bin/windsurf', '--goto', '/w/a.ts:7'],
      VSCodium: ['/snap/bin/codium', '--goto', '/w/a.ts:7'],
      Zed: ['/home/me/.local/bin/zed', '/w/a.ts:7'],
      'Sublime Text': ['/opt/sublime_text/sublime_text', '/w/a.ts:7'],
      GoLand: ['/home/me/.local/share/JetBrains/Toolbox/scripts/goland', '--line', '7', '/w/a.ts'],
      PyCharm: ['/snap/bin/pycharm-community', '--line', '7', '/w/a.ts'],
    });
  });

  it('does not take ZFS\'s event daemon, /usr/bin/zed, for the editor', () => {
    expect(findEditors(computer('linux', ['/usr/bin/zed'], { PATH: '/usr/bin' }))).toEqual([]);
    expect(findEditors(computer('linux', ['/usr/bin/zeditor'], { PATH: '/usr/bin' })).map((e) => e.name)).toEqual(['Zed']);
  });
});

describe('editorArgs', () => {
  it('names no line where none is known', () => {
    expect(editorArgs({ program: 'code', before: [], lines: 'goto' }, '/w/a.ts', undefined)).toEqual(['/w/a.ts']);
    expect(editorArgs({ program: 'zed', before: [], lines: 'suffix' }, '/w/a.ts', undefined)).toEqual(['/w/a.ts']);
    expect(editorArgs({ program: 'idea', before: [], lines: 'option' }, '/w/a.ts', undefined)).toEqual(['/w/a.ts']);
  });

  it('gives up the line for a name whose own numbers would be read as one, so the right file opens', () => {
    expect(editorArgs({ program: 'code', before: [], lines: 'goto' }, '/w/log:12.txt', 7)).toEqual(['--goto', '/w/log:12.txt:7']);
    expect(editorArgs({ program: 'code', before: [], lines: 'goto' }, '/w/log:12', 7)).toEqual(['/w/log:12']);
    expect(editorArgs({ program: 'code', before: [], lines: 'goto' }, '/w/log:12:b.txt', 7)).toEqual(['/w/log:12:b.txt']);
    expect(editorArgs({ program: 'code', before: [], lines: 'goto' }, 'C:\\w\\a.ts', 7)).toEqual(['--goto', 'C:\\w\\a.ts:7']);
  });
});

describe('editorAt, for a program picked by hand', () => {
  it('knows an editor wherever it is kept', () => {
    expect(editorAt(computer('darwin', ['/Volumes/x/Cursor.app/Contents/Resources/app/bin/cursor']), '/Volumes/x/Cursor.app')).toMatchObject({
      id: 'cursor', name: 'Cursor', start: { program: '/Volumes/x/Cursor.app/Contents/Resources/app/bin/cursor', lines: 'goto' },
    });
    expect(editorAt(computer('win32', ['D:\\Apps\\CODE.EXE']), 'D:\\Apps\\CODE.EXE')).toMatchObject({ id: 'vscode', name: 'VS Code', start: { program: 'D:\\Apps\\CODE.EXE', lines: 'goto' } });
    expect(editorAt(computer('linux', ['/srv/bin/subl']), '/srv/bin/subl')).toMatchObject({ id: 'sublime', name: 'Sublime Text' });
  });

  it('hands any other program the file and nothing else, under its file\'s name', () => {
    expect(editorAt(computer('darwin', ['/Applications/TextMate.app/Contents/MacOS/TextMate']), '/Applications/TextMate.app')).toEqual({
      name: 'TextMate', location: '/Applications/TextMate.app', start: { program: 'open', before: ['-a', '/Applications/TextMate.app'], lines: 'none' },
    });
    expect(editorAt(computer('win32', ['C:\\n\\notepad++.exe']), 'C:\\n\\notepad++.exe')).toEqual({
      name: 'notepad++', location: 'C:\\n\\notepad++.exe', start: { program: 'C:\\n\\notepad++.exe', before: [], lines: 'none' },
    });
    expect(editorAt(computer('linux', ['/usr/bin/gvim']), '/usr/bin/gvim')).toMatchObject({ name: 'gvim', start: { program: '/usr/bin/gvim' } });
  });

  it('refuses what cannot be started: a document, a folder, something gone', () => {
    expect(editorAt(computer('darwin', ['/w/dir/x']), '/w/dir')).toBeUndefined();
    expect(editorAt(computer('darwin', []), '/Applications/Gone.app')).toBeUndefined();
    expect(editorAt(computer('win32', ['C:\\w\\notes.txt']), 'C:\\w\\notes.txt')).toBeUndefined();
    expect(editorAt(computer('linux', []), '/usr/bin/gone')).toBeUndefined();
  });
});
