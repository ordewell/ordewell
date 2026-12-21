/**
 * Every command Ordewell runs on a Windows machine (ADR-0084 M11), a preview:
 * Windows PowerShell 5.1, which every Windows has, whether the OpenSSH server
 * there hands commands to cmd or to PowerShell.
 *
 * A command line holds only `powershell`, plain switches and base64, so no
 * shell in between reads anything into it. The scripts a connection runs are
 * too long for cmd's command line, so they travel on stdin to a fixed command
 * that reads them as UTF-8.
 */
import { wellKnownBinDirs } from '../utils/shellPath';
import { MARK, POSIX_SHELL, plainWord, portNumber, processId, type RemoteInstallAction, type RemoteOs, type RemoteShell } from './remoteShell';
import { isWindowsPath } from './paths';

/** What cmd.exe can run; sshd on Windows hands it the whole command by default. */
export const WINDOWS_SSH_COMMAND_LIMIT = 8191;

/**
 * One PowerShell string holding exactly `value`. In single quotes nothing
 * expands, and only a quote is special, which PowerShell also reads in its
 * typographic forms.
 */
export function psQuote(value: string): string {
  if (value.includes('\0')) throw new Error('A NUL cannot be quoted.');
  return `'${value.replace(/['‘’‚‛]/g, '$&$&')}'`;
}

