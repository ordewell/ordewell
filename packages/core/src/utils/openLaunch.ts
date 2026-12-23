import { win32 } from 'node:path';

/**
 * How a program the user chose is started on a file: the desktop app's "Open
 * in editor". A file's name is whatever a repository says it is, so no shell
 * reads it: an executable gets it as an argument, and a Windows batch file,
 * which only cmd.exe can run, through the environment (`batchPlan`).
 *
 * Kept apart from `launch.ts`, which starts the agents' own CLIs: their
 * arguments are Ordewell's, so its batch route may leave a `%NAME%` to
 * cmd.exe. A file's name may not be left to it.
 */

export interface OpenLaunchHost {
  platform: NodeJS.Platform;
  /** PATH, for a program named without its folder. */
  path: string;
  /** Windows' command interpreter. */
  comSpec: string;
  /** Whether a path is an existing file. */
  exists(file: string): boolean;
}

export interface OpenLaunchPlan {
  file: string;
  args: string[];
  /** Set beside the app's own environment. */
  env?: Record<string, string>;
  /** `args` is a command line already, not to be quoted again. */
  verbatim?: true;
}

const DIRECT = ['.exe', '.com'];
const BATCH = ['.cmd', '.bat'];

function isBatch(file: string): boolean {
  return BATCH.includes(win32.extname(file).toLowerCase());
}

/**
 * The file a program's name means on Windows, where starting `code` finds only
 * an .exe although `code.cmd` is what VS Code installs. An .exe in any PATH
 * folder comes before a batch file in one. Only absolute folders are searched,
 * so a file in the folder the app runs from is never taken for the editor.
 */
function windowsProgram(program: string, host: OpenLaunchHost): string | undefined {
  const named = win32.basename(program) !== program;
  const folders = named ? [''] : host.path.split(';').map((dir) => dir.trim().replace(/^"(.*)"$/, '$1')).filter((dir) => win32.isAbsolute(dir));
  const extensions = [...DIRECT, ...BATCH];
  const suffixes = extensions.includes(win32.extname(program).toLowerCase()) ? [''] : extensions;
  for (const suffix of suffixes) {
    for (const folder of folders) {
      const candidate = folder === '' ? `${program}${suffix}` : win32.join(folder, `${program}${suffix}`);
      if (host.exists(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * cmd.exe reads a line for `&`, `^` and `%` before the batch file sees it, and
 * no escape keeps a `%NAME%` in a file's name from being replaced. So the line
 * holds only variables, each inside quotes: cmd.exe puts a variable's value in
 * once and does not read it for more, and inside quotes `&`, `^`, `<` and `|`
 * are letters. `/v:off` keeps `!` one too. Only a `"` or a line break could
 * end the quotes, and a Windows file name holds neither.
 */
function batchPlan(file: string, args: string[], host: OpenLaunchHost): OpenLaunchPlan {
  if (args.some((arg) => /["\r\n]/.test(arg))) throw new Error('a double quote or a line break cannot be passed to a .cmd or .bat file');
  const env: Record<string, string> = {};
  const words = [file, ...args].map((value, index) => {
    if (value === '') return '""';
    // A backslash before the closing quote would escape it for the program the batch file starts.
    env[`ORDEWELL_OPEN_${index}`] = value.replace(/\\+$/, '$&$&');
    return `"%ORDEWELL_OPEN_${index}%"`;
  });
  // With /s cmd.exe drops the outer pair of quotes and takes the rest as it is.
  return { file: host.comSpec, args: ['/d', '/v:off', '/s', '/c', `"${words.join(' ')}"`], env, verbatim: true };
}

export function planOpenLaunch(program: string, args: string[], host: OpenLaunchHost): OpenLaunchPlan {
  if (host.platform !== 'win32') return { file: program, args };
  // One not found is started by its name, whose failure says so.
  const file = windowsProgram(program, host) ?? program;
  return isBatch(file) ? batchPlan(file, args, host) : { file, args };
}
