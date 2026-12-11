/**
 * The arguments node-pty is handed. On Windows they are one command line,
 * quoted here: node-pty leaves a word that already starts and ends with a
 * quote unwrapped and only escapes its quotes, which a Windows (MSVCRT)
 * program rejoins into one word but an MSYS one, as Git's ssh.exe is, reads
 * differently, so a Git Bash DefaultShell's quoted terminal command reached
 * sshd mangled. Wrapping every word with a space or a quote is read alike by
 * both (CommandLineToArgvW's rules), and node-pty passes a string through.
 */
export function ptyArgs(platform: NodeJS.Platform, args: readonly string[]): string[] | string {
  if (platform !== 'win32') return [...args];
  return args.map(quoted).join(' ');
}

function quoted(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++;
      continue;
    }
    // A run of backslashes is doubled only before a quote, so it stays literal.
    out += ch === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${ch}`;
    backslashes = 0;
  }
  return `${out}${'\\'.repeat(backslashes * 2)}"`;
}