function encoded(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Run the script on stdin. `[Console]::In` would read it in the console's own code page. */
const READ_STDIN = [
  "$ProgressPreference = 'SilentlyContinue'",
  '$reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding $false))',
  '& ([ScriptBlock]::Create($reader.ReadToEnd()))',
].join('\n');

const COMMAND: readonly string[] = ['powershell', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded(READ_STDIN)];

/**
 * The profile folder, as node's `homedir()` reads it for the daemon there.
 * Windows PowerShell's `$HOME` is the home drive where a domain sets one.
 */
const USER_HOME = '$userHome = $env:USERPROFILE; if (-not $userHome) { $userHome = $HOME }';

/** Answer lines go out as UTF-8 bytes, whatever the console's code page, and each as one line. */
const PRELUDE = [
  "$ProgressPreference = 'SilentlyContinue'",
  USER_HOME,
  '$stdout = [Console]::OpenStandardOutput()',
  `function Say([string]$line) { $bytes = [Text.Encoding]::UTF8.GetBytes("${MARK} " + ($line -replace '[\\r\\n]+', ' ') + "\`n"); $stdout.Write($bytes, 0, $bytes.Length); $stdout.Flush() }`,
];

/** A line a command printed, passed on as UTF-8 as `Say` does, but unmarked: what the person reads. */
const PASS = 'function Pass([string]$line) { $bytes = [Text.Encoding]::UTF8.GetBytes($line + "`n"); $stdout.Write($bytes, 0, $bytes.Length); $stdout.Flush() }';

/** The installer script is for macOS and Linux only, so a Windows machine installs from npm. */
export const WINDOWS_INSTALL_COMMANDS: Readonly<Record<RemoteInstallAction, string>> = {
  install: 'npm install -g ordewell',
  update: 'ordewell update',
};

/**
 * Where `ordewell` is when the session's PATH misses it: npm's, pnpm's and
 * Volta's folders, WinGet's, Scoop's and Chocolatey's. Each is a fixed string
 * the script expands, never user input.
 */
export const WINDOWS_SEARCH_DIRS: readonly string[] = [
  '$env:APPDATA\\npm',
  '$env:LOCALAPPDATA\\pnpm',
  '$env:LOCALAPPDATA\\Volta\\bin',
  '$env:LOCALAPPDATA\\Microsoft\\WinGet\\Links',
  '$env:USERPROFILE\\scoop\\shims',
  '$env:ProgramData\\chocolatey\\bin',
  '$env:USERPROFILE\\.local\\bin',
];

/** The folders the daemon adds to its own PATH on Windows, so a sign-in finds the agent the daemon would run. */
const AGENT_DIRS = wellKnownBinDirs({
  platform: 'win32',
  env: { APPDATA: '$env:APPDATA', LOCALAPPDATA: '$env:LOCALAPPDATA', ProgramData: '$env:ProgramData' },
  home: '$env:USERPROFILE',
});

function extendPath(dirs: readonly string[]): string {
  return `$env:PATH = (@($env:PATH) + @(${dirs.map((dir) => `"${dir}"`).join(', ')})) -join [IO.Path]::PathSeparator`;
}

/** The first program of that name; never a `.ps1`, which the execution policy may refuse. */
function findProgram(variable: string, name: string): string {
  return `${variable} = @(Get-Command ${name} -CommandType Application -ErrorAction SilentlyContinue)[0]`;
}

function findOrdewell(searchDirs: readonly string[]): string[] {
  return [
    ...PRELUDE,
    ...(searchDirs.length > 0 ? [extendPath(searchDirs)] : []),
    'Say "home $userHome"',
    findProgram('$found', 'ordewell'),
    "if (-not $found) { Say 'missing'; exit 0 }",
    '$ordewell = $found.Source',
  ];
}

const SAY_LOG = 'Select-Object -Last 5 | ForEach-Object { Say "log $_" }';

/**
 * Start the daemon so that it outlives the ssh session: sshd on Windows ends
 * every process of a session when it closes, a detached one included, so
 * Windows' process service starts it instead, with this session's environment.
 */
function startDaemon(port: number): string[] {
  return [
    '$answers = $false',
    `try { $client = New-Object Net.Sockets.TcpClient; $client.Connect('127.0.0.1', ${port}); $answers = $true; $client.Close() } catch { }`,
    'if (-not ($answers -and (Test-Path -LiteralPath $tokenFile))) {',
    "  $log = Join-Path ([IO.Path]::GetTempPath()) ('ordewell-start-' + [Guid]::NewGuid().ToString('N') + '.log')",
    '  $refused = $null',
    '  try {',
    '    $variables = [string[]]@(Get-ChildItem env: | ForEach-Object { "$($_.Name)=$($_.Value)" })',
    '    $startup = New-CimInstance -CimClass (Get-CimClass -ClassName Win32_ProcessStartup -ErrorAction Stop) -Property @{ EnvironmentVariables = $variables; ShowWindow = [uint16]0 } -ClientOnly -ErrorAction Stop',
    // cmd drops the outermost quotes; the `.ok` file is written only when the start succeeded.
    `    $line = 'cmd.exe /d /s /c ""{0}" web --daemon --port ${port} > "{1}" 2>&1 && echo ok> "{1}.ok""' -f $ordewell, $log`,
    "    $made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $line; CurrentDirectory = $userHome; ProcessStartupInformation = $startup } -ErrorAction Stop",
    '    if ($made.ReturnValue -ne 0) { $refused = "error $($made.ReturnValue)" }',
    '    else { Wait-Process -Id $made.ProcessId -Timeout 40 -ErrorAction SilentlyContinue }',
    '  } catch { $refused = $_.Exception.Message }',
    '  if ($refused) {',
    "    Say 'daemon-failed'",
    '    Say "log Windows would not start a server that outlives this connection ($refused). On that computer, run: ordewell web --daemon"',
    '    exit 0',
    '  }',
    '  if (-not (Test-Path -LiteralPath "$log.ok")) {',
    "    Say 'daemon-failed'",
    `    Get-Content -LiteralPath $log -ErrorAction SilentlyContinue | ${SAY_LOG}`,
    '    Remove-Item -LiteralPath $log -Force -ErrorAction SilentlyContinue',
    '    exit 0',
    '  }',
    '  Remove-Item -LiteralPath $log, "$log.ok" -Force -ErrorAction SilentlyContinue',
    '}',
  ];
}

/** Enter `cwd` or end the terminal saying it is gone. */
function enter(cwd: string): string[] {
  const folder = psQuote(cwd);
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    `if (-not (Test-Path -LiteralPath ${folder} -PathType Container)) { Write-Host ('There is no folder ' + ${folder} + ' on this machine.'); exit 1 }`,
    `Set-Location -LiteralPath ${folder}`,
  ];
}

