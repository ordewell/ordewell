import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ptyArgs } from '../ptyArgs';

/** What a Git Bash DefaultShell's terminal command looks like (windowsShell.ts). */
const QUOTED_COMMAND = '"powershell -NoLogo -NoProfile -EncodedCommand QUJD="';
const ARGS = ['-t', '--', 'me@box', QUOTED_COMMAND, 'C:\\a dir\\', ''];

/** Git's MSYS bash parses its command line as Git's MSYS ssh.exe does: both start in msys-2.0.dll. */
const MSYS_BASH = path.win32.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe');

/** The words a program was handed when started with exactly this command line. */
function argvOf(file: string, line: string, input?: string): string[] {
  const result = spawnSync(file, [line], { argv0: `"${file}"`, windowsVerbatimArguments: true, input, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${file} exited ${result.status}: ${result.stderr}`);
  return result.stdout.split('\n').slice(0, -1);
}

describe('ptyArgs', () => {
  it('hands the words through untouched off Windows', () => {
    expect(ptyArgs('linux', ARGS)).toEqual(ARGS);
    expect(ptyArgs('darwin', ARGS)).toEqual(ARGS);
  });

  it('quotes every word holding a space or a quote on Windows, even one already in quotes', () => {
    expect(ptyArgs('win32', ['-t', '--', 'me@box', QUOTED_COMMAND])).toBe(
      '-t -- me@box "\\"powershell -NoLogo -NoProfile -EncodedCommand QUJD=\\""',
    );
    expect(ptyArgs('win32', ['C:\\a dir\\', '', 'a\\"b'])).toBe('"C:\\a dir\\\\" "" "a\\\\\\"b"');
  });

  const windows = process.platform === 'win32';

  it.skipIf(!windows)('reaches a Windows (MSVCRT) program as the same words', () => {
    const line = ptyArgs('win32', ['-e', 'for (const a of process.argv.slice(1)) console.log(a)', '--', ...ARGS]);
    expect(typeof line).toBe('string');
    expect(argvOf(process.execPath, line as string)).toEqual(ARGS);
  });

  // The pty path #17/F1 found: Git's ssh.exe read `\powershell ... QUJD="` as one word.
  it.skipIf(!windows || !fs.existsSync(MSYS_BASH))('reaches an MSYS program, as Git\'s ssh.exe is, as the same words', () => {
    const line = ptyArgs('win32', ['-s', '--', ...ARGS]);
    expect(argvOf(MSYS_BASH, line as string, 'for a in "$@"; do printf "%s\\n" "$a"; done\n')).toEqual(ARGS);
  });
});
