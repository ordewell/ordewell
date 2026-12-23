import { posix, win32 } from 'node:path';

/**
 * The editors Settings offers, where each keeps itself on each system, and how
 * each is told a line. Found by looking for files only: nothing is started to
 * ask, so listing them costs a few file checks.
 */

export interface EditorHost {
  platform: NodeJS.Platform;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Whether a path is a file this computer can start. */
  isProgram(file: string): boolean;
  isFolder(path: string): boolean;
  /** The names in a folder; none when it cannot be read. */
  list(folder: string): string[];
}

/** How an editor takes a line: `--goto file:line`, `file:line`, `--line N file`, or not at all. */
export type LineStyle = 'goto' | 'suffix' | 'option' | 'none';

export interface EditorStart {
  program: string;
  /** Arguments before the file's. */
  before: string[];
  lines: LineStyle;
}

export interface EditorProgram {
  /** The catalog's id; absent for a program it does not know. */
  id?: string;
  name: string;
  /** The app, .exe or command itself, by which a picked one is told from a found one. */
  location: string;
  start: EditorStart;
}

interface KnownEditor {
  id: string;
  name: string;
  lines: LineStyle;
  mac: {
    apps: string[];
    /** The app's own command inside it; without one the app is started as JetBrains documents, `open -na App --args`. */
    cli?: string;
  };
  windows: {
    /** Under %LOCALAPPDATA%\Programs, then %ProgramFiles%; the first there is used. */
    files?: string[];
    /** `bin\<exe>` of a JetBrains release, each of which has a folder of its own. */
    release?: string;
  };
  linux: {
    commands: string[];
    /** Whole paths, `~` for the home folder. */
    files?: string[];
  };
}

function jetBrains(id: string, name: string, exe: string, apps: string[], snaps: string[] = []): KnownEditor {
  return { id, name, lines: 'option', mac: { apps }, windows: { release: `${exe}64.exe` }, linux: { commands: [exe, ...snaps] } };
}

const KNOWN: readonly KnownEditor[] = [
  {
    id: 'vscode', name: 'VS Code', lines: 'goto',
    mac: { apps: ['Visual Studio Code.app'], cli: 'Contents/Resources/app/bin/code' },
    windows: { files: ['Microsoft VS Code\\Code.exe'] },
    linux: { commands: ['code'] },
  },
  {
    id: 'cursor', name: 'Cursor', lines: 'goto',
    mac: { apps: ['Cursor.app'], cli: 'Contents/Resources/app/bin/cursor' },
    windows: { files: ['cursor\\Cursor.exe'] },
    linux: { commands: ['cursor'] },
  },
  {
    id: 'windsurf', name: 'Windsurf', lines: 'goto',
    mac: { apps: ['Windsurf.app'], cli: 'Contents/Resources/app/bin/windsurf' },
    windows: { files: ['Windsurf\\Windsurf.exe'] },
    linux: { commands: ['windsurf'] },
  },
  {
    id: 'vscodium', name: 'VSCodium', lines: 'goto',
    mac: { apps: ['VSCodium.app'], cli: 'Contents/Resources/app/bin/codium' },
    windows: { files: ['VSCodium\\VSCodium.exe'] },
    linux: { commands: ['codium'] },
  },
  {
    id: 'zed', name: 'Zed', lines: 'suffix',
    mac: { apps: ['Zed.app'], cli: 'Contents/MacOS/cli' },
    windows: { files: ['Zed\\bin\\zed.exe', 'Zed\\Zed.exe'] },
    // `zed` on PATH may be ZFS's event daemon, so only where Zed's own installer puts it; distributions call theirs `zeditor`.
    linux: { commands: ['zeditor'], files: ['~/.local/bin/zed'] },
  },
  {
    id: 'sublime', name: 'Sublime Text', lines: 'suffix',
    mac: { apps: ['Sublime Text.app'], cli: 'Contents/SharedSupport/bin/subl' },
    windows: { files: ['Sublime Text\\subl.exe', 'Sublime Text 3\\subl.exe'] },
    linux: { commands: ['subl'], files: ['/opt/sublime_text/sublime_text'] },
  },
  jetBrains('idea', 'IntelliJ IDEA', 'idea', ['IntelliJ IDEA.app', 'IntelliJ IDEA Ultimate.app', 'IntelliJ IDEA CE.app'], ['intellij-idea-ultimate', 'intellij-idea-community']),
  jetBrains('webstorm', 'WebStorm', 'webstorm', ['WebStorm.app']),
  jetBrains('pycharm', 'PyCharm', 'pycharm', ['PyCharm.app', 'PyCharm Professional Edition.app', 'PyCharm CE.app'], ['pycharm-professional', 'pycharm-community']),
  jetBrains('phpstorm', 'PhpStorm', 'phpstorm', ['PhpStorm.app']),
  jetBrains('goland', 'GoLand', 'goland', ['GoLand.app']),
  jetBrains('rider', 'Rider', 'rider', ['Rider.app']),
  jetBrains('clion', 'CLion', 'clion', ['CLion.app']),
  jetBrains('rubymine', 'RubyMine', 'rubymine', ['RubyMine.app']),
  jetBrains('rustrover', 'RustRover', 'rustrover', ['RustRover.app']),
];

export function editorName(id: string): string | undefined {
  return KNOWN.find((editor) => editor.id === id)?.name;
}

function macEditor(host: EditorHost, editor: KnownEditor, app: string): EditorProgram {
  const { id, name } = editor;
  if (editor.mac.cli === undefined) return { id, name, location: app, start: { program: 'open', before: ['-na', app, '--args'], lines: editor.lines } };
  const cli = posix.join(app, editor.mac.cli);
  // An app laid out some other way still opens the file, if not at the line.
  if (!host.isProgram(cli)) return { id, name, location: app, start: openWith(app) };
  return { id, name, location: app, start: { program: cli, before: [], lines: editor.lines } };
}