/** The shell sshd there hands a command to, as its registry names it; unset means cmd. */
const SSHD_DEFAULT_SHELL = "(Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\OpenSSH' -Name DefaultShell -ErrorAction SilentlyContinue).DefaultShell";

/** The command `ssh -t` runs: an interactive PowerShell that runs `lines`. */
function inTerminal(lines: readonly string[]): string {
  return `powershell -NoLogo -NoProfile -EncodedCommand ${encoded(lines.join('\n'))}`;
}

export const WINDOWS_SHELL: RemoteShell = {
  os: 'windows',
  command: COMMAND,
  connect(port, searchDirs = WINDOWS_SEARCH_DIRS) {
    portNumber(port);
    return [
      ...findOrdewell(searchDirs),
      `Say "shell $(${SSHD_DEFAULT_SHELL})"`,
      'Say "version $(& $ordewell --version 2>$null | Select-Object -First 1)"',
      `$tokenFile = Join-Path (Join-Path $userHome '.ordewell') 'server-${port}.token'`,
      ...startDaemon(port),
      'Say "token $(Get-Content -LiteralPath $tokenFile -TotalCount 1 -ErrorAction SilentlyContinue)"',
      '',
    ].join('\n');
  },
  listFolder(path) {
    return [
      ...PRELUDE,
      `$path = ${psQuote(path)}`,
      "if ($path -eq '' -or $path -eq '~') { $path = $userHome }",
      "elseif ($path -match '^~[\\\\/]') { $path = Join-Path $userHome $path.Substring(2) }",
      // `C:` alone is the drive's current folder, not its root.
      "elseif ($path -match '^[A-Za-z]:$') { $path = $path + '\\' }",
      'Set-Location -LiteralPath $userHome',
      'try { $folder = Get-Item -LiteralPath $path -Force -ErrorAction Stop } catch { $folder = $null }',
      "if (-not ($folder -is [IO.DirectoryInfo])) { Say 'missing'; exit 0 }",
      // One folder, one name: the letters the disk holds, since sessions are found by the folder's path.
      'function Named([IO.DirectoryInfo]$at) {',
      '  if (-not $at.Parent) { return $at.FullName.Substring(0, 1).ToUpper() + $at.FullName.Substring(1) }',
      '  $name = $at.Name',
      '  try { $match = @($at.Parent.GetDirectories($name)); if ($match.Count -eq 1) { $name = $match[0].Name } } catch { }',
      '  Join-Path (Named $at.Parent) $name',
      '}',
      '$full = Named $folder',
      'Say "folder $full"',
      // Hidden folders such as AppData are listed, as a POSIX listing lists all but dot-folders; a folder both
      // hidden and system is one Windows keeps from its own Explorer, such as the junctions a home holds for old names.
      "$protected = [IO.FileAttributes]'Hidden, System'",
      "Get-ChildItem -LiteralPath $full -Directory -Force -ErrorAction SilentlyContinue | Where-Object { -not $_.Name.StartsWith('.') -and ($_.Attributes -band $protected) -ne $protected } | ForEach-Object {",
      '  Say "entry $($_.Name)"',
      // `.git` is a folder in a repository and a file in a worktree; git for Windows makes it hidden.
      "  if (Test-Path -LiteralPath (Join-Path $_.FullName '.git')) { Say \"repo $($_.Name)\" }",
      '}',
      '',
    ].join('\n');
  },
  holder(lease) {
    return [
      ...PRELUDE,
      `$lease = ${psQuote(lease)}`,
      "try { $text = [IO.File]::ReadAllText($lease) } catch { Say 'none'; exit 0 }",
      'foreach ($line in ($text -split "`n")) { Say "lease $($line.TrimEnd())" }',
      'Say "now $([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"',
      'try { $record = $text | ConvertFrom-Json } catch { $record = $null }',
      // `$pid` is PowerShell's own.
      '$holder = $record.pid -as [int]',
      '$port = $record.host.port -as [int]',
      "if ($holder -and (Get-Process -Id $holder -ErrorAction SilentlyContinue)) { Say 'alive' }",
      `if ($port) { Say "token $(Get-Content -LiteralPath (Join-Path (Join-Path $userHome '.ordewell') "server-$port.token") -TotalCount 1 -ErrorAction SilentlyContinue)" }`,
      '',
    ].join('\n');
  },
  terminal(cwd) {
    return inTerminal([
      ...enter(cwd),
      "$env:TERM_PROGRAM = 'Ordewell'; $env:COLORTERM = 'truecolor'",
      // The shell sshd itself gives a login there, else cmd, its default.
      `$shell = ${SSHD_DEFAULT_SHELL}`,
      'if (-not $shell) { $shell = $env:ComSpec }',
      '& $shell',
      'exit $LASTEXITCODE',
    ]);
  },
  /** The folder's direnv variables and `.ordewell/env` are not read. */
  login(cwd, login) {
    const argv = login.argv.map(plainWord);
    const [program, ...args] = argv;
    if (program === undefined) throw new Error('No login to run.');
    let account: string[] = [];
    if (login.account) {
      const { variable, home } = login.account;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw new Error(`Not a variable name: ${JSON.stringify(variable)}`);
      account = [`$env:${variable} = ${psQuote(home)}`];
    }
    return inTerminal([
      ...enter(cwd),
      extendPath(AGENT_DIRS),
      findProgram('$agent', program),
      `if (-not $agent) { Write-Host '${program} is not installed on this machine, or is not on your PATH.'; exit 127 }`,
      ...account,
      `& $agent.Source ${args.map(psQuote).join(' ')}`.trimEnd(),
      'exit $LASTEXITCODE',
    ]);
  },
  stopDaemon(port, pid, searchDirs = WINDOWS_SEARCH_DIRS) {
    portNumber(port);
    processId(pid);
    return [
      ...findOrdewell(searchDirs),
      `$said = & $ordewell stop --server --port ${port} 2>&1 | ForEach-Object { "$_" }`,
      `if ($LASTEXITCODE -ne 0) { Say 'stop-failed'; $said | ${SAY_LOG}; exit 0 }`,
      // The port is free only once the process is gone; a start before that would find it still held.
      `for ($i = 0; Get-Process -Id ${pid} -ErrorAction SilentlyContinue; $i++) { if ($i -ge 15) { Say 'still-running'; exit 0 }; Start-Sleep -Seconds 1 }`,
      "Say 'stopped'",
      '',
    ].join('\n');
  },
  installCommands: WINDOWS_INSTALL_COMMANDS,
  install(action, searchDirs = WINDOWS_SEARCH_DIRS) {
    // Each runs as its program's `.cmd` or `.exe`, as `Get-Command` finds it, never a `.ps1` the execution policy may refuse.
    const run = action === 'update'
      ? [
        ...findOrdewell(searchDirs),
        '$before = & $ordewell --version 2>$null | Select-Object -First 1',
        'Say "before $before"',
        '& $ordewell update 2>&1 | ForEach-Object { Pass "$_" }',
      ]
      : [
        ...PRELUDE,
        ...(searchDirs.length > 0 ? [extendPath(searchDirs)] : []),
        'Say "home $userHome"',
        findProgram('$npm', 'npm'),
        "if (-not $npm) { Pass 'npm is not installed on this machine, or is not on its PATH. Install Node.js first.'; Say 'status 127'; exit 0 }",
        '& $npm.Source install -g ordewell 2>&1 | ForEach-Object { Pass "$_" }',
      ];
    return [
      PASS,
      ...run,
      'Say "status $LASTEXITCODE"',
      findProgram('$after', 'ordewell'),
      'if ($after) { $version = & $after.Source --version 2>$null | Select-Object -First 1; Say "version $version" }',
      '',
    ].join('\n');
  },
};

