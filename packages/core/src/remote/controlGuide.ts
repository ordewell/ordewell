import { isWindowsPath } from './paths';
import { parseSshTarget } from './sshArgs';

/**
 * *Control from another machine* (ADR-0084 M12): how to turn SSH on for the
 * computer a session runs on, and how to connect to it from the other one.
 * One text for `/remote` and the Desktop app. Pure, since a renderer imports it.
 */

export const SSH_OSES = ['macos', 'linux', 'windows'] as const;
export type SshOs = (typeof SSH_OSES)[number];

export function sshOsOf(platform: string): SshOs {
  if (platform === 'darwin') return 'macos';
  return platform === 'win32' ? 'windows' : 'linux';
}

export interface RemoteGuideInput {
  /** Which surface is asking, and so which server the session is on. */
  client: 'tui' | 'desktop';
  /** The session's folder, on the computer that runs it. */
  folder: string;
  /** The machine that folder is on, when this surface already reaches it over ssh. */
  remote?: string;
  os?: SshOs;
  user?: string;
  hostname?: string;
  /** The port of the server the session is on, and the one another machine connects to. */
  port: number;
  sharedPort: number;
}

export type GuideLine = { text: string } | { command: string };

export interface GuideSection {
  title?: string;
  lines: GuideLine[];
}

const say = (text: string): GuideLine => ({ text });
const run = (command: string): GuideLine => ({ command });

const OFF_THE_INTERNET = 'Never open SSH to the internet. Use the same network, or a VPN such as Tailscale.';

const TURN_ON: Record<SshOs, GuideLine[]> = {
  macos: [say('Open System Settings, General, Sharing, and turn on Remote Login.')],
  linux: [
    say('Install the SSH server and start it (Debian and Ubuntu):'),
    run('sudo apt install openssh-server'),
    run('sudo systemctl enable --now ssh'),
    say('Elsewhere, such as Fedora or Arch, the package is openssh-server or openssh and the service is sshd.'),
  ],
  windows: [
    say('In PowerShell, run as administrator:'),
    run('Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0'),
    run('Start-Service sshd'),
    run('Set-Service -Name sshd -StartupType Automatic'),
    say('Connecting to a Windows computer is a preview.'),
  ],
};

const OS_NAMES: Record<SshOs, string> = { macos: 'macOS', linux: 'Linux', windows: 'Windows' };

/**
 * What only the person can do before the setup helper works (ADR-0084 M13):
 * turn SSH on at the other machine and reach it. The helper does not know what
 * that machine runs, so all three are said, and Ordewell takes no action.
 */
export function otherMachineGuide(): GuideSection[] {
  return [
    ...SSH_OSES.map((os) => ({ title: `Turn SSH on there: ${OS_NAMES[os]}`, lines: TURN_ON[os] })),
    { title: 'Reach it over the network', lines: [say(OFF_THE_INTERNET)] },
  ];
}

/**
 * The folder as one word in whichever shell the other machine has: bare, else
 * in double quotes, which cmd and PowerShell read too, else in `sh`'s single
 * quotes where double ones would expand something. A Windows folder is
 * written with forward slashes, which no shell reads anything into.
 */
export function folderWord(path: string): string {
  const folder = isWindowsPath(path) && !path.startsWith('\\\\') ? path.replace(/\\/g, '/') : path;
  if (/^[A-Za-z0-9_./:@+-]+$/.test(folder)) return folder;
  if (!/["$`]/.test(folder)) return `"${folder}"`;
  return `'${folder.replace(/'/g, `'\\''`)}'`;
}

function sshTargetOf({ remote, user, hostname }: RemoteGuideInput): string {
  if (remote !== undefined) return remote;
  const known = (value: string | undefined): value is string => value !== undefined && !value.includes('@') && parseSshTarget(value).ok;
  return `${known(user) ? user : '<user>'}@${known(hostname) ? hostname : '<address>'}`;
}

/** Whether the other machine's connection reaches the server this session is on, and what to do when it does not. */
function sharing({ client, remote, port, sharedPort }: RemoteGuideInput): GuideLine[] {
  const both = say('Both machines can use this session at the same time. It keeps running if the other one disconnects.');
  if (remote !== undefined) return [both];
  if (client === 'desktop') {
    if (port !== sharedPort) {
      return [say(`This app's server is on port ${port}, but another machine connects to port ${sharedPort} and cannot join it. Start the app without ORDEWELL_PORT.`)];
    }
    return [
      say('Keep this app open: a server it started stops when it quits.'),
      say('A session that a terminal UI holds cannot be joined from another machine yet.'),
    ];
  }
  if (port === sharedPort) return [both];
  return [
    say('This terminal UI has its own server, which another machine cannot join yet. To use this session from both, quit once no run is live, then run these here and open it with /sessions:'),
    run('ordewell web --daemon'),
    run(`ordewell tui --port ${sharedPort}`),
  ];
}

export function remoteControlGuide(input: RemoteGuideInput): GuideSection[] {
  const target = sshTargetOf(input);
  const folder = folderWord(input.folder);
  const turnOn: GuideSection = input.remote !== undefined
    ? { lines: [say(`This folder is on ${input.remote}, and SSH is already on there.`), say(OFF_THE_INTERNET)] }
    : { title: 'Turn SSH on for this computer', lines: [...TURN_ON[input.os ?? 'linux'], say(OFF_THE_INTERNET)] };
  return [
    { lines: sharing(input) },
    turnOn,
    {
      title: 'On the other machine, with Ordewell installed, log in once',
      lines: [
        run(`ssh ${target}`),
        say(input.remote !== undefined
          ? `Use whatever name or user@host reaches ${input.remote} from that machine.`
          : 'If that name does not resolve, use this computer\'s IP address or Tailscale name.'),
        say('ssh must log in without asking for a password: set up a key, or add yours to the ssh agent.'),
      ],
    },
    {
      title: 'Connect to this folder',
      lines: [
        say('In a terminal:'),
        run(`ordewell tui --ssh ${target} ${folder}`),
        say(`Or in the Desktop app: choose Connect to a machine… on the Welcome window, choose ${target}, then open ${input.folder}.`),
        say('Then open this session: /sessions in the terminal, Sessions in the app.'),
      ],
    },
  ];
}

/** The guide as plain text: numbered steps, with each command alone on its line to copy. */
export function remoteGuideText(guide: readonly GuideSection[]): string {
  let step = 0;
  const sections = guide.map((section) => [
    ...(section.title !== undefined ? [`${++step}. ${section.title}`] : []),
    ...section.lines.map((line) => ('command' in line ? `  ${line.command}` : line.text)),
  ].join('\n'));
  return ['Control from another machine', ...sections].join('\n\n');
}