function openWith(app: string): EditorStart {
  return { program: 'open', before: ['-a', app], lines: 'none' };
}

function direct(editor: KnownEditor, file: string): EditorProgram {
  return { id: editor.id, name: editor.name, location: file, start: { program: file, before: [], lines: editor.lines } };
}

function first<T>(candidates: Iterable<T>, there: (candidate: T) => boolean): T | undefined {
  for (const candidate of candidates) if (there(candidate)) return candidate;
  return undefined;
}

/** The roots a Windows installer puts a program under: the user's own, then everyone's. */
function windowsRoots({ env }: EditorHost): { user: string | undefined; machine: string | undefined } {
  return { user: env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs'), machine: env.ProgramFiles };
}

/** Every folder that may be a JetBrains release, the newest of a root first: `IntelliJ IDEA 2026.10` before `2026.9`. */
function jetBrainsReleases(host: EditorHost): string[] {
  const { user, machine } = windowsRoots(host);
  return [machine && win32.join(machine, 'JetBrains'), user].filter((root): root is string => Boolean(root))
    .flatMap((root) => host.list(root).sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map((name) => win32.join(root, name)));
}

function linuxFolders({ env, home }: EditorHost): string[] {
  // An app started from the desktop may have a shorter PATH than the user's shell.
  const usual = ['/usr/local/bin', '/usr/bin', '/snap/bin', posix.join(home, '.local/bin'), posix.join(home, '.local/share/JetBrains/Toolbox/scripts')];
  return [...new Set([...(env.PATH ?? '').split(':').filter((dir) => posix.isAbsolute(dir)), ...usual])];
}

/** The catalog's editors on this computer, in the catalog's order. */
export function findEditors(host: EditorHost): EditorProgram[] {
  const locate = ((): ((editor: KnownEditor) => EditorProgram | undefined) => {
    if (host.platform === 'darwin') {
      const roots = ['/Applications', posix.join(host.home, 'Applications')];
      return (editor) => {
        const app = first(editor.mac.apps.flatMap((name) => roots.map((root) => posix.join(root, name))), (path) => host.isFolder(path));
        return app === undefined ? undefined : macEditor(host, editor, app);
      };
    }
    if (host.platform === 'win32') {
      const { user, machine } = windowsRoots(host);
      const roots = [user, machine].filter((root): root is string => Boolean(root));
      const releases = jetBrainsReleases(host);
      return (editor) => {
        const { files = [], release } = editor.windows;
        const candidates = release !== undefined
          ? releases.map((folder) => win32.join(folder, 'bin', release))
          : roots.flatMap((root) => files.map((file) => win32.join(root, file)));
        const file = first(candidates, (path) => host.isProgram(path));
        return file === undefined ? undefined : direct(editor, file);
      };
    }
    const folders = linuxFolders(host);
    return (editor) => {
      const { commands, files = [] } = editor.linux;
      const candidates = [
        ...commands.flatMap((command) => folders.map((folder) => posix.join(folder, command))),
        ...files.map((file) => file.replace(/^~/, host.home)),
      ];
      const file = first(candidates, (path) => host.isProgram(path));
      return file === undefined ? undefined : direct(editor, file);
    };
  })();
  return KNOWN.map(locate).filter((editor): editor is EditorProgram => editor !== undefined);
}

const WINDOWS_PROGRAM = /\.(exe|com|cmd|bat)$/i;

/** The program at a path the user picked, or undefined when it is not one. An editor of the catalog is known by its file's name. */
export function editorAt(host: EditorHost, location: string): EditorProgram | undefined {
  const base = (host.platform === 'win32' ? win32 : posix).basename(location);
  if (host.platform === 'darwin' && /\.app$/i.test(base)) {
    if (!host.isFolder(location)) return undefined;
    const known = KNOWN.find((editor) => editor.mac.apps.includes(base));
    return known ? macEditor(host, known, location) : { name: base.replace(/\.app$/i, ''), location, start: openWith(location) };
  }
  if (!host.isProgram(location)) return undefined;
  if (host.platform === 'win32') {
    if (!WINDOWS_PROGRAM.test(base)) return undefined;
    const known = KNOWN.find(({ windows }) => [...(windows.files ?? []), windows.release ?? '']
      .some((file) => win32.basename(file).toLowerCase() === base.toLowerCase()));
    return known ? direct(known, location) : { name: base.replace(WINDOWS_PROGRAM, ''), location, start: { program: location, before: [], lines: 'none' } };
  }
  const known = KNOWN.find(({ linux }) => linux.commands.includes(base));
  return known ? direct(known, location) : { name: base, location, start: { program: location, before: [], lines: 'none' } };
}

/**
 * Whether `file:line` would be read as another file: these editors split it at
 * each `:`, and take a number of the name's own for the line.
 */
function holdsNumber(file: string): boolean {
  return /:\d*(:|$)/.test(file);
}

/** The arguments that open `file`, at `line` where the editor takes one. No window option is given, so each editor keeps its own habit of reusing one. */
export function editorArgs(start: EditorStart, file: string, line: number | undefined): string[] {
  const at = line !== undefined && start.lines !== 'none' && !(start.lines !== 'option' && holdsNumber(file)) ? line : undefined;
  if (at === undefined) return [...start.before, file];
  if (start.lines === 'goto') return [...start.before, '--goto', `${file}:${at}`];
  if (start.lines === 'option') return [...start.before, '--line', String(at), file];
  return [...start.before, `${file}:${at}`];
}