/**
 * The setup helper's key copy to a Windows machine, as the one command ssh
 * runs there. OpenSSH on Windows reads an administrator's keys from
 * `administrators_authorized_keys` unless `sshd_config` no longer says so, and
 * ignores that file when others can write it.
 */
export function windowsAppendKeyCommand(key: { line: string; blob: string }): string {
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    USER_HOME,
    'try {',
    `  $line = ${psQuote(key.line)}`,
    `  $blob = ${psQuote(key.blob)}`,
    "  $system = Join-Path $env:SystemRoot 'System32'",
    "  $admin = [bool]((& (Join-Path $system 'whoami.exe') /groups) -match 'S-1-5-32-544')",
    "  $config = Join-Path $env:ProgramData 'ssh\\sshd_config'",
    "  if ($admin -and (Test-Path -LiteralPath $config)) { $admin = [bool](Select-String -LiteralPath $config -Pattern '^\\s*Match\\s+Group\\s+administrators' -Quiet) }",
    "  if ($admin) { $file = Join-Path $env:ProgramData 'ssh\\administrators_authorized_keys' }",
    "  else { $folder = Join-Path $userHome '.ssh'; New-Item -ItemType Directory -Force -Path $folder | Out-Null; $file = Join-Path $folder 'authorized_keys' }",
    "  $text = ''",
    '  if (Test-Path -LiteralPath $file) { $text = [IO.File]::ReadAllText($file) }',
    '  if (-not $text.Contains($blob)) {',
    '    if ($text.Length -gt 0 -and -not $text.EndsWith("`n")) { $line = "`n" + $line }',
    // `>>` and Add-Content would write an encoding sshd cannot read.
    '    [IO.File]::AppendAllText($file, $line + "`n", (New-Object Text.UTF8Encoding $false))',
    '  }',
    '  if ($admin) {',
    "    & (Join-Path $system 'icacls.exe') $file /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null",
    '    if ($LASTEXITCODE -ne 0) { throw "icacls could not set the permissions of $file" }',
    '  }',
    '  Write-Host "The key is in $file."',
    '  exit 0',
    '} catch {',
    '  Write-Host "Could not add the key: $($_.Exception.Message)"',
    '  exit 1',
    '}',
  ].join('\n');
  return `powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encoded(script)}`;
}

/**
 * sshd's pty path hands a terminal's command to its DefaultShell as
 * `<shell> -c <command>` without quoting it, so Git Bash runs only its first
 * word. In double quotes it is one word to bash and to cmd; PowerShell would
 * print a quoted string rather than run it, and where none is set the plain
 * line has always worked under cmd.
 */
function quotesTerminal(defaultShell: string | undefined): boolean {
  if (defaultShell === undefined) return false;
  const name = defaultShell.replace(/"/g, '').trim().split(/[\\/]/).pop() ?? '';
  return !/^(powershell|pwsh)(\.exe)?$/i.test(name);
}

/** The command line holds only `powershell`, switches and base64, so no quote is inside it. */
const WINDOWS_SHELL_QUOTED: RemoteShell = {
  ...WINDOWS_SHELL,
  terminal: (cwd) => `"${WINDOWS_SHELL.terminal(cwd)}"`,
  login: (cwd, login) => `"${WINDOWS_SHELL.login(cwd, login)}"`,
};

/** `defaultShell` is the Windows sshd's (`RemoteDaemon.defaultShell`), which decides how a terminal's command is worded. */
export function remoteShellFor(os: RemoteOs, defaultShell?: string): RemoteShell {
  if (os !== 'windows') return POSIX_SHELL;
  return quotesTerminal(defaultShell) ? WINDOWS_SHELL_QUOTED : WINDOWS_SHELL;
}

/** The shell of the machine a folder is on, told by the folder's own path. */
export function remoteShellForPath(path: string, defaultShell?: string): RemoteShell {
  return remoteShellFor(isWindowsPath(path) ? 'windows' : 'posix', defaultShell);
}
